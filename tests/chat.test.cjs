const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readArchitectureChat } = require('../web/chat-stream.js');
const utf8 = new TextEncoder();
const headers = { 'Content-Type': 'application/x-ndjson; charset=utf-8' };

test('deliver an activity before the answer and decode split Chinese UTF-8', async () => {
  let pipe, observed;
  const reading = new Promise((resolve) => {
    observed = resolve;
  });
  const stream = new ReadableStream({
    start(controller) {
      pipe = controller;
    },
  });
  const answer = readArchitectureChat(
    new Response(stream, { headers }),
    observed,
  );
  const bytes = utf8.encode('{"type":"activity","detail":"核对符号"}\n');
  for (const byte of bytes) pipe.enqueue(Uint8Array.of(byte));
  assert.equal((await reading).detail, '核对符号');
  pipe.enqueue(utf8.encode('{"type":"answer","answer":"收到","sources":[]}\n'));
  pipe.close();
  assert.equal((await answer).answer, '收到');
});

test('surface terminal errors, stale JSON errors and drops without accepting partial answers', async () => {
  const seen = [];
  const event = '{"type":"activity","title":"read"}\n';
  await assert.rejects(
    readArchitectureChat(
      new Response(event + '{"type":"error","error":"重试"}\n', { headers }),
      (r) => seen.push(r.title),
    ),
    /重试/,
  );
  assert.deepEqual(seen, ['read']);
  await assert.rejects(
    readArchitectureChat(new Response(event, { headers }), () => {}),
    /连接已中断/,
  );
  await assert.rejects(
    readArchitectureChat(
      Response.json({ error: '快照已更新' }, { status: 400 }),
      () => {},
    ),
    /快照已更新/,
  );
});
