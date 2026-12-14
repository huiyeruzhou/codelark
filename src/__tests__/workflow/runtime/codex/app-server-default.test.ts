import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { codexLocalAppServerEndpoint, inspectCodexLocalAppServerDrift, prepareCodexLocalAppServer, recoverDrainingCodexLocalAppServer, closeCodexLocalAppServers, localAppServerInvocation, getCodexLocalAppServerStatuses } from '../../../../runtime/codex/app-server-local.js';
import { prepareCodexAppServerSession, closeCodexAppServerSessions, getCodexAppServerServiceStatuses } from '../../../../runtime/codex/app-server-registry.js';
import { CodexAppServerClient, isCodexServerDrainingError } from '../../../../runtime/codex/app-server-client.js';
import { CodexAppServerLifecycle } from '../../../../runtime/codex/app-server-lifecycle.js';

const execFileAsync = promisify(execFile);

test('Windows private endpoints stay below the OS dynamic reservation range and remain stable', () => {
  for (let index = 0; index < 100; index += 1) {
    const home = path.join(os.tmpdir(), `codelark-port-${index}`);
    const endpoint = codexLocalAppServerEndpoint(home, 'win32');
    const url = new URL(endpoint);
    assert.equal(url.hostname, '127.0.0.1');
    assert(Number(url.port) >= 1024 && Number(url.port) < 49152);
    assert.equal(codexLocalAppServerEndpoint(home, 'win32'), endpoint);
  }
});

