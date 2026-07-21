import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 12000;
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';

function json(res, status, body, origin = '*') {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': origin,
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error('请求内容过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('JSON 格式不正确');
  }
}

async function readText(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('请求内容过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function verifyWechatSignature(token, timestamp, nonce, signature) {
  if (![token, timestamp, nonce, signature].every((value) => typeof value === 'string' && value)) {
    return false;
  }
  const digest = crypto.createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest('hex');
  const expected = Buffer.from(digest);
  const actual = Buffer.from(signature);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function decodeXml(value) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function xmlField(xml, name) {
  const cdata = xml.match(new RegExp(`<${name}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${name}>`));
  if (cdata) return cdata[1];
  const plain = xml.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`));
  return plain ? decodeXml(plain[1].trim()) : '';
}

export function parseWechatMessage(xml) {
  return {
    toUser: xmlField(xml, 'ToUserName'),
    fromUser: xmlField(xml, 'FromUserName'),
    type: xmlField(xml, 'MsgType'),
    content: xmlField(xml, 'Content'),
    messageId: xmlField(xml, 'MsgId')
  };
}

function extractResponseText(payload) {
  if (typeof payload.output_text === 'string') return payload.output_text;
  const parts = [];
  for (const item of payload.output ?? []) {
    if (item.type !== 'message') continue;
    for (const content of item.content ?? []) {
      if (content.type === 'output_text' && typeof content.text === 'string') parts.push(content.text);
    }
  }
  return parts.join('\n').trim();
}

export function validateMessages(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MESSAGES) {
    throw new Error(`messages 数量必须为 1-${MAX_MESSAGES}`);
  }
  return value.map((message) => {
    if (!message || !['user', 'assistant'].includes(message.role)) {
      throw new Error('消息角色只允许 user 或 assistant');
    }
    if (typeof message.content !== 'string' || !message.content.trim()) {
      throw new Error('消息内容不能为空');
    }
    if (message.content.length > MAX_MESSAGE_CHARS) {
      throw new Error(`单条消息不能超过 ${MAX_MESSAGE_CHARS} 个字符`);
    }
    return { role: message.role, content: message.content.trim() };
  });
}

function createLimiter(limit) {
  const buckets = new Map();
  return (key) => {
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.startedAt >= 60_000) {
      buckets.set(key, { startedAt: now, count: 1 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= limit;
  };
}

function writeEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function relayOpenAIStream(upstream, res) {
  if (!upstream.ok) {
    const detail = await upstream.text();
    console.error('OpenAI API error:', upstream.status, detail.slice(0, 1000));
    writeEvent(res, 'error', { message: `模型服务请求失败（${upstream.status}）` });
    return;
  }

  if (!upstream.body) {
    writeEvent(res, 'error', { message: '模型服务没有返回数据流' });
    return;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
      if (!dataLine) continue;
      const raw = dataLine.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const event = JSON.parse(raw);
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
          writeEvent(res, 'delta', { text: event.delta });
        } else if (event.type === 'response.completed') {
          writeEvent(res, 'done', { responseId: event.response?.id ?? null });
        } else if (event.type === 'response.failed') {
          writeEvent(res, 'error', { message: '模型生成失败，请稍后重试' });
        }
      } catch {
        // Ignore keep-alive or unknown upstream events.
      }
    }
  }
}

export function createApp(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
  const model = options.model ?? process.env.OPENAI_MODEL ?? 'gpt-5.6-terra';
  const origin = options.origin ?? process.env.ALLOWED_ORIGIN ?? '*';
  const limit = Number(options.limit ?? process.env.MAX_REQUESTS_PER_MINUTE ?? 20);
  const allowRequest = createLimiter(Number.isFinite(limit) ? limit : 20);
  const wechatToken = options.wechatToken ?? process.env.WECHAT_TOKEN;
  const wechatAppId = options.wechatAppId ?? process.env.WECHAT_APP_ID;
  const wechatAppSecret = options.wechatAppSecret ?? process.env.WECHAT_APP_SECRET;
  const userHistories = new Map();
  const processedMessageIds = new Map();
  let accessTokenCache = { value: '', expiresAt: 0 };

  async function askOpenAI(openId, prompt) {
    const history = userHistories.get(openId) ?? [];
    const input = [...history, { role: 'user', content: prompt }].slice(-12);
    const response = await fetchImpl(OPENAI_RESPONSES_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model,
        instructions: '你是微信里的可靠中文助手。回答简洁、准确，尽量控制在1000个汉字以内；不确定时明确说明。',
        input,
        max_output_tokens: 1800
      })
    });
    if (!response.ok) {
      const detail = await response.text();
      console.error('OpenAI API error:', response.status, detail.slice(0, 1000));
      throw new Error(`OpenAI API ${response.status}`);
    }
    const answer = extractResponseText(await response.json());
    if (!answer) throw new Error('模型没有返回文本');
    userHistories.set(openId, [...input, { role: 'assistant', content: answer }].slice(-12));
    return answer.slice(0, 1900);
  }

  async function getWechatAccessToken() {
    if (accessTokenCache.value && Date.now() < accessTokenCache.expiresAt) return accessTokenCache.value;
    const url = new URL('https://api.weixin.qq.com/cgi-bin/token');
    url.searchParams.set('grant_type', 'client_credential');
    url.searchParams.set('appid', wechatAppId);
    url.searchParams.set('secret', wechatAppSecret);
    const response = await fetchImpl(url);
    const payload = await response.json();
    if (!response.ok || !payload.access_token) {
      throw new Error(`获取微信 access_token 失败：${payload.errcode ?? response.status}`);
    }
    accessTokenCache = {
      value: payload.access_token,
      expiresAt: Date.now() + Math.max(60, Number(payload.expires_in ?? 7200) - 300) * 1000
    };
    return accessTokenCache.value;
  }

  async function sendWechatText(openId, content) {
    const token = await getWechatAccessToken();
    const url = new URL('https://api.weixin.qq.com/cgi-bin/message/custom/send');
    url.searchParams.set('access_token', token);
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ touser: openId, msgtype: 'text', text: { content } })
    });
    const payload = await response.json();
    if (!response.ok || payload.errcode !== 0) {
      if (payload.errcode === 40014 || payload.errcode === 42001) accessTokenCache = { value: '', expiresAt: 0 };
      throw new Error(`发送微信消息失败：${payload.errcode ?? response.status} ${payload.errmsg ?? ''}`);
    }
  }

  async function processWechatMessage(message) {
    try {
      if (message.type !== 'text') {
        await sendWechatText(message.fromUser, '目前只支持文字消息，请发一段文字给我。');
        return;
      }
      if (message.content.trim() === '/clear') {
        userHistories.delete(message.fromUser);
        await sendWechatText(message.fromUser, '对话记录已清空。');
        return;
      }
      const answer = await askOpenAI(message.fromUser, message.content.trim());
      await sendWechatText(message.fromUser, answer);
    } catch (error) {
      console.error('Wechat message processing failed:', error);
      try {
        await sendWechatText(message.fromUser, '抱歉，服务暂时不可用，请稍后再试。');
      } catch (sendError) {
        console.error('Wechat fallback message failed:', sendError);
      }
    }
  }

  return http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'POST, GET, OPTIONS',
        'access-control-allow-headers': 'content-type'
      });
      return res.end();
    }

    if (req.method === 'GET' && requestUrl.pathname === '/health') {
      return json(res, 200, { ok: true, model, wechatConfigured: Boolean(wechatToken && wechatAppId && wechatAppSecret) }, origin);
    }

    if (requestUrl.pathname === '/wechat') {
      const signature = requestUrl.searchParams.get('signature') ?? '';
      const timestamp = requestUrl.searchParams.get('timestamp') ?? '';
      const nonce = requestUrl.searchParams.get('nonce') ?? '';
      if (!verifyWechatSignature(wechatToken, timestamp, nonce, signature)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('invalid signature');
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(requestUrl.searchParams.get('echostr') ?? '');
      }
      if (req.method === 'POST') {
        if (!apiKey || !wechatAppId || !wechatAppSecret) {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('service not configured');
        }
        const message = parseWechatMessage(await readText(req));
        if (!message.fromUser || !message.messageId) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('invalid message');
        }
        const duplicate = processedMessageIds.has(message.messageId);
        processedMessageIds.set(message.messageId, Date.now());
        for (const [id, time] of processedMessageIds) {
          if (Date.now() - time > 10 * 60_000) processedMessageIds.delete(id);
        }
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('success');
        if (!duplicate) void processWechatMessage(message);
        return;
      }
      res.writeHead(405, { allow: 'GET, POST' });
      return res.end();
    }

    if (req.method !== 'POST' || requestUrl.pathname !== '/api/chat') {
      return json(res, 404, { error: '接口不存在' }, origin);
    }

    const clientIp = req.socket.remoteAddress ?? 'unknown';
    if (!allowRequest(clientIp)) {
      return json(res, 429, { error: '请求过于频繁，请稍后再试' }, origin);
    }
    if (!apiKey) {
      return json(res, 503, { error: '服务器尚未配置 OPENAI_API_KEY' }, origin);
    }

    let messages;
    try {
      const body = await readJson(req);
      messages = validateMessages(body.messages);
    } catch (error) {
      return json(res, 400, { error: error.message }, origin);
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'access-control-allow-origin': origin,
      'x-accel-buffering': 'no'
    });
    res.flushHeaders();

    const controller = new AbortController();
    req.on('close', () => controller.abort());

    try {
      const upstream = await fetchImpl(OPENAI_RESPONSES_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model,
          instructions: '你是一个可靠、友善的中文助手。回答清晰、准确；不确定时明确说明。',
          input: messages,
          stream: true
        }),
        signal: controller.signal
      });
      await relayOpenAIStream(upstream, res);
    } catch (error) {
      if (error.name !== 'AbortError') {
        console.error('Chat request failed:', error);
        writeEvent(res, 'error', { message: '连接模型服务失败，请稍后重试' });
      }
    } finally {
      res.end();
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  createApp().listen(port, '0.0.0.0', () => {
    console.log(`HarmonyGPT server listening on http://0.0.0.0:${port}`);
  });
}
