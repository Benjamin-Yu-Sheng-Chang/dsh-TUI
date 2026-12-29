/**
 * A kernel command on another machine, over `ssh -T` stdio: what the ACP,
 * Codex and Claude remote backends share.
 *
 * - Nothing falls back to this machine: no local executable is looked up.
 * - ssh gets an allowlisted environment, so no `SendEnv` rule can carry a
 *   local credential, and agent/X11/port/Kerberos forwarding is off.
 * - BatchMode: ssh must not prompt on the terminal the TUI owns.
 */
import { execFile, type ExecFileException } from 'node:child_process'
import { homedir } from 'node:os'
import type { AgentBackend, BackendHost, BackendLocale, OpenTarget } from '../../agent/backend.js'
import { cleanAgentDiagnostic } from './diagnostics.js'
import { fillTemplate, type TextParams } from './localized-text.js'

export interface RemoteTarget {
  readonly host: string
  readonly cwd?: string
  readonly kernel: string
}

const texts = {
  'no-dir': { zh: '{{host}}：目录不存在：{{cwd}}（--remote-cwd 是 {{host}} 上的路径）', en: '{{host}}: no such directory: {{cwd}} (--remote-cwd is a path on {{host}})' },
  'no-command': { zh: '{{host}}：登录 shell 的 PATH 上没有 "{{command}}"。请在 {{host}} 上安装，或在该账户的登录配置里把它加入 PATH。', en: '{{host}}: "{{command}}" is not on the login shell\'s PATH there. Install it on {{host}} or add it to PATH in that account\'s login profile.' },
  'broken-command': { zh: '{{host}}：无法运行 "{{command}}"（{{detail}}）。', en: '{{host}}: "{{command}}" does not run there ({{detail}}).' },
  'no-ssh': { zh: 'PATH 上找不到 ssh 客户端。', en: 'The ssh client was not found on PATH.' },
  timeout: { zh: '{{host}}：ssh 超时（{{detail}}）。', en: '{{host}}: ssh timed out ({{detail}}).' },
  unreachable: { zh: '{{host}}：ssh 连接检查失败（{{detail}}）。请确认 `ssh -o BatchMode=yes {{host}} true` 无需交互即可成功，且远端登录 shell 类 POSIX。', en: '{{host}}: the ssh connection check failed ({{detail}}). Check that `ssh -o BatchMode=yes {{host}} true` works without a prompt and that the remote login shell is POSIX-like.' },
  'other-dir': { zh: '本会话在 {{host}} 的 {{cwd}} 中运行；要换目录，请用 --remote-cwd 重新启动（请求的目录：{{requested}}）', en: 'This session runs on {{host}} in {{cwd}}; to work in another folder, start again with --remote-cwd (requested: {{requested}})' },
} as const

const SSH_OPTIONS: readonly string[] = [
  '-T', '-a', '-x', '-k',
  '-o', 'BatchMode=yes',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'PermitLocalCommand=no',
  '-o', 'RemoteCommand=none',
  // A master started here would outlive the session and hold its pipes open.
  '-o', 'ControlMaster=no',
  '-o', 'ConnectTimeout=15',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
]

const SSH_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'SSH_AUTH_SOCK',
  // Windows OpenSSH.
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'PROGRAMDATA', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
])

const MARK = '__dsh_tui_remote__'
const RUN_TIMEOUT_MS = 30_000

export const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const quoteCwd = (cwd: string | undefined): string =>
  cwd === undefined || cwd === '~' ? '"$HOME"' : cwd.startsWith('~/') ? `"$HOME"/${quote(cwd.slice(2))}` : quote(cwd)

/** The account's login shell supplies PATH; a plain `sh` then runs the script,
 *  so it need not be valid fish or zsh. */
const remoteCommand = (script: string): string => `exec "$SHELL" -lc ${quote(`exec sh -c ${quote(script)}`)}`

export const sshArgs = (host: string, script: string): string[] => [...SSH_OPTIONS, '--', host, remoteCommand(script)]

/** Every other variable is an explicit unset: launches may be merged over process.env. */
export function sshEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.keys(process.env).map(key => [key, SSH_ENV.has(key.toUpperCase()) ? process.env[key] : undefined]))
}