function fixture(t: TestContext, mode = 'ok') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-local-fixture-'));
  const executable = path.join(root, 'codex.mjs');
  const log = path.join(root, 'requests.jsonl');
  fs.writeFileSync(log, '');
  const stateFile = path.join(root, 'threads.json');
  const env: NodeJS.ProcessEnv = { ...process.env, CODELARK_CODEX_APP_SERVER: '1', CODELARK_CODEX_DESKTOP_REMOTE: '0', CODELARK_CODEX_CLI_PATH: executable };
  const source = `import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const { WebSocketServer } = createRequire(import.meta.url)(${JSON.stringify(createRequire(import.meta.url).resolve('ws'))});
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const record = (data) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, ...data }) + '\\n');
if (args.includes('--help')) {
  record({ help: true });
  if (mode === 'no-app-server') { console.error("error: unrecognized subcommand 'app-server'"); process.exit(2); }
  if (mode === 'broken-help') { console.error('mock authentication failure'); process.exit(1); }
  console.log('Usage: codex app-server [OPTIONS]' + (mode === 'no-listen' ? '' : '\\n  --listen <URL>'));
  process.exit(0);
}
if (mode === 'startup-failure') { console.error('mock invalid configuration'); process.exit(23); }
if (mode === 'delayed-start') await new Promise(r => setTimeout(r, 500));
const endpoint = args[args.indexOf('--listen') + 1];
record({ started: endpoint, args, cwd: process.cwd(), bridgeKeySelected: process.env.CODEX_API_KEY === 'fixture-bridge-key' && process.env.OPENAI_API_KEY === 'fixture-bridge-key' });
const threads = fs.existsSync(${JSON.stringify(stateFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8')) : {};
const server = http.createServer();
const wss = new WebSocketServer({ server });
wss.on('connection', socket => socket.on('message', data => {
  const m = JSON.parse(String(data)); record(m);
  if (m.method === 'fixture/exit') process.exit(7);
  if (m.id === undefined) return;
  const reply = result => socket.send(JSON.stringify({ id: m.id, result }));
  if (mode === 'rpc-error') { socket.send(JSON.stringify({ id: m.id, error: { code: -32000, message: 'fixture permission denied' } })); return; }
  if (m.method === 'initialize') reply({ codexHome: mode === 'wrong-home' ? ${JSON.stringify(path.join(root, 'other-home'))} : process.env.CODEX_HOME });
  else if (m.method === 'thread/loaded/list') reply({ data: Object.keys(threads) });
  else if (m.method === 'config/read') reply({ config: { cli_auth_credentials_store: mode === 'persistent-auth' ? 'file' : 'ephemeral' }, cwd: process.cwd() });
  else if (m.method === 'account/login/start' && mode === 'login-error') socket.send(JSON.stringify({ id: m.id, error: { code: -32000, message: 'mock login rejected' } }));
  else if (m.method === 'thread/start') {
    if (mode === 'drain-orphan' && fs.existsSync(${JSON.stringify(path.join(root, 'draining.flag'))})) {
      socket.send(JSON.stringify({ id: m.id, error: { code: -32600, message: 'Server is draining; retry after reconnecting' } }));
      return;
    }
    const thread = { id: 'thread-' + Object.keys(threads).length, turns: [] };
    threads[thread.id] = thread; fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(threads)); reply({ thread });
  } else if (['thread/resume', 'thread/read'].includes(m.method)) {
    if (mode === 'drain-orphan' && m.method === 'thread/resume' && fs.existsSync(${JSON.stringify(path.join(root, 'draining.flag'))})) {
      socket.send(JSON.stringify({ id: m.id, error: { code: -32600, message: 'Server is draining; retry after reconnecting' } }));
      return;
    }
    reply({ thread: threads[m.params.threadId] });
  }
  else reply({ status: 'unsubscribed' });
}));
if (endpoint.startsWith('unix://')) {
  const entry = endpoint.slice(7);
  if (mode === 'symlink-socket') {
    const target = entry + '.' + process.pid;
    server.listen(target, () => fs.symlinkSync(target, entry));
  } else server.listen(entry);
}
else { const url = new URL(endpoint); server.listen(Number(url.port), url.hostname); }
process.on('SIGTERM', () => {
  if (mode === 'drain-orphan' && fs.existsSync(${JSON.stringify(path.join(root, 'draining.flag'))})) {
    // Simulate Codex 0.163 app-server lingering in draining state after SIGTERM.
    return;
  }
  for (const s of wss.clients) s.terminate(); server.close(() => process.exit(0));
});
`;
  fs.writeFileSync(executable, source);
  const endpoint = codexLocalAppServerEndpoint(root);
  t.after(async () => {
    await closeCodexAppServerSessions();
    if (endpoint.startsWith('unix://')) fs.rmSync(path.dirname(endpoint.slice(7)), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, executable, env, endpoint, source,
    // The child may have opened the log without completing its next record yet.
    records: () => fs.readFileSync(log, 'utf8').split('\n').slice(0, -1).map((s) => JSON.parse(s)),
    prepare: () => prepareCodexLocalAppServer({ executable, env, codelarkHome: root }) };
}

test('default registry selects one private backend without an endpoint and restores pinned threads after shutdown', async (t) => {
  const f = fixture(t);
  const keys = ['CODELARK_CODEX_CLI_PATH', 'CODELARK_CODEX_APP_SERVER', 'CODELARK_CODEX_DESKTOP_REMOTE', 'CODELARK_CODEX_APP_SERVER_URL'] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, f.env); delete process.env.CODELARK_CODEX_APP_SERVER_URL;
  t.after(() => { for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } });
  const [a, b] = await Promise.all(['default-a', 'default-b'].map((sessionId) => prepareCodexAppServerSession({ sessionId })));
  assert(a && b);
  assert.equal(a.endpoint, codexLocalAppServerEndpoint()); assert.equal(b.endpoint, a.endpoint);
  assert.notEqual(a.threadId, b.threadId);
  const service = getCodexAppServerServiceStatuses().find((s) => s.endpoint === a.endpoint)!;
  assert.equal(service.state, 'running'); assert.equal(service.owner, 'bridge'); assert.equal(service.connection, 'ready');
  assert.equal(service.pid, f.records().find((m) => m.started).pid);
  assert(service.startedAt); assert(service.updatedAt);
  assert.deepEqual(service.sessionIds, ['default-a', 'default-b']);
  assert.equal(f.records().filter((m) => m.started).length, 1);
  const otherClient = await CodexAppServerClient.connect(a.endpoint); otherClient.close();
  await a.lifecycle.refresh(a.threadId);
  assert.equal(f.records().filter((m) => m.started).length, 1);
  const inherited = await prepareCodexAppServerSession({ sessionId: 'default-inherited', endpoint: a.endpoint });
  assert(inherited); assert.notEqual(inherited.threadId, a.threadId);
  await closeCodexAppServerSessions();
  assert.equal(getCodexAppServerServiceStatuses().find((s) => s.endpoint === a.endpoint)?.state, 'stopped');
  process.env.CODELARK_CODEX_APP_SERVER = '0';
  const restored = await prepareCodexAppServerSession({ sessionId: 'default-a', threadId: a.threadId });
  assert(restored); assert.equal(restored.threadId, a.threadId); assert.equal(restored.endpoint, a.endpoint);
  assert.equal(f.records().filter((m) => m.started).length, 2);
  const restarted = getCodexAppServerServiceStatuses().find((s) => s.endpoint === a.endpoint)!;
  assert.equal(restarted.state, 'running'); assert.notEqual(restarted.pid, service.pid);
  assert.equal(f.records().filter((m) => m.method === 'thread/start').length, 3);
  const restoredInherited = await prepareCodexAppServerSession({ sessionId: 'default-inherited' });
  assert(restoredInherited); assert.equal(restoredInherited.endpoint, a.endpoint); assert.equal(restoredInherited.threadId, inherited.threadId);
  assert(f.records().some((m) => m.method === 'thread/resume' && m.params.threadId === a.threadId));
  assert.equal(await prepareCodexAppServerSession({ sessionId: 'opt-out-new' }), undefined);
  process.env.CODELARK_CODEX_APP_SERVER = '1';
  const migrated = await prepareCodexAppServerSession({ sessionId: 'legacy-id', threadId: b.threadId });
  assert(migrated); assert.equal(migrated.threadId, b.threadId);
  await closeCodexAppServerSessions();
  fs.writeFileSync(f.executable, f.source.replace("const mode = \"ok\"", "const mode = \"no-listen\""));
  await assert.rejects(prepareCodexAppServerSession({ sessionId: 'default-a' }), /未回退/);
  assert.equal(f.records().filter((m) => m.started).length, 2);
  if (a.endpoint.startsWith('unix://')) fs.rmSync(path.dirname(a.endpoint.slice(7)), { recursive: true, force: true });
});

