'use strict';
// The source and evidence dialog: what a cited line range looks like at the pinned commit.
function createSourceView(ctx) {
    let sourceRequest = 0;
    function paintSource(title, type, info, blocks, footer = '', highlight = 0) {
      ctx.$('#source-title').textContent = title;
      ctx.$('#source-kind').textContent = type;
      const snippets = blocks
        .map(
          ([start, lines]) =>
            `<pre class="src-block">${lines.map((line, i) => `<span class="src-line${start + i === highlight ? ' sm-highlight' : ''}"><i>${start + i}</i>${ctx.escape(line)}</span>`).join('')}</pre>`,
        )
        .join('');
      ctx.$('#source-body').innerHTML =
        `<div class="source-info">${info}</div>${snippets}${footer}`;
      if (!ctx.source.open) ctx.source.showModal();
      ctx.source.scrollTop = 0;
    }
    function openProof(id) {
      const e = ctx.evidence[id];
      if (!e) return;
      const kind = id.endsWith('-test')
        ? '测试定义 · 固定提交'
        : '源码证据 · 固定提交';
      paintSource(
        e.title,
        kind,
        `${ctx.escape(e.path)}<br>Git ${ctx.escape(ctx.commit.slice(0, 8))} · L${ctx.ranges(e.blocks)} · blob ${ctx.escape(e.blob.slice(0, 8))}`,
        e.blocks, '', id.startsWith('scan-') || id.startsWith('smell-src-') ? e.blocks[0][0] : 0,
      );
    }
    function openSymbol(index, file = ctx.selectedFile()) {
      const symbol = file?.symbols[index];
      if (!symbol) return;
      const [name, line, text] = symbol;
      const blocks = [[line, text.split('\n')]];
      paintSource(
        name,
        (file.path.endsWith('.py') ? 'Python' : 'TypeScript / JavaScript') +
          ' AST · 符号定位',
        `${ctx.escape(file.path)}<br>Git ${ctx.commit.slice(0, 8)} · L${ctx.ranges(blocks)}`,
        blocks,
      );
    }
    function sourceEndpoint(path, line = 1) {
      const workspace = ctx.snapshot.workspace;
      if (
        !workspace?.project ||
        !workspace.repo ||
        !workspace.version ||
        location.protocol === 'file:'
      )
        return '';
      const base = location.pathname.includes('/p/')
        ? location.pathname.split('/p/')[0] + '/'
        : '/architecture-reader/';
      const url = new URL(
        `${base}p/${encodeURIComponent(workspace.project)}/${encodeURIComponent(workspace.repo)}/source`,
        location.origin,
      );
      url.searchParams.set('v', workspace.version);
      url.searchParams.set('path', path);
      url.searchParams.set('line', String(Math.max(1, line)));
      return url.href;
    }
    function fileLanguage(path) {
      if (path.endsWith('.py')) return 'Python';
      if (/\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(path)) return 'TypeScript / JavaScript';
      if (path.endsWith('.go')) return 'Go';
      if (path.endsWith('.sql')) return 'SQL';
      if (/\.(md|mdx)$/.test(path)) return '文档';
      return '源码';
    }
    function openPathLine(path, line = 1, title = '') {
      if (!path) return;
      const endpoint = sourceEndpoint(path, line);
      const request = ++sourceRequest;
      const language = fileLanguage(path);
      const heading = title || path.split('/').at(-1);
      if (!endpoint) {
        const key = `${path}:${line}`;
        const bound = ctx.snapshot.intentEvidence?.[key];
        if (bound) {
          paintSource(
            heading,
            `${language} · 固定提交摘录`,
            `${ctx.escape(bound.path)}<br>Git ${ctx.escape(ctx.commit.slice(0, 8))} · L${bound.line} · blob ${ctx.escape(bound.blob.slice(0, 8))}`,
            bound.blocks,
            '<p class="source-hint">离线页面展示围绕定位行的源码摘录。托管项目页可以读取固定提交的完整文件。</p>',
            bound.line,
          );
          return;
        }
        const file = ctx.files.find((f) => f.path === path);
        const blocks = (file?.symbols || [])
          .filter((symbol) => symbol[2])
          .map((symbol) => [symbol[1], symbol[2].split(/\r?\n/)]);
        paintSource(
          heading,
          `${language} · 索引摘要`,
          `${ctx.escape(path)}<br>Git ${ctx.escape(ctx.commit.slice(0, 8))}`,
          blocks,
          '<p class="source-hint">当前页面提供索引摘要。托管项目页可以读取固定提交的完整文件。</p>',
          line,
        );
        return;
      }
      paintSource(
        heading,
        `${language} · 固定提交源码`,
        `${ctx.escape(path)}<br>Git ${ctx.escape(ctx.commit)} · 正在读取…`,
        [],
        '<p class="source-hint">正在读取固定提交中的完整文件…</p>',
      );
      fetch(endpoint, { cache: 'no-store' })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        })
        .then((payload) => {
          if (request !== sourceRequest) return;
          const range = `${payload.start}–${payload.end} / ${payload.total} 行`;
          const footer = payload.truncated
            ? `<p class="source-hint">当前显示文件中包含定位行的 ${range}。</p>`
            : `<p class="source-hint">共 ${range}。</p>`;
          paintSource(
            heading,
            `${language} · 固定提交源码`,
            `${ctx.escape(payload.path)}<br>Git ${ctx.escape(payload.commit)} · ${ctx.escape(range)}`,
            [[payload.start, payload.lines]],
            footer,
            payload.line,
          );
          const mark = ctx.$('#source-body .sm-highlight');
          if (mark) mark.scrollIntoView({ block: 'center' });
        })
        .catch((error) => {
          if (request !== sourceRequest) return;
          paintSource(
            heading,
            `${language} · 读取失败`,
            `${ctx.escape(path)}<br>Git ${ctx.escape(ctx.commit)}`,
            [],
            `<p class="source-error">无法读取该提交的源码。${ctx.escape(error.message || '')}</p>`,
          );
        });
    }
    function openFileCode(file, line = 1) {
      if (!file) return;
      openPathLine(file.path, line);
    }
    function openAnchor(path, line, sym = '') {
      const key = `${path}:${line}`;
      const bound = ctx.snapshot.intentEvidence?.[key];
      const file = ctx.files.find((f) => f.path === path);
      const endpoint = sourceEndpoint(path, line);
      const extras = [];
      if (endpoint) {
        extras.push(ctx.button('open-path-line', `${path}:${line}`, '查看完整文件（固定提交）', 'outline'));
      }
      if (file) {
        extras.push(ctx.button('find-file', file.id, '在代码城市中定位 →', 'outline'));
      }
      const footer = extras.length ? ctx.actions(...extras) : '';
      if (bound) {
        const language = fileLanguage(bound.path);
        paintSource(
          sym || bound.path.split('/').at(-1),
          `${language} · 意图层证据`,
          `${ctx.escape(bound.path)}<br>Git ${ctx.escape(ctx.commit.slice(0, 8))} · L${bound.line} · blob ${ctx.escape(bound.blob.slice(0, 8))}`,
          bound.blocks,
          footer,
          bound.line,
        );
        return;
      }
      openPathLine(path, line, sym);
    }

  return { paintSource, openProof, openSymbol, openFileCode, openPathLine, openAnchor };
}
