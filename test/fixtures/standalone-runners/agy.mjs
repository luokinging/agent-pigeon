#!/usr/bin/env node
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const log = value => appendFileSync(process.env.MOCK_LOG, JSON.stringify(value) + '\n');
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const reply = (id, result) => send({ id, result });
const scenario = process.env.MOCK_SCENARIO;
const sessionId = 'session-mock';
const update = update => send({ method: 'session/update', params: { sessionId, update } });
const chunk = text => update({ sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text } });
log({ args: process.argv.slice(2) });
let active;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  log(message);
  const { method, id } = message;
  if (id === 'approval') {
    reply(active, { stopReason: 'end_turn' });
  } else if (method === 'initialize') reply(id, { protocolVersion: 1 });
  else if (method === 'session/new') reply(id, { sessionId });
  else if (method === 'session/resume') {
    if (scenario === 'missing') send({ id, error: { code: -32002, message: 'missing session' } });
    else reply(id, {});
  } else if (method === 'session/set_config_option') reply(id, {});
  else if (method === 'session/cancel') reply(active, { stopReason: 'cancelled' });
  else if (method === 'session/prompt') {
    if (scenario === 'permission') {
      active = id;
      send({ id: 'approval', method: 'session/request_permission', params: { sessionId,
        options: [{ kind: 'allow_always', optionId: 'persistent' }, { kind: 'allow_once', optionId: 'single' }] } });
      continue;
    }
    if (scenario === 'external-cancel') { reply(id, { stopReason: 'cancelled' }); continue; }
    if (scenario === 'disconnect') process.exit(0);
    if (scenario === 'limit') { reply(id, { stopReason: 'max_tokens' }); continue; }
    if (!active) {
      active = id;
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'intro', content: { type: 'text', text: 'starting' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'command', status: 'in_progress' });
      continue;
    }
    if (scenario === 'late-tool') {
      reply(active, { stopReason: 'end_turn' });
      reply(id, { stopReason: 'end_turn' });
      await new Promise(resolve => setTimeout(resolve, 30));
      chunk('late answer');
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
      continue;
    }
    if (scenario === 'late-reject') {
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
      chunk('original answer');
      reply(active, { stopReason: 'end_turn' });
      send({ id, error: { code: -32603, message: 'busy' } });
      continue;
    }
    if (scenario === 'reject') {
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
      send({ id, error: { code: -32603, message: 'busy' } });
      chunk('original answer');
      reply(active, { stopReason: 'end_turn' });
      continue;
    }
    reply(active, { stopReason: 'end_turn' });
    active = id;
    if (scenario === 'cancel') continue;
    await new Promise(resolve => setTimeout(resolve, 30));
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed', rawOutput: 'ok' });
    chunk('final ');
    chunk('answer');
    reply(id, { stopReason: 'end_turn' });
  }
}