for (const mode of ['ok', 'symlink-socket']) test(`concurrent prepares and external reuse preserve ownership (${mode})`, { skip: mode === 'symlink-socket' && process.platform === 'win32' }, async (t) => {
  const f = fixture(t, mode);
  assert.deepEqual(await Promise.all([f.prepare(), f.prepare(), f.prepare()]), [f.endpoint, f.endpoint, f.endpoint]);
  if (mode === 'symlink-socket') {
    assert(fs.lstatSync(f.endpoint.slice(7)).isSymbolicLink());
    assert(fs.statSync(f.endpoint.slice(7)).isSocket());
  }
  const module = new URL('../../../../runtime/codex/app-server-local.ts', import.meta.url).href;
  const script = `import { prepareCodexLocalAppServer, closeCodexLocalAppServers, getCodexLocalAppServerStatuses } from ${JSON.stringify(module)};
const endpoint = await prepareCodexLocalAppServer({ executable: 'must-not-execute', env: process.env, codelarkHome: ${JSON.stringify(f.root)} });
await closeCodexLocalAppServers(); console.log(JSON.stringify({ endpoint, status: getCodexLocalAppServerStatuses()[0] }));`;
  const result = await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env: f.env });
  const reused = JSON.parse(result.stdout.trim());
  assert.equal(reused.endpoint, f.endpoint);
  assert.equal(reused.status.owner, 'external'); assert.equal(reused.status.state, 'unknown');
  assert.equal(reused.status.pid, undefined, 'another Bridge cannot claim ownership of the live process');
  const client = await CodexAppServerClient.connect(f.endpoint); client.close();
  assert.equal(f.records().filter((m) => m.started).length, 1);
  await closeCodexLocalAppServers();
  await assert.rejects(CodexAppServerClient.connect(f.endpoint));
  if (f.endpoint.startsWith('unix://')) assert.throws(() => fs.lstatSync(f.endpoint.slice(7)), { code: 'ENOENT' });
});

for (const mode of ['no-app-server', 'no-listen'] as const) test(`only definite unsupported CLI falls back: ${mode}`, async (t) => {
  const f = fixture(t, mode); assert.equal(await f.prepare(), undefined);
  assert.equal(f.records().some((m) => m.started), false);
  const status = getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)!;
  assert.equal(status.state, 'unsupported'); assert.equal(status.pid, undefined);
});

for (const mode of ['broken-help', 'startup-failure', 'rpc-error', 'wrong-home'] as const) test(`does not disguise ${mode} as unsupported`, async (t) => {
  const f = fixture(t, mode); await assert.rejects(f.prepare());
  const status = getCodexAppServerServiceStatuses().find((s) => s.endpoint === f.endpoint)!;
  assert.equal(status.state, 'failed'); assert(status.error);
  assert(!JSON.stringify(status).includes('mock invalid configuration'));
});

for (const mode of ['persistent-auth', 'login-error'] as const) test(`private key injection fails closed for ${mode}`, async (t) => {
  const f = fixture(t, mode); f.env.CODELARK_CODEX_API_KEY = 'fixture-bridge-key';
  await assert.rejects(f.prepare(), mode === 'persistent-auth' ? /未启用内存认证/ : /mock login rejected/);
  if (mode === 'persistent-auth') assert.equal(f.records().some((m) => m.method === 'account/login/start'), false);
  await assert.rejects(CodexAppServerClient.connect(f.endpoint));
});

test('reusing an existing backend does not replace its authentication', async (t) => {
  const f = fixture(t); await f.prepare();
  f.env.CODELARK_CODEX_API_KEY = 'fixture-new-key';
  assert.equal(await f.prepare(), f.endpoint);
  assert.equal(f.records().some((m) => m.method === 'account/login/start'), false);
});

test('without an explicit key startup preserves Codex provider and authentication selection', async (t) => {
  const f = fixture(t);
  for (const key of ['CODELARK_CODEX_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY']) delete f.env[key];
  await f.prepare();
  const started = f.records().find((m) => m.started);
  assert(!started.args.some((arg: string) => /model_provider|auth|env_key/.test(arg)));
  assert.equal(f.records().some((m) => m.method === 'account/login/start'), false);
});

test('owned backend keeps a stable cwd after the launching release directory is removed', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  const release = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-replaced-release-'));
  const stableHome = path.join(f.root, 'home');
  fs.mkdirSync(stableHome);
  f.env.HOME = stableHome;
  f.env.USERPROFILE = stableHome;
  const originalCwd = process.cwd();
  try {
    process.chdir(release);
    await f.prepare();
  } finally {
    process.chdir(originalCwd);
  }
  fs.rmSync(release, { recursive: true, force: true });

  const started = f.records().find((record) => record.started);
  assert.equal(started.cwd, fs.realpathSync(stableHome));
  const client = await CodexAppServerClient.connect(f.endpoint);
  try {
    const result = await client.request<{ cwd: string }>('config/read');
    assert.equal(result.cwd, fs.realpathSync(stableHome));
  } finally { client.close(); }
});

