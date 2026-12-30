import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync as exec } from 'node:child_process'
import crypto from 'node:crypto'

const root = fs.realpathSync(process.cwd())
const temp = fs.realpathSync(process.env.RUNNER_TEMP)
const out = path.join(temp, 'results')
const checkDir = path.join(temp, 'check')
const sessionRoot = fs.realpathSync(process.env.ORCA_CHECK_SESSION_ROOT)
const part = process.env.ORCA_CHECK_PART || 'a'
const { _electron } = createRequire(path.join(root, 'package.json'))('playwright-core')

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'bbbbbbbb-0000-4000-8000-000000000002'
const host = path.join(root, 'native', 'orca-terminal-host', '.build', 'win32-x64', 'orca-terminal-host.exe')
const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const hash = crypto.createHash('sha256').update(fs.readFileSync(host)).digest('hex')

let name, run, page, app, build

function sanitize(text) {
  let s = text
  for (const [val, tag] of [
    [run, '<fixture>'],
    [root, '<repo>'],
    [temp, '<temp>'],
    [process.env.USERPROFILE, '<home>']
  ]) {
    if (!val) continue
    s = s.replaceAll(val, tag)
    s = s.replaceAll(val.replaceAll('\\', '\\\\'), tag)
    s = s.replaceAll(val.replaceAll('\\', '/'), tag)
  }
  return s
}

const log = (...args) => console.log(name, sanitize(JSON.stringify(args)))
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
const starts = () => {
  const f = path.join(run, 'starts.jsonl')
  if (!fs.existsSync(f)) return []
  const raw = fs.readFileSync(f, 'utf8').trim()
  return raw ? raw.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []
}
const rpc = (method, params) =>
  page.evaluate(([m, p]) => window.api.runtime.call({ method: m, params: p }), [method, params])
const wt = () =>
  page.evaluate(
    () =>
      window.__store.getState().activeWorktreeId ??
      Object.values(window.__store.getState().worktreesByRepo).flat()[0]?.id
  )
const wait = async (f, ms = 25000) => {
  const t = Date.now()
  for (;;) {
    const v = await f()
    if (v) return v
    if (Date.now() - t > ms) throw Error('timeout ' + name)
    await page.waitForTimeout(200)
  }
}
const seen = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-terminal-account-refusal],[data-terminal-error-toast]')].map((e) => ({
      kind: e.dataset.terminalAccountRefusal ?? 'CARD',
      surface: e.dataset.surface,
      text: e.innerText,
      buttons: [...e.querySelectorAll('button')].map((x) => x.innerText),
      leaf: e.closest('[data-leaf-id]')?.dataset.leafId,
      w: e.clientWidth,
      h: e.clientHeight,
      shown: e.checkVisibility()
    }))
  )
const shot = async (n) => {
  fs.mkdirSync(out, { recursive: true })
  await page.screenshot({ path: path.join(out, `${n}.png`), timeout: 15000 })
  return n
}

