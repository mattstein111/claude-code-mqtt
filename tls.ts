import { execFileSync } from 'child_process'
import { X509Certificate } from 'crypto'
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
export function needsRenewal(pem: string | undefined, now = Date.now()) {
  if (!pem) return true
  try {
    const cert = new X509Certificate(pem)
    const from = Date.parse(cert.validFrom)
    const to = Date.parse(cert.validTo)
    return now >= to - (to - from) / 3
  } catch {
    return true
  }
}

const readOptional = (path: string | undefined) => {
  if (!path) return undefined
  try {
    return readFileSync(path)
  } catch {
    return undefined
  }
}

// Called before every connect, so a renewed certificate is used on the next
// reconnect without a restart. A failed renewal falls back to the files on disk.
export function loadTls(config: TlsConfig, log: (msg: string) => void) {
  if (config.command && needsRenewal(readOptional(config.cert)?.toString())) {
    try {
      execFileSync('/bin/sh', ['-c', config.command], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 60_000 })
      log('Client certificate renewed')
    } catch (e) {
      const stderr = (e as { stderr?: Buffer }).stderr?.toString().trim()
      log(`Client certificate renewal failed: ${stderr || (e as Error).message}`)
    }
  }
  const files = { ca: readOptional(config.ca), cert: readOptional(config.cert), key: readOptional(config.key) }
  for (const [name, path] of Object.entries({ ca: config.ca, cert: config.cert, key: config.key })) {
    if (path && !files[name as keyof typeof files]) log(`Cannot read ${name} file ${path}`)
  }
  return Object.fromEntries(Object.entries(files).filter(([, v]) => v)) as { ca?: Buffer, cert?: Buffer, key?: Buffer }
}
