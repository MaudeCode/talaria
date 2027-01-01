import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { execFileSync, spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { homeDotenvKeys, loadLauncherDotenv, loadStartupEnv, parseDotenv } from './dotenv.js'
import { agentDirFromHermesCli } from '../sidecar/discover.js'
import { detectSupervisor, parseBootstrapArgs, runBootstrap, waitForHealth } from './launcher.js'
import { ctlPaths, launchdConflictPid, parseLaunchBinding, portIsBindable, readState, runCtl, systemdConflict, type CtlContext } from './ctl.js'
import { LEGACY_WEB_ENV_PREFIX } from '../config.js'
import { CONFIG_EXIT_CODE } from './supervise.js'
import { bootTestServer } from '../test/harness.js'

vi.mock('node:child_process', async (original) => {
  const cp = await original<typeof import('node:child_process')>()
  return { ...cp, spawnSync: vi.fn(cp.spawnSync) }
})

function scratch(): string {
  const dir = join(tmpdir(), `talaria-cli-${String(process.pid)}-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = (s.address() as { port: number }).port; s.close(() => { resolve(port) }) }) })
}

describe('.env loading', () => {
  it('parses export prefixes, quotes, escapes, comments, and skips shell-readonly names', () => {
    expect(parseDotenv('# c\nexport A=1\nB="x\\ny \\"q\\"" # trailing\nC=\'raw $x\'\nD=plain value # note\nUID=5\n9BAD=1\nE=\n')).toEqual({ A: '1', B: 'x\ny "q"', C: 'raw $x', D: 'plain value', E: '' })
  })
  it('applies the checkout file unconditionally (unless preserved) and the Hermes file only as a fallback', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'repo.env'), 'TALARIA_WEB_PORT=9999\nONLY_REPO_KEY=r\n')
    writeFileSync(join(dir, 'hermes.env'), 'TALARIA_WEB_PORT=1\nONLY_HERMES_KEY=h\nONLY_REPO_KEY=h\n')
    const env: Record<string, string | undefined> = { TALARIA_WEB_PORT: '8787' }
    expect(loadLauncherDotenv({ env, repoEnvFile: join(dir, 'repo.env'), hermesEnvFile: join(dir, 'hermes.env') }).sort()).toEqual(['ONLY_HERMES_KEY', 'ONLY_REPO_KEY', 'TALARIA_WEB_PORT'])
    expect(env).toEqual({ TALARIA_WEB_PORT: '9999', ONLY_REPO_KEY: 'r', ONLY_HERMES_KEY: 'h' })
    const preserved: Record<string, string | undefined> = { TALARIA_WEB_PORT: '8787', TALARIA_WEB_PRESERVE_ENV: '1' }
    loadLauncherDotenv({ env: preserved, repoEnvFile: join(dir, 'repo.env'), hermesEnvFile: null })
    expect(preserved.TALARIA_WEB_PORT).toBe('8787')
    const off: Record<string, string | undefined> = { TALARIA_WEB_NO_DOTENV: '1' }
    expect(loadLauncherDotenv({ env: off, repoEnvFile: join(dir, 'repo.env'), hermesEnvFile: null })).toEqual([])
  })
  it('takes only credentials, the model, and Web tuning keys from the Hermes home .env, warning about the rest', () => {
    const dir = scratch()
    const protectedKeys = [
      'TALARIA_WEB_ISOLATED_PROFILE', 'TALARIA_WEB_PASSWORD', 'TALARIA_WEB_PASSKEY', 'TALARIA_WEB_COOKIE_NAME', 'TALARIA_WEB_SECURE',
      'TALARIA_WEB_SESSION_TTL', 'TALARIA_WEB_SESSION_SLIDING', 'TALARIA_WEB_TRUSTED_AUTH_HEADER', 'TALARIA_WEB_TRUSTED_GROUPS_HEADER',
      'TALARIA_WEB_GROUP_PROFILE_MAP', 'TALARIA_WEB_TRUSTED_AUTH_LOGOUT_URL', 'TALARIA_WEB_TRUSTED_PROXY_CIDRS', 'TALARIA_WEB_OIDC_ISSUER',
      'TALARIA_WEB_OIDC_CLIENT_ID', 'TALARIA_WEB_OIDC_CLIENT_SECRET', 'TALARIA_WEB_OIDC_REDIRECT_URI', 'TALARIA_WEB_OIDC_SCOPES',
      'TALARIA_WEB_OIDC_ALLOW_CLAIM', 'TALARIA_WEB_OIDC_ALLOW_VALUES', 'TALARIA_WEB_OIDC_TRUSTED_PRIVATE_HOSTS', 'TALARIA_WEB_OIDC_PROFILE_CLAIM',
      'TALARIA_WEB_OIDC_PROFILE_MAP', 'TALARIA_WEB_OIDC_OWNER_CLAIM', 'TALARIA_WEB_OIDC_OWNER_VALUES',
      // With auth disabled, ONBOARDING_OPEN opens remote onboarding, the terminal, and first-password setup.
      'TALARIA_WEB_ONBOARDING_OPEN', 'TALARIA_WEB_ALLOWED_ORIGINS', 'TALARIA_WEB_TRUST_FORWARDED_FOR', 'TALARIA_WEB_TRUST_FORWARDED_HOST',
      'TALARIA_WEB_TRUST_FORWARDED_PROTO', 'TALARIA_WEB_TRUSTED_GROUPS_PIPE_SEPARATOR',
      // Keys that pick or load the code the server, the sidecar, the terminal, git, or the browser runs.
      'TALARIA_WEB_SIDECAR_COMMAND', 'TALARIA_WEB_PYTHON', 'TALARIA_WEB_AGENT_DIR', 'TALARIA_WEB_SERVER_CWD', 'TALARIA_WEB_EXTENSION_DIR',
      'TALARIA_WEB_EXTENSION_MANIFEST', 'TALARIA_WEB_EXTENSION_SCRIPT_URLS', 'TALARIA_WEB_EXTENSION_STYLESHEET_URLS', 'TALARIA_WEB_CSP_CONNECT_EXTRA',
      'TALARIA_WEB_CSP_FRAME_EXTRA', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'BASH_ENV', 'LD_PRELOAD', 'LD_AUDIT',
      'DYLD_INSERT_LIBRARIES', 'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_EXEC_PATH', 'GIT_ASKPASS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
      // Where the server listens, keeps its state and password hash, and finds the home, config, and Web root; any
      // Web key not on the tuning allowlist (here one the server does not read yet) fails closed.
      'TALARIA_WEB_HOST', 'TALARIA_WEB_STATE_DIR', 'TALARIA_WEB_TLS_CERT', 'TALARIA_WEB_TALARIA_RELAY_URL', 'TALARIA_WEB_HOME_DOTENV_KEYS',
      'TALARIA_WEB_SOME_FUTURE_KEY', 'HERMES_HOME', 'HERMES_BASE_HOME', 'HERMES_CONFIG_PATH', 'TALARIA_WEB_ROOT',
      // Anything else the server reads (the terminal shell, extra media roots, endpoints) or may read later.
      'SHELL', 'MEDIA_ALLOWED_ROOTS', 'TERMINAL_CWD', 'OPENAI_BASE_URL', 'SOME_AGENT_SETTING',
    ]
    const allowed = { OPENAI_API_KEY: 'sk-profile', TELEGRAM_BOT_TOKEN: 't', AWS_SECRET: 's', HERMES_MODEL: 'm', TALARIA_WEB_MAX_UPLOAD_MB: '50', TALARIA_WEB_MAX_EXTRACTED_MB: '500' }
    writeFileSync(join(dir, 'hermes.env'), [...protectedKeys.map((k) => `${k}=from-profile`), ...Object.entries(allowed).map(([k, v]) => `${k}=${v}`)].join('\n'))
    const env: Record<string, string | undefined> = { TALARIA_WEB_ISOLATED_PROFILE: '1' }
    const logs: string[] = []
    expect(loadLauncherDotenv({ env, repoEnvFile: null, hermesEnvFile: join(dir, 'hermes.env'), log: (line) => logs.push(line) })).toEqual(Object.keys(allowed))
    expect(env).toEqual({ TALARIA_WEB_ISOLATED_PROFILE: '1', ...allowed })
    for (const key of protectedKeys) expect(logs.some((line) => line.includes(key))).toBe(true)
    // The checkout .env is deployment config, so it may still set them.
    writeFileSync(join(dir, 'repo.env'), 'TALARIA_WEB_PASSWORD=operator\n')
    const operator: Record<string, string | undefined> = {}
    loadLauncherDotenv({ env: operator, repoEnvFile: join(dir, 'repo.env'), hermesEnvFile: null })
    expect(operator.TALARIA_WEB_PASSWORD).toBe('operator')
  })
})

describe('startup environment order', () => {
  it('loads the checkout .env before resolving the Hermes home, then that home\'s .env as a fallback', () => {
    const dir = scratch()
    mkdirSync(join(dir, 'web'))
    mkdirSync(join(dir, 'h'))
    writeFileSync(join(dir, 'web', '.env'), `HERMES_HOME=${join(dir, 'h')}\nFROM_REPO=r\n`)
    writeFileSync(join(dir, 'h', '.env'), 'FROM_HERMES_TOKEN=h\nFROM_REPO=ignored\n')
    const env: Record<string, string | undefined> = {}
    expect(loadStartupEnv({ env, webRoot: join(dir, 'web'), home: dir })).toEqual({ hermesHome: join(dir, 'h') })
    expect(env).toEqual({ HERMES_HOME: join(dir, 'h'), FROM_REPO: 'r', FROM_HERMES_TOKEN: 'h', TALARIA_WEB_HOME_DOTENV_KEYS: 'FROM_HERMES_TOKEN' })
    // Only the Hermes home's own keys are recorded as the default profile's; the checkout .env is deployment config.
    expect([...homeDotenvKeys(env)]).toEqual(['FROM_HERMES_TOKEN'])
    // The supervisor worker inherits the values and loads again: nothing is new to apply, but the marker must survive.
    loadStartupEnv({ env, webRoot: join(dir, 'web'), home: dir })
    expect([...homeDotenvKeys(env)]).toEqual(['FROM_HERMES_TOKEN'])
  })
})

describe('launcher', () => {
  it('bootstrap starts the server without running the Agent interpreter first', async () => {
    const home = scratch()
    try {
      const agent = join(home, 'agent')
      mkdirSync(agent)
      writeFileSync(join(agent, 'run_agent.py'), '')
      // A stand-in interpreter that would succeed if it were run.
      const python = join(home, 'python')
      writeFileSync(python, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: home, HERMES_HOME: join(home, '.hermes'), TALARIA_WEB_AGENT_DIR: agent, TALARIA_WEB_PYTHON: python, TALARIA_WEB_STATE_DIR: join(home, 'state') }
      const serve = vi.fn(() => Promise.resolve(0))
      vi.mocked(spawnSync).mockClear()
      const code = await runBootstrap({ env, webRoot: join(home, 'web'), hermesHome: join(home, '.hermes'), home, compatibleAgentRevision: 'x', serveCommand: [], log: () => undefined }, { port: 8787, host: '127.0.0.1', noBrowser: true, skipAgentInstall: true, foreground: true }, serve)
      expect(code).toBe(0)
      expect(serve).toHaveBeenCalledOnce()
      expect(vi.mocked(spawnSync).mock.calls.filter(([command]) => command === python)).toEqual([])
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  it('a detached launch passes the resolved host and port to the worker so a checkout .env cannot override them', async () => {
    const home = scratch()
    mkdirSync(join(home, 'web'), { recursive: true })
    writeFileSync(join(home, 'web', '.env'), 'TALARIA_WEB_PORT=1\n')
    const port = await freePort()
    // The stand-in worker binds the port it is told on the command line and answers /health.
    const script = `const http=require('node:http');const port=Number(process.argv[process.argv.indexOf('--host')+2]);http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok'}))}).listen(port,'127.0.0.1');setInterval(()=>{},1000);setTimeout(()=>process.exit(0),8000)`
    const logs: string[] = []
    const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: home, HERMES_HOME: join(home, '.hermes'), TALARIA_WEB_SIDECAR_COMMAND: 'x', TALARIA_WEB_STATE_DIR: join(home, 'state') }
    const code = await runBootstrap({ env, webRoot: join(home, 'web'), hermesHome: join(home, '.hermes'), home, compatibleAgentRevision: 'x', serveCommand: [process.execPath, '-e', script, '--'], log: (l) => logs.push(l) }, { port, host: '127.0.0.1', noBrowser: true, skipAgentInstall: true, foreground: false }, () => Promise.resolve(0))
    expect(code).toBe(0)
    expect(logs.some((l) => l.includes(`127.0.0.1:${String(port)}`))).toBe(true)
  }, 20_000)

  it('a wildcard IPv6 bind prints a connectable, bracket-correct ready URL', async () => {
    const home = scratch()
    mkdirSync(join(home, 'web'), { recursive: true })
    const port = await freePort()
    const script = `const http=require('node:http');const port=Number(process.argv[process.argv.indexOf('--host')+2]);http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok'}))}).listen(port,'::');setInterval(()=>{},1000);setTimeout(()=>process.exit(0),8000)`
    const logs: string[] = []
    const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: home, HERMES_HOME: join(home, '.hermes'), TALARIA_WEB_SIDECAR_COMMAND: 'x', TALARIA_WEB_STATE_DIR: join(home, 'state') }
    const code = await runBootstrap({ env, webRoot: join(home, 'web'), hermesHome: join(home, '.hermes'), home, compatibleAgentRevision: 'x', serveCommand: [process.execPath, '-e', script, '--'], log: (l) => logs.push(l) }, { port, host: '::', noBrowser: true, skipAgentInstall: true, foreground: false }, () => Promise.resolve(0))
    expect(code).toBe(0)
    const ready = logs.find((l) => l.includes('Web UI is ready'))
    expect(ready).toContain(`http://localhost:${String(port)}`)
    expect(logs.some((l) => l.includes(`http://:::${String(port)}`))).toBe(false)
  }, 20_000)

  it('the foreground start line brackets an IPv6 host too', async () => {
    const home = scratch()
    mkdirSync(join(home, 'web'), { recursive: true })
    const logs: string[] = []
    const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: home, HERMES_HOME: join(home, '.hermes'), TALARIA_WEB_SIDECAR_COMMAND: 'x', TALARIA_WEB_STATE_DIR: join(home, 'state') }
    const code = await runBootstrap({ env, webRoot: join(home, 'web'), hermesHome: join(home, '.hermes'), home, compatibleAgentRevision: 'x', serveCommand: [process.execPath, '-e', '', '--'], log: (l) => logs.push(l) }, { port: 8787, host: '::', noBrowser: true, skipAgentInstall: true, foreground: true }, () => Promise.resolve(0))
    expect(code).toBe(0)
    expect(logs.some((l) => l.includes('http://[::]:8787') && l.includes('foreground'))).toBe(true)
    expect(logs.some((l) => l.includes('http://:::8787'))).toBe(false)
  })

  it('a foreground launch exits with the server\'s exit code, so a refused configuration stays fatal (TAL-2197)', async () => {
    const home = scratch()
    mkdirSync(join(home, 'web'), { recursive: true })
    const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: home, HERMES_HOME: join(home, '.hermes'), TALARIA_WEB_SIDECAR_COMMAND: 'x', TALARIA_WEB_STATE_DIR: join(home, 'state') }
    const code = await runBootstrap({ env, webRoot: join(home, 'web'), hermesHome: join(home, '.hermes'), home, compatibleAgentRevision: 'x', serveCommand: [], log: () => undefined }, { port: 8787, host: '0.0.0.0', noBrowser: true, skipAgentInstall: true, foreground: true }, () => Promise.resolve(CONFIG_EXIT_CODE))
    expect(code).toBe(CONFIG_EXIT_CODE)
  })

  it('parses the bootstrap arguments and detects supervisors like bootstrap.py', () => {
    expect(parseBootstrapArgs(['9000', '--host', '0.0.0.0', '--no-browser', '--foreground'], {})).toEqual({ port: 9000, host: '0.0.0.0', noBrowser: true, skipAgentInstall: false, foreground: true })
    expect(parseBootstrapArgs([], { TALARIA_WEB_PORT: '8790', TALARIA_WEB_HOST: '::' })).toMatchObject({ port: 8790, host: '::' })
    expect(parseBootstrapArgs(['8123', '--host', '127.0.0.1'], { TALARIA_WEB_PORT: '9999', TALARIA_WEB_HOST: '0.0.0.0' })).toMatchObject({ port: 8123, host: '127.0.0.1' })
    expect(() => parseBootstrapArgs(['--bogus'], {})).toThrow('unknown argument')
    expect(detectSupervisor({ INVOCATION_ID: 'abc' })).toBe('INVOCATION_ID')
    expect(detectSupervisor({ XPC_SERVICE_NAME: '0' })).toBeNull()
    expect(detectSupervisor({ XPC_SERVICE_NAME: 'application.com.apple.Terminal.X' })).toBeNull()
    expect(detectSupervisor({ XPC_SERVICE_NAME: 'com.example.hermes' })).toBe('XPC_SERVICE_NAME')
    expect(detectSupervisor({ TALARIA_WEB_FOREGROUND: 'yes' })).toBe('TALARIA_WEB_FOREGROUND')
    expect(detectSupervisor({})).toBeNull()
  })
  it('recovers the Agent checkout from the hermes launcher wrapper', () => {
    const dir = scratch()
    const agent = join(dir, 'opt', 'hermes-agent')
    mkdirSync(join(agent, 'venv', 'bin'), { recursive: true })
    writeFileSync(join(agent, 'run_agent.py'), '')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'bin', 'hermes'), `#!/usr/bin/env bash\nexec "${join(agent, 'venv', 'bin', 'hermes')}" "$@"\n`)
    expect(agentDirFromHermesCli({ PATH: join(dir, 'bin') })).toBe(agent)
    writeFileSync(join(dir, 'bin', 'hermes'), `#!${join(agent, 'venv', 'bin', 'python3')}\nprint(1)\n`)
    expect(agentDirFromHermesCli({ PATH: join(dir, 'bin') })).toBe(agent)
    writeFileSync(join(dir, 'bin', 'hermes'), 'not a script')
    expect(agentDirFromHermesCli({ PATH: join(dir, 'bin') })).toBeNull()
  })
  it('waits for /health on the running server and gives up on a closed port', async () => {
    const s = await bootTestServer()
    try {
      expect(await waitForHealth('127.0.0.1', s.running.port, { tls: false, insecureOptIn: false, timeoutMs: 5000, log: () => undefined })).toBe('http')
      const closed = await freePort()
      expect(await waitForHealth('127.0.0.1', closed, { tls: false, insecureOptIn: false, timeoutMs: 600, log: () => undefined })).toBe('')
    } finally { await s.close() }
  })
})

