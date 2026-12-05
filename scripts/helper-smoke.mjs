import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
const child = spawn(new URL('../resources/bin/yakusu-helper', import.meta.url).pathname)
const lines = createInterface({ input: child.stdout })
const pending = new Map()
lines.on('line', (line) => {
  const value = JSON.parse(line)
  pending.get(value.id)?.(value.result)
})
let id = 0
function request(op, text) {
  return new Promise((resolve) => {
    pending.set(++id, resolve)
    child.stdin.write(JSON.stringify({ id, op, text }) + '\n')
  })
}
const timeout = setTimeout(() => {
  child.kill()
  process.exitCode = 1
  console.error('helper smoke timed out')
}, 5000)
try {
  for (const [op, text] of [
    ['permissions'],
    ['frontmost'],
    ['detectLanguage', 'This is a simple English sentence for language recognition.'],
  ]) {
    console.log(op, JSON.stringify(await request(op, text)))
  }
} finally {
  clearTimeout(timeout)
  lines.close()
  child.kill()
}
