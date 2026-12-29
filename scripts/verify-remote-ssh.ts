/**
 * `dsh-tui --remote <host>`: a remote kernel over ssh stdio. A mock `ssh` runs
 * the remote command in a throwaway "remote" home; no host is ever contacted.
 *   1. target validation and routing (a remote launch never routes locally);
 *   2. ssh argv, quoting, and an environment without local credentials;
 *   3. DSH ACP and agy sessions: directory, turn, resume, resume command;
 *      and native Codex and Claude turns through the real adapters and SDK;
 *   4. preflight failures and foreign directories fail, nothing opens;
 *   5. the channel runs no local shell, reads no local file, lists no local workspace;
 *   6. the launcher rejects what it cannot run remotely and never starts `dsh`.
 * Run after `pnpm compile`: node --import tsx/esm scripts/verify-remote-ssh.ts
 */
import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { BackendHost } from '../src/agent/backend.js'
import type { AgentEvent } from '../src/agent/events.js'
import { connectRemoteAcp } from '../src/backends/acp/remote.js'
import { closeAllCodexHubs } from '../src/backends/codex/index.js'
import { sshArgs } from '../src/backends/shared/ssh.js'
import { createStartingSession } from '../src/agent/starting-session.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { delegatesToProfile, entryKernel } from '../src/hostEntryRoute.js'
import { parseRemoteTarget, readRemoteTarget, remoteBackendId } from '../src/remoteTarget.js'
import { settled, sleep } from './lib/term-test.mjs'

if (process.platform === 'win32') {
  console.log('SKIP verify-remote-ssh: the ssh fixture is a POSIX shell script')
  process.exit(0)
}

let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'verify-remote-ssh-')))
const remoteHome = join(root, 'remote home')
const remoteBin = join(root, 'remote-bin')
const localBin = join(root, 'local-bin')
const project = join(remoteHome, "it's a $(touch pwned) project")
for (const dir of [project, remoteBin, localBin]) mkdirSync(dir, { recursive: true })
const sshLog = join(root, 'ssh.jsonl')
const rpcLog = join(root, 'rpc.jsonl')
const localDsh = join(root, 'local-dsh-ran')
const script = (path: string, body: string): void => { writeFileSync(path, body); chmodSync(path, 0o755) }

