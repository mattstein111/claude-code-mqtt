import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type TLSSocket } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mqtt from 'mqtt'
import { CertRenewer, needsRenewal, readTls, tlsConfigFromEnv } from './tls'

const script = join(import.meta.dir, 'tools', 'mqtt-cert')
let dir: string
const run = (...args: string[]) => execFileSync(script, args, { stdio: 'pipe' })

// The broker's CA and certificate come from the user's own PKI; the tests make
// a throwaway one with openssl.
const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' })
function makeBrokerPki(ca: string, broker: string) {
  mkdirSync(ca, { recursive: true })
  mkdirSync(broker, { recursive: true })
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2',
    '-subj', '/CN=test CA', '-addext', 'basicConstraints=critical,CA:true',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', join(ca, 'ca.key'), '-out', join(ca, 'ca.crt'))
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=localhost',
    '-keyout', join(broker, 'localhost.key'), '-out', join(broker, 'localhost.csr'))
  const ext = join(broker, 'ext.cnf')
  Bun.write(ext, 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  openssl('x509', '-req', '-in', join(broker, 'localhost.csr'), '-CA', join(ca, 'ca.crt'), '-CAkey', join(ca, 'ca.key'),
    '-CAcreateserial', '-days', '2', '-extfile', ext, '-out', join(broker, 'localhost.crt'))
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mqtt-cert-'))
  makeBrokerPki(join(dir, 'ca'), join(dir, 'broker'))
  run('client', join(dir, 'client'), 'peer', '--local', join(dir, 'ca'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test('cert and key must be set together, and the command needs both', () => {
  expect(tlsConfigFromEnv({})).toEqual({ ca: undefined, cert: undefined, key: undefined, command: undefined })
  expect(() => tlsConfigFromEnv({ MQTT_CERT_FILE: 'a' })).toThrow()
  expect(() => tlsConfigFromEnv({ MQTT_KEY_FILE: 'a' })).toThrow()
  expect(() => tlsConfigFromEnv({ MQTT_CERT_COMMAND: 'true' })).toThrow()
  expect(tlsConfigFromEnv({ MQTT_CA_FILE: 'ca' }).ca).toBe('ca')
})

test('renewal is due once two thirds of the lifetime has passed', () => {
  const pem = readFileSync(join(dir, 'client', 'peer.crt'), 'utf8')
  const out = execFileSync('openssl', ['x509', '-noout', '-startdate', '-enddate'], { input: pem }).toString()
  const from = Date.parse(out.match(/notBefore=(.*)/)![1])
  const to = Date.parse(out.match(/notAfter=(.*)/)![1])
  const third = (to - from) / 3
  expect(needsRenewal(pem, from + third)).toBe(false)
  expect(needsRenewal(pem, to - third + 1000)).toBe(true)
  expect(needsRenewal(undefined)).toBe(true)
  expect(needsRenewal('not a certificate')).toBe(true)
})

const until = async (cond: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (cond()) return
  throw Error('timed out')
}

test('a missing certificate is issued in the background, and a fresh one is left alone', async () => {
  const out = join(dir, 'renew')
  const config = {
    ca: join(out, 'ca.crt'), cert: join(out, 'peer.crt'), key: join(out, 'peer.key'),
    command: `${script} client ${out} peer --local ${join(dir, 'ca')}`,
  }
  const logs: string[] = []
  expect(readTls(config, m => logs.push(m)).cert).toBeUndefined()
  const renewer = new CertRenewer(config, m => logs.push(m))
  renewer.start()
  await until(() => logs.includes('Client certificate renewed'))
  renewer.stop()
  const issued = readTls(config, () => {})
  expect(issued.cert?.toString()).toContain('BEGIN CERTIFICATE')
  expect(statSync(config.key).mode & 0o777).toBe(0o600)

  const marker = join(dir, 'ran')
  const fresh = new CertRenewer({ ...config, command: `touch ${marker}` }, () => {})
  fresh.start()
  await Bun.sleep(200)
  fresh.stop()
  expect(existsSync(marker)).toBe(false)
})

test('a hanging command delays neither reading the files nor connecting', async () => {
  const config = {
    cert: join(dir, 'hang', 'peer.crt'), key: join(dir, 'hang', 'peer.key'),
    command: 'sleep 5',
  }
  const t0 = performance.now()
  const renewer = new CertRenewer(config, () => {})
  renewer.start()
  readTls(config, () => {})
  const client = mqtt.connect('mqtt://127.0.0.1:1', { reconnectPeriod: 0, connectTimeout: 500 })
  client.on('error', () => {})
  // The command sleeps 5 s; anything well under that means nothing waited on it.
  expect(performance.now() - t0).toBeLessThan(1000)
  client.end(true)
  renewer.stop()
})

test('a failing command backs off, doubling up to the cap, and keeps the old files', async () => {
  const runs = join(dir, 'runs')
  const config = { cert: join(dir, 'none', 'peer.crt'), key: join(dir, 'none', 'peer.key'),
    command: `echo x >> ${runs}; echo boom >&2; exit 1` }
  const logs: string[] = []
  const renewer = new CertRenewer(config, m => logs.push(m), { minBackoff: 50, maxBackoff: 200, timeout: 5000 })
  renewer.start()
  await Bun.sleep(900)
  renewer.stop()
  const delays = logs.map(l => l.match(/renewal failed: boom; retrying in (\d+)s/)).filter(Boolean)
  expect(delays.length).toBeGreaterThanOrEqual(3)
  // 50, 100, 200, 200 ms ... : 900 ms allows at most about six attempts, not hundreds.
  expect(readFileSync(runs, 'utf8').split('\n').filter(Boolean).length).toBeLessThanOrEqual(7)
  expect(readTls(config, () => {}).cert).toBeUndefined()
})

test('a missing file is logged once, and again only after it was readable', () => {
  const cert = join(dir, 'flap', 'peer.crt')
  const config = { cert, key: join(dir, 'client', 'peer.key') }
  const logs: string[] = []
  for (let i = 0; i < 3; i++) readTls(config, m => logs.push(m))
  expect(logs).toEqual([`Cannot read cert file ${cert}`])
  mkdirSync(join(dir, 'flap'))
  writeFileSync(cert, readFileSync(join(dir, 'client', 'peer.crt')))
  readTls(config, m => logs.push(m))
  rmSync(cert)
  readTls(config, m => logs.push(m))
  expect(logs).toHaveLength(2)
})

test('a certificate and key that do not match are left out, so the previous pair stays', () => {
  const pair = join(dir, 'pair')
  run('client', join(dir, 'other'), 'peer', '--local', join(dir, 'ca'))
  mkdirSync(pair)
  writeFileSync(join(pair, 'peer.crt'), readFileSync(join(dir, 'client', 'peer.crt')))
  writeFileSync(join(pair, 'peer.key'), readFileSync(join(dir, 'other', 'peer.key')))
  const config = { cert: join(pair, 'peer.crt'), key: join(pair, 'peer.key') }
  const logs: string[] = []
  const options = { cert: Buffer.from('previous'), key: Buffer.from('previous') }
  Object.assign(options, readTls(config, m => logs.push(m)))
  readTls(config, m => logs.push(m))
  expect(options.cert.toString()).toBe('previous')
  expect(options.key.toString()).toBe('previous')
  expect(logs).toHaveLength(1)
  expect(logs[0]).toContain('do not match')
  writeFileSync(join(pair, 'peer.crt'), readFileSync(join(dir, 'other', 'peer.crt')))
  expect(readTls(config, () => {}).cert?.toString()).toContain('BEGIN CERTIFICATE')
})

test('a command that succeeds without renewing the certificate backs off too', async () => {
  const runs = join(dir, 'noop-runs')
  const config = { cert: join(dir, 'elsewhere', 'peer.crt'), key: join(dir, 'elsewhere', 'peer.key'),
    command: `echo x >> ${runs}` }
  const logs: string[] = []
  const renewer = new CertRenewer(config, m => logs.push(m), { minBackoff: 50, maxBackoff: 200, timeout: 5000 })
  renewer.start()
  await Bun.sleep(900)
  renewer.stop()
  expect(logs.some(l => l.includes('still missing or due after the command succeeded'))).toBe(true)
  expect(logs).not.toContain('Client certificate renewed')
  expect(readFileSync(runs, 'utf8').split('\n').filter(Boolean).length).toBeLessThanOrEqual(7)
})

test('mqtt.js presents the client certificate to a broker that requires one', async () => {
  const peers: unknown[] = []
  const server = createServer({
    key: readFileSync(join(dir, 'broker', 'localhost.key')),
    cert: readFileSync(join(dir, 'broker', 'localhost.crt')),
    ca: readFileSync(join(dir, 'ca', 'ca.crt')),
    requestCert: true,
    rejectUnauthorized: true,
  }, (socket: TLSSocket) => {
    peers.push(socket.getPeerCertificate().subject?.CN)
    socket.destroy()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  const tls = readTls(tlsConfigFromEnv({
    MQTT_CA_FILE: join(dir, 'client', 'ca.crt'),
    MQTT_CERT_FILE: join(dir, 'client', 'peer.crt'),
    MQTT_KEY_FILE: join(dir, 'client', 'peer.key'),
  }), () => {})
  const client = mqtt.connect(`mqtts://localhost:${port}`, { ...tls, reconnectPeriod: 0, connectTimeout: 2000 })
  await new Promise<void>(resolve => client.once('close', () => resolve()))
  client.end(true)
  server.close()
  expect(peers).toEqual(['peer'])
})
