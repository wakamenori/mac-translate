const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { accessSync, constants, readdirSync, readFileSync } = require('node:fs')
const { join, relative, resolve } = require('node:path')
const { extractFile } = require('@electron/asar')
const manifest = require('../package.json')

const root = resolve(__dirname, '..')
const app = resolve(process.argv[2] ?? join(root, 'dist/mac-arm64/Yakusu.app'))
const contents = join(app, 'Contents')
const resources = join(contents, 'Resources')
const archive = join(resources, 'app.asar')

function verify() {
  const plist = join(contents, 'Info.plist')
  const plistValue = (key) =>
    execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], {
      encoding: 'utf8',
    }).trim()
  const executable = plistValue('CFBundleExecutable')
  assert(executable === manifest.build.productName, `Unexpected CFBundleExecutable: ${executable}`)
  assert(plistValue('CFBundleIdentifier') === manifest.build.appId, 'Incorrect CFBundleIdentifier')

  const helper = join(resources, 'bin/yakusu-helper')
  for (const binary of [
    join(contents, 'MacOS', executable),
    join(contents, 'Frameworks/Electron Framework.framework/Electron Framework'),
    helper,
  ]) {
    accessSync(binary, constants.X_OK)
    const arch = execFileSync('/usr/bin/lipo', ['-archs', binary], { encoding: 'utf8' }).trim()
    assert(arch === 'arm64', `${relative(app, binary)}: expected arm64, got ${arch}`)
  }
  assert(
    readFileSync(helper).equals(readFileSync(join(root, 'resources/bin/yakusu-helper'))),
    'Bundled Swift helper differs from the built helper',
  )

  const packaged = JSON.parse(extractFile(archive, 'package.json').toString('utf8'))
  assert(packaged.main === manifest.main, `Unexpected app.asar entry point: ${packaged.main}`)

  const rendererPath = 'out/renderer/index.html'
  const renderer = extractFile(archive, rendererPath).toString('utf8')
  const rendererAssets = [...renderer.matchAll(/\b(?:src|href)="\.\/(assets\/[^"]+)"/g)].map(
    ([, path]) => `out/renderer/${path}`,
  )
  for (const extension of ['.js', '.css']) {
    assert(
      rendererAssets.some((path) => path.endsWith(extension)),
      `No renderer ${extension} asset`,
    )
  }

  const outputs = new Set(
    readdirSync(join(root, 'out'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name))),
  )
  for (const path of [packaged.main, 'out/preload/index.js', rendererPath, ...rendererAssets]) {
    assert(outputs.has(path), `Required build output is missing: ${path}`)
  }
  for (const path of outputs) {
    const data = extractFile(archive, path)
    assert(
      data.length > 0 && data.equals(readFileSync(join(root, path))),
      `app.asar mismatch: ${path}`,
    )
  }
  console.log(
    `Verified ${app}: arm64 executables, Swift helper and ${outputs.size} app.asar outputs`,
  )
}

try {
  verify()
} catch (error) {
  console.error(`Bundle verification failed: ${error.message}`)
  process.exitCode = 1
}