const steps = {
  async open() {
    await page.waitForFunction(() => window.__store?.getState().workspaceSessionReady)
    const proj = path.join(run, 'project')
    await page.evaluate(async (p) => {
      const r = await window.api.repos.add({ path: p })
      const s = window.__store.getState()
      await s.fetchRepos({ runtimeEnvironmentId: null, throwOnError: true })
      await s.updateRepo(r.repo.id, { externalWorktreeVisibility: 'show' })
      await s.fetchWorktrees(r.repo.id)
      s.setActiveWorktree(window.__store.getState().worktreesByRepo[r.repo.id][0].id)
    }, proj)
    return wt()
  },
  async agent(agentName) {
    const n = starts().length
    const r = await rpc('agent.launch', {
      agent: agentName,
      surface: 'terminal',
      target: { kind: 'existing', worktree: 'path:' + path.join(run, 'project') },
      presentation: 'focused'
    })
    log('launch rpc', r.ok, r.error, r.result?.outcome?.paneKey)
    if (!r.ok) throw Error('launch failed')
    await wait(() => starts().length > n, 22000)
    await delay(2800)
    const id = await page.evaluate(() => window.__store.getState().activeTabId)
    return {
      tab: id,
      start: starts().at(-1),
      session: await page.evaluate(
        (t) =>
          [...window.__store.getState().agentStatusByPaneKey]
            .filter(([k]) => k.startsWith(t))
            .map(([, v]) => [v.state, v.providerSession]),
        id
      )
    }
  },
  tab: (id) =>
    page.evaluate((id) => {
      window.__store.getState().setActiveTab(id)
    }, id),
  select: (p, id) => rpc('accounts.selectData', { provider: p, accountId: id }),
  remove: (p, id) => rpc('accounts.removeData', { provider: p, accountId: id }),
  sleep: async () => {
    const w = await wt()
    const r = await rpc('worktree.sleep', { worktree: 'id:' + w })
    await page.waitForTimeout(1800)
    return r
  },
  wake: async () => {
    const w = await wt()
    await page.evaluate((w) => {
      const s = window.__store.getState()
      s.setActiveWorktree(null)
      s.setActiveWorktree(w)
    }, w)
    await page.waitForTimeout(3200)
    return seen()
  },
  seen,
  starts,
  shot,
  theme: async (t) => {
    await page.evaluate((t) => window.__store.getState().updateSettings({ theme: t }), t)
    await page.waitForTimeout(800)
  },
  reload: async () => {
    await page.reload()
    await page.waitForFunction(() => window.__store?.getState().workspaceSessionReady, null, {
      timeout: 35000
    })
    await page.waitForTimeout(4500)
    return seen()
  },
  tabs: () =>
    page.evaluate(() => {
      const s = window.__store.getState()
      return (s.tabsByWorktree[s.activeWorktreeId] ?? []).map((t) => ({
        id: t.id,
        title: t.title,
        agent: t.launchAgent,
        ptys: s.ptyIdsByTabId[t.id],
        leaves: Object.keys(s.terminalLayoutsByTabId[t.id]?.ptyIdsByLeafId ?? {}),
        starts: Object.entries(s.terminalPaneStartsByPaneKey ?? {})
          .filter(([k]) => k.startsWith(t.id))
          .map(([, v]) => [v.status, v.reason])
      }))
    }),
  records: () =>
    page.evaluate(() =>
      Object.entries(window.__store.getState().sleepingAgentSessionsByPaneKey ?? {}).map(([k, r]) => ({
        k,
        agent: r.agent,
        origin: r.origin,
        account: r.launchConfig?.agentEnv?.ORCA_DATA_ACCOUNT_ID,
        session: r.providerSession?.id
      }))
    ),
  type: async (text) => {
    await page.evaluate(() => {
      if (document.activeElement?.classList?.contains('xterm-helper-textarea')) return
      const s = window.__store.getState()
      window.__paneManagers.get(s.activeTabId)?.getActivePane()?.terminal?.focus()
    })
    await page.waitForTimeout(150)
    await page.keyboard.type(text)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(1800)
    return page.evaluate(() => {
      const s = window.__store.getState()
      return window.__paneManagers.get(s.activeTabId)?.getPanes().map((p) => {
        const b = p.terminal.buffer.active
        const lines = []
        for (let i = Math.max(0, b.length - 48); i < b.length; i++) {
          const t = b.getLine(i)?.translateToString(true)
          if (t) lines.push(t)
        }
        return lines.slice(-24)
      })
    })
  }
}

const services = new Map()

function pwshJson(script) {
  const raw = exec('pwsh.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 25000 }).trim()
  if (!raw) return []
  const parsed = JSON.parse(raw)
  return Array.isArray(parsed) ? parsed : [parsed]
}

function snapshot() {
  return pwshJson(`
$names = @('orca-terminal-host.exe','electron.exe','opencode.exe','opencode2.exe','devin.exe','muse.exe','pwsh.exe','powershell.exe','cmd.exe','conhost.exe','OpenConsole.exe','conpty-agent.exe','winpty-agent.exe')
$rows = Get-CimInstance Win32_Process | Where-Object { $names -contains $_.Name } | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parent = [int]$_.ParentProcessId
    name = $_.Name
    exe = $_.ExecutablePath
    cmd = $_.CommandLine
    born = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }
  }
}
if ($rows) { $rows | ConvertTo-Json -Compress -Depth 3 } else { '[]' }
`)
}

function findHostPidFiles(dir) {
  const found = []
  const walk = (cur, depth) => {
    if (depth > 4 || !fs.existsSync(cur)) return
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) walk(full, depth + 1)
      else if (ent.name === 'pty-host-v2.pid') {
        try {
          found.push(fs.readFileSync(full, 'utf8').trim())
        } catch {}
      }
    }
  }
  walk(dir, 0)
  return found
}

