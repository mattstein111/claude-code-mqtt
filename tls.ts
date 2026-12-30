import { execFile } from 'child_process'
import { createPrivateKey, X509Certificate } from 'crypto'
import { readFileSync } from 'fs'

export interface TlsConfig {
  ca?: string
  cert?: string
  key?: string
  command?: string
}

export function tlsConfigFromEnv(env: Record<string, string | undefined>): TlsConfig {
  const config = {
    ca: env.MQTT_CA_FILE || undefined,
    cert: env.MQTT_CERT_FILE || undefined,
    key: env.MQTT_KEY_FILE || undefined,
    command: env.MQTT_CERT_COMMAND || undefined,
  }
  if (!config.cert !== !config.key) throw Error('MQTT_CERT_FILE and MQTT_KEY_FILE must be set together')
  if (config.command && !config.cert) throw Error('MQTT_CERT_COMMAND needs MQTT_CERT_FILE and MQTT_KEY_FILE')
  return config
}

// Renewing once two thirds of the lifetime has passed works for any lifetime,
// from hours to years, and leaves time to retry if the issuer is down.
export function renewAt(pem: string | undefined) {
  if (!pem) return 0
  try {
    const cert = new X509Certificate(pem)
    const from = Date.parse(cert.validFrom)
    const to = Date.parse(cert.validTo)
    return to - (to - from) / 3
  } catch {
    return 0
  }
}

export const needsRenewal = (pem: string | undefined, now = Date.now()) => now >= renewAt(pem)

const readOptional = (path: string | undefined) => {
  if (!path) return undefined
  try {
    return readFileSync(path)
  } catch {
    return undefined
  }
}

// Paths already reported unreadable, so a reconnect loop logs each once.
const unreadable = new Set<string>()

// Only reads files, so it is safe on the startup path and in the reconnect
// handler. Renewal happens in the background (CertRenewer).
export function readTls(config: TlsConfig, log: (msg: string) => void) {
  const files = { ca: readOptional(config.ca), cert: readOptional(config.cert), key: readOptional(config.key) }
  for (const [name, path] of Object.entries({ ca: config.ca, cert: config.cert, key: config.key })) {
    if (!path) continue
    if (files[name as keyof typeof files]) unreadable.delete(path)
    else if (!unreadable.has(path)) {
      unreadable.add(path)
      log(`Cannot read ${name} file ${path}`)
    }
  }
  // A renewal replaces the two files one after the other. Caught between them,
  // the pair doesn't match: leave both out, so a reconnect keeps the previous
  // pair (Object.assign) and the next one picks up the new pair.
  if (files.cert && files.key && !keyMatches(files.cert, files.key)) {
    const note = `${config.cert} and ${config.key} do not match`
    if (!unreadable.has(note)) log(`${note}; keeping the previous pair`)
    unreadable.add(note)
    delete files.cert
    delete files.key
  } else if (config.cert) unreadable.delete(`${config.cert} and ${config.key} do not match`)
  return Object.fromEntries(Object.entries(files).filter(([, v]) => v)) as { ca?: Buffer, cert?: Buffer, key?: Buffer }
}

function keyMatches(cert: Buffer, key: Buffer) {
  try {
    return new X509Certificate(cert).checkPrivateKey(createPrivateKey(key))
  } catch {
    return false
  }
}

// setTimeout overflows past about 24.8 days; longer waits re-check daily.
const MAX_WAIT = 24 * 60 * 60 * 1000

// Runs MQTT_CERT_COMMAND asynchronously: at start if the certificate is missing
// or due, then at the two-thirds mark of each new certificate, independent of
// reconnects. A failure retries after a delay that doubles up to maxBackoff, so
// a down issuer is not hammered and nothing waits on it. The next reconnect
// picks up the renewed files through readTls.
export class CertRenewer {
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private stopped = false
  private failures = 0

  constructor(
    private config: TlsConfig,
    private log: (msg: string) => void,
    private opts = { minBackoff: 60_000, maxBackoff: 15 * 60_000, timeout: 60_000 },
  ) {}

  start() {
    if (this.config.command) this.schedule()
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }

  private schedule() {
    if (this.stopped) return
    const wait = renewAt(readOptional(this.config.cert)?.toString()) - Date.now()
    if (wait <= 0) return void this.renew()
    this.wait(Math.min(wait, MAX_WAIT), () => this.schedule())
  }

  private wait(ms: number, then: () => void) {
    clearTimeout(this.timer)
    this.timer = setTimeout(then, ms)
    this.timer.unref?.()
  }

  private renew() {
    if (this.running || this.stopped) return
    this.running = true
    execFile('/bin/sh', ['-c', this.config.command!], { timeout: this.opts.timeout }, (err, _stdout, stderr) => {
      this.running = false
      if (this.stopped) return
      // A command that exits 0 but leaves the certificate missing or still due
      // (say it writes elsewhere) counts as a failure, or it would rerun at once.
      const failure = err ? stderr.toString().trim() || err.message
        : needsRenewal(readOptional(this.config.cert)?.toString())
          ? `${this.config.cert} is still missing or due after the command succeeded` : undefined
      if (!failure) {
        this.failures = 0
        this.log('Client certificate renewed')
        return this.schedule()
      }
      const delay = Math.min(this.opts.minBackoff * 2 ** this.failures++, this.opts.maxBackoff)
      this.log(`Client certificate renewal failed: ${failure}; retrying in ${Math.round(delay / 1000)}s`)
      this.wait(delay, () => this.renew())
    })
  }
}
