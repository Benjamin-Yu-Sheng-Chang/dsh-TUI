/**
 * The remote session target of `dsh-tui --remote <host>`: validation, plus the
 * environment that carries it from the launcher to the entry and `/restart`
 * replacements. Pure: nothing here opens a connection.
 *
 * Every consumer fails closed. A launch that asked for a remote kernel must
 * end in an error, never in a kernel started on this machine.
 */
import { ACP_BUILTIN_PRESET_IDS } from './adapter/ports/acp-backends.js'
import { isBackendIdSyntax, type BackendId } from './agent/backend-manifest.js'

export const REMOTE_HOST_ENV = 'DSH_TUI_REMOTE_HOST'
export const REMOTE_CWD_ENV = 'DSH_TUI_REMOTE_CWD'
export const REMOTE_KERNEL_ENV = 'DSH_TUI_REMOTE_KERNEL'

export interface RemoteTarget {
  /** ssh destination: a `~/.ssh/config` alias, host name, or `user@host`. */
  readonly host: string
  /** Absolute, `~` or `~/…` on the remote host; absent = its home directory. */
  readonly cwd?: string
  /** `dsh` (served by `dsh --profile acp`), the native `claude` or `codex`, or
   *  a built-in ACP preset id. */
  readonly kernel: string
}

const REMOTE_KERNELS: readonly string[] = ['dsh', 'claude', 'codex', ...ACP_BUILTIN_PRESET_IDS]
const HOST = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*$/u

/** Validate one requested target; throws with a message fit for the terminal. */
export function parseRemoteTarget(
  input: { readonly host: string; readonly cwd?: string | undefined; readonly kernel?: string | undefined },
  lang: 'zh' | 'en' = 'en',
): RemoteTarget {
  const { host, cwd, kernel = 'dsh' } = input
  const fail = (zh: string, en: string): never => { throw new Error(lang === 'zh' ? zh : en) }
  const supported = REMOTE_KERNELS.join(', ')
  if (host.length > 255 || !HOST.test(host)) {
    fail(
      `--remote 主机 ${JSON.stringify(host)} 无效：请用 ~/.ssh/config 别名、主机名或 user@host（端口、IPv6 地址与跳板机写在 ~/.ssh/config）。`,
      `Invalid --remote host ${JSON.stringify(host)}: use a ~/.ssh/config alias, a host name or user@host (set ports, IPv6 addresses and jump hosts in ~/.ssh/config).`,
    )
  }
  if (!REMOTE_KERNELS.includes(kernel)) {
    fail(
      `--remote 不支持 --backend ${JSON.stringify(kernel)}。可用：${supported}。`,
      `--remote does not support --backend ${JSON.stringify(kernel)}. Supported: ${supported}.`,
    )
  }
  if (cwd === undefined) return { host, kernel }
  // A backslash or control character does not survive every login shell's quoting.
  if (!(cwd.startsWith('/') || cwd === '~' || cwd.startsWith('~/')) || /[\p{Cc}\\]/u.test(cwd)) {
    fail(
      `--remote-cwd ${JSON.stringify(cwd)} 无效：请用远端绝对路径或加引号的 '~/路径'，不能含反斜杠或控制字符。`,
      `Invalid --remote-cwd ${JSON.stringify(cwd)}: use an absolute remote path or a quoted '~/path', without backslashes or control characters.`,
    )
  }
  return { host, cwd, kernel }
}

/** The target this process was launched with. Throws on a damaged one. */
export function readRemoteTarget(env: NodeJS.ProcessEnv = process.env): RemoteTarget | undefined {
  const host = env[REMOTE_HOST_ENV]
  return host === undefined ? undefined : parseRemoteTarget({ host, cwd: env[REMOTE_CWD_ENV], kernel: env[REMOTE_KERNEL_ENV] })
}

/** Registry id of the remote backend. A native kernel keeps its id, with the
 *  local loader replaced; ACP ones get their own, so they never share a local
 *  backend's remembered session, mount claims or data directory. */
export function remoteBackendId(target: RemoteTarget): BackendId {
  const id = ['claude', 'codex'].includes(target.kernel) ? target.kernel : `remote-${target.kernel}`
  if (!isBackendIdSyntax(id)) throw new Error(`Invalid remote backend id: ${id}`)
  return id
}