test('a different CODEX_HOME is rejected while prepare is in flight and after it is ready', async (t) => {
  const f = fixture(t);
  const pending = f.prepare();
  const wrong = () => prepareCodexLocalAppServer({ executable: f.executable, env: { ...f.env, CODEX_HOME: path.join(f.root, 'other') }, codelarkHome: f.root });
  await assert.rejects(wrong(), /CODEX_HOME/); await pending;
  await assert.rejects(wrong(), /CODEX_HOME/);
  assert.equal(f.records().filter((m) => m.started).length, 1);
  const status = getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)!;
  assert.equal(status.state, 'running', 'a rejected probe must not claim the owned child failed');
  assert.equal(status.pid, f.records().find((m) => m.started).pid);
  assert.match(status.error!, /服务连接失败.*CODEX_HOME/);
  await f.prepare();
  assert.equal(getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)?.error, undefined);
});

for (const mode of ['no-listen', 'startup-failure'] as const) test(`default registry exposes ${mode} before any thread exists`, async (t) => {
  const f = fixture(t, mode);
  const keys = ['CODELARK_CODEX_CLI_PATH', 'CODELARK_CODEX_APP_SERVER', 'CODELARK_CODEX_DESKTOP_REMOTE', 'CODELARK_CODEX_APP_SERVER_URL'] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) { if (f.env[key] === undefined) delete process.env[key]; else process.env[key] = f.env[key]; }
  delete process.env.CODELARK_CODEX_APP_SERVER_URL;
  t.after(() => { for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } });
  const pending = prepareCodexAppServerSession({ sessionId: `service-${mode}` });
  if (mode === 'no-listen') assert.equal(await pending, undefined);
  else await assert.rejects(pending);
  const status = getCodexAppServerServiceStatuses().find((s) => s.endpoint === codexLocalAppServerEndpoint())!;
  assert.equal(status.state, mode === 'no-listen' ? 'unsupported' : 'failed');
  assert.deepEqual(status.sessionIds, [`service-${mode}`]);
  assert.equal(status.connection, 'unknown');
  assert.equal(f.records().some((m) => m.method === 'thread/start'), false);
});

test('shutdown during delayed startup cancels preparation and does not leave a listener', async (t) => {
  const f = fixture(t, 'delayed-start');
  const pending = f.prepare();
  const rejected = assert.rejects(pending, /Bridge 已关闭/);
  while (!f.records().some((m) => m.help)) await new Promise((r) => setTimeout(r, 5));
  await closeCodexLocalAppServers(); await rejected;
  await assert.rejects(CodexAppServerClient.connect(f.endpoint));
});

test('private startup status is observable before readiness and status reads do not spawn or issue RPCs', async (t) => {
  const f = fixture(t, 'delayed-start');
  const pending = f.prepare();
  const status = () => getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)!;
  assert.equal(status().state, 'starting');
  await pending;
  const before = f.records().length;
  assert.equal(status().state, 'running'); assert(status().pid);
  status().state = 'failed';
  for (let i = 0; i < 10; i++) getCodexAppServerServiceStatuses();
  assert.equal(status().state, 'running'); assert.equal(f.records().length, before);
  await closeCodexLocalAppServers();
  assert.equal(status().state, 'stopped');
});

for (const mode of ['ok', 'symlink-socket']) test(`unexpected owned child exit permits same-address reconnect (${mode})`, { skip: mode === 'symlink-socket' && process.platform === 'win32' }, async (t) => {
  const f = fixture(t, mode); await f.prepare();
  const target = mode === 'symlink-socket' ? fs.realpathSync(f.endpoint.slice(7)) : undefined;
  const client = await CodexAppServerClient.connect(f.endpoint);
  const before = await client.request<{ thread: { id: string } }>('thread/start');
  await assert.rejects(client.request('fixture/exit')); client.close();
  for (let i = 0; i < 100 && getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)?.state !== 'failed'; i++) await new Promise((r) => setTimeout(r, 5));
  const failed = getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)!;
  assert.equal(failed.state, 'failed'); assert.match(failed.error!, /7/);
  assert.equal(await f.prepare(), f.endpoint);
  if (target) {
    assert(fs.lstatSync(target).isSocket(), 'Bridge must not unlink Codex-managed target sockets');
    assert.notEqual(fs.realpathSync(f.endpoint.slice(7)), target, 'the restarted child publishes its own listener');
  }
  const resumed = await CodexAppServerClient.connect(f.endpoint);
  try {
    const after = await resumed.request<{ thread: { id: string } }>('thread/resume', { threadId: before.thread.id });
    assert.equal(after.thread.id, before.thread.id);
  } finally { resumed.close(); }
  assert.equal(f.records().filter((m) => m.started).length, 2);
  const restarted = getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)!;
  assert.equal(restarted.state, 'running'); assert.notEqual(restarted.pid, failed.pid); assert.equal(restarted.error, undefined);
});