function killProcessChecked(pid, born) {
  exec(
    'pwsh.exe',
    [
      '-NoProfile',
      '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p -and $p.CreationDate.ToUniversalTime().ToString('o') -eq '${born}') { Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue }`
    ],
    { encoding: 'utf8', timeout: 15000 }
  )
}

function proof() {
  const procs = snapshot()
  const hostLower = host.toLowerCase()
  const hostRows = procs.filter((p) => (p.exe || '').toLowerCase() === hostLower)
  const hostPids = []
  for (const p of hostRows) {
    services.set(p.pid, { born: p.born, name: p.name })
    hostPids.push([p.pid, p.parent, p.born])
  }
  const electronPids = new Set()
  for (const p of procs) {
    if ((p.name || '').toLowerCase() === 'electron.exe') {
      electronPids.add(p.pid)
      if (p.pid !== app?.process().pid && (p.cmd || '').includes('daemon-entry')) {
        services.set(p.pid, { born: p.born, name: 'daemon' })
      }
    }
  }
  const hostPidSet = new Set(hostRows.map((p) => p.pid))
  const hostChildren = procs
    .filter((p) => hostPidSet.has(p.parent))
    .map((p) => [p.pid, p.parent, p.name])
  const ptyChildNames = new Set([
    'pwsh.exe',
    'powershell.exe',
    'openconsole.exe',
    'conpty-agent.exe',
    'winpty-agent.exe'
  ])
  const electronPtyChildren = procs
    .filter((p) => electronPids.has(p.parent) && ptyChildNames.has((p.name || '').toLowerCase()))
    .map((p) => [p.pid, p.parent, p.name])
  const pidFiles = findHostPidFiles(path.join(run, 'profile'))
  log('live mapping', hash, hostPids, { hostChildren, electronPtyChildren, pidFiles })
  if (!hostPids.length) throw Error('missing terminal host')
  if (electronPtyChildren.length) {
    throw Error('node-pty child under electron: ' + JSON.stringify(electronPtyChildren))
  }
}

async function dismiss() {
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => {
      for (const b of document.querySelectorAll('button')) {
        if (
          b.checkVisibility() &&
          /^(Keep Minimal|Stay in terminal|Got it|Dismiss|Skip|Not now|Later|No thanks)$/i.test(
            b.textContent.trim()
          )
        ) {
          b.click()
        }
      }
    })
    await delay(320)
  }
}

function renameDirWithRetry(src, dst) {
  for (let i = 0; i < 15; i++) {
    try {
      fs.renameSync(src, dst)
      return
    } catch (e) {
      if (i === 14) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)
    }
  }
}

function buildWindowsEnv(runDir, extra = {}) {
  const home = path.join(runDir, 'home')
  const appData = path.join(home, 'AppData', 'Roaming')
  const localAppData = path.join(home, 'AppData', 'Local')
  const tmpDir = path.join(runDir, 'tmp')
  const keepKeys = [
    'SystemRoot',
    'SystemDrive',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'OS',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
    'ProgramData',
    'PUBLIC',
    'ALLUSERSPROFILE',
    'PSModulePath',
    'USERNAME',
    'USERDOMAIN',
    'COMPUTERNAME'
  ]
  const env = {}
  for (const k of keepKeys) {
    const match = Object.keys(process.env).find((ek) => ek.toLowerCase() === k.toLowerCase())
    if (match && process.env[match] !== undefined) env[match] = process.env[match]
  }
  const origPathKey = Object.keys(process.env).find((ek) => ek.toLowerCase() === 'path')
  const origPath = origPathKey ? process.env[origPathKey] : ''
  env.Path = path.join(runDir, 'bin') + ';' + origPath
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    RIG_RUN: runDir,
    ORCA_E2E_USER_DATA_DIR: path.join(runDir, 'profile'),
    ORCA_E2E_HOME_DIR: home,
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_E2E_HEADLESS: '1',
    ORCA_TELEMETRY_DISABLED: '1',
    NODE_ENV: 'development',
    DO_NOT_TRACK: '1',
    GIT_CONFIG_GLOBAL: path.join(runDir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra
  }
}

