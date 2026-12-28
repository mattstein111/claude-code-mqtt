// A stdio adapter only. No broker connection, credentials or subscriptions.
import { connect } from 'node:net'
import { isAbsolute } from 'node:path'

const path = process.argv[2]
if (!path || !isAbsolute(path)) throw Error('Expected absolute path to Codex MQTT socket')
const socket = connect(path)
socket.on('error', () => {
  console.error('MQTT host unavailable. Check the socket and foreground host.')
  process.exit(1)
})
socket.on('close', () => process.exit())
process.stdin.pipe(socket).pipe(process.stdout)
