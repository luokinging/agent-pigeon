import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { startRunner } from '../packages/core/src/runners/index.mjs';
import { discoverHermes } from '../packages/core/src/runners/hermes-discovery.mjs';
import { lifecycle } from '../packages/core/src/runners/common.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/standalone-runners');
const executable = join(fixtures, 'runner.mjs');
await chmod(executable, 0o755);
const python = execFileSync('which', ['python3'], { encoding: 'utf8' }).trim();
const modes = { claude: 'stream-json', codex: 'app-server', hermes: 'gateway' };
async function setup(t, runner, scenario = 'success', extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pigeon-runners-'));
  const log = join(dir, 'requests.jsonl'), old = { ...process.env };
  Object.assign(process.env, {
    MOCK_RUNNER: runner, MOCK_SCENARIO: scenario, MOCK_LOG: log,
    PIGEON_AGY_BIN: join(fixtures, 'agy.mjs'),
    PIGEON_CLAUDE_BIN: executable, PIGEON_CODEX_BIN: executable,
    PIGEON_HERMES_ROOT: join(fixtures, 'hermes'), PIGEON_HERMES_PYTHON: python,
    PIGEON_RUNNER_RPC_TIMEOUT_MS: '1000',
  });
  const handles = [];
  t.after(async () => {
    await Promise.all(handles.map(handle => handle.close()));
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(dir, { recursive: true, force: true });
  });
  const events = [];
  const binding = { runner, mode: modes[runner], native: true, cwd: dir, scope: join(dir, 'scope'), ...extra };
  return { events, binding, log,
    async start(session = {}) {
      const handle = await startRunner({ binding, session, task: 'mock task', onEvent: (type, data) => events.push({ type, ...data }) });
      handles.push(handle);
      return handle;
    },
    async requests() { return (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse); },
  };
}
for (const runner of Object.keys(modes)) {
  test(`${runner}: ready steer, events, first finite result and automatic close`, async t => {
    const ctx = await setup(t, runner), handle = await ctx.start();
    const ack = await handle.steer('extra requirement', { messageId: 'input-1' });
    assert.equal(ack.status, runner === 'codex' ? 'queued' : 'accepted');
    assert.notEqual(ack.status, 'consumed');
    const result = await handle.done;
    assert.equal(result.text, 'final answer'); assert.equal(result.runnerSessionId, 'session-mock');
    assert(ctx.events.some(e => e.type === 'tool_start' && e.id === 'tool-1'));
    assert(ctx.events.some(e => e.type === 'tool_end' && e.exit_code === 0));
    assert(ctx.events.some(e => e.type === 'assistant' && e.text === 'final answer'));
    assert(ctx.events.some(e => e.type === 'input' && e.id === 'input-1' && e.status === 'accepted'));
    await assert.rejects(handle.steer('too late'), { code: 'EXECUTION_FINISHED' });
    await handle.close();
    const requests = await ctx.requests();
    assert.equal(requests[0].home, ctx.binding.scope);
    if (runner === 'claude') {
      assert(!requests[0].args.includes('--bare'));
      assert(!requests[0].args.includes('--setting-sources'));
      assert(requests[0].args.includes('--replay-user-messages'));
      const users = requests.filter(x => x.type === 'user');
      assert.equal(users.length, 2); assert.notEqual(users[0].uuid, users[1].uuid);
      assert(ctx.events.some(e => e.type === 'input' && e.observed === 'user_echo'));
    }
    if (runner === 'codex') {
      assert(requests.findIndex(x => x.marker === 'tool-completed') < requests.findIndex(x => x.method === 'turn/steer'));
      assert(ctx.events.some(e => e.type === 'input' && e.observed === 'user_message_echo'));
    }
    if (runner === 'hermes') {
      assert(!requests.some(x => ['session.close', 'session.interrupt'].includes(x.method)));
      const create = requests.find(x => x.method === 'session.create');
      assert.equal(create.params.source, 'tool'); assert.equal(create.params.ignore_user_config, undefined);
      assert.equal(create.params.provider, undefined);
    }
  });
  test(`${runner}: cancel waits for terminal confirmation`, async t => {
    const ctx = await setup(t, runner, 'hold'), handle = await ctx.start();
    const started = Date.now();
    const ack = await handle.cancel();
    assert.equal(ack.status, 'cancelled'); assert.equal(ack.confirmed, true);
    assert(Date.now() - started >= 50);
    await assert.rejects(handle.done, { code: 'RUNNER_CANCELLED' });
  });
  test(`${runner}: disconnect rejects with unknown outcome`, async t => {
    const ctx = await setup(t, runner, 'disconnect'), handle = await ctx.start();
    await assert.rejects(handle.done, { code: 'RUNNER_DISCONNECTED' });
  });
  test(`${runner}: backend failure rejects and redacts credentials`, async t => {
    const ctx = await setup(t, runner, 'error', { apiKey: 'mock-secret-key' }), handle = await ctx.start();
    await assert.rejects(handle.done, e => e.code === 'RUNNER_ERROR' && !e.message.includes('mock-secret-key'));
  });
  test(`${runner}: close disconnects without claiming cancellation`, async t => {
    const ctx = await setup(t, runner, 'hold'), handle = await ctx.start();
    await handle.close(); await handle.close();
    await assert.rejects(handle.done, { code: 'RUNNER_DISCONNECTED' });
    assert(!(await ctx.requests()).some(x => ['turn/interrupt', 'session.interrupt'].includes(x.method) || x.type === 'control_request'));
  });
  test(`${runner}: resumes saved underlying session`, async t => {
    const ctx = await setup(t, runner, 'hold'), handle = await ctx.start({ runner_session_id: 'saved-session' });
    await handle.close();
    const requests = await ctx.requests();
    if (runner === 'claude') assert.equal(requests[0].args[requests[0].args.indexOf('--resume') + 1], 'saved-session');
    if (runner === 'codex') assert.equal(requests.find(x => x.method === 'thread/resume').params.threadId, 'saved-session');
    if (runner === 'hermes') assert.deepEqual(requests.find(x => x.method === 'session.resume').params, { session_id: 'saved-session' });
  });
}
test('Hermes custom session overrides are scoped; resume freezes route', async t => {
  const ctx = await setup(t, 'hermes', 'hold', { native: false, provider: 'custom', baseUrl: 'https://example.invalid/v1', apiKey: 'mock-secret-key', model: 'mock-model', effort: 'ultra' });
  let handle = await ctx.start(); await handle.close();
  const create = (await ctx.requests()).find(x => x.method === 'session.create');
  assert.equal(create.params.api_key, 'mock-secret-key'); assert.equal(create.params.reasoning, 'ultra');
  handle = await ctx.start({ runner_session_id: 'saved-session' }); await handle.close();
  const resume = (await ctx.requests()).find(x => x.method === 'session.resume');
  assert.deepEqual(resume.params, { session_id: 'saved-session', api_key: 'mock-secret-key' });
});
test('Hermes rejects managed worker before submitting work', async t => {
  const ctx = await setup(t, 'hermes', 'managed');
  await assert.rejects(ctx.start(), /unsupported_control/);
  assert(!(await ctx.requests()).some(x => x.method === 'prompt.submit'));
});
test('Hermes discovery fails clearly without a reliable runtime', async () => {
  await assert.rejects(discoverHermes({ PATH: '', PIGEON_HERMES_ROOT: '/missing' }), { code: 'HERMES_RUNTIME_NOT_FOUND' });
});
for (const runner of ['codex', 'hermes']) test(`${runner}: steer refusal is not accepted`, async t => {
  const ctx = await setup(t, runner, 'steer-error'), handle = await ctx.start();
  await assert.rejects(handle.steer('extra'));
  assert(!ctx.events.some(x => x.type === 'input' && x.status === 'accepted'));
});
for (const runner of ['claude', 'codex']) test(`${runner}: startup timeout is bounded`, async t => {
  const ctx = await setup(t, runner, 'init-timeout');
  process.env.PIGEON_RUNNER_RPC_TIMEOUT_MS = '100';
  await assert.rejects(ctx.start(), { code: 'RUNNER_TIMEOUT' });
});
test('Codex steer response timeout does not fabricate an ack', async t => {
  const ctx = await setup(t, 'codex', 'steer-timeout'), handle = await ctx.start();
  process.env.PIGEON_RUNNER_RPC_TIMEOUT_MS = '100';
  await assert.rejects(handle.steer('extra'), { code: 'RUNNER_TIMEOUT' });
});
test('Codex rejects queued steer if turn ends before tool boundary', async t => {
  const ctx = await setup(t, 'codex', 'boundary-missed'), handle = await ctx.start();
  assert.equal((await handle.steer('extra', { messageId: 'queued' })).status, 'queued');
  await handle.done;
  assert(!(await ctx.requests()).some(x => x.method === 'turn/steer'));
  assert(ctx.events.some(x => x.type === 'input' && x.id === 'queued' && x.status === 'rejected' && x.delivered === false));
  assert(ctx.events.some(x => x.type === 'tool_end' && x.status === 'unknown' && x.exit_code === null));
});
test('Codex waits for turn/started before exposing immediate controls', async t => {
  const ctx = await setup(t, 'codex', 'delayed-start');
  const handle = await ctx.start();
  assert((await ctx.requests()).some(event => event.marker === 'turn-started'));
  assert.equal((await handle.cancel()).status, 'cancelled');
  await assert.rejects(handle.done, { code: 'RUNNER_CANCELLED' });
});
test('Claude custom providers keep --bare by default', async t => {
  const ctx = await setup(t, 'claude', 'hold', { native: false, apiKey: 'mock-secret-key' });
  const handle = await ctx.start();
  await handle.close();
  assert.ok((await ctx.requests())[0].args.includes('--bare'));
});
test('Claude isolated provider waits through empty batched notifications and uses the bound model', { timeout: 3000 }, async t => {
  const ctx = await setup(t, 'claude', 'agents-batched', {
    native: false, bare: false, apiKey: 'mock-secret-key', model: 'custom', baseUrl: 'https://example.invalid',
  });
  Object.assign(process.env, { CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_OAUTH_TOKEN: 'host',
    ANTHROPIC_AUTH_TOKEN: 'host', CLAUDE_CODE_SUBAGENT_MODEL: 'host-model' });
  const handle = await ctx.start();
  assert.equal((await handle.done).text, 'final answer');
  const [launch, env] = await ctx.requests();
  assert.ok(!launch.args.includes('--bare'));
  assert.ok(launch.args.includes('--safe-mode'));
  assert.ok(launch.args.includes('--strict-mcp-config'));
  assert.equal(launch.args[launch.args.indexOf('--setting-sources') + 1], '');
  assert.equal(launch.home, ctx.binding.scope);
  assert.equal(launch.bareKey, true);
  assert.equal(launch.authToken, false);
  assert.deepEqual(env, { simple: false, oauth: false, agentModel: 'custom', model: 'custom' });
});
for (const scenario of ['agents-sync', 'agents-background', 'agents-fast', 'agents-parallel', 'agents-inline', 'agents-partial']) {
  test(`Claude returns the parent answer for ${scenario}`, { timeout: 3000 }, async t => {
    const ctx = await setup(t, 'claude', scenario), handle = await ctx.start();
    assert.equal((await handle.done).text, 'final answer');
    assert.equal((await ctx.requests()).filter(m => m.type === 'user').length, 1);
  });
}
test('Claude propagates errors while waiting for agents', { timeout: 3000 }, async t => {
  const ctx = await setup(t, 'claude', 'agents-error'), handle = await ctx.start();
  await assert.rejects(handle.done, { code: 'RUNNER_ERROR', message: 'backend failed' });
});
test('Claude confirms cancellation between turns when background agents stop', { timeout: 3000 }, async t => {
  const ctx = await setup(t, 'claude', 'agents-cancel'), handle = await ctx.start();
  assert.equal((await handle.cancel()).status, 'cancelled');
  await assert.rejects(handle.done, { code: 'RUNNER_CANCELLED' });
});
test('Claude classifies acknowledged aborted_tools as cancellation', async t => {
  const ctx = await setup(t, 'claude', 'cancel-aborted'), handle = await ctx.start();
  assert.equal((await handle.cancel()).status, 'cancelled');
  await assert.rejects(handle.done, { code: 'RUNNER_CANCELLED' });
});
test('Claude classifies acknowledged aborted_streaming before tools as cancellation', async t => {
  const ctx = await setup(t, 'claude', 'cancel-streaming'), handle = await ctx.start();
  assert.equal((await handle.cancel()).status, 'cancelled');
  await assert.rejects(handle.done, { code: 'RUNNER_CANCELLED' });
  assert(!ctx.events.some(event => event.type === 'tool_start'));
});
test('Claude does not hide real failures after an interrupt request', async t => {
  const ctx = await setup(t, 'claude', 'cancel-failure'), handle = await ctx.start();
  await assert.rejects(handle.cancel(), { code: 'RUNNER_ERROR' });
  await assert.rejects(handle.done, { code: 'RUNNER_ERROR' });
});
for (const runner of ['claude', 'hermes']) test(`${runner} custom auth:none rejects before launching`, async t => {
  const ctx = await setup(t, runner, 'hold', { native: false, authMode: 'none', apiKey: null });
  await assert.rejects(ctx.start(), { code: 'UNSUPPORTED_AUTH_MODE' });
});
test('redaction preserves JSON string structure and handles escaped credentials', async () => {
  const secret = 'key"with\\slashes', events = [];
  const state = lifecycle((type, data) => events.push(data), [secret]);
  state.emit('assistant', { id: 'a', text: `token=example ${secret}`, input: { nested: ['Bearer test-token'] } });
  assert.equal(events[0].id, 'a');
  assert.equal(events[0].text, 'token=[REDACTED] [REDACTED]');
  assert.equal(events[0].input.nested[0], 'Bearer [REDACTED]');
  state.finish({ text: `Bearer secret ${secret}` });
  assert.equal((await state.done).text, 'Bearer [REDACTED] [REDACTED]');
});
test('Claude bounds incomplete stdout frames', async t => {
  const ctx = await setup(t, 'claude', 'overflow'), handle = await ctx.start();
  await assert.rejects(handle.done, { code: 'RUNNER_OUTPUT_LIMIT' });
});

