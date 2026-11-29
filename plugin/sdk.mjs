import { publicItems } from './public-output.mjs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// One private, tool-free SDK turn. The Python host services typed Git/AST queries.
const root = fileURLToPath(new URL('.', import.meta.url));
const input = [];
for await (const part of process.stdin) input.push(part);
const { config, prompt, trace, abortAfter = 170 } = JSON.parse(
  Buffer.concat(input),
);
const dir = await mkdtemp(join(tmpdir(), 'arch-reader-sdk-'));
const cwd = join(dir, 'work');
await mkdir(cwd);
const env = Object.fromEntries(
  [
    'PATH',
    'HOME',
    'TMPDIR',
    'LANG',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
  ]
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]]),
);
Object.assign(env, {
  CLAUDE_CONFIG_DIR: join(dir, 'config'),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_MAX_RETRIES: '1',
  ANTHROPIC_BASE_URL: config.baseUrl,
  ANTHROPIC_MODEL: config.model,
  [config.auth === 'token' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY']:
    config.secret,
});
const frame = (data) => process.stdout.write(JSON.stringify(data) + '\n');
let diagnostic = '';
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), abortAfter * 1000);
try {
  const run = query({
    prompt,
    options: {
      cwd,
      env,
      model: config.model,
      settingSources: [],
      plugins: [{ type: 'local', path: root }],
      systemPrompt: await readFile(join(root, 'prompts/analyst.md'), 'utf8'),
      tools: [],
      strictMcpConfig: true,
      mcpServers: {},
      permissionMode: 'dontAsk',
      persistSession: false,
      maxTurns: 1,
      includePartialMessages: Boolean(trace),
      abortController: controller,
      stderr: (text) => {
        diagnostic = (diagnostic + text).slice(-4000);
      },
    },
  });
  let result;
  let streamed = false;
  const items = publicItems((kind, item) => frame({ kind, item }));
  for await (const message of run) {
    if (
      trace &&
      message.type === 'stream_event' &&
      message.event?.delta?.type === 'text_delta'
    ) {
      streamed = true;
      items.feed(message.event.delta.text);
    }
    if (trace && !streamed && message.type === 'assistant' && !message.error) {
      for (const block of message.message.content)
        if (block.type === 'text') items.feed(block.text);
    }
    if (message.type !== 'result') continue;
    if (message.subtype !== 'success' || message.is_error)
      throw Error(
        [message.subtype, message.result, ...(message.errors || [])].join(' '),
      );
    result = message.result;
  }
  if (!result) throw Error('empty response');
  frame({ text: result });
} catch (err) {
  // Relay errors can echo request bodies or credentials. Only send classified failures to the UI.
  const msg = `${err.message} ${diagnostic}`;
  const reason =
    /401|403|unauthorized|authentication|invalid.*key|not logged in/i.test(msg)
      ? '中转站鉴权失败，请检查认证方式和密钥。'
      : /429|rate.limit/i.test(msg)
        ? '中转站限流，请稍后重试。'
        : /502|503|504|temporarily unavailable/i.test(msg)
          ? '中转站上游暂不可用，请稍后重试或在模型设置中更换模型。'
          : /balance|quota|credit|402/i.test(msg)
            ? '中转站额度不足，请检查账户。'
            : /404|model.*not found|unknown model/i.test(msg)
              ? '中转站未找到模型或接口，请核对模型 ID 和 Base URL。'
              : /timeout|abort/i.test(msg)
                ? '模型响应超时，请稍后重试。'
                : 'Claude Agent SDK 调用失败，请核对网络、中转站和模型兼容性。';
  frame({ error: reason });
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await rm(dir, { recursive: true, force: true });
}
