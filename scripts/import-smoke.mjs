import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import electron from 'electron'
const directory = mkdtempSync(join(tmpdir(), 'yakusu-import-'))
const profile = join(directory, 'profile')
const envFile = join(directory, 'keys.env')
const wrapper = join(directory, 'import.cjs')
const verify = join(directory, 'verify.cjs')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.GROQ_API_KEY
delete env.OPENAI_API_KEY
try {
  writeFileSync(envFile, 'GROQ_API_KEY=import-fake-groq\nOPENAI_API_KEY="import-fake-openai"\n', {
    mode: 0o600,
  })
  writeFileSync(
    wrapper,
    `const {app}=require('electron');require('node:fs').mkdirSync(${JSON.stringify(profile)});app.setPath('userData',${JSON.stringify(profile)});require(${JSON.stringify(resolve('out/main/index.js'))});`,
  )
  const imported = spawnSync(electron, [wrapper, '--import-env', envFile], {
    env,
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout.trim(), 'Stored: groq, openai')
  const encrypted = readFileSync(join(profile, 'keys.enc.json'), 'utf8')
  assert.ok(!encrypted.includes('import-fake'))
  writeFileSync(
    verify,
    `const {app,safeStorage}=require('electron');app.setName('Yakusu');app.setPath('userData',${JSON.stringify(profile)});app.whenReady().then(async()=>{try{const data=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(join(profile, 'keys.enc.json'))},'utf8'));for(const p of ['groq','openai']){const result=await safeStorage.decryptStringAsync(Buffer.from(data[p],'base64'));if(result.result!=='import-fake-'+p)throw Error('decrypt mismatch')}process.stdout.write('decryption passed');app.exit(0)}catch{app.exit(1)}});`,
  )
  const decrypted = spawnSync(electron, [verify], { env, encoding: 'utf8', timeout: 10000 })
  assert.equal(decrypted.status, 0)
  assert.equal(decrypted.stdout, 'decryption passed')
  console.log(
    'Key import smoke passed: names-only output, encrypted storage, decryption in a second process',
  )
} finally {
  rmSync(directory, { recursive: true, force: true })
}