function setupAgy(t, scenario, options = {}) {
  return setup(t, 'agy', scenario, { mode: 'acp', provider: 'agy-native', authMode: 'runner-managed', ...options });
}

test('agy: a steer keeps the execution alive across early end_turn, including tool output', async t => {
  const ctx = await setupAgy(t, 'success', { model: 'gemini', effort: 'low' });
  const handle = await ctx.start();
  assert.equal((await handle.steer('more', { messageId: 'extra' })).status, 'accepted');
  const result = await handle.done;
  assert.equal(result.runnerSessionId, 'session-mock');
  assert.equal(result.text, 'final answer');
  assert(ctx.events.some(e => e.type === 'tool_start' && e.id === 'tool'));
  assert(ctx.events.some(e => e.type === 'tool_end' && e.output === 'ok'));
  assert.deepEqual(ctx.events.filter(e => e.type === 'input').map(e => e.status), ['accepted']);
  const requests = await ctx.requests();
  assert.deepEqual(requests[0].args, ['acp', '--dangerously-skip-permissions']);
  assert.deepEqual(requests.slice(1).map(m => m.method), ['initialize', 'session/new',
    'session/set_config_option', 'session/set_config_option', 'session/prompt', 'session/prompt']);
  assert.deepEqual(requests.slice(3, 5).map(m => m.params.value), ['gemini', 'low']);
  for (const m of requests.slice(3)) assert.equal(m.params.sessionId, result.runnerSessionId);
  await assert.rejects(handle.steer('late'), { code: 'EXECUTION_FINISHED' });
});

