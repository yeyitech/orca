// run.mjs <checkout> <work dir> <pr|base> [case,...]   One fresh app per case, invented accounts, stand-in Codex.
// On "base" the stale clicks are expected to spend the other account: that proves the case can fail.
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'; import net from 'node:net'; import path from 'node:path'; import { createRequire } from 'node:module'
const [rootArg, workArg, side, only] = process.argv.slice(2), root = path.resolve(rootArg), work = path.resolve(workArg), win = process.platform === 'win32'
const need = createRequire(root + '/x.js'), { chromium } = need('playwright-core'), prepared = path.join(work, 'prepared-' + side), { getE2ECompletedOnboardingProfile, ALL_TUI_AGENTS } = need(prepared + '/profile.cjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), DAY = 864e5
const until = async (f, ms, what) => { const end = Date.now() + ms; let last; for (;;) { try { const v = await f(); if (v) return v } catch (e) { last = e } if (Date.now() > end) throw new Error('timed out: ' + what + (last ? ' / ' + String(last.message).slice(0, 200) : '')); await sleep(100) } }
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
const lines = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
const portBase = Number(process.env.QA_PORT ?? 0); let portNext = 0
const port = async () => portBase ? portBase + (portNext++ % 10) : freePort()

function makeProfile(dir, accounts, active, system, extra = {}) {
  const data = path.join(dir, 'data'), home = path.join(dir, 'home'), now = Date.now()
  for (const d of ['data', 'home/.codex', 'home/.claude', 'tmp', 'bin', 'cfg', 'cache', 'share', 'state', 'run']) fs.mkdirSync(path.join(dir, d), { recursive: true, mode: 0o700 })
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const auth = (id) => { const jwt = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ qa: id, email: `${id}@example.invalid`, email_verified: true, sub: 'user-' + id, iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 30 * 86400, 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-' + id, chatgpt_plan_type: 'pro', chatgpt_user_id: 'user-' + id, user_id: 'user-' + id }, 'https://api.openai.com/profile': { email: `${id}@example.invalid`, email_verified: true } })}.sig`
    return JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: 'fake-' + id, account_id: 'ws-' + id }, last_refresh: new Date().toISOString() }) }
  const config = 'cli_auth_credentials_store = "file"\n', put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, t, { mode: 0o600 }) }
  put(home + '/.codex/config.toml', config); if (system) put(home + '/.codex/auth.json', auth(system))
  const managed = accounts.map((id, i) => { const h = path.join(data, 'codex-accounts', id, 'home'); put(h + '/.orca-managed-home', id + '\n'); put(h + '/config.toml', config); put(h + '/auth.json', auth(id)); return { id, email: `${id}@example.invalid`, managedHomePath: h, managedHomeRuntime: 'host', wslDistro: null, providerAccountId: 'ws-' + id, workspaceAccountId: 'ws-' + id, workspaceLabel: null, createdAt: now - 9e6 + i, updatedAt: now - 9e6 + i, lastAuthenticatedAt: now - 9e6 + i } })
  const readings = { usedKeys: [] }, sessionEnd = Math.floor(now / 1000) + 7200, creditEnd = Math.floor((now + 20 * DAY) / 1000)
  ;[...accounts, system].filter(Boolean).forEach((id, i) => { readings[id] = { session: 100, weekly: 21 + i * 11, sessionEnd, creditEnd, credits: 2 } })
  fs.writeFileSync(dir + '/readings.json', JSON.stringify(readings)); fs.writeFileSync(dir + '/events.jsonl', '')
  fs.copyFileSync(prepared + '/codex.cjs', dir + '/bin/codex.cjs')
  const tool = (name, body) => win ? fs.writeFileSync(`${dir}/bin/${name}.cmd`, `@echo off\r\n${body.win}\r\n`) : fs.writeFileSync(`${dir}/bin/${name}`, `#!/bin/sh\n${body.sh}\n`, { mode: 0o755 })
  const codexFile = path.join(dir, 'bin', win ? 'codex.cmd' : 'codex')
  tool('codex', { win: `if "%~1"=="--version" (echo codex-cli 0.177.3& exit /b 0)\r\n"${process.execPath}" "%~dp0codex.cjs" %*`, sh: `[ "$1" = --version ] && { echo codex-cli 0.177.3; exit 0; }\nexec '${process.execPath}' '${dir}/bin/codex.cjs' "$@"` })
  for (const a of ['agy', 'antigravity', 'claude', 'gemini', 'grok', 'cursor-agent', 'copilot', 'opencode', 'kimi', 'gh', 'glab', 'secret-tool', 'gdbus']) tool(a, { win: `echo ${a}>>"${dir}\\other-tools.log"\r\nexit /b 1`, sh: `echo ${a} >> '${dir}/other-tools.log'; exit 1` })
  const p = getE2ECompletedOnboardingProfile()
  fs.writeFileSync(data + '/orca-data.json', JSON.stringify({ ...p, settings: { ...p.settings, telemetry: { ...p.settings.telemetry, optedIn: false }, sidebarSectionsIntro: 'dismissed', unifiedSidebarIntro: 'dismissed', floatingTerminalEnabled: false, rightSidebarOpenByDefault: false, theme: 'dark', agentDefaultSurface: 'chat', nativeChatProviders: { codex: true }, disabledTuiAgents: ALL_TUI_AGENTS.filter((id) => id !== 'codex'), agentCmdOverrides: { codex: `"${codexFile}"` }, codexManagedAccounts: managed, activeCodexManagedAccountId: active, activeCodexManagedAccountIdsByRuntime: { host: active, wsl: {} }, providerAccountOrder: { codex: accounts }, ...extra }, ui: { ...p.ui, usagePercentageDisplayChangeNoticeDismissed: true, starNagCompleted: true, appRailIntroSeen: true } }))
  const repo = path.join(dir, 'demo'); fs.mkdirSync(repo); fs.writeFileSync(repo + '/README.md', '# Demo\n')
  const git = (...a) => execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, 'none'), GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'Demo')
  return { dir, data, home, repo: fs.realpathSync(repo) }
}

