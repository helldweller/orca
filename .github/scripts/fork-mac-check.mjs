// Checks a packaged fork build on a clean macOS runner: fork-mac-check.mjs <dmg> <version> <out dir> <app|updates>
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

if (!process.env.CI) {
  throw new Error('Only for a disposable CI runner: it deletes the Orca profile.')
}
const [dmg, version, out, only] = process.argv.slice(2)
const APP = '/Applications/Orca.app'
const MAIN = `${APP}/Contents/MacOS/Orca`
const CLI = `${APP}/Contents/Resources/bin/orca`
const RUNTIME = `${APP}/Contents/Resources/runtime/bun-aot/orca-runtime`
const DATA = ['orca', 'Orca'].map((name) => join(homedir(), 'Library/Application Support', name))
const PROFILE = [...DATA, join(homedir(), '.orca')]
const TOKEN = 'fake-token-for-ci'
const OLD_VERSION = '1.4.300'
const CONTROL = 'https://github.com/stablyai/orca/releases/download/v1.4.323/orca-macos-'
mkdirSync(out, { recursive: true })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const run = (file, args) =>
  execFileSync(file, args, {
    encoding: 'utf8',
    timeout: 180_000,
    stdio: ['ignore', 'pipe', 'pipe']
  })
const sum = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const netLog = (name) => `/tmp/${name}-net.json`
/** Output of a tool that writes to stderr or may fail. */
const say = (script) => run('/bin/bash', ['-c', `${script} 2>&1 || echo "exit $?"`]).trim()
let failures = 0
function check(name, ok, detail = '') {
  if (!ok) {
    failures++
  }
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : `: ${detail}`}`)
}
const env = {
  HOME: homedir(),
  USER: process.env.USER,
  LOGNAME: process.env.USER,
  TMPDIR: process.env.TMPDIR,
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  SHELL: '/bin/zsh',
  LANG: 'en_US.UTF-8',
  ORCA_BACKGROUND_LAUNCH: '1'
}
async function until(what, probe, seconds = 60) {
  const end = Date.now() + seconds * 1000
  let last
  while (Date.now() < end) {
    try {
      const value = await probe()
      if (value) {
        return value
      }
    } catch (error) {
      last = error
    }
    await sleep(500)
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last.message})` : ''}`)
}

function install(image) {
  rmSync(APP, { recursive: true, force: true })
  mkdirSync('/tmp/orca-dmg', { recursive: true })
  run('hdiutil', ['attach', image, '-nobrowse', '-readonly', '-mountpoint', '/tmp/orca-dmg'])
  try {
    run('ditto', ['/tmp/orca-dmg/Orca.app', APP])
  } finally {
    run('hdiutil', ['detach', '/tmp/orca-dmg', '-force'])
  }
}
let keychains = 0
/** Empty profile, and an unlocked keychain without another build's "Orca Safe Storage". */
function reset() {
  for (const path of PROFILE) {
    rmSync(path, { recursive: true, force: true })
  }
  const name = `fork-check-${++keychains}.keychain-db`
  run('security', ['create-keychain', '-p', 'x', name])
  run('security', ['set-keychain-settings', name])
  run('security', ['unlock-keychain', '-p', 'x', name])
  run('security', ['list-keychains', '-d', 'user', '-s', name])
  run('security', ['default-keychain', '-d', 'user', '-s', name])
}
let app = null
async function start(name) {
  const log = openSync(join(out, `${name}.log`), 'a')
  const child = spawn(
    MAIN,
    [
      '--remote-debugging-port=9222',
      '--disable-renderer-backgrounding',
      `--log-net-log=${netLog(name)}`
    ],
    { env, stdio: ['ignore', log, log] }
  )
  app = child
  await until(
    `${name} window`,
    async () => (await evaluate('!!window.api && document.readyState === "complete"')) === true,
    120
  )
  return child
}
const alive = (child) => child.exitCode === null && child.signalCode === null
async function stop() {
  const child = app
  app = null
  if (!child || !alive(child)) {
    return
  }
  child.kill('SIGTERM')
  await until('quit', () => !alive(child), 30).catch(() => child.kill('SIGKILL'))
  await sleep(1500)
}

async function cdp(method, params = {}) {
  const page = (await (await fetch('http://127.0.0.1:9222/json')).json()).find(
    (target) => target.type === 'page'
  )
  if (!page) {
    throw new Error('no page')
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  try {
    return await new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error(`${method} timed out`)), 30_000).unref()
      socket.onerror = () => reject(new Error('CDP socket failed'))
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }))
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data)
        if (message.id === 1) {
          resolve(message.result)
        }
      }
    })
  } finally {
    socket.close()
  }
}
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed')
  }
  return result.result.value
}

/** Calls the app from its own window, as Settings does; the local socket counts as an agent, not the owner. */
async function rpc(method, params) {
  const response = await evaluate(`window.api.runtime.call(${JSON.stringify({ method, params })})`)
  if (!response.ok) {
    throw new Error(JSON.stringify(response.error))
  }
  return response.result
}

const requests = []
const fake = createServer((request, response) => {
  request.resume().on('end', () => {
    const path = request.url.split('?')[0]
    const known = request.headers.authorization === `Bearer ${TOKEN}`
    requests.push({ method: request.method, path, known })
    appendFileSync(join(out, 'fake-server.jsonl'), `${JSON.stringify(requests.at(-1))}\n`)
    const send = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(value && JSON.stringify(value))
    }
    if (!known) {
      return send(401, { error: 'bad_token', message: 'Unknown token.' })
    }
    if (path === '/v1/connector/access-requests') {
      return send(200, { requests: [] })
    }
    if (/^\/v1\/connector\/bots\/[^/]+\/slack\/apps$/.test(path)) {
      return send(200, { appId: 'A0FAKE', authorizeUrl: 'https://slack.com/oauth/v2/authorize' })
    }
    if (path === '/v1/connector/hello') {
      return send(200, { helloRev: requests.length, features: [] })
    }
    if (path === '/v1/connector/poll') {
      return setTimeout(
        () => send(200, { v: 1, serverNow: Date.now(), holdMs: 5000, deliveries: [] }),
        5000
      )
    }
    if (path === '/v1/connector/acks' || path === '/v1/connector/events') {
      return send(204)
    }
    send(404, { error: 'not_found' })
  })
})

function checkBundle() {
  const verified = say(`codesign --verify --deep --strict --verbose=1 ${APP} && echo SIGNED`)
  check(
    'codesign --verify --deep --strict',
    verified.endsWith('SIGNED'),
    verified.split('\n').at(-1)
  )
  const signature = say(`codesign -dvv -r- ${APP}`)
  writeFileSync(join(out, 'signature.txt'), signature)
  check(
    'ad-hoc signature, no team',
    /Signature=adhoc/.test(signature) && /TeamIdentifier=not set/.test(signature)
  )
  console.log(
    `INFO ${signature
      .split('\n')
      .filter((line) => /designated|Identifier=|flags=/.test(line))
      .join(' | ')}`
  )
  console.log(
    `INFO Gatekeeper (rejection expected): ${say(`spctl --assess --type execute -vv ${APP}`).replaceAll('\n', ' | ')}`
  )
  const plist = JSON.parse(
    run('plutil', ['-convert', 'json', '-o', '-', `${APP}/Contents/Info.plist`])
  )
  check(
    'bundle version',
    plist.CFBundleShortVersionString === version,
    plist.CFBundleShortVersionString
  )
  check(
    'publisher',
    /orca fork/.test(plist.NSHumanReadableCopyright),
    plist.NSHumanReadableCopyright
  )
  console.log(
    `INFO ${plist.CFBundleIdentifier}, macOS ${plist.LSMinimumSystemVersion}+, ${say(`lipo -archs ${MAIN}`)}, runner macOS ${say('sw_vers -productVersion')}`
  )
  const resources = `${APP}/Contents/Resources`
  check(
    'connector setting is packaged',
    say(
      `grep -rlF 'Your own connector server' ${resources}/app.asar.unpacked/out/renderer`
    ).includes('settings-bots-section')
  )
  check('no server template is packaged', !existsSync(`${resources}/orcad-template`))
}

/** The packaged orca-runtime must be the one built from this commit, and not stock Orca's. */
async function checkRuntime() {
  accessSync(RUNTIME, constants.X_OK)
  const said = execFileSync(RUNTIME, ['--orca-internal-child', 'cli', '--version'], {
    env,
    encoding: 'utf8',
    timeout: 30_000
  }).trim()
  check('packaged orca-runtime runs', said === version, said)
  const built = readFileSync(join(dirname(dmg), 'orca-runtime.sums'), 'utf8')
  const cdhash = say(`codesign -dvvv ${RUNTIME}`).match(/^CDHash=(\w+)/m)?.[1]
  const own = sum(RUNTIME)
  check(
    'packaged orca-runtime is the one built here',
    built.includes(`${own}  orca-runtime\n`),
    `${own}, signed content ${built.includes(`CDHash=${cdhash}`) ? 'equal' : 'different'}`
  )
  const library = `${RUNTIME}.libsqlite3.dylib`
  check(
    'its SQLite library is beside it',
    existsSync(library) && built.includes(`${sum(library)}  orca-runtime.libsqlite3.dylib\n`)
  )
  const answer = await fetch(
    `https://github.com/stablyai/orca/releases/download/v${version}/orca-runtime-darwin-${process.arch}.sha256`
  )
  const stock = (await answer.text()).match(/^[0-9a-f]{64}/)?.[0]
  check(
    "packaged orca-runtime is not stock Orca's",
    answer.ok && stock && stock !== own,
    `stock ${stock}`
  )
}

