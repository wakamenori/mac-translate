const { spawnSync } = require('node:child_process')
const { join } = require('node:path')
const electron = require('electron')

const result = spawnSync(electron, [join(__dirname, 'app-smoke.cjs')], {
  encoding: 'utf8',
  timeout: 60000,
  killSignal: 'SIGKILL',
})

process.stdout.write(result.stdout ?? '')
process.stderr.write(result.stderr ?? '')
if (result.error) console.error(result.error)
if (result.status !== 0) {
  process.exitCode = result.status ?? 1
} else if (!result.stdout.split('\n').some((line) => line.startsWith('GUI smoke passed:'))) {
  console.error('GUI smoke exited before all assertions ran')
  process.exitCode = 1
}