function runSsh(host: string, script: string): Promise<{ readonly error: ExecFileException | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise(resolve => {
    const options = { cwd: homedir(), env: sshEnv(), timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true }
    execFile('ssh', sshArgs(host, script), options, (error, stdout, stderr) => { resolve({ error, stdout, stderr }) }).stdin?.end()
  })
}

/** Confirm the host, directory and command (and read its version, if asked)
 *  before anything opens. */
export async function connectRemote(target: RemoteTarget, command: string, locale: BackendLocale, readVersion = false) {
  const { host } = target
  const { error, stdout, stderr } = await runSsh(host, [
    `cd -- ${quoteCwd(target.cwd)} 2>/dev/null || { printf '\\n${MARK} nodir\\n'; exit 0; }`,
    `command -v ${quote(command)} >/dev/null 2>&1 || { printf '\\n${MARK} nocommand\\n'; exit 0; }`,
    `printf '\\n${MARK} ok %s\\n' "$(pwd -P)"`,
    ...(readVersion ? [`${quote(command)} --version`] : []),
  ].join('\n'))
  const lines = stdout.split(/\r?\n/u)
  const at = lines.findIndex(line => line.startsWith(`${MARK} `))
  const answer = lines[at]?.slice(MARK.length + 1)
  const fail = (key: keyof typeof texts, params: TextParams = {}): Error => new Error(fillTemplate(texts[key][locale], { host, ...params }))
  if (answer === 'nodir') throw fail('no-dir', { cwd: target.cwd ?? '~' })
  if (answer === 'nocommand') throw fail('no-command', { command })
  if (error?.code === 'ENOENT') throw fail('no-ssh')
  if (error !== null || !answer?.startsWith('ok /')) {
    const detail = stderr.split(/\r?\n/u).map(line => cleanAgentDiagnostic(line)).filter(Boolean).slice(-3).join(' · ') || `ssh exit ${error?.code ?? 0}`
    throw fail(error?.killed === true ? 'timeout' : answer === undefined ? 'unreachable' : 'broken-command', { command, detail })
  }
  const cwd = answer.slice(3)
  /** Directories known to exist on the host: the launch one, and those of
   *  sessions it resumed. Any other may be a path of this machine. */
  const directories = new Set([cwd])
  return {
    cwd,
    version: /\d+\.\d+\.\d+\S*/u.exec(lines.slice(at + 1).join('\n'))?.[0],
    /** ssh arguments that run `argv` in a remote directory. */
    args: (directory: string, argv: readonly string[]): string[] => sshArgs(host, `cd -- ${quote(directory)} && exec ${argv.map(quote).join(' ')}`),
    /** The output of a short script on the host. */
    async run(script: string): Promise<string> {
      const result = await runSsh(host, script)
      if (result.error !== null) throw new Error(`${host}: ${cleanAgentDiagnostic(result.stderr) || result.error.message}`)
      return result.stdout
    },
    /** Where a session opens; a new one only in a known directory. */
    directory(requested: OpenTarget): string {
      const directory = requested.cwd ?? cwd
      if (requested.kind === 'create' && !directories.has(directory)) throw fail('other-dir', { cwd, requested: directory })
      directories.add(directory)
      return directory
    },
    /** Only presentation services cross over: no terminal commands, MCP servers,
     *  credentials, executable override, or data directory of this machine. */
    services: (local: BackendHost): BackendHost => ({
      remote: true,
      cwd,
      locale: () => local.locale(),
      debug: message => local.debug(message),
      warn: message => local.warn(message),
      ...(local.stderr === undefined ? {} : { stderr: (line: string) => local.stderr?.(line) }),
      ...(local.appVersion === undefined ? {} : { appVersion: local.appVersion }),
    }),
    launch: {
      remote: { host, cwd },
      // Nothing about a remote session is remembered on this machine.
      sessionPrefs: () => ({ lastSession: () => undefined, setLastSession: () => undefined, touch: () => undefined, forget: () => undefined }),
      resumeCommand: (sessionId: string) => `dsh-tui --remote ${host} --remote-cwd ${quote(cwd)} --backend ${target.kernel} --resume=${quote(sessionId)}`,
    } satisfies AgentBackend['launch'],
    detect: () => Promise.resolve({ installed: true, cliFound: true, status: 'ready', auth: 'unknown' } as const),
  }
}