function seed(runDir) {
  for (const sub of [
    'bin',
    'home',
    path.join('home', 'AppData', 'Roaming'),
    path.join('home', 'AppData', 'Local'),
    path.join('home', '.local', 'share'),
    path.join('home', '.local', 'state'),
    path.join('home', '.config'),
    path.join('home', '.cache'),
    path.join('home', '.claude'),
    path.join('home', '.codex'),
    'profile',
    'tmp',
    'project'
  ]) {
    fs.mkdirSync(path.join(runDir, sub), { recursive: true })
  }
  const gitconfig = path.join(runDir, 'gitconfig')
  fs.writeFileSync(gitconfig, '')

  for (const a of ['opencode', 'opencode2', 'devin', 'muse']) {
    fs.copyFileSync(path.join(checkDir, 'standin.exe'), path.join(runDir, 'bin', `${a}.exe`))
  }
  for (const a of ['agy', 'claude', 'codex']) {
    fs.copyFileSync(path.join(checkDir, 'blocked.exe'), path.join(runDir, 'bin', `${a}.exe`))
  }

  const proj = path.join(runDir, 'project')
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' }
  exec('git', ['init', '-qb', 'main'], { cwd: proj, env: gitEnv })
  exec('git', ['config', 'user.name', 'Test'], { cwd: proj, env: gitEnv })
  exec('git', ['config', 'user.email', 't@example.invalid'], { cwd: proj, env: gitEnv })
  fs.writeFileSync(path.join(proj, 'README.md'), '# field-notes\n')
  exec('git', ['add', '.'], { cwd: proj, env: gitEnv })
  exec('git', ['commit', '-qm', 'init'], { cwd: proj, env: gitEnv })

  for (const p of ['opencode', 'devin', 'muse']) {
    for (const id of [A, B]) {
      fs.mkdirSync(path.join(runDir, 'profile', 'managed-data-accounts', p, id, 'data'), {
        recursive: true
      })
    }
    fs.writeFileSync(
      path.join(runDir, 'profile', 'managed-data-accounts', p, 'accounts.json'),
      JSON.stringify({
        accounts: [
          { id: A, label: 'A', integrations: [], createdAt: 1 },
          { id: B, label: 'B', integrations: [], createdAt: 1 }
        ],
        activeAccountId: A
      })
    )
  }

  fs.writeFileSync(
    path.join(runDir, 'profile', 'orca-data.json'),
    JSON.stringify({
      settings: {
        theme: 'dark',
        disabledTuiAgents: [],
        agentStatusHooksEnabled: true,
        telemetry: {
          optedIn: false,
          installId: '00000000-0000-4000-8000-000000000000',
          existedBeforeTelemetryRelease: false
        }
      },
      onboarding: { flowVersion: 4, closedAt: 1, outcome: 'completed', lastCompletedStep: 5 },
      ui: { contextualToursAutoEligible: false }
    })
  )
}

async function start(version = 'head') {
  if (build !== version) {
    if (build) renameDirWithRetry(path.join(root, 'out'), path.join(temp, build))
    renameDirWithRetry(path.join(temp, version), path.join(root, 'out'))
    build = version
  }
  const env = buildWindowsEnv(run)
  app = await _electron.launch({
    executablePath: electronExe,
    args: [root, '--password-store=basic', '--disable-background-networking'],
    env,
    timeout: 45000
  })
  log('launch', version, app.process().pid)
  page = await app.firstWindow({ timeout: 30000 })
  page.setDefaultTimeout(8000)
  await page.setViewportSize({ width: 1366, height: 807 })
  await page.waitForFunction(() => window.__store?.getState().workspaceSessionReady, null, {
    timeout: 35000
  })
  await delay(2200)
  await page.keyboard.press('Escape')
  await dismiss()
}

