/** An ACP agent on another machine. Only the transport differs from a local
 *  agent (shared/ssh.ts): session, catalog and translation are shared. */
import { homedir } from 'node:os'
import type { AgentBackend, BackendHost, BackendLocale } from '../../agent/backend.js'
import { connectRemote, sshEnv, type RemoteTarget } from '../shared/ssh.js'
import { createAcpCatalog, type AcpCatalogContext, type AcpDiscovery } from './catalog.js'
import { ACP_PRESETS } from './manifest.js'
import type { AcpLaunch } from './rpc.js'
import { openAcpSession } from './session.js'

/** DSH's own ACP profile: an automation surface, not the native DSH kernel. */
const DSH_ACP = { label: 'DSH', command: 'dsh', args: ['--profile', 'acp'] } as const

/** Check the remote side, then hand back a backend bound to it. */
export async function connectRemoteAcp(target: RemoteTarget, id: string, locale: BackendLocale): Promise<AgentBackend> {
  const agent = target.kernel === 'dsh' ? DSH_ACP : ACP_PRESETS.find(preset => `acp-${preset.key}` === target.kernel)
  if (agent === undefined) throw new Error(`no remote ACP agent for "${target.kernel}"`)
  const { host } = target
  const remote = await connectRemote(target, agent.command, locale)
  const discovery: AcpDiscovery = {}
  const launchIn = (directory: string): AcpLaunch => ({
    command: 'ssh',
    args: remote.args(directory, [agent.command, ...agent.args]),
    cwd: homedir(),
    env: sshEnv(),
  })
  let context: AcpCatalogContext | undefined
  // Never a preset's own key as `agentKey`: `agy` would enter its local API-key
  // and preference handling.
  const contextFor = (local: BackendHost): AcpCatalogContext =>
    context ??= { launch: launchIn(remote.cwd), agentKey: target.kernel, discovery, host: remote.services(local) }
  const catalog = createAcpCatalog(id, () => context)
  return {
    id,
    descriptor: { label: `${agent.label} (ACP) @ ${host}` },
    get catalog() { return context === undefined ? undefined : catalog },
    launch: remote.launch,
    detect(local) {
      contextFor(local)
      return remote.detect()
    },
    async open(requested, local) {
      const directory = remote.directory(requested)
      const launch = launchIn(directory)
      const startup: string[] = []
      try {
        return await openAcpSession(id, launch, { ...requested, cwd: directory }, contextFor(local).host, target.kernel, discovery, {
          resolveLaunch: () => launch,
          onStartupStderr: line => { startup.push(line) },
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error([`${host}: ${reason}`, ...startup.slice(-3)].join(' · '), { cause: error })
      }
    },
  }
}
