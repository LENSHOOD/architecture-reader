'use strict';
// A POST can fail before headers (ordinary JSON) or after activity was flushed (terminal error frame).
async function readArchitectureChat(response, onActivity) {
  if (
    !response.ok ||
    !response.headers.get('Content-Type')?.includes('application/x-ndjson')
  ) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok || typeof data.answer !== 'string')
      throw new Error(data.error || '问答服务未能返回答案。');
    return data;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = '',
    answer;
  function consume(line) {
    if (!line.trim()) return;
    const row = JSON.parse(line);
    if (row.type === 'error') throw new Error(row.error);
    if (row.type === 'activity') onActivity(row);
    if (row.type === 'answer') answer = row;
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      tail += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const rows = tail.split('\n');
      tail = rows.pop();
      for (const row of rows) consume(row);
      if (done) break;
    }
    consume(tail);
    if (!answer)
      throw new Error('问答连接已中断。已收到的查证记录可以展开查看。');
    return answer;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
if (typeof module !== 'undefined' && module.exports)
  module.exports = { readArchitectureChat };