test('agy: resume uses the saved identity and cancel waits for the active prompt', async t => {
  const ctx = await setupAgy(t, 'cancel');
  const handle = await ctx.start({ runner_session_id: 'session-mock' });
  await handle.steer('extra');
  assert.equal((await handle.cancel()).confirmed, true);
  await assert.rejects(handle.done, { code: 'RUNNER_CANCELLED' });
  const requests = await ctx.requests();
  assert.equal(requests[2].method, 'session/resume');
  assert.equal(requests[2].params.sessionId, 'session-mock');
  assert.equal(requests.at(-1).method, 'session/cancel');
  assert(!Object.hasOwn(requests.at(-1), 'id'));
});

test('agy: failed resume cannot silently start a new conversation', async t => {
  const ctx = await setupAgy(t, 'missing');
  await assert.rejects(ctx.start({ runner_session_id: 'lost' }), /missing session/);
  assert.equal((await ctx.requests()).at(-1).method, 'session/resume');
});

test('agy: rejected steer does not kill an active prompt or claim consumption', async t => {
  const ctx = await setupAgy(t, 'reject');
  const handle = await ctx.start();
  await handle.steer('extra');
  assert.equal((await handle.done).text, 'original answer');
  assert.equal(ctx.events.filter(e => e.type === 'input').at(-1).status, 'rejected');
});

