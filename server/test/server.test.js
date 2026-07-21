import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import crypto from 'node:crypto';
import { createApp, parseWechatMessage, validateMessages, verifyWechatSignature } from '../src/server.js';

const servers = [];
afterEach(() => Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))));

async function listen(server) {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('validateMessages normalizes valid input', () => {
  assert.deepEqual(validateMessages([{ role: 'user', content: ' 你好 ' }]), [
    { role: 'user', content: '你好' }
  ]);
});

test('validateMessages rejects invalid roles', () => {
  assert.throws(() => validateMessages([{ role: 'system', content: 'x' }]), /角色/);
});

test('health endpoint returns configured model', async () => {
  const base = await listen(createApp({ apiKey: 'test', model: 'test-model' }));
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, model: 'test-model', wechatConfigured: false });
});

test('wechat signature verification follows token timestamp nonce SHA-1 scheme', () => {
  const signature = crypto.createHash('sha1').update(['token123', '1712345678', 'abc'].sort().join('')).digest('hex');
  assert.equal(verifyWechatSignature('token123', '1712345678', 'abc', signature), true);
  assert.equal(verifyWechatSignature('wrong', '1712345678', 'abc', signature), false);
});

test('wechat XML text message is parsed', () => {
  const message = parseWechatMessage('<xml><ToUserName><![CDATA[gh_x]]></ToUserName><FromUserName><![CDATA[user_1]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好 & 世界]]></Content><MsgId>99</MsgId></xml>');
  assert.deepEqual(message, { toUser: 'gh_x', fromUser: 'user_1', type: 'text', content: '你好 & 世界', messageId: '99' });
});

test('wechat verification endpoint echoes challenge', async () => {
  const wechatToken = 'test-token';
  const timestamp = '1712345678';
  const nonce = 'xyz';
  const signature = crypto.createHash('sha1').update([wechatToken, timestamp, nonce].sort().join('')).digest('hex');
  const base = await listen(createApp({ apiKey: 'test', wechatToken }));
  const response = await fetch(`${base}/wechat?timestamp=${timestamp}&nonce=${nonce}&signature=${signature}&echostr=hello`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'hello');
});

test('chat endpoint relays output deltas as app SSE', async () => {
  const encoder = new TextEncoder();
  const fetchImpl = async (_url, options) => {
    const sent = JSON.parse(options.body);
    assert.equal(sent.stream, true);
    assert.equal(sent.input[0].content, '你好');
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好呀"}\n\n'));
        controller.enqueue(encoder.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1"}}\n\n'));
        controller.close();
      }
    }), { status: 200 });
  };
  const base = await listen(createApp({ apiKey: 'test', fetchImpl }));
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] })
  });
  const body = await response.text();
  assert.match(body, /event: delta\ndata: {"text":"你好呀"}/);
  assert.match(body, /event: done/);
});
