import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type TLSSocket } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mqtt from 'mqtt'
import { loadTls, needsRenewal, tlsConfigFromEnv } from './tls'

const script = join(import.meta.dir, 'tools', 'mqtt-cert')
let dir: string
const run = (...args: string[]) => execFileSync(script, args, { stdio: 'pipe' })

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mqtt-cert-'))
  run('ca', join(dir, 'ca'))
  run('server', join(dir, 'ca'), join(dir, 'broker'), 'localhost', '--san', 'IP:127.0.0.1')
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

test('a missing certificate runs the command; a failing command keeps the old files', () => {
  const out = join(dir, 'renew')
  const config = {
    ca: join(out, 'ca.crt'), cert: join(out, 'peer.crt'), key: join(out, 'peer.key'),
    command: `${script} client ${out} peer --local ${join(dir, 'ca')}`,
  }
  const logs: string[] = []
  const first = loadTls(config, m => logs.push(m))
  expect(first.cert?.toString()).toContain('BEGIN CERTIFICATE')
  expect(first.key).toBeDefined()
  expect(statSync(config.key).mode & 0o777).toBe(0o600)

  // Fresh certificate: the command is not run again.
  const marker = join(dir, 'ran')
  expect(loadTls({ ...config, command: `touch ${marker}` }, () => {}).cert).toEqual(first.cert!)
  expect(() => statSync(marker)).toThrow()

  rmSync(config.cert)
  const kept = loadTls({ ...config, command: 'echo boom >&2; exit 1' }, m => logs.push(m))
  expect(kept.cert).toBeUndefined()
  expect(logs.some(l => l.includes('renewal failed: boom'))).toBe(true)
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

  const tls = loadTls(tlsConfigFromEnv({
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
