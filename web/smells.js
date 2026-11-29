'use strict';
function createSmellView(
  snapshot,
  {
    $,
    escape,
    number,
    button,
    header,
    panel,
    section,
    current,
    refresh,
    replaceRoute,
    paintSource,
    canEnterRoom,
  },
) {
  const report = snapshot.smellReport;
  const findings = report?.findings || [];
  const rules = report?.rules || [];
  const nameOf = (kind) => rules.find((r) => r.kind === kind)?.name || kind;
  const selected = (id) => findings.find((f) => f.id === id);
  const live = Boolean(snapshot.workspace && location.protocol !== 'file:');
  const hasArchive = Boolean(live && report?.download);
  const hasCatalog = Boolean(live && (hasArchive || report?.schema === 1));
  const verdictNames = {
    all: '全部',
    pending: '待复核',
    confirmed: '已确认',
    dismissed: '已驳回',
  };
  const baseUrl = live
    ? `/architecture-reader/p/${encodeURIComponent(snapshot.workspace.project)}/${encodeURIComponent(snapshot.workspace.repo)}/`
    : '';
  const versionQuery = live
    ? `v=${encodeURIComponent(snapshot.workspace.version)}`
    : '';
  const updateButton = (kind, label) =>
    live
      ? `<button type="button" class="ar-secondary" data-agent="update" data-scope="${kind}">${label}</button>`
      : '';
  const total = rules.reduce((sum, r) => sum + r.candidates, 0);
  const reviewed = rules.reduce((sum, r) => sum + r.reviewed, 0);
  let reviewJob;
  function reviewActions() {
    const done = reviewJob?.reviewProgress?.reviewed ?? reviewed;
    const remaining = total - done;
    const running = ArchitectureAgent.busy(reviewJob);
    const retry = reviewJob?.state === 'failed';
    const action = running ? 'update' : 'review-all';
    const label = running
      ? '查看复核进度'
      : retry
        ? '继续完成全量复核'
        : `复核全部剩余候选（${number(remaining)} 组）`;
    const status = running
      ? remaining
        ? '正在复核'
        : '正在发布'
      : retry
        ? '任务中断'
        : remaining
          ? '整仓复核'
          : '已全部复核';
    const parts = [
      `<div><strong>${status}</strong><span>已复核 ${number(done)} / ${number(total)} 组 · 剩余 ${number(remaining)} 组</span></div>`,
    ];
    if (live && (remaining || running || retry)) {
      parts.push(
        `<button class="ar-primary" type="button" data-agent="${action}" data-scope="smells-all">${label}</button>`,
      );
      if (remaining && !running) {
        const batches = number(Math.ceil(remaining / report.perKind));
        parts.push(
          `<small>分 ${batches} 批调用当前模型，每批最多 ${report.perKind} 组。关闭页面后任务继续。</small>`,
        );
      }
    } else if (live && reviewed < total && reviewJob?.state === 'done') {
      parts.push(
        `<a href="${baseUrl}#view=smells&series=confirmed">查看已发布的结果 →</a>`,
      );
    }
    return parts.join('');
  }
  function setJob(job) {
    const workspace = snapshot.workspace;
    reviewJob =
      job.kind === 'smells-all' &&
      job.repo === workspace?.repo &&
      job.version === workspace?.version
        ? job
        : null;
    const bar = $('#sm-review-all');
    if (bar) {
      const html = reviewActions();
      if (bar.innerHTML !== html) bar.innerHTML = html;
    }
  }
  const rawTotal = (report?.engines || []).reduce(
    (sum, e) => sum + (e.status === 'ok' ? e.hits : 0),
    0,
  );
  const modeOf = (state) =>
    state.smellMode || (hasArchive ? 'scan' : 'confirmed');
  const labelOf = (mode) =>
    ({ scan: '扫描命中', candidates: '复核候选', confirmed: 'Agent 确认' })[
      mode
    ];
  const pickAction = (mode) =>
    ({ scan: 'smell-hit', candidates: 'smell-candidate', confirmed: 'smell' })[
      mode
    ];
  const unitOf = (mode) => (mode === 'candidates' ? '组' : '条');
  const formatDensity = (n) =>
    n === null
      ? '—'
      : n.toLocaleString('zh-CN', { maximumSignificantDigits: 3 });
  const PAGE = 12;
  let tree,
    confirmed,
    scan,
    hits = [],
    loadStatus = 'idle';
  let catalog,
    catalogStatus = 'idle',
    catalogError = '';
  function dataFor(state) {
    if (modeOf(state) === 'candidates')
      return catalog?.filtered(state.smellVerdict);
    return modeOf(state) === 'scan' ? scan : confirmed;
  }
  async function loadCatalog() {
    if (!hasCatalog || catalogStatus !== 'idle') return;
    catalogStatus = 'loading';
    try {
      const response = await fetch(baseUrl + 'candidates.json?' + versionQuery);
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw Error(result.error || '读取候选清单失败');
      }
      const archive = await response.json();
      if (
        archive.schema !== 1 ||
        archive.commit !== snapshot.commit ||
        archive.version !== snapshot.workspace.version ||
        archive.scanFingerprint !== (report.scanFingerprint ?? null) ||
        archive.groups.length !== total
      )
        throw Error('候选清单与当前发布快照不符');
      catalog = SmellMap.candidateIndex(archive.groups, tree);
      catalogStatus = 'ready';
    } catch (error) {
      catalogStatus = 'error';
      catalogError = error.message;
    }
    const state = current();
    if (
      state.view === 'smells' &&
      (modeOf(state) === 'candidates' || state.smellHit !== '')
    ) {
      if (modeOf(state) === 'candidates' && state.smellCandidate) {
        alignRecord(state, catalog?.byId.get(state.smellCandidate));
        replaceRoute();
      }
      refresh();
    }
  }
  const matches = new Map();
  function prepare() {
    if (tree) return;
    tree = SmellMap.geography(snapshot.files);
    confirmed = SmellMap.series(findings, tree);
    for (const f of findings)
      for (const origin of f.origins || []) {
        const key = SmellMap.originKey(origin);
        if (!matches.has(key)) matches.set(key, []);
        matches.get(key).push(f);
      }
  }
  async function loadArchive() {
    if (!hasArchive || loadStatus !== 'idle') return;
    loadStatus = 'loading';
    try {
      const response = await fetch(baseUrl + 'scan.json?' + versionQuery);
      if (!response.ok) throw Error();
      const archive = await response.json();
      if (archive.commit !== snapshot.commit || !Array.isArray(archive.signals))
        throw Error();
      const records = archive.signals.map((record, id) => ({
        ...record,
        id: String(id),
      }));
      scan = SmellMap.series(records, tree);
      hits = records;
      loadStatus = 'ready';
    } catch {
      loadStatus = 'error';
    }
    const state = current();
    if (state.view === 'smells' && modeOf(state) === 'scan') {
      if (state.smellHit !== '') {
        alignRecord(state, hits[state.smellHit]);
        replaceRoute();
      }
      refresh();
    }
  }
  function proofList(finding) {
    return section(
      '源码依据',
      finding.refs
        .map((id) => {
          const proof = snapshot.evidence[id];
          const [first, lines] = proof.blocks[0];
          return button(
            'proof',
            id,
            `${escape(proof.path)}<small>L${first}–${first + lines.length - 1}</small>`,
            'evidence',
          );
        })
        .join(''),
    );
  }
  const statusNames = {
    ok: '已完成',
    failed: '失败',
    unavailable: '未安装',
    'not-configured': '未接入',
    'not-applicable': '不适用',
  };
  function engineCoverage() {
    if (!report.engines) return '';
    const download = hasArchive
      ? `<a download="scan-${escape(snapshot.commit.slice(0, 8))}.json" href="${baseUrl}scan.json?${versionQuery}">下载全部外部扫描命中（JSON）</a>`
      : '';
    const rows = report.engines
      .map((e) => {
        const skip = Object.entries(e.skipped || {})
          .filter(([, n]) => n)
          .map(([reason, n]) => `${escape(reason)} ${number(n)}`);
        if (e.invalid) skip.push(`行号无效 ${number(e.invalid)}`);
        const detail = [e.detail && escape(e.detail), ...skip]
          .filter(Boolean)
          .join(' · ');
        const languages = Object.entries(e.languages || {})
          .map(([lang, n]) => `${escape(lang)} ${number(n)}`)
          .join(' · ');
        return `<tr><th scope="row">${escape(e.tool)} <small>${escape(e.version || '')}</small></th><td>${escape(statusNames[e.status] || e.status)}</td><td>${e.status === 'ok' ? number(e.files) : '—'}</td><td>${e.status === 'ok' ? number(e.hits) : '—'}</td></tr>${detail || languages ? `<tr class="scan-detail"><td colspan="4">${[detail, languages].filter(Boolean).join('<br>')}</td></tr>` : ''}`;
      })
      .join('');
    return `<details class="smell-rules scan-engines"><summary>扫描工具与覆盖范围</summary><table><thead><tr><th>工具 / 版本</th><th>状态</th><th>纳入文件</th><th>原始命中</th></tr></thead><tbody>${rows}</tbody></table>${download}</details>`;
  }
  function originList(finding) {
    if (!finding.origins?.length) return '';
    return section(
      '扫描依据',
      finding.origins
        .map(
          (o) =>
            `<div class="scan-origin"><strong>${escape(o.tool)} <small>${escape(o.version || '')}</small></strong> <code>${escape(o.rule)}</code><p>${escape(o.message)}</p>${o.sites
              .map((s, i) => {
                const label = `${escape(s.path)}<small>L${s.start}–${s.end}</small>`;
                return o.refs?.[i]
                  ? button('proof', o.refs[i], label, 'evidence')
                  : `<div class="evidence">${label}</div>`;
              })
              .join('')}</div>`,
        )
        .join(''),
    );
  }
  function breadcrumbs(path) {
    const parts = path ? path.split('/') : [];
    const links = [
      button(
        'smell-path',
        '',
        '整仓',
        'sm-crumb-link',
        !path ? 'aria-current="location"' : '',
      ),
    ];
    parts.forEach((name, i) =>
      links.push(
        button(
          'smell-path',
          parts.slice(0, i + 1).join('/'),
          escape(name),
          'sm-crumb-link',
          i === parts.length - 1 ? 'aria-current="location"' : '',
        ),
      ),
    );
    return `<nav class="sm-breadcrumbs" aria-label="热点目录路径">${links.join('<span aria-hidden="true">/</span>')}</nav>`;
  }
  function toggles(action, items, active, cls) {
    return `<div class="${cls}">${items.map(([value, label]) => button(action, value, label, '', `aria-pressed="${value === active}"`)).join('')}</div>`;
  }
  function legend(base, mode) {
    const key = ['＜0.75×', '0.75–1.25×', '1.25–2×', '≥2×']
      .map((name, i) => `<span><i class="sm-tone-${i}"></i>${name}</span>`)
      .join('');
    return `<div class="sm-legend"><span>面积 <b>${mode === 'candidates' ? '候选组数' : mode === 'scan' ? '命中条数' : '确认条数'}</b></span><span>颜色 <b>每千行密度 / 整仓均值</b></span><div class="sm-scale">${key}</div></div><p class="sm-method">整仓同类均值 ${formatDensity(base)} ${unitOf(mode)} / 千行 ${escape(snapshot.metric)}。条纹块汇总小项，点击可展开排行。</p>`;
  }
  function treemap(data, scope, kind, width, height, unit, depth = 0) {
    const children = data.children(scope, kind);
    const nodes = SmellMap.visible(
      children,
      width < 360 ? 0.09 : 0.026,
      width < 360 ? 4 : 9,
    );
    const base = data.density('', kind);
    return SmellMap.layout(nodes, width, height)
      .map(({ node, x, y, w, h }) => {
        const rect = `left:${(x / width) * 100}%;top:${(y / height) * 100}%;width:${(w / width) * 100}%;height:${(h / height) * 100}%`;
        const small = w < 103 || h < 62;
        let tile;
        if (node.rest) {
          const name = `其余 ${number(node.rest)} 项`;
          tile = button(
            'smell-rank-at',
            scope,
            `<span>${name}</span><strong>${number(node.count)}</strong>`,
            'sm-tile sm-rest',
            `title="${name} · ${number(node.count)} ${unit}，查看完整排行"`,
          );
        } else {
          const density = data.density(node.path, kind);
          const tone = SmellMap.band(density, base);
          const title = escape(
            `${node.path} · ${number(node.count)} ${unit} · 每千行 ${formatDensity(density)} ${unit}`,
          );
          const branch = node.children.length > 0;
          // Opening the dominant directory one level in the overview exposes the real packages.
          const nested =
            depth === 0 &&
            branch &&
            node.count > data.count(scope, kind) * 0.55 &&
            w >= 225 &&
            h >= 140 &&
            data.children(node.path, kind).length > 1;
          if (nested) {
            const head = button(
              'smell-path',
              node.path,
              `<b>${escape(node.name)}/</b><span>${number(node.count)} ${unit}&nbsp; ↘</span>`,
              'sm-parent-head',
              `title="${title}"`,
            );
            tile = `<div class="sm-parent">${head}<div class="sm-nested">${treemap(data, node.path, kind, w - 8, h - 39, unit, depth + 1)}</div></div>`;
          } else {
            const hint =
              w > 110 && h > 96
                ? `<small>${branch ? '目录' : '文件'} · ${formatDensity(density)} ${unit}/千行</small>`
                : '';
            tile = button(
              'smell-path',
              node.path,
              `<span>${escape(node.name)}${branch ? '/' : ''}</span><strong>${number(node.count)}</strong>${hint}`,
              `sm-tile sm-tone-${tone}`,
              `title="${title}" aria-label="${title}"`,
            );
          }
        }
        return `<div class="sm-cell${small ? ' sm-small' : ''}" style="${rect}">${tile}</div>`;
      })
      .join('');
  }
  function ranking(nodes, data, kind, unit) {
    const base = data.density('', kind);
    const rows = nodes.map((node) => {
      const density = data.density(node.path, kind);
      return button(
        'smell-path',
        node.path,
        `<span class="sm-rank-name">${escape(node.name)}${node.children.length ? '/' : ''}</span><span class="sm-track"><i class="sm-tone-${SmellMap.band(density, base)}" style="width:${(node.count / nodes[0].count) * 100}%"></i></span><b>${number(node.count)}</b><small>${formatDensity(density)}</small>`,
        'sm-rank-row',
      );
    });
    return `<div class="sm-ranking"><div class="sm-rank-row sm-rank-head"><span>目录 / 文件</span><span></span><span>${unit}数</span><span>${unit}/千行</span></div>${rows.join('')}</div>`;
  }
  function fileStrip(rows, mode) {
    const last = rows.reduce(
      (latest, r) => Math.max(latest, r.sites[0].start),
      1,
    );
    const buckets = Array.from({ length: Math.min(28, last) }, () => []);
    for (const r of rows)
      buckets[
        Math.floor(((r.sites[0].start - 1) * buckets.length) / last)
      ].push(r);
    const max = Math.max(...buckets.map((b) => b.length));
    const bars = buckets.map((bucket) => {
      if (!bucket.length) return '<span class="sm-bin"></span>';
      const first = bucket.reduce((a, b) =>
        a.sites[0].start <= b.sites[0].start ? a : b,
      );
      const label = `从 L${first.sites[0].start} 开始 · ${bucket.length} ${unitOf(mode)}，查看首项`;
      return button(
        pickAction(mode),
        first.id,
        `<i style="height:${Math.max(8, (100 * bucket.length) / max)}%"></i>`,
        'sm-bin',
        `aria-label="${label}" title="${label}"`,
      );
    });
    return `<div class="sm-file-strip"><b>记录在源码中的位置</b><div class="sm-histogram">${bars.join('')}</div><div class="sm-axis"><span>L1</span><span>L${last} · 最后一处起始行</span></div></div>`;
  }
  function emptyScope(mode, state) {
    const other = mode === 'scan' ? 'confirmed' : 'scan';
    const alternatives = [
      mode === 'candidates' &&
        state.smellVerdict !== 'all' &&
        button('smell-verdict', 'all', '查看全部状态', 'ctl'),
      state.smellKind && button('smell-kind', '', '清除类型筛选', 'ctl'),
      state.smellPath &&
        button(
          'smell-path',
          SmellMap.parent(state.smellPath),
          '返回上级',
          'ctl',
        ),
      (other === 'confirmed' || hasArchive) &&
        button('smell-mode', other, `查看${labelOf(other)}`, 'ctl'),
    ].filter(Boolean);
    return `<div class="sm-empty"><strong>当前范围没有${labelOf(mode)}记录</strong><p>${mode === 'confirmed' ? '复核按批次进行，其他位置可能仍有待查证的扫描信号。' : '可以扩大目录范围，或切换类型查看。'}</p><div class="actions">${alternatives.join('')}</div></div>`;
  }
  function mapCard(state, data, mode) {
    const scope = state.smellPath,
      kind = state.smellKind;
    const isFile = scope && !tree.get(scope)?.children.length;
    const value = data?.count(scope, kind);
    const layouts = toggles(
      'smell-layout',
      [
        ['map', '矩形图'],
        ['rank', '排行'],
      ],
      state.smellLayout,
      'sm-layout-switch',
    );
    const scanTab = hasArchive
      ? [
          [
            'scan',
            `扫描命中 <b>${number(scan ? scan.count('') : rawTotal)}</b>`,
          ],
        ]
      : [];
    const modes = toggles(
      'smell-mode',
      [
        ...scanTab,
        ...(hasCatalog
          ? [['candidates', `复核候选 <b>${number(total)}</b>`]]
          : []),
        ['confirmed', `Agent 确认 <b>${number(findings.length)}</b>`],
      ],
      mode,
      'sm-mode-switch',
    );
    let verdicts = '';
    if (mode === 'candidates' && catalog) {
      const options = Object.entries(verdictNames).map(([key, name]) => {
        const count = catalog.filtered(key).count(scope, kind);
        return [key, `${name} <b>${number(count)}</b>`];
      });
      verdicts = `<div class="sm-verdict-row" aria-label="已发布快照的复核状态">${toggles('smell-verdict', options, state.smellVerdict, 'sm-verdict-switch')}</div>`;
    }
    let plot = '';
    if (!data && mode === 'candidates') {
      plot =
        catalogStatus === 'error'
          ? `<div class="sm-empty" role="status"><p>${escape(catalogError)}</p>${button('smell-catalog-retry', '', '重新读取候选', 'ctl')}</div>`
          : '<div class="sm-empty" role="status">正在读取当前快照的候选清单…</div>';
    } else if (!data) {
      plot =
        loadStatus === 'error'
          ? `<div class="sm-empty" role="status"><strong>扫描明细加载失败</strong><p>可重试或切换到已随快照载入的 Agent 确认。</p>${button('smell-retry', '', '重新加载', 'ctl')}</div>`
          : '<div class="sm-empty" role="status">正在载入本次提交的扫描明细…</div>';
    } else if (!value) plot = emptyScope(mode, state);
    else if (isFile) plot = fileStrip(data.rows(scope, kind), mode);
    else if (state.smellLayout === 'rank')
      plot = ranking(data.children(scope, kind), data, kind, unitOf(mode));
    else {
      const width = Math.max(
        224,
        ($('#work').clientWidth || $('.columns').clientWidth) - 36,
      );
      const height = width < 430 ? 245 : 282;
      plot = `<div class="sm-map" style="height:${height}px" role="group" aria-label="${labelOf(mode)}矩形树图">${treemap(data, scope, kind, width, height, unitOf(mode))}</div>`;
    }
    const filter = kind
      ? button(
          'smell-kind',
          '',
          `${escape(nameOf(kind))} ×`,
          'sm-filter-clear',
          'aria-label="清除异味类型筛选"',
        )
      : '';
    return `<section class="panel sm-map-card"><div class="sm-heading"><div><h2>目录热点</h2><p>点进目录，追到文件与函数。</p></div>${modes}</div>${verdicts}<div class="sm-scope-line">${breadcrumbs(scope)}${filter}<span class="sm-scope-count">${value === undefined ? '' : `${number(value)} ${unitOf(mode)}`}</span>${isFile ? '' : layouts}</div>${plot}${data && value && !isFile ? legend(data.density('', kind), mode) : ''}${!hasArchive ? '<p class="sm-method">此页面可展示快照内已确认的发现。逐条外部扫描命中需要带扫描存档的项目页面。</p>' : ''}</section>`;
  }
  function rowList(state, data, mode) {
    if (!data) return '';
    const rows = data.rows(state.smellPath, state.smellKind);
    if (!rows.length) return '';
    const page = Math.min(state.smellPage, Math.ceil(rows.length / PAGE) - 1);
    const start = page * PAGE;
    const visible = rows.slice(start, start + PAGE);
    const items = visible
      .map((r) => {
        const site = r.sites[0];
        const scanMode = mode === 'scan';
        const title = site.symbol || site.path.split('/').pop();
        const tools =
          mode === 'candidates'
            ? `${verdictNames[r.status]} · ${r.tools.join(' + ')}`
            : scanMode
              ? r.tool
              : [...new Set((r.origins || []).map((o) => o.tool))].join(' + ');
        const selectedId =
          mode === 'candidates'
            ? state.smellCandidate
            : scanMode
              ? state.smellHit
              : state.smell;
        const scopePrefix = state.smellPath && state.smellPath + '/';
        const path =
          scopePrefix && site.path.startsWith(scopePrefix)
            ? site.path.slice(scopePrefix.length)
            : site.path;
        return button(
          pickAction(mode),
          r.id,
          `<span class="sm-item-main"><strong>${escape(title)}</strong><code>${escape(path)} · L${site.start}</code></span><span class="sm-item-meta">${escape(nameOf(r.kind))}<small>${escape(tools)}</small></span><span aria-hidden="true">›</span>`,
          'sm-item',
          `aria-pressed="${selectedId === r.id}"`,
        );
      })
      .join('');
    const pager =
      rows.length > PAGE
        ? `<div class="sm-pager"><small>${number(start + 1)}–${number(start + visible.length)} / ${number(rows.length)}</small>${button('smell-page', page - 1, '上一页', 'ctl', page ? '' : 'disabled')}${button('smell-page', page + 1, '下一页', 'ctl', start + PAGE < rows.length ? '' : 'disabled')}</div>`
        : '';
    return `<section class="panel sm-records"><div class="sm-heading"><h2>${mode === 'candidates' ? '候选清单' : mode === 'scan' ? '扫描记录' : '确认的发现'} <span class="sm-counter">${number(rows.length)}</span></h2></div>${items}${pager}</section>`;
  }
  function reviewCoverage() {
    const languageCounts = Object.entries(report.languages || {})
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${escape(k)} ${number(v)}`)
      .join(' · ');
    return `<section class="panel sm-coverage"><h2>扫描与复核范围</h2><div class="sm-review-progress"><span>合并后候选 <b>${number(total)}</b> 组</span><i>›</i><span>Agent 已复核 <b>${number(reviewed)}</b> 组</span><i>›</i><span>确认 <b>${number(findings.length)}</b> 条</span></div><p class="sm-method">同一实现的多工具命中与 AST 信号会合并，以上数据来自已发布快照。图中每条记录归入第一处源码位置，其他位置列在详情中。</p>${engineCoverage()}<details class="smell-rules"><summary>候选筛选规则</summary><p>纳入 ${number(report.files)} 个实现文件，跳过 ${number(report.skipped)} 个。首批和「下一批」每类最多选 ${report.perKind} 组。</p><p>${languageCounts}</p><ul>${rules.map((r) => `<li><b>${escape(r.name)}</b> · ${escape(r.rule)} 已复核 ${number(r.reviewed)} / ${number(r.candidates)} 组。</li>`).join('')}</ul></details><div class="actions">${reviewed < total ? updateButton('smells-more', '继续复核下一批') : ''}${updateButton('smells', '从首批重新分析')}</div></section>`;
  }
  function types(scope, kind, data, mode) {
    const rows = rules
      .map((r) => ({ ...r, count: data.count(scope, r.kind) }))
      .sort((a, b) => b.count - a.count);
    const totalHere = data.count(scope);
    if (!totalHere) return '';
    return `<section class="sm-types"><div class="sm-side-heading"><h3>异味类型</h3><small>${labelOf(mode)} · ${unitOf(mode)}</small></div>${rows.map((r) => button('smell-kind', r.kind === kind ? '' : r.kind, `<span>${escape(r.name)}</span><i><b style="width:${(r.count / rows[0].count) * 100}%"></b></i><strong>${number(r.count)}</strong>`, 'sm-type-row', `aria-pressed="${r.kind === kind}" ${r.count ? '' : 'disabled'}`)).join('')}</section>`;
  }
  function examples(scope, kind) {
    const rows = confirmed.rows(scope, kind);
    if (!rows.length)
      return '<p class="sm-note">本次复核在当前范围内尚无确认记录。</p>';
    const multiple = rows.find(
      (f) =>
        new Set((f.origins || []).map((o) => o.tool).filter((t) => t !== 'AST'))
          .size > 1,
    );
    const clone = rows.find(
      (f) =>
        f.kind === 'duplicate' &&
        new Set(f.sites.map((s) => s.path)).size > 1 &&
        f !== multiple,
    );
    const picks = [
      [multiple, '多工具佐证'],
      [clone, '跨文件重复'],
    ].filter(([f]) => f);
    if (!picks.length)
      for (const f of rows.slice(0, 2)) picks.push([f, nameOf(f.kind)]);
    return picks
      .map(([f, label]) =>
        button(
          'smell',
          f.id,
          `<small>${escape(label)}</small><b>${escape(f.sites[0].symbol)}</b><span aria-hidden="true">↗</span>`,
          'sm-example',
        ),
      )
      .join('');
  }
  function overview(state, data, mode) {
    const scope = state.smellPath,
      kind = state.smellKind;
    const found = confirmed.count(scope, kind);
    const indexed = tree.get(scope)?.files || 0;
    const showExamples =
      mode !== 'candidates' ||
      ['all', 'confirmed'].includes(state.smellVerdict);
    const samples = showExamples
      ? `<section><div class="sm-side-heading"><h3>从确认的发现开始</h3><small>${number(found)} 条</small></div>${examples(scope, kind)}</section>`
      : '';
    return `<div class="sm-side-cap"><span class="sm-cap-icon" aria-hidden="true">▦</span> 范围概览</div><div class="sm-side-body"><h2>${escape(scope.split('/').pop() || '整个仓库')}</h2>${scope ? `<code class="sm-loc">${escape(scope)}</code>` : ''}<p class="sm-note">${number(indexed)} 个索引文件${kind ? ` · ${escape(nameOf(kind))}` : ''}</p>${data ? types(scope, kind, data, mode) : ''}${samples}</div>${scope && tree.get(scope)?.children.length && canEnterRoom(scope) ? `<div class="sm-dir-link">${button('floor-room', scope, '查看当前目录的架构依赖 →', 'outline')}</div>` : ''}<div class="sm-side-foot">已发布快照 · 已复核 <b>${number(reviewed)} / ${number(total)} 组</b></div>`;
  }
  const metricLabels = {
    CCN: '圈复杂度',
    cognitiveComplexity: '认知复杂度',
    NLOC: '有效代码行',
    parameters: '参数数',
    tokens: '重复 token',
  };
  function metricCards(origins) {
    const cards = origins.flatMap((o) =>
      Object.entries(o.metrics || {})
        .filter(([, v]) => Number.isFinite(v))
        .map(
          ([k, v]) =>
            `<div><small>${escape(o.tool)}</small><b>${number(v)}</b><span>${escape(metricLabels[k] || k)}</span></div>`,
        ),
    );
    return cards.length
      ? `<div class="sm-measures">${cards.join('')}</div>`
      : '';
  }
  function linkToRoom(path) {
    const room = SmellMap.parent(path);
    return canEnterRoom(room)
      ? button('floor-room', room, '查看目录依赖 →', 'outline')
      : '';
  }
  function confirmedDetail(f) {
    const origins = f.origins || [];
    const site = f.sites[0];
    const proof = origins.find((o) => o.refs?.length)?.refs[0] || f.refs[0];
    const first = snapshot.evidence[proof]?.blocks[0][0];
    return `<div class="sm-side-cap sm-confirmed-cap"><span aria-hidden="true">✓</span> Agent 已确认 ${button('smell-clear', '', '返回概览', 'sm-back')}</div><div class="sm-side-body"><p class="sm-kind">${escape(nameOf(f.kind))} · ${f.confidence === 'high' ? '高' : '中'}可信度</p><h2>${escape(site.symbol)}</h2><code class="sm-loc">${escape(site.path)} · L${site.start}</code>${metricCards(origins)}${proof ? button('proof', proof, `查看源码 · L${first} ↗`, 'sm-primary') : ''} ${button('smell-locate', site.path, '在图中定位', 'sm-locate')}<section><h3>修改时的影响</h3><p>${escape(f.impact)}</p></section><section><h3>建议的重构</h3><p>${escape(f.action)}</p></section><details class="sm-evidence"><summary>Agent 的源码观察</summary><p>${escape(f.observation)}</p><small>复核模型 ${escape(f.model)}</small></details><details class="sm-evidence"><summary>所有证据与位置 · ${f.sites.length} 处实现</summary>${originList(f)}${proofList(f)}</details><div class="actions">${live ? '<button class="outline" type="button" data-agent="chat">就这条发现提问 →</button>' : ''}${hasCatalog ? button('smell-candidate', f.id, '查看归并候选 →', 'outline') : ''}${linkToRoom(site.path)}</div></div>`;
  }
  function candidateDetail(group) {
    const site = group.sites[0];
    const verdict =
      group.status === 'confirmed'
        ? button(
            'smell',
            group.id,
            '查看 Agent 的源码判断与重构建议 →',
            'sm-text-button',
          )
        : group.status === 'dismissed'
          ? 'Agent 已复核并驳回此候选。'
          : '此候选正在等待 Agent 复核。';
    const locations = group.sites
      .map((s, i) =>
        button(
          'smell-candidate-source',
          `${group.id}:${i}`,
          `${escape(s.path)}<small>L${s.start}–${s.end} · 查看源码 ↗</small>`,
          'evidence',
        ),
      )
      .join('');
    const signals = group.hits
      .map((h) =>
        button(
          'smell-open-hit',
          h.id,
          `${escape(h.tool)} · ${escape(h.rule)}<small>查看原始命中 →</small>`,
          'evidence',
        ),
      )
      .join('');
    return `<div class="sm-side-cap">复核候选 · ${verdictNames[group.status]} ${button('smell-clear', '', '返回概览', 'sm-back')}</div>
      <div class="sm-side-body"><p class="sm-kind">${escape(nameOf(group.kind))} · ${escape(group.tools.join(' + '))}</p>
      <h2>${escape(site.symbol)}</h2><code class="sm-loc">${escape(site.path)} · L${site.start}</code>${button('smell-locate', site.path, '在图中定位', 'sm-locate')}
      <section><h3>复核结果</h3><p>${verdict}</p></section>
      <section><h3>筛选依据</h3><p>${escape(group.signal)}</p>${signals}</section>
      <section><h3>实现位置</h3>${locations}</section><div class="actions">${linkToRoom(site.path)}</div></div>`;
  }
  function rawVerdict(record) {
    if (catalog) {
      const groups = catalog.byHit.get(Number(record.id)) || [];
      return (
        groups
          .map(
            (g) =>
              button(
                'smell-candidate',
                g.id,
                `${verdictNames[g.status]} · 查看归并候选 →`,
                'sm-text-button',
              ) +
              (g.status === 'confirmed'
                ? button('smell', g.id, '查看 Agent 判断 →', 'sm-text-button')
                : ''),
          )
          .join('') || '<p>此命中未归入候选清单。</p>'
      );
    }
    if (catalogStatus === 'error') {
      const known = matches.get(SmellMap.originKey(record)) || [];
      return (
        `<p>${escape(catalogError)}</p>${button('smell-catalog-retry', '', '重新读取复核状态', 'ctl')}` +
        known
          .map((f) =>
            button(
              'smell',
              f.id,
              `同规则、同位置的确认发现 · ${escape(f.sites[0].symbol)} →`,
              'sm-text-button',
            ),
          )
          .join('')
      );
    }
    return '<p>正在读取此命中的复核状态…</p>';
  }
  function rawDetail(r) {
    const site = r.sites[0];
    return `<div class="sm-side-cap"><span aria-hidden="true">⌖</span> 扫描记录 ${button('smell-clear', '', '返回概览', 'sm-back')}</div><div class="sm-side-body"><p class="sm-kind">${escape(nameOf(r.kind))} · ${escape(r.tool)}</p><h2>${escape(site.symbol || site.path.split('/').pop())}</h2><code class="sm-loc">${escape(site.path)} · L${site.start}</code>${metricCards([r])}${button('smell-locate', site.path, '在图中定位', 'sm-locate')}<section><h3>规则命中</h3><code>${escape(r.rule)}</code><p>${escape(r.message)}</p></section><section><h3>源码位置</h3>${r.sites.map((s, i) => button('smell-source', `${r.id}:${i}`, `${escape(s.path)}<small>L${s.start}–${s.end} · 查看源码 ↗</small>`, 'evidence')).join('')}</section><section><h3>Agent 复核</h3>${rawVerdict(r)}</section><div class="actions">${linkToRoom(site.path)}</div></div>`;
  }
  async function openExcerpt(value, candidate = false) {
    const [id, index] = value.split(':');
    const record = candidate ? catalog?.byId.get(id) : hits[id];
    const site = record?.sites[index];
    if (!site || !live) return;
    const mark = `excerpt-${id}-${index}`;
    const caption = candidate ? '候选实现 · 固定提交' : '扫描命中 · 固定提交';
    const title = candidate
      ? `${nameOf(record.kind)} · ${site.symbol}`
      : `${record.tool} · ${record.rule}`;
    paintSource(
      title,
      caption,
      `<p id="${mark}" role="status">正在读取 Git 源码…</p>`,
      [],
    );
    const stillOpen = () => $('#source').open && document.getElementById(mark);
    try {
      const source = candidate ? 'candidate-site' : 'scan-site';
      const param = candidate ? 'id' : 'hit';
      const res = await fetch(
        `${baseUrl}${source}?${versionQuery}&${param}=${encodeURIComponent(id)}&site=${index}`,
      );
      if (!res.ok) throw Error();
      const excerpt = await res.json();
      if (
        excerpt.commit !== snapshot.commit ||
        excerpt.blob !== site.blob ||
        excerpt.line !== site.start ||
        excerpt.end !== site.end ||
        excerpt.path !== site.path
      )
        throw Error();
      if (stillOpen())
        paintSource(
          title,
          caption,
          `${escape(site.path)}<br>Git ${escape(snapshot.commit.slice(0, 8))} · ${candidate ? '实现位置' : '规则位置'} L${site.start}–${site.end} · blob ${escape(site.blob.slice(0, 8))}`,
          excerpt.blocks,
          '',
          site.start,
        );
    } catch {
      if (stillOpen())
        paintSource(
          title,
          caption,
          `<p>源码片段读取失败。${escape(site.path)} · L${site.start}</p>${button(candidate ? 'smell-candidate-source' : 'smell-source', value, '重新读取', 'ctl')}`,
          [],
        );
    }
  }
  function draw(state) {
    header(
      '代码异味',
      `${snapshot.name} · Git ${snapshot.commit.slice(0, 8)} · ${report ? `本次复核确认 ${number(findings.length)} 条发现` : '等待分析'}`,
    );
    if (!report) {
      $('#work').innerHTML =
        `<div class="panel sm-coverage"><h2>当前提交还没有异味报告</h2><p>运行分析后可查看目录分布、Agent 的重构建议与对应源码。</p>${updateButton('smells', '分析代码异味')}</div>`;
      $('#inspector').innerHTML = panel(
        '分析范围',
        '<p>按仓库语言运行 Lizard、jscpd 和 SonarJS，也可接入同一提交的 SonarQube 报告。</p>',
      );
      return;
    }
    prepare();
    const mode = modeOf(state);
    if (mode === 'scan') loadArchive();
    if (mode === 'candidates' || (mode === 'scan' && state.smellHit !== ''))
      loadCatalog();
    const data = dataFor(state);
    const f = mode === 'confirmed' && selected(state.smell);
    const raw = mode === 'scan' && hits[state.smellHit];
    const group =
      mode === 'candidates' && catalog?.byId.get(state.smellCandidate);
    $('#work').innerHTML =
      `<section class="panel sm-review-all" id="sm-review-all" aria-label="整仓复核">${reviewActions()}</section>` +
      mapCard(state, data, mode) +
      rowList(state, data, mode) +
      reviewCoverage();
    let detail;
    if (f) detail = confirmedDetail(f);
    else if (raw) detail = rawDetail(raw);
    else if (group) detail = candidateDetail(group);
    else if (data && (state.smellCandidate || state.smellHit !== ''))
      detail = panel(
        '未找到记录',
        `<p>当前发布快照中找不到链接指定的记录。</p>${button('smell-clear', '', '返回概览', 'ctl')}`,
      );
    else detail = overview(state, data, mode);
    $('#inspector').innerHTML = detail;
  }
  function resetSelection(state) {
    Object.assign(state, {
      smell: '',
      smellHit: '',
      smellCandidate: '',
      smellPage: 0,
    });
  }
  function alignRecord(state, record) {
    if (!record) return;
    const path = record.sites[0].path;
    if (!SmellMap.inside(path, state.smellPath))
      state.smellPath = SmellMap.parent(path);
    if (state.smellKind && state.smellKind !== record.kind)
      state.smellKind = '';
    if (modeOf(state) === 'candidates' && state.smellVerdict !== 'all')
      state.smellVerdict = record.status;
    const rows = dataFor(state).rows(state.smellPath, state.smellKind);
    state.smellPage = Math.max(0, Math.floor(rows.indexOf(record) / PAGE));
  }
  function apply(action, value, state) {
    if (!report) return false;
    prepare();
    switch (action) {
      case 'smell': {
        const f = selected(value);
        if (!f) return false;
        resetSelection(state);
        Object.assign(state, { smellMode: 'confirmed', smell: value });
        alignRecord(state, f);
        return true;
      }
      case 'smell-candidate': {
        const group = catalog?.byId.get(value);
        if (!hasCatalog || (!group && (catalog || !selected(value))))
          return false;
        if (modeOf(state) === 'confirmed') state.smellVerdict = 'confirmed';
        resetSelection(state);
        Object.assign(state, {
          smellMode: 'candidates',
          smellCandidate: value,
        });
        alignRecord(state, group);
        return true;
      }
      case 'smell-hit':
      case 'smell-open-hit':
        if (!hasArchive || !/^\d{1,8}$/.test(value) || (scan && !hits[value]))
          return false;
        resetSelection(state);
        Object.assign(state, { smellMode: 'scan', smellHit: String(value) });
        alignRecord(state, hits[value]);
        return true;
      case 'smell-mode':
        if (!availableMode(value)) return false;
        state.smellMode = value;
        state.smellVerdict = 'all';
        break;
      case 'smell-verdict':
        if (
          modeOf(state) !== 'candidates' ||
          !Object.hasOwn(verdictNames, value)
        )
          return false;
        state.smellVerdict = value;
        break;
      case 'smell-locate':
        if (!tree.has(value)) return false;
        state.smellPath = value;
        state.smellPage = 0;
        return true;
      case 'smell-path':
      case 'smell-rank-at':
        if (!tree.has(value)) return false;
        state.smellPath = value;
        if (action === 'smell-rank-at') state.smellLayout = 'rank';
        break;
      case 'smell-kind':
        if (value && !rules.some((r) => r.kind === value)) return false;
        state.smellKind = value;
        break;
      case 'smell-layout':
        if (!['map', 'rank'].includes(value)) return false;
        state.smellLayout = value;
        return true;
      case 'smell-page':
        resetSelection(state);
        state.smellPage = Math.max(0, Number(value) || 0);
        return true;
      case 'smell-clear':
        Object.assign(state, { smell: '', smellHit: '', smellCandidate: '' });
        return true;
      case 'smell-retry':
        if (loadStatus === 'error') loadStatus = 'idle';
        return true;
      case 'smell-catalog-retry':
        if (catalogStatus === 'error') catalogStatus = 'idle';
        return true;
      default:
        return false;
    }
    resetSelection(state);
    return true;
  }
  function availableMode(value) {
    return (
      value === 'confirmed' ||
      (hasArchive && value === 'scan') ||
      (hasCatalog && value === 'candidates')
    );
  }
  function load(state, p) {
    if (!report) return;
    prepare();
    const path = p.get('path');
    if (tree.has(path)) state.smellPath = path;
    if (rules.some((r) => r.kind === p.get('kind')))
      state.smellKind = p.get('kind');
    if (p.get('layout') === 'rank') state.smellLayout = 'rank';
    if (availableMode(p.get('series'))) state.smellMode = p.get('series');
    if (
      modeOf(state) === 'candidates' &&
      Object.hasOwn(verdictNames, p.get('verdict'))
    )
      state.smellVerdict = p.get('verdict');
    state.smellPage = /^\d{1,7}$/.test(p.get('page') || '')
      ? Number(p.get('page')) - 1
      : 0;
    state.smellPage = Math.max(0, state.smellPage);
    const f = selected(p.get('smell'));
    if (f) {
      if (!p.has('path')) state.smellPath = SmellMap.parent(f.sites[0].path);
      apply('smell', f.id, state);
    } else if (
      modeOf(state) === 'candidates' &&
      /^sm-[0-9a-f]{16}$/.test(p.get('candidate') || '')
    ) {
      state.smellCandidate = p.get('candidate');
      alignRecord(state, catalog?.byId.get(state.smellCandidate));
    } else if (
      modeOf(state) === 'scan' &&
      /^\d{1,8}$/.test(p.get('hit') || '')
    ) {
      state.smellHit = p.get('hit');
      alignRecord(state, hits[state.smellHit]);
    }
  }
  function save(state, p) {
    if (state.smellMode && state.smellMode !== 'scan')
      p.set('series', state.smellMode);
    if (modeOf(state) === 'candidates' && state.smellVerdict !== 'all')
      p.set('verdict', state.smellVerdict);
    if (state.smellPath || state.smell) p.set('path', state.smellPath);
    if (state.smellKind) p.set('kind', state.smellKind);
    if (state.smellLayout === 'rank') p.set('layout', 'rank');
    if (state.smell) p.set('smell', state.smell);
    if (state.smellCandidate) p.set('candidate', state.smellCandidate);
    if (state.smellHit !== '') p.set('hit', state.smellHit);
    if (state.smellPage) p.set('page', String(state.smellPage + 1));
  }
  function context(state) {
    const f = selected(state.smell),
      hit = hits[state.smellHit],
      group = catalog?.byId.get(state.smellCandidate);
    const site = (f || hit || group)?.sites[0];
    const scope = state.smellPath;
    const file =
      site?.path ||
      (scope && tree?.get(scope)?.children.length === 0 ? scope : '');
    return {
      view: 'smells',
      smell: f?.id || (group?.status === 'confirmed' ? group.id : ''),
      file,
      room: file ? SmellMap.parent(file) : scope,
      label: [
        '代码异味',
        site?.symbol || site?.path || scope || '整仓',
        hit && `${hit.tool} ${hit.rule}`,
        group && `${verdictNames[group.status]} · ${nameOf(group.kind)}`,
        state.smellKind && nameOf(state.smellKind),
      ]
        .filter(Boolean)
        .join(' · '),
    };
  }
  // Repack just the plot on resize. Keep the current record, scroll and evidence panels intact.
  if (typeof ResizeObserver !== 'undefined') {
    const resizePlot = new ResizeObserver(() => {
      const plot = $('.sm-map');
      if (!plot) return;
      const state = current();
      const data = dataFor(state);
      if (!data) return;
      const width = plot.clientWidth;
      if (!width || plot.dataset.packedWidth === String(width)) return;
      plot.dataset.packedWidth = String(width);
      const height = width < 430 ? 245 : 282;
      plot.style.height = `${height}px`;
      plot.innerHTML = treemap(
        data,
        state.smellPath,
        state.smellKind,
        width,
        height,
        unitOf(modeOf(state)),
      );
    });
    resizePlot.observe($('.columns'));
  }
  return {
    draw,
    apply,
    load,
    save,
    context,
    openExcerpt,
    setJob,
    remaining: report ? total - reviewed : null,
  };
}
