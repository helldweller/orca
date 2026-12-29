// Only an action gets the token that artifacts need; a `run` step doesn't.
const { execFileSync } = require('node:child_process')
const { existsSync, readdirSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')

async function keep() {
  const root = resolve(process.env.INPUT_PATH)
  if (!existsSync(root)) {
    console.log(`Nothing to keep in ${root}`)
    return
  }
  const home = join(process.env.RUNNER_TEMP, 'keep-files')
  const args = ['install', '--prefix', home, '--ignore-scripts', '--no-audit', '--no-fund']
  execFileSync('npm', [...args, '@actions/artifact@6.3.1'], { stdio: 'inherit' })
  const library = join(home, 'node_modules/@actions/artifact/lib/artifact.js')
  const { DefaultArtifactClient } = await import(pathToFileURL(library).href)
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
  const options = { retentionDays: 1, compressionLevel: 0 }
  const kept = await new DefaultArtifactClient().uploadArtifact(
    process.env.INPUT_NAME,
    files,
    root,
    options
  )
  console.log(`Kept ${files.length} files as ${process.env.INPUT_NAME}: ${JSON.stringify(kept)}`)
}

keep().catch((error) => {
  console.log(`::error::${error.stack}`)
  process.exitCode = 1
})