for (const mode of ['ok', 'symlink-socket']) test(`a new Bridge recovers a killed Bridge and backend without losing the thread (${mode})`, { skip: process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const f = fixture(t, mode);
  const marker = path.join(f.root, 'ready.json');
  const localModule = new URL('../../../../runtime/codex/app-server-local.ts', import.meta.url).href;
  const clientModule = new URL('../../../../runtime/codex/app-server-client.ts', import.meta.url).href;
  const script = `import fs from 'node:fs';
import { prepareCodexLocalAppServer, getCodexLocalAppServerStatuses } from ${JSON.stringify(localModule)};
import { CodexAppServerClient } from ${JSON.stringify(clientModule)};
const endpoint = await prepareCodexLocalAppServer({ executable: ${JSON.stringify(f.executable)}, env: process.env, codelarkHome: ${JSON.stringify(f.root)} });
const client = await CodexAppServerClient.connect(endpoint);
const { thread } = await client.request('thread/start');
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ thread, pid: getCodexLocalAppServerStatuses()[0].pid }));
process.kill(process.pid, 'SIGKILL');`;
  await assert.rejects(execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env: f.env }),
    (error: any) => error.signal === 'SIGKILL');
  const original = JSON.parse(fs.readFileSync(marker, 'utf8'));
  t.after(() => { try { process.kill(original.pid, 'SIGKILL'); } catch {} });
  // The surviving listener must be reused even though its Bridge is gone.
  assert.equal(await f.prepare(), f.endpoint);
  assert.equal(f.records().filter(record => record.started).length, 1);
  const target = mode === 'symlink-socket' ? fs.realpathSync(f.endpoint.slice(7)) : undefined;
  process.kill(original.pid, 'SIGKILL');
  for (let i = 0; ; i++) {
    try { const client = await CodexAppServerClient.connect(f.endpoint); client.close(); }
    catch { break; }
    assert(i < 100, 'killed backend must stop listening');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert(fs.lstatSync(f.endpoint.slice(7)), 'crashed Bridge could not clean its endpoint');
  assert.equal(await f.prepare(), f.endpoint);
  const client = await CodexAppServerClient.connect(f.endpoint);
  try {
    const resumed = await client.request<{ thread: { id: string } }>('thread/resume', { threadId: original.thread.id });
    assert.equal(resumed.thread.id, original.thread.id);
  } finally { client.close(); }
  assert.equal(f.records().filter(record => record.started).length, 2);
  if (target) assert(fs.lstatSync(target).isSocket(), 'never delete the Codex-managed destination');
});

for (const mode of ['ok', 'symlink-socket']) test(`exited owner does not delete a replaced endpoint (${mode})`, { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t, mode); await f.prepare();
  const client = await CodexAppServerClient.connect(f.endpoint);
  const socket = f.endpoint.slice(7);
  fs.renameSync(socket, socket + '.original');
  if (mode === 'symlink-socket') {
    fs.writeFileSync(socket + '.replacement', 'replacement');
    fs.symlinkSync(socket + '.replacement', socket);
  } else fs.writeFileSync(socket, 'replacement');
  const replacement = fs.lstatSync(socket);
  await assert.rejects(client.request('fixture/exit')); client.close();
  await closeCodexLocalAppServers();
  assert.equal(fs.readFileSync(socket, 'utf8'), 'replacement');
  // macOS rejects a regular file during connect with ENOTSOCK; Linux reaches the explicit refusal.
  await assert.rejects(f.prepare(), (error: NodeJS.ErrnoException) => error.code === 'ENOTSOCK' || /未删除或替换/.test(error.message));
  assert.equal(fs.readFileSync(socket, 'utf8'), 'replacement');
  assert.deepEqual([fs.lstatSync(socket).dev, fs.lstatSync(socket).ino], [replacement.dev, replacement.ino]);
  assert.equal(f.records().filter((record) => record.started).length, 1, 'must not start a replacement backend');
});

test('private startup preserves the existing custom base URL and API key precedence', async (t) => {
  const f = fixture(t);
  Object.assign(f.env, { CODELARK_CODEX_BASE_URL: 'http://127.0.0.1:12345/v1',
    CODELARK_CODEX_API_KEY: 'fixture-bridge-key', CODEX_API_KEY: 'fixture-codex-key', OPENAI_API_KEY: 'fixture-openai-key' });
  await f.prepare();
  const started = f.records().find((m) => m.started);
  assert.equal(started.bridgeKeySelected, true);
  assert(started.args.includes('openai_base_url="http://127.0.0.1:12345/v1"'));
  assert(started.args.includes('preferred_auth_method="apikey"'));
  assert(started.args.includes('cli_auth_credentials_store="ephemeral"'));
  assert.equal(f.records().filter((m) => m.method === 'account/login/start' && m.params.apiKey === 'fixture-bridge-key').length, 1);
  assert(!started.args.some((arg: string) => arg.includes('fixture-bridge-key')));
});

