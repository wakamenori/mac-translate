// Samples process-tree RSS, not heap size or proportional memory. No translation requests.
import { spawn, execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { once } from 'node:events'
const application = resolve(process.argv[2] ?? 'dist/mac-arm64/Yakusu.app/Contents/MacOS/Yakusu')
const runs = Number(process.argv[3] ?? 5)
const flags = process.argv.slice(4)
const env = { ...process.env, YAKUSU_SHORTCUT: 'Command+Alt+Shift+Y' }
delete env.ELECTRON_RUN_AS_NODE
function sample(pid) {
  const rows = execFileSync('ps', ['-Ao', 'pid=,ppid=,rss=,%cpu='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((row) => row.trim().split(/\s+/).map(Number))
  const ids = new Set([pid])
  let previous = 0
  while (previous !== ids.size) {
    previous = ids.size
    for (const [id, parent] of rows) if (ids.has(parent)) ids.add(id)
  }
  const owned = rows.filter((row) => ids.has(row[0]))
  if (owned.length < 2)
    throw new Error('App did not stay running. Quit an existing Yakusu before measuring.')
  return {
    processCount: owned.length,
    rssKiB: owned.reduce((sum, row) => sum + row[2], 0),
    cpuPercent: owned.reduce((sum, row) => sum + row[3], 0),
  }
}
for (let run = 1; run <= runs; run++) {
  const child = spawn(application, ['--autostart', ...flags], { env, stdio: 'ignore' })
  const exited = once(child, 'exit')
  try {
    await new Promise((resolve) => setTimeout(resolve, 3000))
    console.log(JSON.stringify({ run, delayMs: 3000, ...sample(child.pid) }))
  } finally {
    child.kill('SIGTERM')
    await exited
  }
}
