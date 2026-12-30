import { Database } from 'bun:sqlite'
import { createServer, type Socket } from 'node:net'
import { chmodSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function claim(state: string, id: string) {
  const dir = join(state, 'inboxes')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = new Database(join(dir, id + '.owner.sqlite'))
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
  } catch {
    lock.close()
    throw Error('This Codex inbox already has a listener or cannot be locked')
  }
  return lock
}

export function serve(state: string, id: string, attach: (s: Socket) => Promise<void>) {
  const dir = join(state, 'inboxes')
  const info = statSync(dir)
  if (info.uid !== process.getuid?.() || (info.mode & 0o077)) throw Error('Expected private inbox directory')
  const path = join(dir, id + '.sock')
  if (Buffer.byteLength(path) > 103) throw Error('Use a shorter MQTT_STATE_DIR for the socket')
  // Only the holder of the inbox lock may replace a stale socket.
  rmSync(path, { force: true })
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    void attach(socket).catch(() => socket.destroy())
  })
  server.listen(path, () => chmodSync(path, 0o600))
  return server
}