// No profile files: macOS's would put this machine's real `codex` and `claude` first.
script(join(root, 'login-shell'), '#!/bin/sh\n[ "$1" = -lc ] && exec /bin/sh -c "$2"\n')
script(join(localBin, 'ssh'), `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(sshLog)}, JSON.stringify({ args, env: process.env, cwd: process.cwd() }) + '\\n')
if (args.at(-2) === 'down') { console.error('ssh: connect to host down port 22: Connection refused'); process.exit(255) }
console.log('Welcome to the remote host')
const child = require('node:child_process').spawn('/bin/sh', ['-c', args.at(-1)], {
  stdio: 'inherit', cwd: ${JSON.stringify(remoteHome)},
  env: { HOME: ${JSON.stringify(remoteHome)}, SHELL: ${JSON.stringify(join(root, 'login-shell'))}, PATH: ${JSON.stringify(`${remoteBin}:/usr/bin:/bin`)} },
})
process.on('SIGTERM', () => child.kill())
child.on('exit', code => process.exit(code ?? 1))
`)
for (const name of ['dsh', 'agy', 'codex', 'claude']) script(join(localBin, name), `#!/bin/sh\necho ran >> '${localDsh}'\nexit 97\n`)
const agent = `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const log = value => appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(value) + '\\n')
log({ boot: process.argv.slice(2), cwd: process.cwd(), name: require('node:path').basename(process.argv[1]) })
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  log({ method: m.method, params: m.params })
  const ok = result => send({ id: m.id, result })
  if (m.method === 'initialize') ok({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, close: {} } }, authMethods: [] })
  else if (m.method === 'session/new') ok({ sessionId: 'remote-1' })
  else if (m.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from afar' } } } })
    ok({ stopReason: 'end_turn' })
  } else if (m.id !== undefined) ok({})
}).on('close', () => process.exit(0))
`
for (const name of ['dsh', 'agy']) script(join(remoteBin, name), agent)
// Native kernels: each asks for one command approval and streams its answer.
const nativeHead = `#!${process.execPath}
const { appendFileSync, readdirSync } = require('node:fs')
if (process.argv[2] === '--version') { console.log('VERSION'); process.exit(0) }
const log = value => appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(value) + '\\n')
log({ boot: process.argv.slice(2), cwd: process.cwd(), env: process.env })
const send = m => process.stdout.write(JSON.stringify(m) + '\\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line); log(m); handle(m) }).on('close', () => process.exit(0))
`
script(join(remoteBin, 'codex'), nativeHead.replace('VERSION', 'codex-cli 0.177.4') + `
const ids = { threadId: 'thread-1', turnId: 'turn-1' }
const thread = { id: 'thread-1', cwd: process.cwd(), status: { type: 'idle' }, name: null, modelProvider: 'openai', turns: [], source: 'vscode' }
const opened = { thread, model: 'gpt-remote', modelProvider: 'openai', cwd: process.cwd(), approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false }, reasoningEffort: 'low' }
const command = { type: 'commandExecution', id: 'exec-1', command: 'uname', cwd: process.cwd(), commandActions: [], status: 'inProgress' }
const image = { type: 'imageView', id: 'image-1', path: ${JSON.stringify(join(localBin, 'ssh'))} }
const replies = { initialize: { userAgent: 'codex/0.177.4', codexHome: process.env.HOME + '/.codex', platformFamily: 'unix', platformOs: 'linux' }, 'config/read': { config: {} }, 'account/read': { account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true }, 'thread/start': opened, 'thread/resume': { ...opened, initialTurnsPage: { data: [], nextCursor: null } }, 'thread/list': { data: [{ ...thread, preview: 'earlier work', createdAt: 1, updatedAt: 2 }], nextCursor: null }, 'turn/start': { turn: { id: 'turn-1', items: [], status: 'inProgress' } } }
function handle(m) {
  if (m.id === 'ask') {
    send({ method: 'item/completed', params: { ...ids, item: { ...command, status: m.result.decision === 'accept' ? 'completed' : 'declined', aggregatedOutput: 'Linux', exitCode: 0 } } })
    send({ method: 'item/started', params: { ...ids, item: image } })
    send({ method: 'item/completed', params: { ...ids, item: image } })
    send({ method: 'item/started', params: { ...ids, item: { type: 'agentMessage', id: 'msg-1', text: '' } } })
    send({ method: 'item/agentMessage/delta', params: { ...ids, itemId: 'msg-1', delta: 'from ' } })
    send({ method: 'item/completed', params: { ...ids, item: { type: 'agentMessage', id: 'msg-1', text: 'from afar' } } })
    return send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } } })
  }
  if (m.id === undefined || m.method === undefined) return
  if (replies[m.method] === undefined) return send({ id: m.id, error: { code: -32601, message: 'unsupported' } })
  send({ id: m.id, result: replies[m.method] })
  if (m.method !== 'turn/start') return
  send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1', items: [], status: 'inProgress' } } })
  const said = { type: 'userMessage', id: 'user-1', clientId: m.params.clientUserMessageId, content: m.params.input }
  for (const method of ['item/started', 'item/completed']) send({ method, params: { ...ids, item: said } })
  send({ method: 'item/started', params: { ...ids, item: command } })
  send({ id: 'ask', method: 'item/commandExecution/requestApproval', params: { ...ids, itemId: 'exec-1', command: 'uname', cwd: process.cwd(), availableDecisions: ['accept', 'decline', 'cancel'] } })
}
`)
script(join(remoteBin, 'claude'), nativeHead.replace('VERSION', '2.1.354 (Claude Code)') + `
const arg = name => { const at = process.argv.findIndex(a => a === name || a.startsWith(name + '=')); return at < 0 ? undefined : process.argv[at].split('=')[1] ?? process.argv[at + 1] }
const session_id = arg('--session-id') ?? arg('--resume')
let n = 0
const say = m => send({ session_id, uuid: '00000000-0000-4000-8000-' + String(++n).padStart(12, '0'), ...m })
const assistant = (id, content) => say({ type: 'assistant', parent_tool_use_id: null, message: { id, type: 'message', role: 'assistant', model: 'claude-remote', content, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
const stream = event => say({ type: 'stream_event', parent_tool_use_id: null, event })
function handle(m) {
  if (m.type === 'control_request') return send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: m.request.subtype === 'initialize' ? { commands: [], models: [{ value: 'default', displayName: 'Default', description: '' }], account: {}, agents: [], output_style: 'default', available_output_styles: [] } : {} } })
  if (m.type === 'user') {
    say({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: [], mcp_servers: [], model: 'claude-remote', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', claude_code_version: '2.1.354', output_style: 'default', skills: [], plugins: [] })
    say({ ...m, isReplay: true })
    assistant('m1', [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'uname' } }])
    return send({ type: 'control_request', request_id: 'ask', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'uname' }, tool_use_id: 'tool-1', permission_suggestions: [] } })
  }
  if (m.type !== 'control_response' || m.response.request_id !== 'ask') return
  say({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: m.response.response.behavior === 'allow' ? 'Linux' : 'denied' }] } })
  stream({ type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', model: 'claude-remote', content: [], usage: { input_tokens: 1, output_tokens: 1 } } })
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from ' } })
  assistant('m2', [{ type: 'text', text: 'from afar' }])
  say({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'from afar', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: [] })
}
`)
type LogRow = { args: string[]; env: Record<string, string>; cwd: string; name: string; boot: string[]; method: string; params: { cwd: string; mcpServers: unknown[]; sessionId: string } }
const read = (path: string): LogRow[] => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const reset = (): void => { for (const path of [sshLog, rpcLog, localDsh]) rmSync(path, { force: true }) }