const STOCK_FILE = /orca-(daemon-)?runtime|daemon-jit/
const urlsOf = (name) => [
  ...new Set(readFileSync(netLog(name), 'utf8').match(/https?:\/\/[^"\\\s?]+/g) ?? [])
]
/** Every request of the app is in Chromium's own log, and a downloaded file would be in the profile. */
function checkNoStockFiles(name) {
  const urls = urlsOf(name).filter((url) => !url.startsWith('http://127.0.0.1'))
  writeFileSync(join(out, `${name}-urls.txt`), urls.join('\n'))
  check(
    `${name}: requests were recorded`,
    urls.some((url) => url.includes('/bun-aot-policy/staged-helpers/')),
    `${urls.length} addresses`
  )
  const asked = urls.filter((url) => STOCK_FILE.test(url))
  check(`${name}: no orca-runtime or daemon-jit is requested`, asked.length === 0, asked.join(' '))
  const files = PROFILE.filter(existsSync).flatMap((root) =>
    readdirSync(root, { recursive: true }).filter((path) =>
      /(^|\/)orca-(daemon-)?runtime|bun-jit/.test(path)
    )
  )
  check(`${name}: neither is in the profile`, files.length === 0, files.join(' '))
}

async function checkRunningApp() {
  const first = await start('app')
  const started = Date.now()
  const status = await until('CLI status', () => {
    const text = execFileSync(CLI, ['status', '--json'], { env, encoding: 'utf8', timeout: 30_000 })
    return text.includes('"ok"') && text
  })
  writeFileSync(join(out, 'status.json'), status)
  const cliVersion = execFileSync(CLI, ['--version'], {
    env,
    encoding: 'utf8',
    timeout: 30_000
  }).trim()
  check(
    `CLI status answers with ${version}`,
    status.includes(version),
    status.replace(/\s+/g, ' ').slice(0, 600)
  )
  check('CLI --version', cliVersion.includes(version), cliVersion)

  await new Promise((resolve) => fake.listen(8787, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:8787'
  const wrong = await rpc('bots.connectorServer.check', { url, token: 'wrong' })
  check('fake server refuses a wrong token', wrong.result === 'token-refused', wrong.result)
  const right = await rpc('bots.connectorServer.check', { url, token: TOKEN })
  check(
    'setting reaches the fake server',
    right.result === 'ok' && requests.some(({ known }) => known),
    right.result
  )
  const saved = await rpc('bots.connectorServer.save', { enabled: true, url, token: TOKEN })
  check(
    'setting is saved and asks for a restart',
    saved.enabled && saved.hasToken && saved.restartNeeded
  )
  const { bot } = await rpc('bots.create', { name: 'Fake', agent: 'claude', permissionMode: 'ask' })
  // The app may wait 60 seconds before it downloads anything.
  await sleep(Math.max(0, 100_000 - (Date.now() - started)))
  check('app stays up for 100 seconds', alive(first))
  check(
    'the CLI is switched to the packaged orca-runtime',
    DATA.some((path) => existsSync(join(path, 'runtime/bun-aot', version, '.cli-enabled')))
  )
  console.log(
    `INFO running orca-runtime: ${say(`ps -axo command | grep -F ${RUNTIME} | grep -v grep | cut -c1-200`).replaceAll('\n', ' | ')}`
  )
  await stop()
  checkNoStockFiles('app')

  requests.length = 0
  const second = await start('app-restarted')
  // Orca connects once a bot has Slack.
  await rpc('bots.slack.setUpApp', { botId: bot.id, teamId: 'T0FAKE' }).then((answer) =>
    console.log(`INFO Slack for the bot: ${JSON.stringify(answer)}`)
  )
  const running = await until(
    'hello',
    async () => {
      const state = await rpc('bots.connectorServer.get')
      return state.running?.connected && state
    },
    90
  ).catch((error) => ({ error: error.message }))
  check(
    'after a restart the app connects to the fake server',
    running.running?.connected === true,
    `${JSON.stringify(running)} ${[...new Set(requests.map(({ method, path }) => `${method} ${path}`))].join(', ')}`
  )
  check('only the saved token is sent', requests.length > 0 && requests.every(({ known }) => known))
  await showSetting().catch((error) => console.log(`INFO settings page: ${error.message}`))
  check('app is still up', alive(second))
  await stop()
  checkNoStockFiles('app-restarted')
}

/** Settings > Bots in the hidden window; a screenshot when the page can be reached. */
async function showSetting() {
  const click = (find) =>
    evaluate(`(() => { const e = ${find}; if (!e) return false
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) e.dispatchEvent(new (type.startsWith('p') ? PointerEvent : MouseEvent)(type, { bubbles: true, button: 0 }))
    return true })()`)
  const labelled = (label) =>
    `[...document.querySelectorAll('button,a,[role]')].find((e) => e.getClientRects().length && (e.innerText || e.ariaLabel || '').trim().startsWith('${label}'))`
  await click(`document.querySelector('[aria-label=Settings]')`)
  await sleep(1000)
  await click(
    `[...document.querySelectorAll('[role=menuitem]')].find((e) => e.innerText.trim().startsWith('Settings'))`
  )
  await sleep(1500)
  await click(labelled('Bots'))
  await sleep(2000)
  const seen =
    await evaluate(`(() => { const e = [...document.querySelectorAll('section')].filter((s) => s.innerText.includes('Your own connector server')).pop()
    e?.scrollIntoView({ block: 'center' }); return e?.innerText.replace(/\\n+/g, ' / ') ?? null })()`)
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(out, 'settings.png'), Buffer.from(data, 'base64'))
  console.log(`INFO settings page: ${seen ?? 'not reached'}`)
}

/** Asks for an update the way Settings does, and says where the updater ends up. */
async function askForUpdate(name, download) {
  reset()
  await start(name)
  const running = await evaluate('window.api.updater.getVersion()')
  await sleep(5000)
  const seen = new Set()
  await evaluate('void window.api.updater.check()')
  for (let i = 0; i < 40; i++) {
    const status = await evaluate('window.api.updater.getStatus()')
    seen.add([status.state, status.version, status.message].filter(Boolean).join(' '))
    if (['available', 'downloading', 'downloaded', 'error'].includes(status.state)) {
      break
    }
    await sleep(500)
  }
  if (download) {
    await evaluate('window.api.updater.download().then(() => 0, () => 0)')
    await sleep(15_000)
    const status = await evaluate('window.api.updater.getStatus()')
    seen.add(`after download(): ${status.state}`)
    // A chosen build, then what a paired computer or phone asks for.
    await evaluate(`void window.api.updater.check({ channel: 'stable', targetTag: 'v${version}' })`)
    await sleep(5000)
    seen.add(`chosen build: ${(await evaluate('window.api.updater.getStatus()')).state}`)
    for (const [method, params] of [
      ['updater.check', {}],
      ['updater.download'],
      ['updater.install', {}]
    ]) {
      const answer = await rpc(method, params).then(
        (result) => result?.status?.state ?? JSON.stringify(result),
        ({ message }) => `refused ${message}`
      )
      await sleep(3000)
      seen.add(
        `${String(method)}: ${String(answer)}, then ${(await evaluate('window.api.updater.getStatus()')).state}`
      )
    }
  }
  // Regular Orca waits up to a minute before it downloads orca-runtime.
  await sleep(download ? 0 : 75_000)
  await stop()
  return { running, seen: [...seen] }
}
const offered = ({ seen }) =>
  seen.some((state) => /available \d|(^|: |then )(available|downloading|downloaded)/.test(state))

async function checkUpdates() {
  const same = await askForUpdate('updater', true)
  check('no update is offered', !offered(same), JSON.stringify(same))
  // The newest Orca can equal this build, so ask again as an older version.
  const asar = `${APP}/Contents/Resources/app.asar`
  const bytes = readFileSync(asar)
  const from = Buffer.from(`"version": "${version}"`)
  let patched = 0
  for (let at = bytes.indexOf(from); at !== -1; at = bytes.indexOf(from, at + 1)) {
    bytes.write(`"version": "${OLD_VERSION}"`, at)
    patched++
  }
  writeFileSync(asar, bytes)
  run('plutil', [
    '-replace',
    'CFBundleShortVersionString',
    '-string',
    OLD_VERSION,
    `${APP}/Contents/Info.plist`
  ])
  run('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements', APP])
  const older = await askForUpdate('updater-as-old', true)
  check(
    'no update is offered to a copy that says it is older',
    older.running === OLD_VERSION && !offered(older),
    `${patched} patched, ${JSON.stringify(older)}`
  )
  // Control: the same questions must find an update in regular Orca, else the checks above prove nothing.
  const image = '/tmp/regular.dmg'
  run('curl', ['-fsSL', '--retry', '3', '-o', image, `${CONTROL}${process.arch}.dmg`])
  install(image)
  const control = await askForUpdate('control-regular-orca', false)
  const fetched = urlsOf('control-regular-orca').filter((url) => STOCK_FILE.test(url))
  console.log(`INFO regular Orca asked for: ${fetched.join(' ') || 'no orca-runtime'}`)
  check(
    'control: regular Orca 1.4.323 is offered an update',
    offered(control),
    JSON.stringify(control)
  )
}

setTimeout(() => {
  console.log('FAIL the checks took over 15 minutes')
  app?.kill('SIGKILL')
  process.exit(1)
}, 15 * 60_000).unref()
try {
  install(dmg)
  if (only === 'app') {
    checkBundle()
    await checkRuntime().catch((error) => check('orca-runtime', false, error.stack))
    check('profile is empty before the first start', !PROFILE.some(existsSync))
    reset()
  }
  await (only === 'app' ? checkRunningApp() : checkUpdates()).catch((error) =>
    check(only, false, error.stack)
  )
  await stop()
} finally {
  app?.kill('SIGKILL')
}
console.log(failures ? `${failures} failed` : 'All checks passed')
process.exit(failures ? 1 : 0)
