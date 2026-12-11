'use strict';
function createFloorReader({
  $,
  index,
  semantics,
  files,
  snapshot,
  nodes,
  relations,
  ownerOf,
  button,
  section,
  panel,
  tag,
  code,
  esc,
  number,
  actions,
  tiers,
  header,
  refresh,
  dispatch,
  paintSource,
  openSymbol,
  packagePicker,
  refs,
}) {
  const filters = {
    all: '全部',
    inside: '层内',
    in: '导入本层',
    out: '本层导入',
  };
  const groupFilters = {
    all: '全部',
    inside: '组内',
    in: '导入本组',
    out: '本组导入',
  };
  const camera = { zoom: 1, x: 0, y: 0 };
  let search = '',
    objectSearch = '',
    rowLimit = 12,
    siteLimit = 8,
    objectZoom = 1,
    objectFocus = false,
    objectExpand = false,
    objectGroup = '',
    objectFullscreen = false,
    current;
  function reset() {
    search = '';
    objectSearch = '';
    rowLimit = 12;
    siteLimit = 8;
    objectZoom = 1;
    objectFocus = false;
    objectExpand = false;
    objectGroup = '';
    objectFullscreen = false;
    document.body.classList.remove('op-fullscreen-open');
    Object.assign(camera, { zoom: 1, x: 0, y: 0 });
  }
  function swatch(group, text = group.name) {
    return `<span class="fp-chip" data-tone="${esc(group.tone)}"><i aria-hidden="true"></i>${esc(text)}</span>`;
  }
  function businessContext(path) {
    return semantics.context(path).find((m) => m.spec.mode === 'clusters');
  }
  function isPackageScope(floor) {
    return Boolean(
      !floor.group &&
        !floor.node.file &&
        floor.node.path &&
        index.packageAt.has(floor.node.path),
    );
  }
  function objectGroupingFor(floor) {
    return floor.spec?.groups?.length ? floor.spec : null;
  }
  function objectGraphFor(floor) {
    if (!snapshot.objectIndex)
      return ObjectPlan.build(
        files,
        snapshot.statements,
        snapshot.texts,
        floor.node.path,
        objectGroupingFor(floor),
      );
    return ObjectPlan.build(
      files,
      snapshot.objectIndex,
      floor.node.path,
      undefined,
      objectGroupingFor(floor),
    );
  }
  function trail(state, floor) {
    const paths = [''];
    if (state.room)
      for (const part of state.room.split('/'))
        paths.push([paths.at(-1), part].filter(Boolean).join('/'));
    const family = state.lens === 'agent' && businessContext(state.room);
    const parts = [];
    for (const path of paths) {
      if (family && path === family.path)
        parts.push(
          button(
            'floor-family',
            family.path,
            swatch(family.group),
            'fp-family-link',
          ),
        );
      const name = path ? index.nameFor(path) : '整仓';
      parts.push(
        path === state.room && !floor.group
          ? `<b aria-current="location">${esc(name)}</b>`
          : button('floor-room', path, esc(name), ''),
      );
    }
    if (floor.group)
      parts.push(`<b aria-current="location">${swatch(floor.group)}</b>`);
    return `<nav class="fp-trail" aria-label="当前目录与分组">${parts.join('<span aria-hidden="true">/</span>')}</nav>`;
  }
  function describeEdge(e) {
    if (e.legacy) return [e.from, e.to];
    const name = current.floor.nameFor || index.nameFor;
    return [name(e.from, e.kind === 'in'), name(e.to, e.kind === 'out')];
  }
  function endpoints(e) {
    return e.legacy
      ? [index.packagePaths.get(e.from), index.packagePaths.get(e.to)]
      : [e.from, e.to];
  }
  function sitesFor(e, i) {
    const [fid, line, text, targetIds] = snapshot.statements[e.sites[i]];
    const targets = targetIds.filter((id) =>
      e.legacy ? files[id].pkg === e.to : current.floor.endpoint(id) === e.to,
    );
    return {
      file: files[fid],
      line,
      text: snapshot.texts[text],
      targets: targets.map((id) => files[id]),
    };
  }
  function openImport(i) {
    const e = current?.selected;
    if (!e || !Number.isInteger(i) || i < 0 || i >= e.sites.length) return;
    const { file, line, text, targets } = sitesFor(e, i);
    const goFile = (f) =>
      button('floor-follow', f.path, esc(f.path) + ' ↗', 'fp-src-path');
    const info = `<div class="fp-source-pair"><span>导入方 · L${line}</span>${goFile(file)}<span>被导入文件</span>${targets.map(goFile).join('')}</div>Git ${esc(snapshot.commit.slice(0, 8))}`;
    const paged = `<div class="source-nav">${button('floor-site', i - 1, '← 上一处', 'outline', i === 0 ? 'disabled' : '')}<span>${i + 1} / ${e.sites.length}</span>${button('floor-site', i + 1, '下一处 →', 'outline', i === e.sites.length - 1 ? 'disabled' : '')}</div>`;
    paintSource(
      '导入语句',
      (file.path.endsWith('.py') ? 'Python' : 'TypeScript / JavaScript') +
        ' AST · 直接导入',
      info,
      [[line, text.split(/\r?\n/)]],
      paged,
    );
  }
  function renderEvidenceList() {
    const e = current.selected;
    const el = $('#floor-sites');
    if (!el || !e) return;
    el.innerHTML =
      e.sites
        .slice(0, siteLimit)
        .map((_, i) => {
          const { file, line, targets } = sitesFor(e, i);
          const brief = targets.map((t) => index.nameFor(t.path)).join('、');
          return button(
            'floor-site',
            i,
            `<b>${esc(index.nameFor(file.path))} <small>L${line}</small></b><span>→ ${esc(brief)}</span>`,
            'fp-site',
            `title="${esc(file.path)}"`,
          );
        })
        .join('') +
      (siteLimit < e.sites.length
        ? button('floor-more-sites', '', '显示更多导入位置 ↓', 'small-link')
        : '');
  }
  function edgeInspector(e) {
    const [from, to] = describeEdge(e),
      [src, dst] = endpoints(e);
    const overview = !e.legacy && current.floor.mode === 'overview';
    const jump = (path, label) => {
      if (overview && path)
        return button(
          'floor-group',
          current.floor.nodeFor(path).group.id,
          label + ' ↗',
          'outline',
        );
      return path && index.tree.has(path) && path !== current.floor.node.path
        ? button('floor-room', path, label + ' ↗', 'outline')
        : '';
    };
    const found = overview
      ? '跨组导入'
      : e.legacy
        ? '包组关系'
        : current.floor.group
          ? groupFilters[e.kind]
          : FloorPlan.kindNames[e.kind];
    const pairs = e.pairs
      ? section(
          `具体包依赖 · ${e.pairs.length} 对`,
          e.pairs
            .map((pair) =>
              button(
                'floor-pair',
                pair.key,
                `${code(index.nameFor(pair.from))} → ${code(index.nameFor(pair.to))} <small>${pair.sites.length} 处 ↗</small>`,
                'fp-concrete',
              ),
            )
            .join(''),
        )
      : '';
    return panel(
      '连线详情',
      tag(found) +
        `<h2 class="fp-pair">${code(from)} <span>→</span> ${code(to)}</h2><div class="fp-big">${number(e.sites.length)} <small>处静态导入</small></div>` +
        actions(button('floor-site', 0, '查看第一处源码 ↗', 'primary')) +
        section('导入位置', '<div id="floor-sites" class="fp-sites"></div>') +
        pairs +
        actions(
          jump(src, '进入导入方'),
          jump(dst, '进入被导入方'),
          button('floor-clear', '', '返回本层概览', 'small-link'),
        ),
    );
  }
  function contextNotes(path) {
    const lineage = semantics.context(path);
    const business = lineage.find((m) => m.spec.mode === 'clusters');
    const technical = lineage.filter((m) => m.spec.mode === 'roles').at(-1);
    const items = [];
    if (business) {
      items.push(
        section(
          '所属业务组',
          button(
            'floor-family',
            business.path,
            swatch(business.group) + ' ↗',
            'fp-family-link',
          ) +
            `<p>${esc(business.note.why)}</p><small class="fp-basis">${esc(business.spec.basis)} · ${esc(index.nameFor(business.path))}</small>` +
            refs(business.note.refs),
        ),
      );
    }
    if (technical) {
      const g = technical.group;
      const attribution = technical.note || g;
      items.push(
        section(
          '所在技术层',
          swatch(g) +
            `<p>${esc(attribution.why)}</p><small class="fp-basis">${esc(g.basis)} · ${esc(index.nameFor(technical.path))}</small>` +
            refs(attribution.refs || []),
        ),
      );
    }
    return items.join('');
  }
  function rolesKey(floor) {
    const legend = floor.spec.groups.map((g) => swatch(g)).join('');
    const proofIds = [...new Set(floor.spec.groups.flatMap((g) => g.refs))];
    return section(
      '本层节点颜色',
      `<div class="fp-swatches">${legend}</div><details class="fp-method"><summary>查看角色依据</summary>${refs(proofIds)}</details>`,
    );
  }
  function overviewInspector(floor) {
    const { spec, node } = floor;
    const total = spec.groups.reduce((n, g) => n + g.members.length, 0);
    const review = spec.groups.find((g) => g.id === 'review');
    const count = spec.groups.length - Number(!!review);
    const files = node.children.filter((n) => n.file);
    const physical = button(
      'floor-lens',
      'physical',
      '查看物理目录与上下游 →',
      'outline',
    );
    const entry = spec.groups.find((g) => g.id !== 'review');
    const member =
      entry &&
      semantics.member([node.path, entry.members[0]].filter(Boolean).join('/'));
    const example = entry
      ? section(
          '从一个包读起',
          button(
            'floor-group',
            entry.id,
            swatch(entry) + ' ↗',
            'fp-family-link',
          ) +
            `<p>${code(entry.members[0])} ${esc(member.note.why)}</p>` +
            refs(member.note.refs.slice(0, 1)),
        )
      : section(
          '待复核',
          `<p>本层的包还没有足够的源码依据。可切换物理目录查看各包的导入。</p>`,
        );
    return panel(
      '分组概览',
      tag(spec.basis) +
        `<h2>${esc(node.name)} 的包</h2>` +
        `<div class="fp-totals"><div><b>${total}</b><span>个已索引代码包</span></div><div><b>${count}</b><span>个业务组${review ? ` · ${review.members.length} 个包待复核` : ''}</span></div></div>` +
        section(
          '归类依据',
          `<p>${esc(spec.rule || 'Agent 根据源码中的职责和协作关系归类。点开成员包可核对对应提交的实现。')}</p>`,
        ) +
        example +
        section(
          '目录与外部依赖',
          `<p>本图汇总同一目录内的跨组导入。进入一个业务组可见包级上下游。</p>` +
            actions(physical) +
            (files.length
              ? `<details class="fp-method"><summary>目录直属文件 · ${files.length}</summary>${files.map((n) => button('floor-room', n.path, code(n.name) + ' ↗', 'fp-concrete')).join('')}</details>`
              : ''),
        ),
    );
  }
  function groupInspector(floor) {
    const { group, spec } = floor;
    const rows = floor.internal
      .map((n) => {
        const { note } = semantics.member(n.path);
        return `<div class="fp-member">${button('floor-room', n.path, code(n.name) + ' ↗', 'fp-member-link')}<p>${esc(note.why)}</p>${note.refs.length ? `<details><summary>源码依据 · ${note.refs.length}</summary>${refs(note.refs)}</details>` : ''}</div>`;
      })
      .join('');
    return panel(
      '业务组详情',
      tag(spec.basis) +
        `<h2 class="fp-group-name" data-tone="${esc(group.tone)}"><i></i>${esc(group.name)}</h2>` +
        `<p>${esc(spec.basis === 'AST 导入推断' && group.id !== 'review' ? '本组用例的领域导入集中在「' + group.name + '」。各包的归属依据如下。' : group.why)}</p>` +
        section(`组内代码包 · ${group.members.length}`, rows) +
        actions(button('floor-group', '', '← 全部分组', 'outline')),
    );
  }
  function floorIntro(floor, state) {
    const packageScope = isPackageScope(floor);
    let title, description;
    if (floor.mode === 'overview') {
      title = floor.spec.title;
      description = '点业务组看成员包，点组间连线追到具体导入。';
    } else if (floor.mode === 'group') {
      title = floor.group.name;
      description = `${floor.internal.length} 个成员包 · 点包看内部结构，沿端口查看组外依赖。`;
    } else if (floor.mode === 'roles') {
      title = floor.spec.title;
      description = '颜色与文字标记子项职责，灰色表示本层尚未标注。';
    } else if (packageScope && state.floorView === 'objects') {
      title = '包内对象';
      description = '按类、类型、对象和模块查看包内结构。函数与方法收在对象详情中，跨文件关系来自 AST import 推断。';
    } else {
      title = state.lens === 'agent' ? '包与文件' : '物理目录';
      description =
        state.lens === 'agent'
          ? '本层按实际目录显示，可沿连线查看导入语句。'
          : '按仓库中的目录和文件查看静态导入。';
    }
    const lens = [
      ['agent', 'Agent 分层'],
      ['physical', '物理目录'],
    ]
      .map(([key, text]) =>
        button(
          'floor-lens',
          key,
          text,
          '',
          `aria-pressed="${state.lens === key}"`,
        ),
      )
      .join('');
    const detail = packageScope
      ? `<div class="seg fp-detail-view" aria-label="包内详细视图">${button('floor-view', 'files', '文件', '', `aria-pressed="${state.floorView === 'files'}"`)}${button('floor-view', 'objects', '对象关系', '', `aria-pressed="${state.floorView === 'objects'}"`)}</div>`
      : '';
    return `<div class="fp-intro"><div><h2>${esc(title)}</h2><p>${esc(description)}</p></div><div class="fp-intro-switches"><div class="seg fp-lens" aria-label="包层级展示方式">${lens}</div>${detail}</div></div>`;
  }
  function objectKindLabel(kind) {
    return ObjectPlan.kindNames[kind] || kind;
  }
  function objectMemberKindLabel(kind) {
    return ObjectPlan.memberKindNames[kind] || kind;
  }
  const relationKindNames = {
    call: '方法调用',
    attribute: '属性读取',
    reference: '对象引用',
    type: '类型标注',
  };
  function relationSiteLabel(site) {
    return relationKindNames[site.kind] || site.kind || '源码引用';
  }
  function relationSummary(edge) {
    if (!edge.sites.length) return edge.kind === 'imports' ? '文件导入推断' : '对象关系';
    const counts = new Map();
    for (const site of edge.sites) {
      const label = typeof site === 'object' ? relationSiteLabel(site) : '文件导入';
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    return [...counts.entries()].map(([label, count]) => `${label} ${number(count)}`).join(' · ');
  }
  function relationEvidence(edge, graph) {
    const sites = edge.sites.filter((site) => site && typeof site === 'object');
    if (!sites.length)
      return `<small class="op-evidence-hint">${esc(relationSummary(edge))}</small>`;
    const source = graph.byId.get(edge.from);
    const sourceFile = source?.fileId;
    const rows = sites.slice(0, 8).map((site) =>
      `<div class="op-evidence-row"><b>${esc(relationSiteLabel(site))}</b><span>${site.method ? `${code(site.method)} · ` : ''}L${number(site.line || 0)}</span><pre>${esc(site.text || '')}</pre></div>`,
    ).join('');
    const more = sites.length > 8 ? `<small class="op-evidence-more">还有 ${number(sites.length - 8)} 处证据</small>` : '';
    const sourceButton = Number.isInteger(sourceFile)
      ? button('find-file', sourceFile, '打开源文件 ↗', 'small-link')
      : '';
    return `<details class="op-evidence"><summary>${esc(relationSummary(edge))}</summary><div class="op-evidence-list">${rows}</div>${more}${sourceButton}</details>`;
  }
  function objectRelation(edge, graph, direction) {
    const id = direction === 'in' ? edge.from : edge.to;
    const target = graph.byId.get(id);
    if (!target) return '';
    const count = edge.sites.length ? ` · ${number(edge.sites.length)} 处` : '';
    return `<div class="op-relation-item">${button(
      'floor-object',
      target.id,
      `<span>${code(target.name)}</span><small>${esc(objectKindLabel(target.kind))} · ${esc(relationSummary(edge))}${count}</small>`,
      'op-link',
      `title="${esc(target.fullName + ' · ' + target.path)}"`,
    )}${relationEvidence(edge, graph)}</div>`;
  }
  function objectRelationSection(title, edges, graph, direction) {
    return section(
      title,
      edges.length
        ? `<div class="op-relations">${edges
            .map((edge) => objectRelation(edge, graph, direction))
            .join('')}</div>`
        : '<p class="hint">当前对象没有解析到这类关系。</p>',
    );
  }
  function objectFieldSection(node) {
    const fields = node.fields || [];
    if (!fields.length) return '';
    return section(
      `关键字段 · ${number(fields.length)}`,
      `<div class="op-fields">${fields.map((field) => `<code>${esc(field)}</code>`).join('')}</div>`,
    );
  }
  function objectMemberSection(node) {
    const members = [...(node.functions || [])].sort(
      (a, b) => a.line - b.line || a.name.localeCompare(b.name, 'en'),
    );
    if (!members.length)
      return section(
        '函数与方法',
        '<p class="hint">当前对象没有索引到函数或方法。</p>',
      );
    return section(
      `函数与方法 · ${number(members.length)}`,
      `<div class="op-relations op-members">${members
        .map((member) =>
          button(
            'floor-function',
            `${member.fileId}:${member.symbolIndex}`,
            `<span>${code(member.name)}</span><small>${esc(objectMemberKindLabel(member.kind))} · L${member.line}–${member.end}</small>`,
            'op-link',
            `title="${esc(member.fullName + ' · ' + member.path)}"`,
          ),
        )
        .join('')}</div>`,
    );
  }
  function syncObjectViewport() {
    const stage = $('#op-stage');
    stage?.classList.toggle('is-fullscreen', objectFullscreen);
    document.body.classList.toggle('op-fullscreen-open', objectFullscreen);
    const zoomLabel = $('#op-zoom-level');
    if (zoomLabel) zoomLabel.textContent = `${Math.round(objectZoom * 100)}%`;
    const fullscreenButton = $('#op-fullscreen-toggle');
    if (fullscreenButton) {
      fullscreenButton.textContent = objectFullscreen ? '退出全屏' : '全屏';
      fullscreenButton.setAttribute('aria-pressed', String(objectFullscreen));
      fullscreenButton.setAttribute(
        'aria-label',
        objectFullscreen ? '退出对象关系图全屏' : '全屏展示对象关系图',
      );
    }
  }
  function setObjectZoom(value) {
    const steps = [0.75, 1, 1.25, 1.5, 2];
    const currentIndex = steps.reduce(
      (best, step, index) =>
        Math.abs(step - objectZoom) < Math.abs(steps[best] - objectZoom)
          ? index
          : best,
      0,
    );
    const nextIndex =
      value === 'reset'
        ? 1
        : value === 'in'
          ? Math.min(steps.length - 1, currentIndex + 1)
          : Math.max(0, currentIndex - 1);
    objectZoom = steps[nextIndex];
    if (current?.objectGraph && current.floor && current.state)
      renderObjectContents(current.state, current.floor, current.objectGraph);
  }
  function toggleObjectFullscreen() {
    objectFullscreen = !objectFullscreen;
    syncObjectViewport();
  }
  if (typeof document !== 'undefined')
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && objectFullscreen) {
        objectFullscreen = false;
        syncObjectViewport();
      }
    });

  function objectInspector(graph, node) {
    const file = files[node.fileId];
    const incoming = graph.edges.filter((edge) => edge.to === node.id);
    const outgoing = graph.edges.filter((edge) => edge.from === node.id);
    const location = node.symbolIndex >= 0
      ? `${node.path} · L${node.line}–${node.end}`
      : `${node.path} · 文件级模块节点`;
    const sourceAction = node.symbolIndex >= 0
      ? button('find-symbol', `${node.fileId}:${node.symbolIndex}`, '查看源码定义 ↗', 'outline')
      : button('find-file', node.fileId, '在代码城市中定位 ↗', 'outline');
    const codeAction = button(
      'show-code',
      node.symbolIndex >= 0
        ? `${node.fileId}:${node.symbolIndex}`
        : String(node.fileId),
      '显示代码 ↗',
      'primary',
    );
    const summary = node.text
      ? section('定义摘要', `<pre class="op-definition">${esc(node.text)}</pre>`)
      : '';
    const grouping = node.groupInfo?.source === 'agent'
      ? section(
          'Agent 归类',
          `<p><strong>${esc(node.groupInfo.name)}</strong> · ${esc(node.groupInfo.why || '源码证据不足以给出更细说明。')}</p><small class="fp-basis">${esc(node.groupInfo.basis)}</small>`,
        )
      : '';
    const neighborhood = ObjectPlan.neighborhood(graph, node.id, false);
    const hidden = neighborhood.hidden || 0;
    const focusAction = button('floor-object-focus', '', objectFocus ? '退出聚焦视图' : '聚焦直接关系', 'outline');
    const expandAction = hidden
      ? button('floor-object-expand', '', objectExpand ? '收起轻关系' : `展开类型与数据关系 · ${number(hidden)}`, 'small-link')
      : '';
    return panel(
      '选中的对象',
      tag(objectKindLabel(node.kind)) +
        `<h2 class="long-id">${esc(node.name)}</h2>${node.fullName !== node.name ? `<p class="op-full-name">${esc(node.fullName)}</p>` : ''}<p class="fp-object-loc">${esc(location)}</p>` +
        actions(codeAction, sourceAction, focusAction, expandAction, button('floor-clear-object', '', '返回对象概览', 'small-link')) +
        summary +
        grouping +
        objectFieldSection(node) +
        objectMemberSection(node) +
        objectRelationSection('依赖它的对象', incoming, graph, 'in') +
        objectRelationSection('它导入的对象', outgoing, graph, 'out') +
        section(
          '关系来源',
          '<p>方法调用、属性读取和类型标注来自对象引用索引。对象数量按唯一邻居判断耦合，连线粗细和证据数量仍保留源码引用次数。无法绑定到对象的内容留在文件视图中。点击关系下方的源码证据可以查看引用行。</p>',
        ) +
        (file?.path ? `<small class="fp-basis">文件 ${esc(file.path)}</small>` : ''),
    );
  }
  function objectIndexStatus() {
    if (!snapshot.objectIndexUrl || snapshot.objectIndex) return '';
    if (snapshot.objectIndexError)
      return `<div class="op-index-status op-index-error">对象级 AST 索引加载失败，当前保留文件级导入推断。${esc(snapshot.objectIndexError)}</div>`;
    return '<div class="op-index-status">对象级 AST 索引正在加载，当前先显示文件级导入推断。</div>';
  }
  function objectOverview(graph, floor) {
    const counts = new Map();
    for (const node of graph.nodes)
      counts.set(node.kind, (counts.get(node.kind) || 0) + 1);
    const kinds = Object.entries(ObjectPlan.kindNames)
      .filter(([kind]) => counts.has(kind))
      .map(
        ([kind, name]) =>
          `<span class="op-kind-count op-${kind}"><i></i>${esc(name)} <b>${number(counts.get(kind))}</b></span>`,
      )
      .join('');
    const diagnostics = graph.diagnostics || { hubs: [], cyclePaths: [], complex: false };
    const hubs = diagnostics.hubs
      .filter((hub) => hub.degree > 0)
      .slice(0, 3)
      .map((hub) =>
        button(
          'floor-object',
          hub.id,
          `${esc(hub.name)}<small>${number(hub.uniqueDegree)} 个关联对象 · 证据 ${number(hub.degree)} · 入 ${number(hub.uniqueIncoming)} / 出 ${number(hub.uniqueOutgoing)}</small>`,
          'op-link',
        ),
      )
      .join('');
    const cycles = diagnostics.cyclePaths
      .slice(0, 3)
      .map((path) => path.map((id) => esc(graph.byId.get(id)?.name || id)).join(' → '))
      .map((path) => `<p class="op-cycle">${path}</p>`)
      .join('');
    const complexity = diagnostics.complex
      ? '<p class="op-risk">这个包存在高耦合或循环关系。先按职责分组，再选高关联对象进入一跳聚焦，可以减少同时阅读的关系数量。</p>'
      : '<p class="hint">当前对象关系没有达到高耦合提示阈值。</p>';
    const groupSummary = graph.groups
      .filter((group) => group.source === 'agent' || group.why)
      .map((group) => `<p><strong>${esc(group.name)}</strong> · ${esc(group.why || '物理目录分组')}<small class="fp-basis">${number(group.nodeIds.length)} 个对象</small></p>`)
      .join('');
    const relationHealth = section(
      '复杂关系提示',
      complexity +
        (hubs ? `<h4>高关联对象</h4><div class="op-relations">${hubs}</div>` : '') +
        (cycles ? `<h4>发现的循环路径</h4>${cycles}` : ''),
    );
    return panel(
      '包内对象关系',
      tag('对象关系视图') +
        objectIndexStatus() +
        `<h2 class="long-id">${esc(floor.node.name)}</h2><p>${number(graph.totalNodes)} 个对象节点 · ${number(graph.totalEdges)} 条关系。图上只显示对象、类型和模块名称，点击节点查看定义、函数与方法、文件位置和上下游关系。</p>` +
        section('对象类型', `<div class="op-kind-counts">${kinds || '<span class="hint">没有可用的符号定义。</span>'}</div>`) +
        relationHealth +
        (groupSummary ? section('职责分组依据', groupSummary) : '') +
        section(
          '阅读方式',
          '<p>蓝绿色连线表示基于 AST import 推断出的对象依赖，线条越粗表示对应导入语句出现次数越多。选中一个对象后，可以在右侧查看它的函数和方法并打开源码定义。</p>',
        ) +
        section(
          '当前包',
          `<p class="filepath">${esc(floor.node.path)}</p><p class="fp-basis">对象来自包内已索引文件。没有符号的文件会以模块节点保留在图中。</p>`,
        ),
    );
  }
  const layoutCache = new Map();
  function packageLayout(scope) {
    const key = 'archreader:object-layout:v1:' + JSON.stringify([
      snapshot.workspace?.project || location.pathname,
      snapshot.workspace?.repo || snapshot.name, snapshot.commit, scope,
    ]);
    if (!layoutCache.has(key)) {
      let pins = {};
      try {
        const saved = JSON.parse(localStorage.getItem(key));
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) pins = saved;
      } catch { /* Keep the layout in memory when browser storage is unavailable. */ }
      layoutCache.set(key, pins);
    }
    return { key, pins: layoutCache.get(key) };
  }
  function saveLayout(key, pins) {
    layoutCache.set(key, pins);
    try {
      if (Object.keys(pins).length) localStorage.setItem(key, JSON.stringify(pins));
      else localStorage.removeItem(key);
    } catch { /* Edits still apply for this session. */ }
  }
  function objectGroupToolbar(graph) {
    if (!graph.groups?.length) return '';
    const all = button('floor-object-group', '', '全部', 'op-group-button', `aria-pressed="${!objectGroup}"`);
    const groups = graph.groups.map((group) => button(
      'floor-object-group',
      group.id,
      `${esc(group.name)} · ${number(group.nodeIds.length)}`,
      'op-group-button',
      `aria-pressed="${objectGroup === group.id}" title="按 ${esc(group.name)} 过滤对象${group.why ? '：' + esc(group.why) : ''}"`,
    )).join('');
    const basis = graph.groupMode === 'agent' ? `按 Agent 职责分组 · ${graph.groupBasis}` : '按物理目录归类';
    return `<div class="op-group-toolbar" aria-label="对象结构分组"><span class="op-group-label">结构分组</span>${all}${groups}<small>${esc(basis)}</small></div>`;
  }

  function renderObjectContents(state, floor, graph) {
    const selectedObject = graph.byId.get(state.floorObject);
    current.object = selectedObject;
    $('#inspector').innerHTML = selectedObject
      ? objectInspector(graph, selectedObject)
      : objectOverview(graph, floor);
    const groupedGraph = objectGroup ? ObjectPlan.groupSlice(graph, objectGroup) : graph;
    const shownGraph = selectedObject && objectFocus
      ? ObjectPlan.neighborhood(groupedGraph, selectedObject.id, objectExpand)
      : groupedGraph;
    for (const control of document.querySelectorAll('[data-act="floor-object-group"]'))
      control.setAttribute('aria-pressed', String(control.dataset.value === objectGroup));
    const { key, pins } = packageLayout(graph.scope);
    const resetButton = $('#op-layout-reset');
    if (resetButton) resetButton.disabled = !Object.keys(pins).length;
    const rendered = ObjectPlan.render($('.fp-object-board'), shownGraph, {
      pins: objectFocus ? {} : pins,
      focus: Boolean(selectedObject && objectFocus),
      onMove(id, point) {
        pins[id] = point;
        saveLayout(key, pins);
        if (resetButton) resetButton.disabled = false;
      },
      query: objectSearch,
      selected: state.floorObject,
      zoom: objectZoom,
      esc,
      onNode: (id) => dispatch('floor-object', id),
      onEdge: (edgeKey) => {
        const edge = graph.edges.find((item) => item.key === edgeKey);
        if (edge) dispatch('floor-object', edge.from);
      },
    });
    const title = $('#op-stage-title');
    if (title) title.textContent = selectedObject && objectFocus
      ? `聚焦：${selectedObject.name} · ${objectExpand ? '含轻关系' : '直接业务关系'}`
      : '对象关系图';
    const count = selectedObject && objectFocus
      ? `${number(rendered.visible)} 个相关对象 · ${number(rendered.edges)} 条直接关系 · 全包 ${number(graph.totalNodes)} 个对象`
      : objectGroup
        ? `${number(rendered.visible)} / ${number(graph.totalNodes)} 个对象 · ${number(rendered.edges)} 条组内关系`
        : `${number(rendered.visible)} / ${number(rendered.total)} 个对象 · ${number(rendered.edges)} 条可见关系`;
    $('#op-count').textContent = count;
    syncObjectViewport();
  }
  function drawObjects(state, floor) {
    const board = $('.fp-object-board');
    const scroll = board && current?.objectGraph?.scope === floor.node.path
      ? [board.scrollLeft, board.scrollTop] : null;
    const graph = objectGraphFor(floor);
    current = {
      state,
      floor,
      objectGraph: graph,
      object: graph.byId.get(state.floorObject),
      matches: [],
      selected: null,
      lens: state.lens,
    };
    header(
      '架构依赖 · 包内对象关系',
      '在文件视图和对象视图之间切换，用对象、类型和模块名称阅读包内结构。函数与方法从右侧对象详情进入源码。',
    );
    const up = button(
      'floor-room',
      index.parentOf(floor.node.path),
      '↑ 上一级',
      'ctl fp-up',
    );
    const counts = new Map();
    for (const node of graph.nodes)
      counts.set(node.kind, (counts.get(node.kind) || 0) + 1);
    const legend = Object.entries(ObjectPlan.kindNames)
      .filter(([kind]) => counts.has(kind))
      .map(([kind, name]) => `<span class="op-swatch op-${kind}"><i></i>${esc(name)}</span>`)
      .join('');
    $('#work').innerHTML =
      `<div class="panel fp-panel"><div class="toolbar">${tiers(4)}${packagePicker()}</div><div class="fp-location">${trail(state, floor)}${up}</div>${floorIntro(floor, state)}<div class="op-toolbar"><label class="op-search-label" for="fp-object-search">包内对象</label><input class="op-search" id="fp-object-search" type="search" value="${esc(objectSearch)}" placeholder="搜索类、类型、对象或模块" autocomplete="off"><span class="op-count" id="op-count"></span></div>${objectGroupToolbar(graph)}<div class="op-stage" id="op-stage"><div class="op-stage-toolbar"><span class="op-stage-title" id="op-stage-title">对象关系图</span><div class="op-view-tools" aria-label="对象关系图视图控制">${button('floor-object-zoom', 'out', '−', 'op-view-button', 'aria-label="缩小对象关系图"')}<button type="button" class="op-view-button op-zoom-level" id="op-zoom-level" data-act="floor-object-zoom" data-value="reset" aria-label="恢复对象关系图大小" aria-live="polite">100%</button>${button('floor-object-zoom', 'in', '+', 'op-view-button', 'aria-label="放大对象关系图"')}${button('floor-object-reset', '', '恢复自动布局', 'op-view-button', 'id="op-layout-reset"')}${button('floor-object-fullscreen', '', '全屏', 'op-fullscreen-button', 'id="op-fullscreen-toggle" aria-label="全屏展示对象关系图" aria-pressed="false"')}</div></div><div class="fp-object-board" tabindex="0" aria-label="包内对象关系图"></div><div class="fp-object-legend">${legend}<span class="op-relation"><i></i>导入推断</span><span class="op-hover-hint">拖动对象整理连线 · 悬停高亮关联 · 单击查看详情</span></div></div></div>`;
    renderObjectContents(state, floor, graph);
    if (scroll) $('.fp-object-board').scrollTo(...scroll);
    return null;
  }
  function roomInspector(floor) {
    const { node } = floor,
      pkg = index.nearestPackage(node.path),
      owner = nodes[ownerOf(pkg)];
    const ins = [...floor.ports.values()].filter((p) => p.in.size).length;
    const outs = [...floor.ports.values()].filter((p) => p.out.size).length;
    const unit = node.file ? '个外部文件' : '个外部端口';
    const portCounts = `<div class="fp-totals"><div><b>${number(floor.incoming)}</b><span>处导入本层</span><small>来自 ${ins} ${unit}</small></div><div><b>${number(floor.outgoing)}</b><span>处本层导入</span><small>指向 ${outs} ${unit}</small></div></div>`;
    let detail = current.lens === 'agent' ? contextNotes(node.path) : '';
    if (current.lens === 'agent' && floor.mode === 'roles')
      detail += rolesKey(floor);
    if (owner)
      detail += section(
        `组件职责 · ${esc(owner.name)}`,
        `<p>${esc(owner.description)}</p>` +
          actions(
            button('find-node', ownerOf(pkg), '回到组件图 →', 'small-link'),
          ),
      );
    if (node.file) {
      const symbols = node.file.symbols;
      if (symbols.length)
        detail += section(
          `符号 · ${symbols.length}`,
          '<div class="symbol-list">' +
            symbols
              .map(([name, line], i) =>
                button(
                  'floor-symbol',
                  i,
                  `${code(name)} <small>L${line}</small>`,
                  'symbol',
                ),
              )
              .join('') +
            '</div>',
        );
      const proofs = Object.entries(snapshot.evidence)
        .filter(([, e]) => e.path === node.path)
        .map(([key]) => key);
      if (proofs.length) detail += section('源码依据', refs(proofs));
      detail += actions(
        button('show-code', node.file.id, '显示代码 ↗', 'primary'),
        ...(node.file.rloc !== null
          ? [button('find-file', node.file.id, '在代码城市中定位 ↗', 'outline')]
          : []),
      );
    } else if (pkg)
      detail += actions(
        button('view', 'city', '在代码城市中定位 ↗', 'outline'),
      );
    if (node.path && !floor.ports.size && floor.edges.length) {
      const strongest = floor.edges[0];
      const [from, to] = describeEdge(strongest);
      detail += section(
        '最强层内依赖',
        button(
          'floor-pipe',
          strongest.key,
          `${code(from)} → ${code(to)} · ${number(strongest.sites.length)} 处`,
          'outline',
        ),
      );
    }
    const scope = `<details class="fp-method"${node.path ? '' : ' open'}><summary>索引范围与计数</summary><p>${number(snapshot.indexed)} 个 Python 实现文件，${number(snapshot.frontendIndexed)} 个 TypeScript / JavaScript 源文件${snapshot.goIndexed ? `，${number(snapshot.goIndexed)} 个 Go 实现文件` : ''}。${snapshot.sourceOnly ? `另有 ${number(snapshot.sourceOnly)} 份其他语言源码可用来审阅异味，其包依赖尚未建模。` : ''}仅统计解析到仓库内目标文件的静态 import。测试、动态加载、HTTP 调用和运行次数均在本图口径之外。</p><p>同一条语句导入同一房间的多个名字或文件，在这条有向线上计为一处。进入房间后按实际目标重新聚合。</p></details>`;
    const type = !node.path
      ? snapshot.name
      : node.file
        ? '源文件'
        : index.packageAt.has(node.path)
          ? '代码包'
          : '目录';
    const meta = node.file
      ? `${node.file.rloc == null ? '无规模指标' : `${number(node.file.rloc)} ${snapshot.metric}`}`
      : `${number(node.count)} 个已索引文件 · ${node.children.length} 个直接子项`;
    return panel(
      '本层概览',
      tag(type) +
        `<h2 class="long-id">${esc(node.path ? node.name : '整仓源码')}</h2>${node.path.includes('/') ? `<p class="filepath">${esc(node.path)}</p>` : ''}<p class="fp-meta">${esc(meta)}</p>` +
        (floor.ports.size ? portCounts : '') +
        detail +
        scope,
    );
  }
  function renderLedger() {
    const { matches, selected } = current;
    const q = search.trim().toLowerCase();
    const edges = matches.filter(
      (e) =>
        !q ||
        [e.from, e.to, ...describeEdge(e)].some((p) =>
          p.toLowerCase().includes(q),
        ),
    );
    $('#fp-result-count').textContent = `${number(edges.length)} 条`;
    $('#fp-ledger-list').innerHTML =
      edges
        .slice(0, rowLimit)
        .map((e) => {
          const [from, to] = describeEdge(e);
          return button(
            'floor-pipe',
            e.key,
            `<span class="fp-kind ${e.kind}">${current.floor.mode === 'overview' ? '跨组' : current.floor.mode === 'group' ? groupFilters[e.kind] : filters[e.kind]}</span><span class="fp-row-dir">${code(from)} <i>→</i> ${code(to)}</span><b>${number(e.sites.length)} 处</b>`,
            'fp-row',
            `aria-pressed="${selected?.key === e.key}" title="${esc(e.from + ' → ' + e.to)}"`,
          );
        })
        .join('') +
      (edges.length > rowLimit
        ? button(
            'floor-more-rows',
            '',
            `再显示 ${Math.min(30, edges.length - rowLimit)} 条 ↓`,
            'small-link',
          )
        : '') +
      (edges.length ? '' : '<p class="hint">当前条件下没有匹配的依赖。</p>');
  }
  function draw(state) {
    const floor = semantics.floor(state.room, state.lens, state.group);
    if (state.floorView === 'objects' && isPackageScope(floor))
      return drawObjects(state, floor);
    const overview = floor.mode === 'overview';
    const legacy = relations[state.relation];
    const selected =
      floor.byKey.get(state.pipe) ||
      (legacy ? { ...legacy, legacy: true } : null);
    const { matches, shown } = FloorPlan.visibleEdges(
      floor,
      state.wiring,
      state.allPipes,
      state.pipe,
    );
    current = { floor, matches, selected, lens: state.lens };
    header(
      '架构依赖 · 包与文件',
      '沿业务职责、代码包和文件逐层阅读，箭头指向被导入方。',
    );
    const { node } = floor;
    const member = state.lens === 'agent' ? semantics.member(node.path) : null;
    const up = floor.group
      ? button('floor-group', '', '↑ 全部分组', 'ctl fp-up')
      : member?.spec.mode === 'clusters'
        ? button('floor-family', member.path, '↑ 所属业务组', 'ctl fp-up')
        : node.path
          ? button(
              'floor-room',
              index.parentOf(node.path),
              '↑ 上一级',
              'ctl fp-up',
            )
          : '';
    const children = floor.group ? floor.internal : node.children;
    const picker =
      children?.length > 8
        ? `<label class="fp-child-picker">跳到子项 <select id="floor-child"><option value="">选择目录或文件…</option>${children.map((n) => `<option value="${esc(n.path)}">${esc(n.name)}</option>`).join('')}</select></label>`
        : '';
    const controls = Object.entries(floor.group ? groupFilters : filters)
      .map(([key, label]) =>
        button(
          'floor-filter',
          key,
          label,
          '',
          `aria-pressed="${state.wiring === key}"`,
        ),
      )
      .join('');
    const zoom = `<div class="fp-zoom">${button('floor-zoom', 'out', '−', '', 'aria-label="缩小平面图"')}${button('floor-zoom', 'reset', Math.round(camera.zoom * 100) + '%', '', 'id="fp-zoom-level" aria-label="恢复适宽"')}${button('floor-zoom', 'in', '+', '', 'aria-label="放大平面图"')}</div>`;
    const scale = [1, 4, 16]
      .map(
        (w) =>
          `<span><i style="border-top-width:${FloorPlan.weight(w)}px"></i>${w}</span>`,
      )
      .join('');
    const expand =
      shown.length < matches.length || state.allPipes
        ? button(
            'floor-all',
            '',
            state.allPipes ? '收起次要连线' : '显示全部连线',
            'small-link',
          )
        : '';
    const empty = matches.length
      ? ''
      : overview
        ? '<div class="fp-empty">本目录的业务组之间没有解析到直接导入。进入分组可看成员包与组外依赖。</div>'
        : `<div class="fp-empty">${!node.path ? `仓库根目录的直接子项之间没有解析到静态导入。${Object.keys(snapshot.model?.levels?.[1]?.nodes || {}).length ? `跨进程的运行时连接请在运行形态图查看。 ${button('level', 2, '回到运行形态 →', 'small-link')}` : '进入目录可见内部导入。'}` : floor.edges.length ? '这个方向没有可解析的直接导入。' : node.file ? '索引中没有与其他文件相连的静态导入。' : `本层子项之间没有直接连线。${floor.nested ? '进入子目录可见内部依赖。' : ''}`}</div>`;
    const ledger = floor.edges.length
      ? `<section class="questions fp-ledger"><div class="section-head"><h2>${overview ? '组间导入明细' : floor.group ? '成员包依赖明细' : '本层依赖明细'}</h2><span class="scope-label" id="fp-result-count"></span></div><input type="search" id="fp-search" placeholder="${overview ? '按业务组名筛选连线' : '按包名、目录或文件筛选连线'}" value="${esc(search)}" aria-label="筛选本层依赖"><div id="fp-ledger-list"></div></section>`
      : '';
    $('#work').innerHTML =
      `<div class="panel fp-panel"><div class="toolbar">${tiers(4)}${packagePicker()}</div><div class="fp-location">${trail(state, floor)}${up}</div>${floorIntro(floor, state)}<div class="fp-controls">${overview ? `<span class="fp-scope">组间静态导入</span>` : `<div class="seg" aria-label="连线方向">${controls}</div>`}${picker}${zoom}</div><div class="fp-board" tabindex="0" aria-label="可滚动的依赖平面图"></div>${empty}<div class="fp-legend"><div class="fp-scale" aria-label="对数线宽图例">对数线宽 ${scale} 处</div><span>${overview ? '同一语句对同一业务组计一次' : '箭头指向被导入方'}</span><span class="fp-displayed">图上 ${shown.length} / ${matches.length} 条 ${expand}</span></div></div>${ledger}`;
    $('#inspector').innerHTML = selected
      ? edgeInspector(selected)
      : overview
        ? overviewInspector(floor)
        : floor.group
          ? groupInspector(floor)
          : roomInspector(floor);
    if (ledger) renderLedger();
    if (selected) renderEvidenceList();
    return FloorPlan.render($('.fp-board'), {
      floor,
      index,
      shown,
      chosen: state.pipe,
      metric: snapshot.metric,
      esc,
      camera,
      onRoom: (path) =>
        overview
          ? dispatch('floor-group', floor.nodeFor(path).group.id)
          : dispatch('floor-room', path),
      onPipe: (key) => dispatch('floor-pipe', key),
      onZoom: (value) => {
        $('#fp-zoom-level').textContent = Math.round(value * 100) + '%';
      },
    });
  }
  return {
    draw,
    reset,
    openImport,
    symbol(i) {
      const file = current.floor.node.file;
      if (file) openSymbol(i, file);
    },
    search(value) {
      search = value;
      rowLimit = 12;
      renderLedger();
    },
    objectSearch(value) {
      objectSearch = value;
      if (current?.objectGraph && current.floor && current.state)
        renderObjectContents(current.state, current.floor, current.objectGraph);
      else refresh?.();
    },
    moreRows() {
      rowLimit += 30;
      renderLedger();
    },
    moreSites() {
      siteLimit += 30;
      renderEvidenceList();
    },
    firstSites() {
      siteLimit = 8;
    },
    objectZoom(value) {
      setObjectZoom(value);
    },
    objectFocus() {
      if (!current?.objectGraph || !current.state?.floorObject) return;
      objectFocus = !objectFocus;
      renderObjectContents(current.state, current.floor, current.objectGraph);
    },
    objectGroup(value) {
      if (!current?.objectGraph) return;
      objectGroup = value || '';
      objectFocus = false;
      objectExpand = false;
      const selected = current.state?.floorObject && current.objectGraph.byId.get(current.state.floorObject);
      if (selected && objectGroup && selected.group !== objectGroup) current.state.floorObject = '';
      renderObjectContents(current.state, current.floor, current.objectGraph);
    },
    objectExpand() {
      if (!current?.objectGraph || !current.state?.floorObject) return;
      objectExpand = !objectExpand;
      renderObjectContents(current.state, current.floor, current.objectGraph);
    },
    resetObjectLayout() {
      if (!current?.objectGraph) return;
      saveLayout(packageLayout(current.objectGraph.scope).key, {});
      renderObjectContents(current.state, current.floor, current.objectGraph);
    },
    objectFullscreen() {
      toggleObjectFullscreen();
    },
  };
}