describe('ctl', () => {
  const fakeServe = (script: string): string[] => [process.execPath, '-e', script, '--']
  const stops: (() => Promise<void>)[] = []
  afterEach(async () => { for (const stop of stops.splice(0)) await stop() })

  // Host tools a ctl test may reach are stubs in `<home>/bin` that log their name to `<home>/host-tools.log`, so no test
  // runs the machine's real lsof/ss/launchctl/systemctl (a system-wide lsof can block on an unreachable network mount).
  // The real `ps` stays: daemon ownership checks need it, and it does not touch mounts.
  const hostToolLog = (home: string): string => join(home, 'host-tools.log')
  function stubHostTool(home: string, name: string, body: string): void {
    writeFileSync(join(home, 'bin', name), `#!/bin/sh\necho ${name} >> '${hostToolLog(home)}'\n${body}\n`, { mode: 0o755 })
  }
  const hostToolCalls = (home: string): string[] => (existsSync(hostToolLog(home)) ? readFileSync(hostToolLog(home), 'utf8').split('\n').filter(Boolean) : [])

  function hangHostTool(ctx: CtlContext, name: string, prelude = ''): void {
    ctx.hostToolTimeoutMs = 500
    // exec lets the real timeout kill the sleeper without leaving a grandchild holding the pipe open.
    stubHostTool(ctx.home, name, `${prelude}\nexec sleep 60`)
    vi.mocked(spawnSync).mockClear()
    onTestFinished(() => {
      const { calls, results } = vi.mocked(spawnSync).mock
      const probe = results.find((result, i) => calls[i]?.[0] === name && result.type === 'return' && result.value.error)
      expect(probe?.value).toMatchObject({ signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } })
    })
  }

  function makeCtx(home: string, serveCommand: string[], extraEnv: Record<string, string> = {}): CtlContext & { out: string[]; err: string[] } {
    const out: string[] = []
    const err: string[] = []
    const webRoot = join(home, 'checkout', 'web')
    mkdirSync(webRoot, { recursive: true })
    mkdirSync(join(home, 'bin'), { recursive: true })
    stubHostTool(home, 'launchctl', 'exit 113')
    for (const tool of ['lsof', 'ss', 'systemctl']) stubHostTool(home, tool, 'exit 1')
    return { env: { PATH: `${join(home, 'bin')}:${process.env.PATH ?? ''}`, HOME: home, HERMES_HOME: join(home, '.hermes'), TALARIA_WEB_CTL_ISOLATE_WORKTREE: '0', ...extraEnv }, webRoot, home, serveCommand, log: (l) => out.push(l), warn: (l) => err.push(l), out, err }
  }

  it.each([
    ['legacy port', `${LEGACY_WEB_ENV_PREFIX}PORT=9876`, true],
    ['new port', 'TALARIA_WEB_PORT=9876', true],
    ['new port wins', `${LEGACY_WEB_ENV_PREFIX}PORT=8765 TALARIA_WEB_PORT=9876`, true],
    ['empty new port wins', `${LEGACY_WEB_ENV_PREFIX}PORT=9876 TALARIA_WEB_PORT=`, false],
    ['quoted legacy assignment', `"${LEGACY_WEB_ENV_PREFIX}PORT=9876"`, true],
    ['assignment text inside another value', `"OTHER=value ${LEGACY_WEB_ENV_PREFIX}PORT=9876"`, false],
  ] as const)('detects a restarting systemd unit from %s', (_name, environment, conflict) => {
    const home = scratch()
    try {
      const ctx = makeCtx(home, ['node'])
      writeFileSync(join(home, 'systemd.env'), environment)
      stubHostTool(home, 'systemctl', `case "$*" in *ActiveState*) echo activating;; *Environment*) cat '${join(home, 'systemd.env')}';; esac`)
      expect(systemdConflict(ctx, 9876)).toBe(conflict ? 'unit hermes-webui.service is activating (auto-restart pending on port 9876)' : null)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  it('resolves the ctl files under the Hermes home and parses the launch binding', () => {
    const home = scratch()
    const ctx = makeCtx(home, ['node'])
    const p = ctlPaths(ctx)
    expect(p).toMatchObject({ hermesHome: join(home, '.hermes'), pidFile: join(home, '.hermes', 'webui.pid'), logFile: join(home, '.hermes', 'webui.log'), stateFile: join(home, '.hermes', 'webui.ctl.env'), stateDir: join(home, '.hermes', 'webui'), worktreeMode: false, launchdLabels: ['dev.kil.talaria.web', 'com.parantoux.hermes-webui'] })
    expect(ctlPaths(makeCtx(home, ['node'], { TALARIA_WEB_LOG_FILE: 'rel.log' })).logFile.startsWith('/')).toBe(true)
    expect(ctlPaths(makeCtx(home, ['node'], { TALARIA_WEB_LAUNCHD_LABEL: 'com.example.custom' })).launchdLabels).toEqual(['com.example.custom'])
    expect(parseLaunchBinding(['9001', '--host', '0.0.0.0', '--skip-agent-install', 'x'], {})).toEqual({ host: '0.0.0.0', port: 9001, portExplicit: true, passthrough: ['--skip-agent-install', 'x'] })
    expect(parseLaunchBinding([], { TALARIA_WEB_CTL_PORT_START: '9100' })).toMatchObject({ port: 9100, portExplicit: false })
  })

  it.each([undefined, '-desktop'])('starts a daemon, reports status, refuses a duplicate, and stops it with suffix %s', async (suffix) => {
    const home = scratch()
    const port = await freePort()
    // A stand-in server that honours the launcher argument protocol and answers /health.
    const script = `const http=require('node:http');const port=Number(process.argv[process.argv.indexOf('--host')+2]);http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok',sessions:1,active_streams:0}))}).listen(port,'127.0.0.1');setInterval(()=>{},1000)`
    const ctx = makeCtx(home, fakeServe(script))
    if (suffix) {
      delete ctx.env.HERMES_HOME
      writeFileSync(join(ctx.webRoot, '.env'), `HERMES_DATA_DIR_SUFFIX=${suffix}\n`)
    }
    const code = await runCtl(ctx, ['start', String(port)])
    stops.push(async () => { await runCtl(ctx, ['stop']) })
    expect(code).toBe(0)
    expect(ctx.out.some((l) => l.startsWith('[ctl] Started Talaria Web (PID'))).toBe(true)
    expect(ctx.out).toContain(`TALARIA_WEB_PORT=${String(port)}`)
    const p = ctlPaths(ctx)
    const expectedHome = join(home, `.hermes${suffix ?? ''}`)
    expect(p).toMatchObject({ hermesHome: expectedHome, runtimeRoot: expectedHome, pidFile: join(expectedHome, 'webui.pid'), logFile: join(expectedHome, 'webui.log'), stateFile: join(expectedHome, 'webui.ctl.env'), stateDir: join(expectedHome, 'webui') })
    expect(ctx.env.TALARIA_WEB_STATE_DIR).toBe(join(expectedHome, 'webui'))
    expect(existsSync(p.pidFile)).toBe(true)
    const state = readState(p)
    expect(state).toMatchObject({ REPO_ROOT: ctx.webRoot, HOST: '127.0.0.1', PORT: String(port), LOG_FILE: p.logFile, STATE_DIR: p.stateDir })
    expect(readFileSync(p.pidFile, 'utf8').trim()).toBe(state.PID)
    expect(readFileSync(p.stateFile, 'utf8')).toContain('STARTED_AT=')
    // Second start is a no-op that prints the coordinates.
    ctx.out.length = 0
    expect(await runCtl(ctx, ['start', String(port)])).toBe(0)
    expect(ctx.out[0]).toMatch(/already running/)
    ctx.out.length = 0
    expect(await runCtl(ctx, ['status'])).toBe(0)
    expect(ctx.out[0]).toBe('● talaria-web — running')
    expect(ctx.out.find((l) => l.startsWith('  Health:'))).toBe('  Health:  ok (1 sessions, 0 active streams)')
    ctx.out.length = 0
    expect(await runCtl(ctx, ['stop'])).toBe(0)
    expect(ctx.out).toContain('[ctl] Stopped')
    expect(existsSync(p.pidFile)).toBe(false)
    expect(await portIsBindable('127.0.0.1', port)).toBe(true)
    ctx.out.length = 0
    expect(await runCtl(ctx, ['status'])).toBe(0)
    expect(ctx.out[0]).toBe('● talaria-web — stopped')
  })

  it('stop waits through an orderly shutdown longer than five seconds instead of killing the group', async () => {
    const home = scratch()
    const port = await freePort()
    const drained = join(home, 'drained')
    // Shutdown takes 6 s, inside the worker's 10 s bound and the supervisor's 15 s grace.
    const script = `const http=require('node:http');const port=Number(process.argv[process.argv.indexOf('--host')+2]);const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok',sessions:0,active_streams:0}))}).listen(port,'127.0.0.1');setInterval(()=>{},1000);process.on('SIGTERM',()=>{server.close();setTimeout(()=>{require('node:fs').writeFileSync(${JSON.stringify(drained)},'');process.exit(0)},6000)})`
    const ctx = makeCtx(home, fakeServe(script))
    expect(await runCtl(ctx, ['start', String(port)])).toBe(0)
    stops.push(async () => { await runCtl(ctx, ['stop']) })
    expect(await runCtl(ctx, ['stop'])).toBe(0)
    expect(ctx.err).not.toContain('[ctl] Process did not exit after SIGTERM; sending SIGKILL')
    expect(existsSync(drained)).toBe(true)
    expect(ctx.out).toContain('[ctl] Stopped')
  })

  it('stop, status, and logs resolve the daemon through the checkout .env like start does', async () => {
    const home = scratch()
    const port = await freePort()
    const script = `const http=require('node:http');const port=Number(process.argv[process.argv.indexOf('--host')+2]);http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok',sessions:0,active_streams:0}))}).listen(port,'127.0.0.1');setInterval(()=>{},1000)`
    const ctx = makeCtx(home, fakeServe(script))
    // The checkout .env relocates the Hermes home; every subcommand must read it, not only `start`.
    const relocated = join(home, 'elsewhere')
    mkdirSync(relocated, { recursive: true })
    writeFileSync(join(ctx.webRoot, '.env'), `HERMES_HOME=${relocated}\n`)
    delete ctx.env.HERMES_HOME
    expect(await runCtl(ctx, ['start', String(port)])).toBe(0)
    stops.push(async () => { await runCtl(ctx, ['stop']) })
    expect(existsSync(join(relocated, 'webui.pid'))).toBe(true)
    const fresh = makeCtx(home, fakeServe(script))
    delete fresh.env.HERMES_HOME
    expect(await runCtl(fresh, ['status'])).toBe(0)
    expect(fresh.out[0]).toBe('● talaria-web — running')
    const stopper = makeCtx(home, fakeServe(script))
    delete stopper.env.HERMES_HOME
    expect(await runCtl(stopper, ['stop'])).toBe(0)
    expect(stopper.out).toContain('[ctl] Stopped')
    expect(existsSync(join(relocated, 'webui.pid'))).toBe(false)
    expect(await portIsBindable('127.0.0.1', port)).toBe(true)
  })

  it('refuses to start when a foreign server already answers on the port and warns on stop', async () => {
    const home = scratch()
    const s = await bootTestServer()
    stops.push(() => s.close())
    const ctx = makeCtx(home, fakeServe('setInterval(()=>{},1000)'))
    expect(await runCtl(ctx, ['start', String(s.running.port)])).toBe(2)
    expect(ctx.err[0]).toContain('a live server is already responding on 127.0.0.1:')
    expect(existsSync(ctlPaths(ctx).pidFile)).toBe(false)
    ctx.env.TALARIA_WEB_PORT = String(s.running.port)
    expect(await runCtl(ctx, ['stop'])).toBe(0)
    expect(ctx.err.some((l) => l.includes('NOT managed by talaria-web ctl'))).toBe(true)
    ctx.out.length = 0
    expect(await runCtl(ctx, ['status'])).toBe(0)
    expect(ctx.out[0]).toBe('● talaria-web — running (not managed by talaria-web ctl)')
    expect(hostToolCalls(home)).toContain('lsof')
  })

  it('refuses a foreign server within the host-tool bound when lsof hangs', async () => {
    const home = scratch()
    const s = await bootTestServer()
    stops.push(() => s.close())
    const ctx = makeCtx(home, fakeServe('setInterval(()=>{},1000)'))
    hangHostTool(ctx, 'lsof')
    expect(await runCtl(ctx, ['start', String(s.running.port)])).toBe(2)
    expect(ctx.err[0]).toContain('a live server is already responding on 127.0.0.1:')
    expect(hostToolCalls(home)).toContain('lsof')
  }, 15_000)

  it('keeps a live daemon\'s PID and state files when ps cannot confirm ownership', async () => {
    const home = scratch()
    const port = await freePort()
    const script = `const http=require('node:http');const port=Number(process.argv[process.argv.indexOf('--host')+2]);http.createServer((req,res)=>{res.end('{}')}).listen(port,'127.0.0.1');setInterval(()=>{},1000)`
    const ctx = makeCtx(home, fakeServe(script))
    expect(await runCtl(ctx, ['start', String(port)])).toBe(0)
    stops.push(async () => {
      rmSync(join(home, 'bin', 'ps'), { force: true })
      delete ctx.hostToolTimeoutMs
      await runCtl(ctx, ['stop'])
    })
    const p = ctlPaths(ctx)
    const pid = Number(readState(p).PID)
    hangHostTool(ctx, 'ps')
    const unverified = `[ctl] Could not verify that PID ${String(pid)} is this checkout's Talaria Web (ps did not answer); leaving its PID file in place.`
    for (const command of [['stop'], ['status'], ['start', String(port)]]) {
      ctx.err.length = 0
      expect(await runCtl(ctx, command)).toBe(1)
      expect(ctx.err).toContain(unverified)
      expect(existsSync(p.pidFile) && existsSync(p.stateFile)).toBe(true)
    }
    expect(() => { process.kill(pid, 0) }).not.toThrow()
  }, 30_000)

  it.each([
    ['launchctl', 'launchctl', ''],
    ['systemctl ActiveState', 'systemctl', ''],
    ['systemctl unit port', 'systemctl', 'case "$*" in *ActiveState*) echo activating; exit 0;; esac'],
  ])('refuses to start when a hung %s probe cannot rule out a supervised instance', async (_probe, tool, prelude) => {
    const home = scratch()
    const ctx = makeCtx(home, fakeServe('setInterval(()=>{},1000)'), { TALARIA_WEB_START_GRACE: '1' })
    stops.push(async () => { await runCtl(ctx, ['stop']) })
    hangHostTool(ctx, tool, prelude)
    expect(await runCtl(ctx, ['start', String(await freePort())])).toBe(2)
    expect(ctx.err[0]).toContain(`${tool} did not answer`)
    expect(existsSync(ctlPaths(ctx).pidFile)).toBe(false)
  }, 15_000)

  it('keeps the conservative launchd guard on the default port when lsof hangs and ss is unavailable', () => {
    const home = scratch()
    const ctx = makeCtx(home, ['node'], { TALARIA_WEB_LAUNCHD_LABEL: 'com.example.webui' })
    stubHostTool(home, 'launchctl', `printf '\\tpid = ${String(process.pid)}\\n'`)
    hangHostTool(ctx, 'lsof')
    expect(launchdConflictPid(ctlPaths(ctx), ctx, 8787)).toEqual({ pid: process.pid, label: 'com.example.webui' })
    expect(launchdConflictPid(ctlPaths(ctx), ctx, 18787)).toBeNull()
    expect(hostToolCalls(home).filter((tool) => tool === 'lsof')).toHaveLength(2)
  }, 20_000)

  it('detects a launchd job still under the legacy default label unless a label override is set', () => {
    const home = scratch()
    // Stand-in launchd job (this live test process) on a non-default port. Both host tools are faked so the result does
    // not depend on which of lsof/ss the machine has: launchctl knows only the legacy label, and lsof reports only that
    // pid listening on that port.
    const port = 18787
    const ctx = makeCtx(home, ['node'])
    const custom = makeCtx(home, ['node'], { TALARIA_WEB_LAUNCHD_LABEL: 'com.example.custom' })
    stubHostTool(home, 'launchctl', `case "$2" in */com.parantoux.hermes-webui) printf '\\tpid = ${String(process.pid)}\\n'; exit 0;; esac\nexit 113`)
    stubHostTool(home, 'lsof', `case " $* " in *" -p ${String(process.pid)} -iTCP:${String(port)} "*) exit 0;; esac\nexit 1`)
    expect(launchdConflictPid(ctlPaths(ctx), ctx, port)).toEqual({ pid: process.pid, label: 'com.parantoux.hermes-webui' })
    expect(launchdConflictPid(ctlPaths(custom), custom, port)).toBeNull()
  })

  it('reports a server that dies during the startup grace window', async () => {
    const home = scratch()
    const ctx = makeCtx(home, fakeServe('process.exit(3)'), { TALARIA_WEB_START_GRACE: '1' })
    expect(await runCtl(ctx, ['start', String(await freePort())])).toBe(1)
    expect(ctx.err[0]).toContain('failed to stay running')
    expect(existsSync(ctlPaths(ctx).pidFile)).toBe(false)
    expect(await runCtl(ctx, ['bogus'])).toBe(2)
    expect(await runCtl(ctx, ['logs', '--lines', 'x'])).toBe(2)
  })
})

describe('npm package contents', () => {
  it('ships every tree the installed server resolves through the Web root, including the brand assets', () => {
    // `npm pack --dry-run` runs prepack/postpack, so this checks both the copy set and the `files` allowlist.
    const pkg = join(import.meta.dirname, '..', '..')
    // A stamped release's What's New payload (TAL-1616) ships beside its release stamp; this checkout has neither.
    const announcement = join(pkg, '..', '..', '_whats_new.json')
    const created = !existsSync(announcement)
    if (created) writeFileSync(announcement, readFileSync(join(pkg, '..', '..', '..', 'contracts', 'fixtures', 'whats-new.json')))
    let out: string
    try {
      out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: pkg, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    } finally {
      if (created) rmSync(announcement)
    }
    const files = new Set((JSON.parse(out) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path))
    for (const required of ['LICENSE', 'static/dist/THIRD_PARTY_LICENSES.md', 'static/dist/index.html', 'static/brand/favicon.ico', 'static/brand/brandmark.svg', 'static/brand/favicon-192.png', 'sidecar/agent_dependency.json', 'sidecar/agent_support.json', 'sidecar/agent_importer.json', 'sidecar/talaria_sidecar/__main__.py', 'contract_versions.json', '_whats_new.json']) {
      expect(files.has(required), required).toBe(true)
    }
  })
})