async function stop(cold = true) {
  if (app) {
    try {
      proof()
    } catch (e) {
      log('proof error', e.message)
    }
    const child = app.process()
    await Promise.race([app.close().catch(() => {}), delay(15000)])
    if (child.exitCode == null && child.signalCode == null) {
      try {
        process.kill(child.pid)
      } catch {}
    }
    log('quit', child.exitCode, child.signalCode)
    app = null
    page = null
    await delay(1000)
  }
  const snap = snapshot()
  for (const [pid, info] of services) {
    if (!snap.some((p) => p.pid === pid && p.born === info.born)) continue
    log('survived', pid, info.name)
    if (cold) killProcessChecked(pid, info.born)
  }
  if (cold) {
    const binPrefix = path.join(run, 'bin').toLowerCase() + '\\'
    for (const p of snap) {
      if ((p.exe || '').toLowerCase().startsWith(binPrefix)) {
        killProcessChecked(p.pid, p.born)
      }
    }
    await delay(1500)
    const after = snapshot()
    log(
      'still alive',
      after.filter((p) => services.get(p.pid)?.born === p.born).map((p) => p.pid)
    )
    services.clear()
  }
}

const providers = ['opencode', 'devin', 'muse']
const programs = ['opencode', 'opencode2', 'devin', 'muse']

async function inspect(label) {
  log(
    label,
    await steps.tabs(),
    await seen(),
    await steps.records(),
    starts(),
    await page.locator('[data-terminal-sleeping-pane]:visible').count()
  )
}

async function clickTab(tab) {
  const t = page.locator('[data-tab-id="' + tab + '"]:visible').first()
  log('click', tab, await t.count())
  if (await t.count()) await t.click()
  else await steps.tab(tab)
  await delay(1800)
}

async function activate(id) {
  await steps.tab(id)
  await delay(1400)
  const target = page.locator('[data-terminal-sleeping-pane]:visible').first()
  if (await target.count()) {
    await target.click()
    log('clicked sleep overlay')
    await delay(3200)
  }
}

const handle = (a) => fs.readFileSync(path.join(run, `${a}.handle`), 'utf8').trim()

async function trial(label, fn, version = 'head') {
  name = label
  run = path.join(sessionRoot, label)
  fs.mkdirSync(run, { recursive: true })
  run = fs.realpathSync(run)
  seed(run)
  try {
    await start(version)
    await steps.open()
    await delay(2200)
    await dismiss()
    await fn()
  } catch (e) {
    log('error', e.stack?.slice(0, 1200))
    const callsPath = path.join(run, 'calls')
    if (fs.existsSync(callsPath)) log('calls', fs.readFileSync(callsPath, 'utf8').slice(-400))
    if (page) {
      log(
        'buffers',
        await page
          .evaluate(() =>
            [...window.__paneManagers.values()].map((m) =>
              m.getPanes().map((p) => {
                const b = p.terminal.buffer.active
                return Array.from({ length: Math.min(b.length, 24) }, (_, i) =>
                  b.getLine(i)?.translateToString(true)
                ).filter(Boolean)
              })
            )
          )
          .catch(() => [])
      )
      await inspect('error').catch(() => {})
      log(
        'screen',
        await page
          .locator('body')
          .innerText({ timeout: 1500 })
          .then((t) => t.slice(-550))
          .catch(() => '')
      )
    }
  } finally {
    await stop(true)
    const hooksPath = path.join(run, 'hooks.log')
    if (fs.existsSync(hooksPath)) log('hooks', fs.readFileSync(hooksPath, 'utf8'))
    const blockedPath = path.join(run, 'blocked.log')
    if (fs.existsSync(blockedPath)) log('blocked', fs.readFileSync(blockedPath, 'utf8'))
  }
}

const launch = async (a) => {
  const t = await steps.agent(a)
  log('start', t)
  return t.tab
}