function childEnv(p) {
  const keep = win ? ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)'] : ['LANG', 'USER', 'LOGNAME', 'DISPLAY', '__CF_USER_TEXT_ENCODING', 'SECURITYSESSIONID']
  const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]])), d = (x) => path.join(p.dir, x), dead = 'http://127.0.0.1:9'
  Object.assign(env, { HOME: p.home, USERPROFILE: p.home, TMPDIR: d('tmp'), TEMP: d('tmp'), TMP: d('tmp'), XDG_CONFIG_HOME: d('cfg'), XDG_CACHE_HOME: d('cache'), XDG_DATA_HOME: d('share'), XDG_STATE_HOME: d('state'), CLAUDE_CONFIG_DIR: path.join(p.home, '.claude'), CODEX_HOME: path.join(p.home, '.codex'), HTTP_PROXY: dead, HTTPS_PROXY: dead, NO_PROXY: '127.0.0.1,localhost', NODE_ENV: 'development', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', DISABLE_AUTOUPDATER: '1',
    ORCA_BACKGROUND_LAUNCH: '1', ORCA_DISABLE_MACOS_LOGIN_SHELL: '1', ORCA_E2E_USER_DATA_DIR: p.data, ORCA_DEV_USER_DATA_PATH: p.data, ORCA_E2E_HOME_DIR: p.home, ORCA_E2E_QA_DIR: p.dir, ORCA_E2E_QA_ROOT: root })
  if (win) { Object.assign(env, { HOMEDRIVE: 'C:', HOMEPATH: p.home.slice(2), APPDATA: d('app'), LOCALAPPDATA: d('local'), USERNAME: 'fixture', COMPUTERNAME: 'FIXTURE' }); for (const x of ['app', 'local']) fs.mkdirSync(d(x), { recursive: true }) }
  else { Object.assign(env, { SHELL: '/bin/bash', XDG_RUNTIME_DIR: d('run') }); if (process.platform === 'linux') env.DBUS_SESSION_BUS_ADDRESS = process.env.QA_PRIVATE_BUS }
  env[win ? 'Path' : 'PATH'] = [d('bin'), path.dirname(process.execPath), ...(win ? ['C:\\Program Files\\Git\\cmd', 'C:\\Windows\\System32', 'C:\\Windows', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0'] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(path.delimiter)
  return env
}

// Node's inspector answers for the main process; the devtools port answers for the windows.
async function mainProcess(p) {
  const url = await until(async () => (await (await fetch(`http://127.0.0.1:${p}/json/list`)).json())[0]?.webSocketDebuggerUrl, 60000, 'app inspector')
  const ws = new WebSocket(url); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j }); let n = 0; const wait = new Map()
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); wait.get(m.id)?.(m); wait.delete(m.id) }
  const run = (expression) => new Promise((r, j) => { const id = ++n; wait.set(id, (m) => m.result?.exceptionDetails ? j(new Error(m.result.exceptionDetails.exception?.description ?? 'eval')) : r(m.result?.result?.value)); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })) })
  return { run, close: () => ws.close() }
}
const live = new Set()
async function launch(p) {
  const cdp = await port(), inspect = await port(), env = childEnv(p), exe = need('electron')
  const args = [`--remote-debugging-port=${cdp}`, `--inspect=127.0.0.1:${inspect}`, '--password-store=basic', '--use-mock-keychain', '--disable-background-networking', '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=localhost;127.0.0.1', ...(process.platform === 'linux' ? ['--ozone-platform=x11', '--no-sandbox', '--disable-gpu', '--in-process-gpu', '--disable-dev-shm-usage'] : []), '-r', path.join(import.meta.dirname, 'guard.cjs'), root, ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])]
  const log = path.join(p.dir, 'app.log'), pidfile = path.join(p.dir, 'app.pid'), ticket = process.env.QA_TICKET; let child = null
  const lb = (a) => win ? spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', process.env.QA_LAUNCHER, ...a], { env, cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 }) : spawnSync(process.env.QA_LAUNCHER, a, { env, cwd: root, encoding: 'utf8', timeout: 90000 })
  if (process.env.QA_LAUNCHER) spawn(...(win ? ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', process.env.QA_LAUNCHER]] : [process.env.QA_LAUNCHER, []]).map((x, i) => i ? [...x, '--ticket', ticket, '--detach', '--pidfile', pidfile, '--log', log, '--', exe, ...args] : x), { env, cwd: root, stdio: 'ignore', windowsHide: true })
  else { const out = fs.openSync(log, 'a'); child = spawn(exe, args, { env, cwd: root, stdio: ['ignore', out, out] }) }
  const app = { p, stop: null }; live.add(app)
  app.stop = async () => { if (!live.delete(app)) return; try { app.main?.close() } catch {} 
    try { const s = await app.browser?.newBrowserCDPSession(); await Promise.race([s?.send('Browser.close'), sleep(3000)]) } catch {}
    if (process.env.QA_LAUNCHER) lb(['--stop', '--pidfile', pidfile]); else { for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) await sleep(100); if (child.exitCode === null) child.kill('SIGKILL') } }
  app.main = await mainProcess(inspect)
  await until(() => lines(p.dir + '/guard.jsonl').some((r) => r.guard === 'on'), 20000, 'guard')
  app.browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${cdp}`), 60000, 'devtools')
  const proof = await until(() => app.main.run(`(()=>{const e=process.getBuiltinModule('module').createRequire(${JSON.stringify(root + '/x.js')})('electron');if(!e.app.isReady()||!e.BrowserWindow.getAllWindows().length)return null;return {data:e.app.getPath('userData'),hidden:e.BrowserWindow.getAllWindows().every(w=>!w.isVisible())}})()`), 60000, 'first window')
  if (path.resolve(proof.data).toLowerCase() !== path.resolve(p.data).toLowerCase() || !proof.hidden) throw new Error('app is not isolated ' + JSON.stringify(proof).slice(0, 200))
  app.pages = () => app.browser.contexts().flatMap((c) => c.pages()).filter((x) => /index\.html/.test(x.url()))
  app.window = async (skip = []) => { const page = await until(() => app.pages().find((x) => !skip.includes(x)), 40000, 'window'); await until(() => page.evaluate(() => !!window.api?.codexAccounts && !!window.__store?.getState().settings && window.__store.getState().workspaceSessionReady), 60000, 'window ready')
    page.setDefaultTimeout(12000); const s = await page.context().newCDPSession(page); await s.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false }); await s.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    page.qaId = null; const mark = 'w' + Math.random().toString(36).slice(2); await page.evaluate((m) => { window.qaMark = m }, mark)
    page.qaId = await until(() => app.main.run(`(async()=>{const e=process.getBuiltinModule('module').createRequire(${JSON.stringify(root + '/x.js')})('electron');for(const w of e.BrowserWindow.getAllWindows())if(await w.webContents.executeJavaScript('window.qaMark').catch(()=>0)===${JSON.stringify(mark)})return w.webContents.id;return 0})()`), 10000, 'window id')
    await page.evaluate(() => window.__store.getState().refreshRateLimits()); await until(() => page.evaluate(() => window.__store.getState().rateLimits.codex?.status === 'ok'), 30000, 'first usage reading')
    page.frame = async (name) => { let f = null; const on = (x) => { f = x; s.send('Page.screencastFrameAck', { sessionId: x.sessionId }).catch(() => {}) }; s.on('Page.screencastFrame', on); await s.send('Page.startScreencast', { format: 'png' }); await sleep(600); await s.send('Page.stopScreencast'); s.off('Page.screencastFrame', on); if (f) fs.writeFileSync(path.join(p.dir, name + '.png'), Buffer.from(f.data, 'base64')) }
    return page }
  app.hold = (page) => app.main.run(`qaHold(${page.qaId})`); app.release = (page) => app.main.run(`qaRelease(${page.qaId})`)
  return app
}

const asked = (p) => lines(p.dir + '/events.jsonl').filter((e) => e.action === 'RESET')
const reading = (p) => JSON.parse(fs.readFileSync(p.dir + '/readings.json', 'utf8'))
const used = (p) => { const r = reading(p); return Object.fromEntries(Object.keys(r).filter((k) => k !== 'usedKeys').map((k) => [k, r[k].spent ?? 0])) }
const hostActive = (page) => page.evaluate(() => window.api.settings.get().then((s) => s.activeCodexManagedAccountIdsByRuntime?.host ?? s.activeCodexManagedAccountId ?? null))
const shownActive = (page) => page.evaluate(() => { const s = window.__store.getState().settings; return s.activeCodexManagedAccountIdsByRuntime?.host ?? s.activeCodexManagedAccountId ?? null })
const select = (page, id) => page.evaluate((accountId) => window.api.codexAccounts.select({ accountId, runtime: 'host' }).then(() => true), id)
async function addProject(page, repo) {
  await page.evaluate(async (dir) => { const store = window.__store.getState(), added = await window.api.repos.add({ path: dir }); if ('error' in added) throw new Error(added.error); const id = added.repo.id; for (let i = 0; i < 100; i++) { await store.fetchRepos({ runtimeEnvironmentId: null }); await store.fetchWorktrees(id); const w = window.__store.getState().worktreesByRepo[id]?.[0]; if (w) { window.__store.getState().setActiveWorktree(w.id); return } await new Promise((r) => setTimeout(r, 100)) } throw new Error('no workspace') }, repo)
}
const menu = (page) => page.locator('[role=menu]')
async function openCodex(page) {
  for (let i = 0; i < 4 && await menu(page).count(); i++) { await page.keyboard.press('Escape'); await sleep(200) }
  await page.locator('[data-usage-trigger]').first().click({ force: true }); await menu(page).first().waitFor()
  const row = page.locator('[data-slot="dropdown-menu-sub-trigger"]').filter({ hasText: 'Codex' }).first(); await row.hover(); await sleep(250)
  if (await menu(page).count() < 2) { await row.focus(); await page.keyboard.press('ArrowRight') } await until(async () => await menu(page).count() > 1, 5000, 'Codex list')
}
const currentRow = (page) => page.evaluate(() => [...document.querySelectorAll('[role=menu] [data-current="true"]')].map((e) => e.innerText.replace(/\s*\n+\s*/g, ' | ')))
const resetItem = (page, words = /use reset/i) => menu(page).last().getByRole('menuitem', { name: words })
const confirm = (page) => page.locator('[role=dialog] button', { hasText: 'Use reset' })
async function openConfirm(page) { await resetItem(page).first().waitFor({ timeout: 25000 }); await resetItem(page).first().click(); await confirm(page).waitFor(); return (await page.locator('[role=dialog]').innerText()).replace(/\s+/g, ' ') }
async function rowFor(page, id) { await openCodex(page); return until(async () => { const r = await currentRow(page); return r.length && r.every((x) => x.includes(id + '@')) && r }, 15000, 'current row ' + id).catch(async (e) => { throw new Error(e.message + ' saw ' + JSON.stringify(await currentRow(page))) }) }

const results = []
const ok = (name, pass, seen) => { results.push({ name, pass: !!pass, seen }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : '  SEEN ' + JSON.stringify(seen)}`) }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// A stale confirm: nothing may be spent on the PR; on base the other account pays, which proves the race is real.
async function staleClick(name, app, page, other, wrong) {
  const before = { window: await shownActive(page), host: await hostActive(page) }
  ok(`${name}: window still shows the old account while the host moved on`, before.host === (wrong === 'sid' ? null : wrong) && before.window !== before.host, before)
  await confirm(page).click(); await sleep(2500)
  const spent = used(app.p), asks = asked(app.p).map((e) => e.id); console.log('   asked for', JSON.stringify(asks), 'spent', JSON.stringify(spent))
  if (side === 'base') ok(`${name}: (before the change) the wrong account pays`, same(asks, [wrong]), asks)
  else ok(`${name}: nothing asked, nothing spent`, asks.length === 0 && Object.values(spent).every((n) => n === 0), { asks, spent })
  const held = await app.release(page); console.log('   held pushes', held.length); void other
}
const cases = {
  async normal(at) {
    const p = makeProfile(at, ['ada', 'bo'], 'ada', 'sid'), app = await launch(p), page = await app.window(); await addProject(page, p.repo)
    await rowFor(page, 'ada'); const words = await openConfirm(page); ok('normal: the question names the account in use', words.includes('ada@'), words); await page.frame('normal-question')
    await confirm(page).click(); await until(() => asked(p).length, 10000, 'reset asked'); await sleep(3000)
    ok('normal: reset asked once, for the account in use', same(asked(p).map((e) => e.id), ['ada']), asked(p)); ok('normal: one reset used', same(used(p), { ada: 1, bo: 0, sid: 0 }), used(p))
    const row = await rowFor(page, 'ada'); ok('normal: the list shows the cleared limit', !/\b100%/.test(row[0]), row); await page.frame('normal-after')
  },
  async system(at) {
    const p = makeProfile(at, ['ada', 'bo'], null, 'sid'), app = await launch(p), page = await app.window(); await addProject(page, p.repo)
    await openCodex(page); await openConfirm(page); await confirm(page).click(); await until(() => asked(p).length, 10000, 'reset asked'); await sleep(3000)
    ok('computer login: reset asked once, for that login', same(asked(p).map((e) => e.id), ['sid']), asked(p)); ok('computer login: one reset used', same(used(p), { ada: 0, bo: 0, sid: 1 }), used(p))
  },
  async 'system-stale'(at) {
    const p = makeProfile(at, ['ada', 'bo'], null, 'sid'), app = await launch(p), page = await app.window(); await addProject(page, p.repo)
    await openCodex(page); await openConfirm(page); await app.hold(page); await select(page, 'bo'); await until(async () => await hostActive(page) === 'bo', 10000, 'host on bo'); await sleep(2500)
    await staleClick('computer login, then a saved account', app, page, 'sid', 'bo'); await rowFor(page, 'bo'); ok('computer login, then a saved account: the list shows the right account', true)
  },
  async 'hand-same-window'(at) {
    const p = makeProfile(at, ['ada', 'bo'], 'ada', 'sid'), app = await launch(p), page = await app.window(); await addProject(page, p.repo); await page.evaluate(() => window.api.settings.set({ skipCodexRateLimitResetConfirm: true })); await sleep(500)
    await rowFor(page, 'ada'); await resetItem(page).first().waitFor({ timeout: 25000 })
    const did = await page.evaluate(() => { const m = [...document.querySelectorAll('[role=menu]')].pop(), b = [...m.querySelectorAll('[role=menuitem]')], other = b.find((x) => x.innerText.includes('bo@')), reset = b.find((x) => /use reset/i.test(x.innerText) && x.tagName === 'BUTTON'); if (!other || !reset) return false; other.click(); reset.click(); return true })
    ok('switch and reset clicked in one moment', did); await until(async () => await hostActive(page) === 'bo', 10000, 'host on bo'); await sleep(3500)
    const asks = asked(p).map((e) => e.id); ok('switch and reset in one moment: the account just picked is not charged', !asks.includes('bo') && used(p).bo === 0, asks); console.log('   asked for', JSON.stringify(asks)); ok('switch and reset in one moment: nothing spent', same(used(p), { ada: 0, bo: 0, sid: 0 }), used(p)); await rowFor(page, 'bo'); ok('switch and reset in one moment: the list shows the right account', true)
  },
  async hand(at) {
    const p = makeProfile(at, ['ada', 'bo'], 'ada', 'sid'), app = await launch(p), page = await app.window(); await addProject(page, p.repo)
    await rowFor(page, 'ada'); await openConfirm(page); await app.hold(page); await select(page, 'bo'); await until(async () => await hostActive(page) === 'bo', 10000, 'host on bo'); await sleep(2500); await page.frame('hand-stale')
    await staleClick('switch by hand', app, page, 'ada', 'bo'); await rowFor(page, 'bo'); ok('switch by hand: the list shows the right account', true); await page.frame('hand-after')
    if (side === 'pr') { await openConfirm(page); await confirm(page).click(); await sleep(3000); ok('switch by hand: a new click then uses the new account once', same(asked(p).map((e) => e.id), ['bo']), asked(p)) }
  },
  async automatic(at) {
    const p = makeProfile(at, ['ada', 'bo'], 'ada', 'sid', { automaticAccountSwitching: true }); const r = reading(p); r.ada.chatStops = true; r.bo.session = 100 - 60; fs.writeFileSync(at + '/readings.json', JSON.stringify(r))
    const app = await launch(p), page = await app.window(); await addProject(page, p.repo)
    fs.writeFileSync(at + '/hold-chat', ''); await page.evaluate(() => window.api.settings.set({ agentDefaultSurface: 'chat', agentDefaultSurfaceChosen: true, nativeChatProviders: { codex: true } })); await sleep(3000)
    const opened = await page.evaluate((dir) => window.api.runtime.call({ method: 'agent.launch', params: { agent: 'codex', surface: 'chat', target: { kind: 'existing', worktree: 'path:' + dir }, presentation: 'focused' } }), p.repo); console.log('   chat:', JSON.stringify(opened).slice(0, 300)); if (!opened?.ok) throw new Error('chat did not open')
    const box = page.locator('.ProseMirror').last(); await box.waitFor({ timeout: 30000 }); await box.click(); await page.keyboard.type('Say hello'); await page.keyboard.press('Enter'); await until(() => lines(at + '/events.jsonl').some((e) => e.action === 'chat'), 30000, 'message reached Codex')
    // The question opens first, then the account runs dry behind it.
    await rowFor(page, 'ada'); await openConfirm(page); await app.hold(page)
    fs.rmSync(at + '/hold-chat')
    await until(async () => await hostActive(page) === 'bo', 60000, 'automatic switch'); await sleep(1500)
    await staleClick('automatic switch', app, page, 'ada', 'bo'); await until(() => lines(at + '/events.jsonl').some((e) => e.action === 'chat' && e.id === 'bo'), 40000, 'chat goes on').then(() => ok('automatic switch: the chat went on with the next account', true), () => ok('automatic switch: the chat went on with the next account', false, 'no'))
    await rowFor(page, 'bo'); ok('automatic switch: the list shows the right account', true); await page.frame('automatic-after')
  },
  async 'lost-answer'(at) {
    const p = makeProfile(at, ['ada', 'bo'], 'ada', 'sid'), app = await launch(p), page = await app.window(); await addProject(page, p.repo); fs.writeFileSync(at + '/lose-answer', '')
    await rowFor(page, 'ada'); await openConfirm(page); await confirm(page).click(); await until(() => asked(p).length, 10000, 'reset asked'); await sleep(4000)
    // The stand-in used the reset but its answer was lost; the account runs dry again before the retry.
    const r = reading(p); r.ada.session = 100; r.ada.credits = 2; fs.writeFileSync(at + '/readings.json', JSON.stringify(r)); await page.evaluate(() => window.api.rateLimits.refresh()); await sleep(1500)
    if (!await menu(page).count()) await openCodex(page); const again = resetItem(page, /^(retry|use reset)$/i).first(); await again.waitFor(); const label = (await again.innerText()).trim(); console.log('   button after the lost answer:', label); await page.frame('lost-answer'); await again.click(); await sleep(300); if (await confirm(page).count()) await confirm(page).click()
    await until(() => asked(p).length > 1, 15000, 'second ask'); await sleep(2500); const a = asked(p)
    ok('lost answer: the retry asks for the same account with the same attempt', a.length === 2 && a.every((e) => e.id === 'ada') && a[0].key === a[1].key, a); ok('lost answer: one reset used in all', same(used(p), { ada: 1, bo: 0, sid: 0 }), used(p))
  },
  async 'two-windows'(at) {
    const p = makeProfile(at, ['ada', 'bo'], 'ada', 'sid'), app = await launch(p), first = await app.window(); await addProject(first, p.repo)
    await first.evaluate(async () => { const s = window.__store.getState(), item = { kind: 'workspace', hostId: 'local', workspaceKey: s.activeWorktreeId }; const r = await window.api.runtime.call({ method: 'window.claim', params: { item, target: 'new-window', cause: 'user', select: true } }); if (!r?.result?.ok) throw new Error('second window: ' + JSON.stringify(r)) })
    const second = await app.window([first])
    const opened = await first.locator('[data-usage-trigger]').count(); console.log('   usage button in the first window:', opened)
    const [viewer, switcher] = opened ? [first, second] : [second, first]
    await rowFor(viewer, 'ada'); await openConfirm(viewer); await app.hold(viewer); await select(switcher, 'bo'); await until(async () => await shownActive(switcher) === 'bo', 10000, 'other window on bo'); await sleep(2500)
    await staleClick('two windows', app, viewer, 'ada', 'bo'); await rowFor(viewer, 'bo'); ok('two windows: the first window then shows the right account', true); ok('two windows: both agree', await shownActive(viewer) === 'bo' && await shownActive(switcher) === 'bo')
  },
  async paired(at) {
    fs.mkdirSync(at + '/server', { recursive: true }); fs.mkdirSync(at + '/client')
    const p = makeProfile(at + '/server', ['ada', 'bo'], 'ada', 'sid'), c = makeProfile(at + '/client', ['cora'], 'cora', null), server = await launch(p), sp = await server.window()
    const pairingCode = await sp.evaluate(async () => { const o = await window.api.mobile.getRuntimePairingUrl({ address: '127.0.0.1', rotate: true }); if (!o.available || !o.pairingUrl) throw new Error('no pairing link'); return o.pairingUrl })
    const client = await launch(c), page = await client.window()
    const environmentId = await page.evaluate(async (code) => { const id = (await window.api.runtimeEnvironments.addFromPairingCode({ name: 'Test server', pairingCode: code })).environment.id, s = window.__store.getState(); s.setRuntimeEnvironments(await window.api.runtimeEnvironments.list()); if (!(await s.refreshRuntimeEnvironmentStatus(id))) throw new Error('server unreachable'); return id }, pairingCode)
    const openPane = async () => { await page.evaluate((id) => { const s = window.__store.getState(); s.openSettingsTarget({ pane: 'accounts', repoId: null, sectionId: 'accounts-codex', hostScope: { kind: 'environment', environmentId: id } }); s.openSettingsPage() }, environmentId); await page.getByText('ada@example.invalid').first().waitFor({ timeout: 30000 }) }
    await openPane(); const button = page.getByRole('button', { name: /^use reset$/i }).first(); await button.waitFor({ timeout: 40000 }); await page.frame('paired')
    await button.click(); await confirm(page).waitFor()
    // Stale first: the server moves to bo while this desktop is behind.
    await client.hold(page); await select(sp, 'bo'); await until(async () => await hostActive(sp) === 'bo', 10000, 'server on bo'); await sleep(1500); const open = await confirm(page).count(); console.log('   question still open:', open)
    if (open) await confirm(page).click(); await sleep(2500); ok('paired server: a click on the old account spends nothing', asked(p).length === 0 && asked(c).length === 0 && open === 1, { asks: asked(p), open }); await client.release(page)
    await select(sp, 'ada'); await sleep(3000); await openPane(); const b2 = page.getByRole('button', { name: /^use reset$/i }).first(); await b2.waitFor({ timeout: 40000 }); await b2.click(); await confirm(page).waitFor(); await confirm(page).click(); await until(() => asked(p).length, 15000, 'reset asked'); await sleep(2500)
    ok('paired server: reset asked once, for the server account in use', same(asked(p).map((e) => e.id), ['ada']), asked(p)); ok('paired server: this desktop\'s own account is untouched', asked(c).length === 0 && used(c).cora === 0, asked(c))
  }
}
let guards = []
for (const name of (only ? only.split(',') : Object.keys(cases))) {
  const at = path.join(work, side, name); if (fs.existsSync(at)) fs.renameSync(at, `${at}-old-${Date.now()}`); fs.mkdirSync(at, { recursive: true }); console.log(`== ${side} ${name}`); const n = results.length
  try { await cases[name](fs.realpathSync(at)) } catch (e) { ok(`${name}: finished`, false, String(e.message).slice(0, 500)); for (const a of live) for (const pg of a.pages?.() ?? []) { try { console.log('   screen: ' + (await pg.evaluate(() => [...document.querySelectorAll('[role=menu],[role=dialog]')].map((x) => x.innerText).join(' || ') || document.body.innerText)).replace(/\s+/g, ' ').slice(0, 700)); await pg.frame?.('failed') } catch {} } }
  for (const a of live) { try { const c = await a.main.run('qaCounts'); guards.push({ name, ...c }) } catch {} }
  for (const a of [...live]) await a.stop(); for (const r of results.slice(n)) r.case = name
}
const failed = results.filter((r) => !r.pass); console.log('saved-login calls stopped and programs refused per app', JSON.stringify(guards))
fs.writeFileSync(path.join(work, `result-${side}.json`), JSON.stringify({ platform: process.platform, side, checks: results.length, failed: failed.length, results, guards }, null, 1))
console.log(`TOTAL ${process.platform} ${side}: ${results.length - failed.length}/${results.length} checks, ${new Set(results.map((r) => r.case)).size - new Set(failed.map((r) => r.case)).size}/${new Set(results.map((r) => r.case)).size} cases`); process.exit(0)