test('an occupied Unix socket path is never removed or replaced', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  const socket = f.endpoint.slice(7); fs.mkdirSync(path.dirname(socket), { mode: 0o700 });
  fs.writeFileSync(socket, 'belongs to someone else');
  const occupied = fs.lstatSync(socket);
  await assert.rejects(f.prepare(), (error: NodeJS.ErrnoException) => error.code === 'ENOTSOCK' || /socket.*未删除或替换/.test(error.message));
  assert.equal(fs.readFileSync(socket, 'utf8'), 'belongs to someone else');
  assert.deepEqual([fs.lstatSync(socket).dev, fs.lstatSync(socket).ino], [occupied.dev, occupied.ino]);
  assert.deepEqual(f.records(), []);
});

test('a dangling Codex publication is recovered but an unrelated dangling link is retained', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const socket = f.endpoint.slice(7);
  fs.mkdirSync(path.dirname(socket), { mode: 0o700 });
  const foreign = path.join(f.root, 'missing-file');
  fs.symlinkSync(foreign, socket);
  await assert.rejects(f.prepare(), /未删除或替换/);
  assert.equal(fs.readlinkSync(socket), foreign);
  fs.unlinkSync(socket);
  const target = `/tmp/codex-daemon-${process.getuid!()}/${'0'.repeat(64)}`;
  assert.equal(fs.existsSync(target), false);
  fs.symlinkSync(target, socket);
  assert.equal(await f.prepare(), f.endpoint);
  assert.equal(fs.existsSync(target), false);
  assert.equal(f.records().filter(record => record.started).length, 1);
});

