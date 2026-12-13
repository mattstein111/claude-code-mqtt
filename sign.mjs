// Output one signed payload to stdout. No network or implicit publishing.
import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { destination, encode } from './bridge.ts'

const [, , sender, thread, path] = process.argv
const topic = destination(sender, thread)
const key = createPrivateKey(readFileSync(path))
process.stdout.write(encode(topic, readFileSync(0, 'utf8'), key))