async function workspace(kind) {
  const tab = await launch('opencode')
  if (kind === 'split') {
    log('split', await rpc('terminal.split', { terminal: handle('opencode'), direction: 'vertical' }))
    await delay(3000)
    await inspect('before split sleep')
  }
  log('select B', await steps.select('opencode', B))
  const other = (await steps.tabs()).find((t) => t.id !== tab).id
  await activate(other)
  log('sleep', await steps.sleep())
  await inspect('asleep')
  const file = path.join(run, 'profile', 'managed-data-accounts', 'opencode', 'accounts.json')
  const saved = fs.readFileSync(file)
  if (kind === 'unreadable' || kind === 'replacement' || kind === 'external') {
    fs.writeFileSync(file, '{')
  } else {
    log('remove', await steps.remove('opencode', A))
  }
  await steps.wake()
  await inspect('before click')
  await clickTab(tab)
  await activate(tab)
  await delay(2500)
  await dismiss()
  await inspect('wake')
  if ((await seen()).some((x) => x.shown)) {
    await shot(kind)
    if (kind === 'removed' || kind === 'unreadable') {
      await steps.theme('light')
      await delay(1200)
      await shot(kind + '-light')
      log('light', await seen())
      await steps.theme('dark')
    }
  }
  if (kind === 'unreadable' || kind === 'replacement' || kind === 'external') {
    const focus = () =>
      page.evaluate(() => {
        const e = document.activeElement
        return [
          e.tagName,
          e.className,
          e.getAttribute('role'),
          e === document.querySelector('[data-terminal-account-refusal] button'),
          document.hasFocus()
        ]
      })
    const btn = page.locator('[data-terminal-account-refusal] button:visible').first()
    await btn.focus()
    log('keyboard before', await focus())
    await page.keyboard.press('Enter')
    await delay(6500)
    log('keyboard failed', await focus(), await seen(), starts())
    fs.writeFileSync(file, saved)
    if (kind === 'external') {
      const reply = await rpc('session.tabs.activate', {
        worktree: 'id:' + (await wt()),
        tabId: tab,
        leafId: starts()[0].pane.split(':')[1],
        notifyClients: false,
        navigation: 'caller',
        intent: 'user'
      })
      log('external', reply.ok, reply.error)
      await delay(5000)
      await inspect('external settled')
      const screen = page.locator('[data-leaf-id]:visible .xterm-screen').first()
      if (await screen.count()) await screen.click()
      await delay(500)
      log('external ping', await steps.type('hello'))
      return
    }
    if (kind === 'replacement') {
      log('remove after failure', await steps.remove('opencode', A))
    }
    if (!(await btn.evaluate((e) => e === document.activeElement))) await btn.focus()
    await page.keyboard.press('Space')
    await delay(5000)
    log('keyboard result', await focus())
    await inspect('repaired')
  } else if (kind === 'split') {
    const leaf = page
      .locator('[data-leaf-id]:visible')
      .filter({ hasNot: page.locator('[data-terminal-account-refusal]') })
      .last()
    if (await leaf.count()) await leaf.click()
    await delay(3200)
    log('shell', await steps.type('echo ready'))
    await inspect('after shell')
    await shot('split-after')
  } else {
    await stop(true)
    await start('head')
    await activate(tab)
    await inspect('restart')
  }
}

async function cli(from, args) {
  const env = buildWindowsEnv(run, { ORCA_USER_DATA_PATH: path.join(run, 'profile') })
  return new Promise((resolve) =>
    execFile(
      process.execPath,
      [
        path.join(root, 'out', 'cli', 'index.js'),
        'orchestration',
        ...args,
        ...(from ? ['--from', from] : []),
        '--json'
      ],
      { cwd: path.join(run, 'project'), env, timeout: 105000 },
      (err, stdout, stderr) => {
        const text = (stdout || stderr || '').slice(0, 1600)
        log('cli', args[0], text, err?.code, err?.signal)
        try {
          resolve(JSON.parse(stdout))
        } catch {
          resolve({})
        }
      }
    )
  )
}

async function multiple(source) {
  const tabs = []
  if (source === 'system') {
    for (const p of providers) log('system', await steps.select(p, null))
  }
  for (const a of programs) tabs.push(await launch(a))
  for (const p of providers) log('select B', await steps.select(p, B))
  await inspect('before')
  const rounds =
    source === 'upgrade'
      ? [
          [true, 'head'],
          [true, 'base']
        ]
      : [
          [false, 'head'],
          [true, 'head']
        ]
  for (const [cold, v] of rounds) {
    await stop(cold)
    await start(v)
    for (const t of tabs) {
      await activate(t)
      log('probe', t, await steps.type('ping'))
    }
    await inspect('reopen')
    proof()
  }
}