for (const [scenario, code] of [['disconnect', 'RUNNER_DISCONNECTED'], ['limit', 'RUNNER_FAILED']]) {
  test('agy: ' + scenario + ' cannot report completion', async t => {
    const ctx = await setupAgy(t, scenario);
    await assert.rejects((await ctx.start()).done, { code });
  });
}

test('agy: direct runner invocation rejects custom credentials', async t => {
  const ctx = await setupAgy(t, 'success', { apiKey: 'custom' });
  await assert.rejects(ctx.start(), { code: 'UNSUPPORTED_AUTH_MODE' });
});

test('agy: rejection after earlier end_turn preserves the original result', async t => {
  const ctx = await setupAgy(t, 'late-reject');
  const handle = await ctx.start();
  await handle.steer('extra');
  assert.equal((await handle.done).text, 'original answer');
  assert(ctx.events.some(e => e.type === 'input' && e.status === 'rejected'));
});

test('agy: outstanding tool output survives the last end_turn', async t => {
  const ctx = await setupAgy(t, 'late-tool');
  const handle = await ctx.start();
  await handle.steer('extra');
  assert.equal((await handle.done).text, 'late answer');
  assert(ctx.events.some(e => e.type === 'tool_end' && e.status === 'completed'));
});

test('agy: fallback approval selects only a one-time grant', async t => {
  const ctx = await setupAgy(t, 'permission');
  await (await ctx.start()).done;
  const approval = (await ctx.requests()).find(m => m.id === 'approval');
  assert.deepEqual(approval.result.outcome, { outcome: 'selected', optionId: 'single' });
});

