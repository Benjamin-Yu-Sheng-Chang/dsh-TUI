/** The user's own `claude` on another machine: the native backend, with the
 *  SDK's CLI started and its transcripts read through ssh (shared/ssh.ts). */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { Options, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import type { AgentBackend, BackendLocale } from '../../agent/backend.js'
import { parseJsonl } from '../shared/jsonl.js'
import { connectRemote, quote, sshEnv, type RemoteTarget } from '../shared/ssh.js'
import { loadClaudeTranscript } from './backend.js'
import { CLAUDE_BACKEND_ID, CLAUDE_BACKEND_LABEL, VALIDATED_SDK_VERSION } from './contract.js'
import { buildClaudeEnv } from './process.js'
import { installedSdkVersion, loadClaudeSdk, type ClaudeSdkModule } from './sdk.js'
import { openClaudeSession } from './session/lifecycle.js'
import { claudeText, installClaudeLocale } from './text.js'
import { SAFE_ID } from './transcript-file.js'

/** What the SDK tells its CLI. By name: a credential must never cross. */
const FORWARDED_ENV = [
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_AGENT_SDK_CLIENT_APP', 'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING',
  'CLAUDE_CODE_SDK_READS_SESSION_STATE', 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS',
]
const PROJECTS = '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/'

export async function connectRemoteClaude(target: RemoteTarget, locale: BackendLocale): Promise<AgentBackend> {
  const remote = await connectRemote(target, 'claude', locale, true)
  const query = (sdk: ClaudeSdkModule): ClaudeSdkModule['query'] => input => {
    const spawnClaudeCodeProcess: Options['spawnClaudeCodeProcess'] = ({ args, env, signal }) => {
      const forwarded = FORWARDED_ENV.flatMap(key => env[key] === undefined ? [] : [`${key}=${env[key]}`])
      const child = spawn('ssh', remote.args(input.options?.cwd ?? remote.cwd, ['env', ...forwarded, 'claude', ...args]), { cwd: homedir(), env: sshEnv(), signal, windowsHide: true })
      child.stderr.setEncoding('utf8').on('data', (text: string) => input.options?.stderr?.(text))
      return child
    }
    return sdk.query({ ...input, options: { ...input.options, spawnClaudeCodeProcess } })
  }
  /** Read-only: the CLI on the host writes its own transcripts. */
  const sessionStore: SessionStore = {
    append: () => Promise.reject(new Error('read-only')),
    async load({ sessionId, subpath }) {
      const path = subpath === undefined ? sessionId : `${sessionId}/${subpath}`
      if (!path.split('/').every(part => SAFE_ID.test(part))) return null
      const text = await remote.run(`f=$(ls -t ${PROJECTS}${quote(`${path}.jsonl`)} 2>/dev/null | head -n 1); [ -z "$f" ] || cat "$f"`)
      return text === '' ? null : parseJsonl(text).records as unknown as SessionStoreEntry[]
    },
    async listSubkeys({ sessionId }) {
      if (!SAFE_ID.test(sessionId)) return []
      const names = await remote.run(`for f in ${PROJECTS}${quote(sessionId)}/subagents/*.jsonl; do [ ! -f "$f" ] || basename "$f" .jsonl; done`)
      return names.split('\n').filter(Boolean).map(name => `subagents/${name}`)
    },
  }
  return {
    id: CLAUDE_BACKEND_ID,
    descriptor: { label: `${CLAUDE_BACKEND_LABEL} @ ${target.host}` },
    launch: remote.launch,
    detect: remote.detect,
    async open(requested, local) {
      const directory = remote.directory(requested)
      const host = remote.services(local)
      installClaudeLocale(host.locale)
      const sdk = await loadClaudeSdk().catch(() => { throw new Error(claudeText('claude-sdk-missing', { version: VALIDATED_SDK_VERSION })) })
      const resumed = requested.kind !== 'resume' ? undefined : await loadClaudeTranscript({
        getSessionInfo: (id, options) => sdk.getSessionInfo(id, { ...options, sessionStore }),
        getSessionMessages: (id, options) => sdk.getSessionMessages(id, { ...options, sessionStore }),
        listSubagents: (id, options) => sdk.listSubagents(id, { ...options, sessionStore }),
        getSubagentMessages: (id, agent, options) => sdk.getSubagentMessages(id, agent, { ...options, sessionStore }),
      }, requested, directory, message => host.debug(message))
      return openClaudeSession({
        sdk: { query: query(sdk) },
        cwd: resumed?.cwd ?? directory,
        sessionId: requested.kind === 'resume' ? requested.sessionId : randomUUID(),
        ...(resumed === undefined ? {} : { resume: resumed.replay }),
        start: { mode: 'default', source: 'default' },
        executable: { path: `${target.host}:claude`, source: 'path', version: remote.version },
        env: buildClaudeEnv({ appVersion: host.appVersion, base: {} }),
        host,
        sdkVersion: installedSdkVersion(),
      })
    },
  }
}