if (part === 'a') {
  for (const k of ['removed', 'unreadable', 'replacement', 'external', 'split']) {
    await trial(k, () => workspace(k))
  }

  await trial('single', async () => {
    const tab = await launch('opencode')
    log('select', await steps.select('opencode', B))
    await clickTab((await steps.tabs()).find((t) => t.id !== tab).id)
    const paneKey = starts().at(-1).pane
    await page.evaluate(
      async ({ tab, paneKey }) => {
        const s = window.__store.getState()
        const [leafId, ptyId] = Object.entries(s.terminalLayoutsByTabId[tab].ptyIdsByLeafId)[0]
        await s.shutdownCompletedAgentPaneForHibernation(s.activeWorktreeId, {
          tabId: tab,
          paneKey,
          leafId,
          ptyId
        })
      },
      { tab, paneKey }
    )
    await delay(1800)
    await inspect('hibernated')
    await clickTab(tab)
    await activate(tab)
    await inspect('woken')
  })

  await trial('mail', async () => {
    await launch('devin')
    const tab = await launch('opencode')
    await clickTab((await steps.tabs()).find((t) => t.id !== tab).id)
    const paneKey = starts().at(-1).pane
    const recipient = handle('opencode')
    await steps.select('opencode', B)
    await page.evaluate(
      async ({ tab, paneKey }) => {
        const s = window.__store.getState()
        const [leafId, ptyId] = Object.entries(s.terminalLayoutsByTabId[tab].ptyIdsByLeafId)[0]
        await s.shutdownCompletedAgentPaneForHibernation(s.activeWorktreeId, {
          tabId: tab,
          paneKey,
          leafId,
          ptyId
        })
      },
      { tab, paneKey }
    )
    await delay(1500)
    await inspect('sleep')
    await cli(handle('devin'), [
      'send',
      '--to',
      recipient,
      '--type',
      'handoff',
      '--subject',
      'Note',
      '--body',
      'Blue'
    ])
    await delay(6000)
    await inspect('delivery')
  })
} else if (part === 'm') {
  await trial('follow-muse', async () => {
    await launch('devin')
    const from = handle('devin')
    const res = await cli(from, [
      'worker-start',
      '--agent',
      'muse',
      '--worktree',
      'current',
      '--spec',
      'Read the blue note',
      '--timeout-ms',
      '45000'
    ])
    const data = JSON.stringify(res)
    const dispatch = data.match(/ctx_[a-z0-9]+/)?.[0]
    const task = data.match(/task_[a-z0-9]+/)?.[0]
    if (!dispatch || !task) throw Error('no fixture dispatch')
    for (let i = 0; i < 15; i++) {
      const show = await cli(null, ['worker-show', '--dispatch', dispatch])
      const st = show.result?.state ?? show.result?.dispatch?.state
      if (st === 'ready' || st === 'active' || st === 'running') break
      await delay(2000)
    }
    await inspect('started')
    const to = res.result?.terminal ?? handle('muse')
    const workerTab = starts().find((x) => x.agent === 'muse')?.pane.split(':')[0]
    await cli(to, [
      'send',
      '--type',
      'worker_done',
      '--subject',
      'Blue',
      '--body',
      'Read the note. It was blue. Complete.',
      '--task-id',
      task,
      '--dispatch-id',
      dispatch,
      '--outcome',
      'succeeded'
    ])
    await delay(6500)
    await cli(null, ['worker-release', '--dispatch', dispatch])
    await delay(3000)
    await inspect('released')
    if ((await steps.tabs()).some((t) => t.id === workerTab)) {
      await page
        .evaluate((t) => window.__store.getState().closeTab(t), workerTab)
        .catch((e) => log('close', e.message))
      await delay(2500)
    }
    log('selection', await steps.select('muse', B))
    log('removal', await steps.remove('muse', A))
    await cli(from, [
      'send',
      '--to',
      'dispatch:' + dispatch,
      '--type',
      'handoff',
      '--subject',
      'Note',
      '--body',
      'Read again'
    ])
    await delay(4000)
    await inspect('follow')
    log('answer', await page.locator('body').innerText().then((x) => x.slice(-280)))
  })
} else {
  for (const s of ['managed', 'system', 'upgrade']) {
    await trial(s, () => multiple(s), s === 'upgrade' ? 'base' : 'head')
  }

  await trial(
    'handover',
    async () => {
      const tabs = [await launch('devin'), await launch('muse')]
      for (const p of ['devin', 'muse']) log('remove', await steps.remove(p, A))
      await steps.reload()
      await dismiss()
      for (const t of tabs) {
        await activate(t)
        log('reload', await steps.type('test'))
      }
      await inspect('reloaded')
      await stop(false)
      await start('head')
      for (const t of tabs) {
        await activate(t)
        log('handover', await steps.type('again'))
      }
      await inspect('after')
      await steps.reload()
      await dismiss()
      for (const t of tabs) {
        await clickTab(t)
        log('head reload', await steps.type('live'))
      }
      await inspect('final reload')
    },
    'base'
  )

  await trial('history-removed', async () => {
    const id = '019d8a10-0000-7000-8000-000000000001'
    const dir = path.join(
      run,
      'profile',
      'managed-data-accounts',
      'muse',
      A,
      'data',
      'muse',
      'sessions',
      '2026',
      '04',
      '14',
      id
    )
    fs.mkdirSync(dir, { recursive: true })
    const row = (payload_type, payload) =>
      JSON.stringify({ record_type: 'event', payload_type, recorded_at: Date.now() * 1000, payload }) + '\n'
    fs.writeFileSync(
      path.join(dir, 'session.jsonl'),
      row('runtime.session.metadata', { kind: 'metadata', record: { workspace_root: path.join(run, 'project') } }) +
        row('runtime.user_intent.accepted', {
          intent_id: 'one',
          refill_blocks: [{ kind: 'text', text: 'Blue note' }]
        })
    )
    await steps.select('muse', B)
    await page.evaluate(() => window.__store.getState().setRightSidebarTab('vault'))
    const btn = page.getByTestId('ai-vault-session-resume').first()
    await btn.waitFor({ state: 'attached', timeout: 20000 })
    log('history before', await btn.getAttribute('aria-label'))
    log('removed', await steps.remove('muse', A))
    await btn.evaluate((b) => b.click())
    await delay(4500)
    await inspect('history resume')
    await page.evaluate(() => window.__store.getState().setRightSidebarOpen(false)).catch(() => {})
    await dismiss()
    await shot('history-removed')
  })

  for (const provider of ['muse', 'devin']) {
    await trial('follow-' + provider, async () => {
      const sender = provider === 'devin' ? 'muse' : 'devin'
      await launch(sender)
      const from = handle(sender)
      const res = await cli(from, [
        'worker-start',
        '--agent',
        provider,
        '--worktree',
        'current',
        '--spec',
        'Read the blue note',
        '--timeout-ms',
        '45000'
      ])
      await delay(4500)
      await inspect('started')
      const to = res.result?.terminal ?? handle(provider)
      const workerTab = starts().find((x) => x.agent === provider)?.pane.split(':')[0]
      const data = JSON.stringify(res)
      const dispatch = data.match(/ctx_[a-z0-9]+/)?.[0]
      const task = data.match(/task_[a-z0-9]+/)?.[0]
      if (!dispatch || !task) throw Error('no fixture dispatch')
      await cli(to, [
        'send',
        '--type',
        'worker_done',
        '--subject',
        'Blue',
        '--body',
        'Read the note. It was blue. Complete.',
        '--task-id',
        task,
        '--dispatch-id',
        dispatch,
        '--outcome',
        'succeeded'
      ])
      await delay(6500)
      await cli(null, ['worker-release', '--dispatch', dispatch])
      await delay(3000)
      await inspect('released')
      if ((await steps.tabs()).some((t) => t.id === workerTab)) {
        await page
          .evaluate((t) => window.__store.getState().closeTab(t), workerTab)
          .catch((e) => log('close', e.message))
        await delay(2500)
      }
      log('selection', await steps.select(provider, B))
      log('removal', await steps.remove(provider, A))
      await cli(from, [
        'send',
        '--to',
        'dispatch:' + dispatch,
        '--type',
        'handoff',
        '--subject',
        'Note',
        '--body',
        'Read again'
      ])
      await delay(4000)
      await inspect('follow')
      log('answer', await page.locator('body').innerText().then((x) => x.slice(-280)))
    })
  }
}

process.exit()