test('an existing non-Codex listener is not replaced after a failed WebSocket handshake', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  const socket = f.endpoint.slice(7); fs.mkdirSync(path.dirname(socket), { mode: 0o700 });
  const server = http.createServer((_req, res) => res.writeHead(401).end());
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    await assert.rejects(f.prepare(), /401/);
    assert.deepEqual(f.records(), []);
    assert.equal(server.listening, true);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('environment endpoints override auto startup; pinned endpoints survive opt-out and reject replacement', async (t) => {
  const f = fixture(t);
  await f.prepare();
  const previous = { url: process.env.CODELARK_CODEX_APP_SERVER_URL, flag: process.env.CODELARK_CODEX_APP_SERVER };
  t.after(() => {
    if (previous.url === undefined) delete process.env.CODELARK_CODEX_APP_SERVER_URL; else process.env.CODELARK_CODEX_APP_SERVER_URL = previous.url;
    if (previous.flag === undefined) delete process.env.CODELARK_CODEX_APP_SERVER; else process.env.CODELARK_CODEX_APP_SERVER = previous.flag;
  });
  process.env.CODELARK_CODEX_APP_SERVER_URL = f.endpoint;
  process.env.CODELARK_CODEX_APP_SERVER = '0';
  const first = await prepareCodexAppServerSession({ sessionId: 'environment-endpoint' }); assert(first);
  assert.equal(first.endpoint, f.endpoint);
  await assert.rejects(prepareCodexAppServerSession({ sessionId: 'environment-endpoint', endpoint: 'ws://127.0.0.1:9' }), /绑定另一/);
  assert.equal(f.records().filter((m) => m.started).length, 1);
});

test('stable addresses are short on Unix and deterministic loopback on Windows', () => {
  const home = path.join(os.tmpdir(), ...Array(4).fill('x'.repeat(90)));
  const unix = codexLocalAppServerEndpoint(home, 'darwin');
  assert(Buffer.byteLength(unix.slice(7)) < 104); assert(!/[ %?#]/.test(unix));
  const windows = codexLocalAppServerEndpoint(home, 'win32');
  assert.match(windows, /^ws:\/\/127\.0\.0\.1:[45]\d{4}$/);
  assert.equal(windows, codexLocalAppServerEndpoint(home, 'win32'));
  assert.notEqual(windows, codexLocalAppServerEndpoint(home + '-other', 'win32'));
});

test('endpoint stays stable when a missing home beneath a symlink parent is created', async (t) => {
  const f = fixture(t);
  const real = path.join(f.root, 'real'); const link = path.join(f.root, 'link');
  fs.mkdirSync(real); fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  const home = path.join(link, 'missing', 'home');
  const before = codexLocalAppServerEndpoint(home);
  fs.mkdirSync(home, { recursive: true });
  assert.equal(codexLocalAppServerEndpoint(home), before);
  assert.equal(codexLocalAppServerEndpoint(path.join(real, 'missing', 'home')), before);
});

test('Windows npm shim resolves its installed native binary without a shell or copied binary', async (t) => {
  const f = fixture(t);
  const entry = path.join(f.root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const triple = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`;
  const binary = path.join(f.root, 'node_modules', '@openai', 'codex', 'vendor', triple, 'bin', 'codex.exe');
  fs.mkdirSync(path.dirname(entry), { recursive: true }); fs.writeFileSync(entry, 'fixture');
  fs.mkdirSync(path.dirname(binary), { recursive: true }); fs.writeFileSync(binary, 'fixture');
  assert.deepEqual(localAppServerInvocation(path.join(f.root, 'codex.cmd'), 'win32'), { command: binary, args: [] });
  fs.rmSync(binary);
  assert.throws(() => localAppServerInvocation(path.join(f.root, 'codex.cmd'), 'win32'), /缺少原生/);
});

test('lifecycle drops draining connection and clears rejected submission so reconnect can recover', async (t) => {
  let draining = true;
  let connections = 0;
  let drainingEvents = 0;
  const server = http.createServer();
  const { WebSocketServer } = createRequire(import.meta.url)('ws');
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket: any) => {
    connections += 1;
    socket.on('message', (data: any) => {
      const m = JSON.parse(String(data));
      if (m.id === undefined) return;
      if (m.method === 'initialize') socket.send(JSON.stringify({ id: m.id, result: { codexHome: process.env.CODEX_HOME } }));
      else if (m.method === 'thread/loaded/list') socket.send(JSON.stringify({ id: m.id, result: { data: [] } }));
      else if (m.method === 'thread/resume') {
        if (draining) {
          socket.send(JSON.stringify({ id: m.id, error: { code: -32600, message: 'Server is draining; retry after reconnecting' } }));
        } else {
          socket.send(JSON.stringify({ id: m.id, result: { thread: { id: m.params.threadId, turns: [] } } }));
        }
      } else {
        socket.send(JSON.stringify({ id: m.id, result: {} }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const lifecycle = new CodexAppServerLifecycle(`ws://127.0.0.1:${addr.port}`, {
    onDraining: () => { drainingEvents += 1; draining = false; },
  });
  t.after(() => lifecycle.close());

  await assert.rejects(lifecycle.ensureThread({ threadId: 't-drain' }), (err) => isCodexServerDrainingError(err));
  assert.equal(drainingEvents, 1);
  assert.equal(lifecycle.connectionSnapshot().connection, 'disconnected');
  assert.equal(await lifecycle.ensureThread({ threadId: 't-drain' }), 't-drain');
  assert.equal(connections, 2);
  assert.equal(lifecycle.connectionSnapshot().connection, 'ready');
});

test('recoverDrainingCodexLocalAppServer terminates an orphaned draining private backend and restores service', { skip: process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const f = fixture(t, 'drain-orphan');
  const drainFlag = path.join(f.root, 'draining.flag');
  const marker = path.join(f.root, 'orphan.json');
  const localModule = new URL('../../../../runtime/codex/app-server-local.ts', import.meta.url).href;
  const clientModule = new URL('../../../../runtime/codex/app-server-client.ts', import.meta.url).href;
  const script = `import fs from 'node:fs';
import { prepareCodexLocalAppServer, getCodexLocalAppServerStatuses } from ${JSON.stringify(localModule)};
import { CodexAppServerClient } from ${JSON.stringify(clientModule)};
const endpoint = await prepareCodexLocalAppServer({ executable: ${JSON.stringify(f.executable)}, env: process.env, codelarkHome: ${JSON.stringify(f.root)} });
const client = await CodexAppServerClient.connect(endpoint);
const { thread } = await client.request('thread/start');
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ thread, pid: getCodexLocalAppServerStatuses()[0].pid }));
process.kill(process.pid, 'SIGKILL');`;
  await assert.rejects(execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env: f.env }),
    (error: any) => error.signal === 'SIGKILL');
  const original = JSON.parse(fs.readFileSync(marker, 'utf8'));
  t.after(() => { try { process.kill(original.pid, 'SIGKILL'); } catch {} });

  // Simulate the orphan server stuck in draining (initialize + loaded/list still pass, thread/resume returns -32600 draining, SIGTERM ignored).
  fs.writeFileSync(drainFlag, '1');
  const probeClient = await CodexAppServerClient.connect(f.endpoint);
  try {
    await assert.rejects(
      probeClient.request('thread/resume', { threadId: original.thread.id }),
      (error) => isCodexServerDrainingError(error),
    );
  } finally { probeClient.close(); }

  // Clear flag before the replacement process serves requests (the orphan itself is still alive and ignoring SIGTERM until SIGKILL).
  // Wait: keep flag until after recovery kills the orphan, OR have flag cleared once replacement starts.
  // Instead, remove flag right after verifying orphan pid dies; wait - the orphan checks flag on SIGTERM!
  // Let's keep flag during recoverDrainingCodexLocalAppServer so orphan ignores SIGTERM and exercises SIGKILL escalation,
  // then remove flag so the fresh server serves thread/resume cleanly!
  const recoveredEndpoint = await recoverDrainingCodexLocalAppServer({
    executable: f.executable,
    env: f.env,
    codelarkHome: f.root,
    graceMs: 200,
  });
  assert.equal(recoveredEndpoint, f.endpoint);
  assert.throws(() => process.kill(original.pid, 0), /ESRCH/, 'orphaned draining backend must be terminated');
  const newStatus = getCodexLocalAppServerStatuses().find((s) => s.endpoint === f.endpoint)!;
  assert.equal(newStatus.state, 'running');
  assert.notEqual(newStatus.pid, original.pid);
  fs.unlinkSync(drainFlag);
  const freshClient = await CodexAppServerClient.connect(f.endpoint);
  try {
    const resumed = await freshClient.request<{ thread: { id: string } }>('thread/resume', { threadId: original.thread.id });
    assert.equal(resumed.thread.id, original.thread.id);
  } finally { freshClient.close(); }
});

