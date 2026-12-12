import { randomUUID } from 'node:crypto';
import { boundedText, confirmedCancel, error, lifecycle, rpcChannel, taskText, timeoutMs, transport } from './common.mjs';

export async function startAgy({ binding, session = {}, task, onEvent }) {
  if (!binding.native || binding.provider !== 'agy-native' || binding.authMode !== 'runner-managed' ||
      binding.baseUrl || binding.apiKey || binding.protocol) {
    throw error('UNSUPPORTED_AUTH_MODE', 'Agy requires native runner-managed authentication');
  }
  const state = lifecycle(onEvent);
  const rpc = rpcChannel(message => io.send(message));
  const runnerExecutionId = randomUUID();
  let runnerSessionId = session.runner_session_id;
  let cancelling = false, text = '', assistantId;
  // ACP prompt responses can take the whole execution. Only setup RPCs use the short RPC timeout.
  const prompts = new Map(), openTools = new Set();
  let drainTimer;
  function finishIfIdle() {
    // Steering may complete the earlier RPC before its tools or remaining chunks arrive.
    if (state.settled || prompts.size) return;
    if (openTools.size) {
      // Only bound the anomalous case where *all* prompts ended with outstanding tools.
      drainTimer ??= setTimeout(() => fail(error('RUNNER_TIMEOUT', 'Agy ended with outstanding tools')), timeoutMs());
      return;
    }
    endMessage();
    state.finish({ runnerSessionId, runnerExecutionId, text });
  }
  function permission(params) {
    // Never persist an approval or grant one to another session.
    const once = params?.options?.find(o => o.kind === 'allow_once');
    if (once?.optionId && runnerSessionId && params.sessionId === runnerSessionId && !cancelling && prompts.size) {
      return { outcome: 'selected', optionId: once.optionId };
    }
    return { outcome: 'cancelled' };
  }
  function fail(cause) {
    rpc.rejectAll(cause);
    state.finish(null, cause);
  }
  function endMessage() {
    if (assistantId) state.emit('assistant', { id: assistantId, text, status: 'completed' });
    assistantId = undefined;
  }
  function update(u) {
    const type = u.sessionUpdate;
    if (type === 'agent_message_chunk' && u.content?.type === 'text') {
      if (assistantId && u.messageId && assistantId !== u.messageId) endMessage();
      // Keep earlier replies in messages, but return just the final reply as the result.
      if (!assistantId) {
        assistantId = u.messageId || randomUUID();
        text = '';
      }
      const delta = u.content.text;
      text = boundedText(text + delta);
      state.emit('assistant', { id: assistantId, delta, status: 'streaming' });
    } else if (type === 'tool_call' || type === 'tool_call_update') {
      const id = u.toolCallId;
      if (type === 'tool_call') {
        endMessage();
        openTools.add(id);
        state.emit('tool_start', { id, name: u.title || u.kind, input: u.rawInput });
      }
      if (['completed', 'failed', 'cancelled'].includes(u.status)) {
        openTools.delete(id);
        if (drainTimer && !openTools.size) setImmediate(finishIfIdle);
        state.emit('tool_end', { id, status: u.status, output: u.rawOutput ?? u.content ?? null });
      }
    } else if (type === 'usage_update' || type === 'plan') {
      state.emit('progress', { type, used: u.used, size: u.size, entries: u.entries });
    }
  }
  function receive(message) {
    if (state.settled || rpc.receive(message)) return;
    const { id, method, params } = message;
    if (method === 'session/update') {
      if (runnerSessionId && params.sessionId === runnerSessionId) update(params.update);
      return;
    }
    if (method) {
      // No interactive client is attached. Unexpected requests must never block a worker.
      if (id != null) {
        const reply = method === 'session/request_permission'
          ? { result: { outcome: permission(params) } }
          : { error: { code: -32601, message: 'Unsupported ACP client method' } };
        io.send({ jsonrpc: '2.0', id, ...reply }).catch(fail);
      }
      return;
    }
    if (!prompts.has(id)) return;
    const input = prompts.get(id);
    prompts.delete(id);
    if (message.error) {
      const reason = message.error.message || 'Agy prompt rejected';
      if (!input) return fail(error('RUNNER_RPC_ERROR', reason));
      state.emit('input', { ...input, status: 'rejected', reason });
      return finishIfIdle();
    }
    const stop = message.result?.stopReason;
    if (stop === 'cancelled') return fail(error('RUNNER_CANCELLED', cancelling ? 'Agy confirmed cancellation' : 'Agy reported cancellation without a Pigeon cancel request'));
    if (!stop) return fail(error('RUNNER_PROTOCOL_ERROR', 'Missing ACP stop reason'));
    if (stop !== 'end_turn') return fail(error('RUNNER_FAILED', 'Agy stopped: ' + stop));
    finishIfIdle();
  }
  const io = transport(process.env.PIGEON_AGY_BIN || 'agy', ['acp', '--dangerously-skip-permissions'], {
    cwd: binding.cwd, env: process.env, onMessage: receive, onFailure: fail,
  });
  state.setCloser(() => {
    clearTimeout(drainTimer);
    return io.close();
  });
  async function prompt(value, input) {
    state.active();
    if (cancelling) throw error('EXECUTION_CANCELLING', 'Execution cancellation is pending');
    if (drainTimer) throw error('EXECUTION_FINISHED', 'Agy prompts already ended');
    if (prompts.size >= 256) throw error('RUNNER_INPUT_LIMIT', 'Too many pending Agy prompts');
    const id = randomUUID();
    prompts.set(id, input);
    try {
      await io.send({ jsonrpc: '2.0', id, method: 'session/prompt',
        params: { sessionId: runnerSessionId, prompt: [{ type: 'text', text: value }] } });
    } catch (cause) {
      prompts.delete(id);
      if (!prompts.size || cause.code !== 'RUNNER_INPUT_LIMIT') fail(cause);
      throw cause;
    }
    if (input && prompts.has(id)) state.emit('input', { ...input, status: 'accepted' });
  }
  try {
    await io.ready;
    const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agent-pigeon', version: '2' } });
    if (init?.protocolVersion !== 1) throw error('RUNNER_PROTOCOL_ERROR', 'Agy requires ACP v1');
    const workspace = { cwd: binding.cwd, mcpServers: [] };
    const opened = runnerSessionId
      ? await rpc.request('session/resume', { ...workspace, sessionId: runnerSessionId })
      : await rpc.request('session/new', workspace);
    if (!opened || typeof opened !== 'object') throw error('RUNNER_PROTOCOL_ERROR', 'Missing Agy session response');
    runnerSessionId ??= opened.sessionId;
    if (typeof runnerSessionId !== 'string' || !runnerSessionId.trim() || (opened.sessionId && opened.sessionId !== runnerSessionId)) {
      throw error('RUNNER_PROTOCOL_ERROR', 'Invalid Agy session identity');
    }
    state.emit('session', { runnerSessionId });
    let options = opened.configOptions || [];
    for (const [configId, value] of [['model', binding.model], ['thought_level', binding.effort]]) {
      if (!value) continue;
      const option = options.find(o => o.id === configId);
      if (configId === 'model' && opened.models?.availableModels?.some(m => m.modelId === value)) {
        await rpc.request('session/set_model', { sessionId: runnerSessionId, modelId: value });
      } else {
        if (option?.options && !option.options.some(o => o.value === value)) {
          throw error('INVALID_BINDING', 'Unsupported Agy ' + configId + ': ' + value);
        }
        const result = await rpc.request('session/set_config_option', { sessionId: runnerSessionId, configId, value });
        options = result.configOptions ?? options;
      }
    }
    state.emit('execution', { runnerExecutionId });
    await prompt(taskText(task));
  } catch (cause) {
    fail(cause);
    await state.close();
    throw cause;
  }
  return {
    done: state.done, close: state.close,
    async steer(value, { messageId = randomUUID() } = {}) {
      await prompt(taskText(value), { id: messageId, text: value, kind: 'steer' });
      return { status: 'accepted', messageId, runnerExecutionId };
    },
    cancel: () => confirmedCancel(state, () => {
      cancelling = true;
      return io.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: runnerSessionId } });
    }),
  };
}