test('agy: distinguish external cancellation from a Pigeon request', async t => {
  const ctx = await setupAgy(t, 'external-cancel');
  await assert.rejects((await ctx.start()).done, { code: 'RUNNER_CANCELLED', message: /without a Pigeon cancel request/ });
});

const noAuthCodex = { native: false, authMode: 'none', baseUrl: 'http://127.0.0.1:1234/v1' };
test('Codex resumes a legacy auth:none session once before submitting a single turn', async t => {
  const ctx = await setup(t, 'codex', 'legacy-success', noAuthCodex);
  const handle = await ctx.start({ id: 'pgs_legacy', runner_session_id: 'session-mock' });
  await handle.cancel();
  await assert.rejects(handle.done, { code: 'RUNNER_CANCELLED' });
  const log = await ctx.requests();
  const attempts = log.filter(m => m.method === 'thread/resume');
  assert.deepEqual(attempts.map(m => m.params.threadId), ['session-mock', 'session-mock']);
  assert.equal(log.filter(m => m.method === 'turn/start').length, 1);
  const spawns = log.filter(m => m.args);
  const old = 'pigeon_no_auth_' + 'a'.repeat(32);
  assert.equal(spawns.length, 2);
  assert(spawns[1].args.includes('model_provider=' + JSON.stringify(old)));
  assert(spawns[1].args.includes('model_providers.' + old + '.requires_openai_auth=false'));
  assert(spawns[1].args.includes('model_providers.' + old + '.base_url=' + JSON.stringify(noAuthCodex.baseUrl)));
});

for (const [scenario, binding, count] of [
  ['legacy-foreign', noAuthCodex, 1], ['legacy-repeat', noAuthCodex, 2],
  ['legacy-success', { native: true }, 1],
  ['legacy-success', { ...noAuthCodex, authMode: 'api-key', apiKey: 'secret-key' }, 1],
]) test(`Codex limits provider recovery: ${scenario} / ${binding.authMode || 'native'}`, async t => {
  const ctx = await setup(t, 'codex', scenario, binding);
  await assert.rejects(ctx.start({ id: 'pgs_legacy', runner_session_id: 'session-mock' }), /provider missing/);
  const log = await ctx.requests();
  assert.equal(log.filter(m => m.method === 'thread/resume').length, count);
  assert(!log.some(m => m.method === 'turn/start' || m.method === 'thread/start'));
});
