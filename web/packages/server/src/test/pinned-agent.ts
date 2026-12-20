import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { compatibleAgent } from '../release.js'

const webRoot = resolve(import.meta.dirname, '../../../..')

/**
 * The Agent a real-sidecar test runs: `TALARIA_WEB_AGENT_DIR` (and `TALARIA_WEB_PYTHON`) when set, else the active
 * pin's release that `scripts/check-agent-compatibility.py` caches under `$XDG_CACHE_HOME/talaria/agents/<tag>`. Never
 * the account's own `~/.hermes` install, whose version drifts from the pin (TAL-3257). `available` is false when that
 * Agent is not provisioned, so the test skips.
 */
export function pinnedAgent() {
  const env = process.env
  const cache = resolve(env.XDG_CACHE_HOME || resolve(homedir(), '.cache'), 'talaria/agents')
  const agentDir = env.TALARIA_WEB_AGENT_DIR || resolve(cache, String(compatibleAgent(webRoot).releaseTag))
  const python = env.TALARIA_WEB_PYTHON || [resolve(agentDir, '.venv/bin/python'), resolve(agentDir, 'venv/bin/python')].find((p) => existsSync(p)) || ''
  const available = existsSync(resolve(agentDir, 'run_agent.py')) && python !== '' && existsSync(python)
  return { agentDir, python, available, sidecarDir: resolve(webRoot, 'sidecar') }
}