test('prepareCodexLocalAppServer preserves running private backend by default, reports drift, and restarts when requested', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-local-upgrade-'));
  const executable = path.join(root, 'codex.mjs');
  const versionFile = path.join(root, 'version.txt');
  const activeFlag = path.join(root, 'active.flag');
  fs.writeFileSync(versionFile, '0.163.0');
  const source = `import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const { WebSocketServer } = createRequire(import.meta.url)(${JSON.stringify(createRequire(import.meta.url).resolve('ws'))});
const args = process.argv.slice(2);
const bootedVersion = fs.readFileSync(${JSON.stringify(versionFile)}, 'utf8').trim();
if (args.includes('--version')) {
  console.log('codex-cli ' + bootedVersion);
  process.exit(0);
}
if (args.includes('--help')) {
  console.log('Usage: codex app-server [OPTIONS]\\n  --listen <URL>');
  process.exit(0);
}
const endpoint = args[args.indexOf('--listen') + 1];
const server = http.createServer();
const wss = new WebSocketServer({ server });
wss.on('connection', (socket) => socket.on('message', (data) => {
  const m = JSON.parse(String(data));
  if (m.id === undefined) return;
  const reply = (result) => socket.send(JSON.stringify({ id: m.id, result }));
  if (m.method === 'initialize') reply({ codexHome: process.env.CODEX_HOME, userAgent: 'codex-tui/' + bootedVersion });
  else if (m.method === 'thread/loaded/list') reply({ data: fs.existsSync(${JSON.stringify(activeFlag)}) ? ['thread-active'] : [] });
  else if (m.method === 'thread/read') reply({ thread: { id: m.params.threadId, status: { type: fs.existsSync(${JSON.stringify(activeFlag)}) ? 'active' : 'idle' } } });
  else reply({});
}));
server.listen(endpoint.slice(7));
process.on('SIGTERM', () => { for (const s of wss.clients) s.terminate(); server.close(() => process.exit(0)); });
`;
  fs.writeFileSync(executable, source);
  const env: NodeJS.ProcessEnv = { ...process.env, CODELARK_CODEX_DESKTOP_REMOTE: '0', CODELARK_CODEX_CLI_PATH: executable };
  const endpoint = codexLocalAppServerEndpoint(root);
  t.after(async () => {
    await closeCodexAppServerSessions();
    if (endpoint.startsWith('unix://')) fs.rmSync(path.dirname(endpoint.slice(7)), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  await prepareCodexLocalAppServer({ executable, env, codelarkHome: root });
  const initialPid = getCodexLocalAppServerStatuses().find((s) => s.endpoint === endpoint)?.pid;
  assert(initialPid);

  // Upgrade CLI version on disk while running -> default preserve-running does not restart, but drift inspection sees it.
  fs.writeFileSync(versionFile, '0.177.4');
  await prepareCodexLocalAppServer({ executable, env, codelarkHome: root });
  assert.equal(getCodexLocalAppServerStatuses().find((s) => s.endpoint === endpoint)?.pid, initialPid);
  const drift = await inspectCodexLocalAppServerDrift({ executable, env, codelarkHome: root });
  assert.equal(drift?.stale, true);
  assert.equal(drift?.runningVersion, '0.163.0');
  assert.equal(drift?.installedVersion, '0.177.4');

  // With restart-stale while a thread is active -> defer unless restartEvenIfActive is set.
  fs.writeFileSync(activeFlag, '1');
  await prepareCodexLocalAppServer({ executable, env, codelarkHome: root, syncPolicy: 'restart-stale' });
  assert.equal(getCodexLocalAppServerStatuses().find((s) => s.endpoint === endpoint)?.pid, initialPid);

  // Explicit manual restartEvenIfActive restarts with the upgraded CLI version.
  await prepareCodexLocalAppServer({ executable, env, codelarkHome: root, syncPolicy: 'restart-stale', restartEvenIfActive: true });
  const upgradedPid = getCodexLocalAppServerStatuses().find((s) => s.endpoint === endpoint)?.pid;
  assert(upgradedPid && upgradedPid !== initialPid);
  const client = await CodexAppServerClient.connect(endpoint);
  try {
    assert.equal(client.serverInfo.userAgent, 'codex-tui/0.177.4');
  } finally { client.close(); }
});