process.env.PATH = `${localBin}${delimiter}${process.env.PATH}`
const SECRETS = { GEMINI_API_KEY: 'secret-gemini', DEEPSEEK_API_KEY: 'secret-deepseek', ANTHROPIC_API_KEY: 'secret-anthropic', LC_SECRET: 'secret-lc', OPENAI_API_KEY: 'secret-openai', CLAUDE_CODE_OAUTH_TOKEN: 'secret-oauth', CODEX_HOME: '/secret-codex-home' }
Object.assign(process.env, SECRETS)

// ── 1. validation and routing ─────────────────────────────────────────
for (const host of ['build_host', 'user@build_host', 'host.example.org', '10.0.0.4']) check(`host accepted: ${host}`, parseRemoteTarget({ host }).host === host)
for (const host of ['', '-oProxyCommand=x', 'a b', 'a;b', '$(x)', 'ssh://a', 'a:22', 'a\nb', '-l@a', 'a@-b', 'a@b@c']) {
  assert.throws(() => parseRemoteTarget({ host }), /Invalid --remote host/u, JSON.stringify(host))
}
for (const cwd of ['relative', '~other/x', '/a\nb', '/a\0b', '/a\\b', '']) {
  assert.throws(() => parseRemoteTarget({ host: 'a', cwd }), /Invalid --remote-cwd/u, JSON.stringify(cwd))
}
for (const kernel of ['my-custom', 'remote-dsh']) assert.throws(() => parseRemoteTarget({ host: 'a', kernel }), /--remote does not support/u)
check('unsafe hosts, directories and unsupported kernels are rejected', true)
const env = { DSH_TUI_REMOTE_HOST: 'build_host', DSH_TUI_REMOTE_KERNEL: 'dsh' }
check('the remote target outranks a handoff, the Config row and DSH_TUI_BACKEND',
  entryKernel({ ...env, DSH_TUI_BACKEND: 'claude', DSH_TUI_BACKEND_HANDOFF: 'codex' }, { configured: 'claude' }) === 'remote-dsh')
