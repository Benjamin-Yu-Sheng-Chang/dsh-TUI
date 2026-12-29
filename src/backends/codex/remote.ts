/** The user's own `codex app-server` on another machine: the native backend
 *  with its child started through ssh (shared/ssh.ts). */
import { homedir } from 'node:os'
import type { AgentBackend, BackendHost, BackendLocale } from '../../agent/backend.js'
import { connectRemote, sshEnv, type RemoteTarget } from '../shared/ssh.js'
import { openCodexBackendSession, prepareCodexRuntime } from './backend.js'
import { createCodexCatalog } from './catalog.js'
import { CODEX_BACKEND_ID, CODEX_BACKEND_LABEL } from './contract.js'
import { memoryCodexPrefs } from './prefs.js'
import { spawnTransport, type TransportOptions } from './rpc/transport.js'

export async function connectRemoteCodex(target: RemoteTarget, locale: BackendLocale): Promise<AgentBackend> {
  const remote = await connectRemote(target, 'codex', locale, true)
  const prefs = memoryCodexPrefs()
  const options = {
    executable: { path: `${target.host}:codex`, source: 'path' as const, version: remote.version },
    env: {},
    prefs,
    hubDeps: {
      transportFactory: (child: TransportOptions) => spawnTransport({
        ...child, executable: 'ssh', args: remote.args(child.cwd, ['codex', ...child.args]), env: sshEnv(), cwd: homedir(),
      }),
    },
  }
  let host: BackendHost = { remote: true, cwd: remote.cwd, locale: () => locale, debug: () => undefined, warn: () => undefined }
  return {
    id: CODEX_BACKEND_ID,
    descriptor: { label: `${CODEX_BACKEND_LABEL} @ ${target.host}` },
    catalog: createCodexCatalog({
      acquire: () => prepareCodexRuntime({ kind: 'create', cwd: remote.cwd }, host, options),
      cwd: () => remote.cwd,
      home: () => undefined,
    }),
    launch: remote.launch,
    detect(local) {
      host = remote.services(local)
      return remote.detect()
    },
    open(requested, local) {
      remote.directory(requested)
      host = remote.services(local)
      return openCodexBackendSession(requested, host, options)
    },
  }
}
