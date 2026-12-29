import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { isUnpackedBuild, stageBundledBunAotRuntime } from '../../bundled-bun-aot-runtime.cjs'

it('fails a package without its own orca-runtime unless that is asked for', () => {
  const resourcesDir = mkdtempSync(join(tmpdir(), 'orca-package-'))
  onTestFinished(() => rmSync(resourcesDir, { recursive: true, force: true }))
  const stage = (env, targets = [{ name: 'deb' }]) => {
    const unpacked = isUnpackedBuild({ targets })
    return stageBundledBunAotRuntime({
      resourcesDir,
      platform: 'linux',
      arch: 'x64',
      env,
      unpacked
    })
  }
  for (const forgotten of [{}, { ORCA_REQUIRE_BUNDLED_BUN_AOT_RUNTIME: '' }]) {
    expect(() => stage(forgotten)).toThrow('needs its own orca-runtime')
  }
  expect(stage({ ORCA_REQUIRE_BUNDLED_BUN_AOT_RUNTIME: '0' })).toBeNull()
  // `build:unpack` runs electron-builder with `--dir`, which lists no targets.
  expect(stage({}, [])).toBeNull()

  const source = join(resourcesDir, 'built')
  mkdirSync(join(resourcesDir, 'runtime'))
  writeFileSync(source, readFileSync('/bin/sh'))
  if (process.platform === 'linux' && process.arch === 'x64') {
    const staged = stage({ ORCA_BUNDLED_BUN_AOT_RUNTIME: source })
    expect(staged).toBe(join(resourcesDir, 'runtime/bun-aot/orca-runtime'))
  }
})