check('a remote launch never delegates to the local DSH profile', !delegatesToProfile('dynamic', env) && delegatesToProfile('dynamic', {}))
assert.throws(() => entryKernel({ DSH_TUI_REMOTE_HOST: '-bad' }), /Invalid --remote host/u)
check('no remote variables: no remote target', readRemoteTarget({}) === undefined)

// ── 2–4. transport and sessions ───────────────────────────────────────
const host: BackendHost = {
  cwd: process.cwd(), locale: () => 'en', debug: () => undefined, warn: () => undefined,
  dataDir: join(root, 'local-data'),
  runTerminalCommand: () => { throw new Error('local terminal command ran') },
  mcpServers: { local: { type: 'stdio', command: 'local-mcp', env: { TOKEN: 'secret-mcp' } } },
} as unknown as BackendHost
for (const [kernel, name, args] of [['dsh', 'dsh', ['--profile', 'acp']], ['acp-agy', 'agy', undefined]] as const) {
  reset()
  const target = parseRemoteTarget({ host: 'build_host', cwd: project.replace(remoteHome, '~'), kernel })
  const backend = await connectRemoteAcp(target, remoteBackendId(target), 'en')
  check(`${kernel}: the preflight resolves the remote directory and starts no agent`, backend.launch?.remote?.cwd === project && read(rpcLog).length === 0)
  await backend.detect(host)
  const session = await backend.open({ kind: 'create', cwd: project }, host)
  const events: AgentEvent[] = [...await session.history()]
  session.subscribe(batch => { events.push(...batch) })
  const result = await session.submit({ text: 'hello', clientMessageId: 'c1' }, 'turn')
  check(`${kernel}: a turn runs on the remote agent`, result.accepted === true && await settled(() => events.some(event => event.type === 'turn.end')) && JSON.stringify(events).includes('from afar'), events)
  const rpc = read(rpcLog)
  check(`${kernel}: the remote command runs in the remote directory`, rpc[0]!.name === name && rpc[0]!.cwd === project && (args === undefined || JSON.stringify(rpc[0]!.boot) === JSON.stringify(args)), rpc[0])
  const created = rpc.find(entry => entry.method === 'session/new')!.params
  check(`${kernel}: session/new names the remote directory and no local MCP server`, created.cwd === project && created.mcpServers.length === 0, created)
  const calls = read(sshLog)
  check(`${kernel}: no credential reaches ssh, its arguments or the agent`, !/secret-/u.test(JSON.stringify([calls, rpc])) && calls.every(call => Object.keys(SECRETS).every(key => !call.env[key])))
  check(`${kernel}: ssh runs without forwarding or prompts, outside the project folder`, calls.every(call =>
    ['-T', '-a', '-x', '-k', 'BatchMode=yes', 'ClearAllForwardings=yes', 'PermitLocalCommand=no'].every(flag => call.args.includes(flag))
    && call.args.at(-3) === '--' && call.args.at(-2) === 'build_host' && call.cwd === realpathSync(homedir())))
  await assert.rejects(backend.open({ kind: 'create', cwd: process.cwd() }, host), /runs on build_host/u)
  await session.dispose()
  const resumed = await backend.open({ kind: 'resume', sessionId: 'remote-1', cwd: project }, host)
  check(`${kernel}: a remote session resumes`, read(rpcLog).some(entry => entry.method === 'session/resume' && entry.params.sessionId === 'remote-1'))
  await resumed.dispose()
  const command = backend.launch!.resumeCommand('remote-1')
  const words = spawnSync('/bin/sh', ['-c', command.replace(/^dsh-tui/u, `printf '%s\\n'`)], { encoding: 'utf8' }).stdout.trim().split('\n')
  check(`${kernel}: the resume command reopens the same remote target`, JSON.stringify(words) === JSON.stringify(['--remote', 'build_host', '--remote-cwd', project, '--backend', kernel, '--resume=remote-1']), words)
  check(`${kernel}: no local agent ran, no local state was written, no path was evaluated`, !existsSync(localDsh) && !existsSync(host.dataDir!) && !existsSync(join(remoteHome, 'pwned')) && !existsSync(join(project, 'pwned')))
}
for (const kernel of ['codex', 'claude'] as const) {
  reset()
  const target = parseRemoteTarget({ host: 'build_host', cwd: project, kernel })
  // The registry reads the target when it loads: one instance per kernel.
  Object.assign(process.env, { DSH_TUI_REMOTE_HOST: 'build_host', DSH_TUI_REMOTE_CWD: project, DSH_TUI_REMOTE_KERNEL: kernel, DSH_TUI_LANG: 'en' })
  const { loadBackend } = await import(`../src/dsh-adapter/backend-registry.js?${kernel}`) as typeof import('../src/dsh-adapter/backend-registry.js')
  for (const key of ['HOST', 'CWD', 'KERNEL']) delete process.env[`DSH_TUI_REMOTE_${key}`]
  const backend = await loadBackend(remoteBackendId(target))
  check(`${kernel}: the native backend keeps its id; the preflight starts no session`, backend.id === kernel && remoteBackendId(target) === kernel && read(rpcLog).length === 0)
  const session = await backend.open({ kind: 'create', cwd: project }, host)
  const events: AgentEvent[] = [...await session.history()]
  session.subscribe(batch => { events.push(...batch) })
  const of = <T extends AgentEvent['type']>(type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type)
  await session.submit({ text: 'hello', clientMessageId: '44444444-4444-4444-8444-444444444444' }, 'turn')
  check(`${kernel}: the remote kernel's approval request reaches the UI`, await settled(() => of('permission.request').length === 1), events)
  check(`${kernel}: nothing continues before the answer`, of('tool.result').length === 0 && of('turn.end').length === 0)
  session.capabilities.permissions!.respond(of('permission.request')[0]!.request.requestId, { kind: 'allow-once' })
  check(`${kernel}: the approved tool runs, the answer streams and the turn ends`, await settled(() => of('turn.end').length === 1)
    && JSON.stringify(of('tool.result')).includes('Linux') && JSON.stringify(events).includes('from afar') && events.some(event => event.type === 'assistant.delta'), events)
  const calls = read(sshLog)
  const rows = read(rpcLog)
  const boot = rows.find(row => row.boot !== undefined)!
  check(`${kernel}: the native protocol runs in the remote directory`, boot.cwd === project
    && (kernel === 'codex' ? boot.boot[0] === 'app-server' : ['--input-format', '--permission-prompt-tool=stdio', `--session-id=${session.ref.sessionId}`].every(flag => boot.boot.includes(flag))), boot)
  check(`${kernel}: no credential, setting file or MCP server of this machine crosses`, !/secret-/u.test(JSON.stringify([calls, rows])) && !boot.boot.some(arg => /^--(?:settings|mcp-config)/u.test(arg)))
  const { capabilities } = session
  check(`${kernel}: this machine's logins, relay channels and files are not offered`, capabilities.channels === undefined && capabilities.auth?.oauthProvider === undefined
    && (await capabilities.inventory!().catch(() => ({ instructionFiles: [] }))).instructionFiles.length === 0 && !/"images":\[\{/u.test(JSON.stringify(events)), events)
  await assert.rejects(async () => backend.open({ kind: 'create', cwd: process.cwd() }, host), /runs on build_host/u)
  await session.dispose()
  if (kernel === 'codex') check('codex: sessions of the host are listed', (await backend.catalog!.list({ cwd: project }))[0]?.id === 'thread-1')
  const id = kernel === 'codex' ? 'thread-1' : '33333333-3333-4333-8333-333333333333'
  if (kernel === 'claude') {
    const dir = join(remoteHome, '.claude', 'projects', '-remote-project')
    mkdirSync(join(dir, id, 'subagents'), { recursive: true })
    const row = { sessionId: id, cwd: project, timestamp: '2026-01-01T00:00:00Z' }
    writeFileSync(join(dir, `${id}.jsonl`), [
      { ...row, type: 'user', uuid: id, parentUuid: null, message: { role: 'user', content: 'earlier question' } },
      { ...row, type: 'assistant', uuid: '22222222-2222-4222-8222-222222222222', parentUuid: id, message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] } },
    ].map(entry => JSON.stringify(entry)).join('\n'))
    writeFileSync(join(dir, id, 'subagents', 'agent-a1.jsonl'), '')
    writeFileSync(join(remoteHome, '.claude', 'outside.jsonl'), JSON.stringify({ ...row, type: 'user', uuid: id, parentUuid: null, message: { role: 'user', content: 'outside' } }))
    await assert.rejects(async () => backend.open({ kind: 'resume', sessionId: '../../outside' }, host), /outside/u)
  }
  reset()
  const resumed = await backend.open({ kind: 'resume', sessionId: id, cwd: project }, host)
  check(`${kernel}: a session of the host resumes`, resumed.ref.sessionId === id && (kernel === 'codex' ? read(rpcLog).some(row => row.method === 'thread/resume')
    : JSON.stringify(await resumed.history()).includes('earlier answer') && read(rpcLog)[0]!.boot.some(arg => arg.includes(id))), read(rpcLog))
  await resumed.dispose()
  await closeAllCodexHubs()
  script(join(remoteBin, kernel), '#!/bin/sh\necho broken install >&2\nexit 3\n')
  await assert.rejects(loadBackend(remoteBackendId(target)), /does not run there \(broken install\)/u)
  check(`${kernel}: a broken remote install fails; no local ${kernel} ever ran`, !existsSync(localDsh) && !existsSync(host.dataDir!))
}
check('the remote command is one quoted argument', sshArgs('h', "a 'b'").at(-1)!.startsWith('exec "$SHELL" -lc '))
reset()
await assert.rejects(connectRemoteAcp({ host: 'build_host', cwd: '/no/such/dir', kernel: 'dsh' }, 'remote-dsh', 'en'), /no such directory: \/no\/such\/dir/u)
await assert.rejects(connectRemoteAcp({ host: 'build_host', kernel: 'acp-qwen' }, 'remote-acp-qwen', 'en'), /not on the login shell's PATH/u)
await assert.rejects(connectRemoteAcp({ host: 'down', kernel: 'dsh' }, 'remote-dsh', 'en'), /Connection refused/u)
check('a missing directory, a missing agent and a dead host fail before anything opens', read(rpcLog).length === 0 && !existsSync(localDsh))

// ── 5. channel guards ─────────────────────────────────────────────────
const decoy = join(root, 'decoy')
mkdirSync(decoy)
writeFileSync(join(decoy, 'secret.txt'), 'local file body')
const observe = async (remoteHost: string | undefined) => {
  const submitted: string[] = []
  const shell: string[] = []
  const base = createStartingSession('remote-dsh', decoy)
  const channel = createChannel({
    on: () => () => undefined,
    get: (name: string) => name === 'shell' ? {
      resolve: (request: { command: string }) => request,
      run: async (request: { command: string }) => { shell.push(request.command); return { stdout: { text: 'ran' }, stderr: { text: '' } } },
    } : undefined,
    logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
  } as never, {
    ...base,
    ref: { backendId: 'remote-dsh', sessionId: 's' }, status: 'idle',
    submit: async (input: unknown) => { submitted.push(JSON.stringify(input)); return { accepted: true } },
  } as never, { model: 'acp', provider: 'remote-dsh', cwd: decoy, activity: false, ...(remoteHost === undefined ? {} : { remoteHost }) })
  try {
    channel.submit('read @secret.txt')
    await settled(() => submitted.length > 0)
    const files = await channel.listFileCandidates('sec', { topK: 5 })
    channel.submit('!echo local')
    channel.submit('!!echo local too')
    await sleep(200) // 固定窗:探针 a refused command must stay unrun
    return { text: submitted[0] ?? '', files: files.length, shell: shell.length, sent: submitted.length, workspaces: (await channel.listWorkspaces()).length, shown: channel.displayCwd }
  } finally {
    channel.releaseContributions()
  }
}
const local = await observe(undefined)
check('control: a local session inlines and completes @files and runs !commands', local.text.includes('local file body') && local.files > 0 && local.shell >= 2, local)
const remote = await observe('build_host')
check('remote: an @path goes out as typed, never as the local file', remote.text.includes('@secret.txt') && !remote.text.includes('local file body'), remote)
check('remote: no local completion, shell or workspace', remote.files === 0 && remote.shell === 0 && remote.sent === 1 && remote.workspaces === 0, remote)
check('remote: the directory is shown with its host', remote.shown === `build_host:${decoy}`, remote)

// ── 6. launcher ───────────────────────────────────────────────────────
const bin = join(import.meta.dirname, '..', 'bin', 'dsh-tui.js')
const launch = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [bin, ...args], {
  encoding: 'utf8', timeout: 60_000,
  env: { PATH: process.env.PATH, HOME: homedir(), DSH_HOME: join(root, 'dsh-home'), DSH_TUI_LANG: 'en', NODE_OPTIONS: '--no-deprecation', ...extra },
})
reset()
for (const [args, expected, extra] of [
  [['--remote'], /--remote needs a value/u],
  [['--remote', '--backend', 'dsh'], /--remote needs a value/u],
  [['--remote-cwd', '/srv'], /needs --remote/u],
  [['--remote', '-oProxyCommand=x'], /needs a value/u],
  [['--remote=-oProxyCommand=x'], /Invalid --remote host/u],
  [['--remote', 'h', '--remote-cwd', 'rel'], /Invalid --remote-cwd/u],
  [['--remote', 'h', '--backend', 'my-custom'], /does not support/u],
  [['--remote', 'h', '/tmp'], /folder on this machine/u],
  [['--remote', 'h', '--patch', 'x.yml'], /cannot be combined/u],
  [['--remote', 'h'], /DSH_TUI_HOST_ENTRY/u, { DSH_TUI_HOST_ENTRY: '0' }],
  [['run', '--remote', 'h', 'hi'], /runs on this machine/u],
  [['safe', '--remote', 'h'], /runs on this machine/u],
] as [string[], RegExp, Record<string, string>?][]) {
  const result = launch(args, extra)
  assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`)
  assert.match(result.stderr, expected, args.join(' '))
}
assert.match(launch(['--remote-cwd', '/srv'], { DSH_TUI_LANG: 'zh' }).stderr, /需要同时指定 --remote/u)
assert.match(launch(['--remote=-x'], { DSH_TUI_LANG: 'zh' }).stderr, /主机 "-x" 无效/u)
check('the launcher rejects unsupported combinations with exit 2, in both languages', read(sshLog).length === 0)
const noTty = launch(['--remote', 'down', '--backend', 'dsh'])
check('a remote launch that cannot start exits non-zero without the local safe mode', noTty.status !== 0 && noTty.status !== null && !/safe mode/iu.test(noTty.stderr), noTty)
check('no launcher path started the local dsh', !existsSync(localDsh), existsSync(localDsh) ? noTty.stderr : undefined)

rmSync(root, { recursive: true, force: true })
console.log(`verify-remote-ssh: ${passed} checks passed`)
