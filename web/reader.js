'use strict';
(() => {
  const $ = (selector) => document.querySelector(selector);
  const snapshot = JSON.parse($('#snapshot').textContent);
  const { evidence, commit, metric, name: repoName } = snapshot;
  let objectIndexError = '';
  let objectIndexLoading = Boolean(snapshot.objectIndexUrl && !snapshot.objectIndex);
  function loadObjectIndex() {
    if (!objectIndexLoading) return;
    fetch(snapshot.objectIndexUrl, { cache: 'no-store' })
      .then((response) => {
        if (!response.ok) throw new Error(`对象索引加载失败（HTTP ${response.status}）`);
        return response.json();
      })
      .then((index) => {
        if (!index || index.schema !== snapshot.objectIndexSchema || index.commit !== commit)
          throw new Error('对象索引版本或提交不匹配');
        snapshot.objectIndex = index;
        objectIndexLoading = false;
        render();
      })
      .catch((error) => {
        objectIndexLoading = false;
        objectIndexError = error.message || '对象索引加载失败';
        snapshot.objectIndexError = objectIndexError;
        render();
      });
  }
  const model = snapshot.model || {
    nodes: {
      system: {
        name: repoName,
        kind: 'Git 仓库',
        tag: 'Git',
        tone: 'system',
        description: '',
        boundary: '',
        refs: [],
      },
    },
    edges: {},
    levels: ['系统上下文', '容器与部署', '业务组件'].map((label) => ({
      label,
      title: label,
      subtitle: '',
      focus: 'system',
      nodes: {},
      edges: [],
    })),
  };
  const { nodes, edges, levels, scenario } = model;
  const { environments = {}, remote } = model.deployment || {};
  const hasDeploy = Boolean(environments.local);
  // A curated scenario points at evidence. The level, nodes and edge that carry it are
  // read from those refs, so no scenario needs its identifiers written into the reader.
  const sceneRefs = new Set(
    scenario
      ? [...scenario.steps, ...Object.values(scenario.branches)].flatMap(
          (step) => step.refs || [],
        )
      : [],
  );
  const carries = (record) =>
    (record?.refs || []).some((ref) => sceneRefs.has(ref));
  const sceneLevel = levels.reduce(
    (found, layer, i) =>
      layer.edges.some((id) => carries(edges[id])) ||
      Object.keys(layer.nodes).some((id) => carries(nodes[id]))
        ? i
        : found,
    -1,
  );
  const sceneNodes =
    sceneLevel < 0
      ? []
      : Object.keys(levels[sceneLevel].nodes).filter((id) => carries(nodes[id]));
  const sceneEdge =
    sceneLevel < 0
      ? ''
      : levels[sceneLevel].edges.find((id) => carries(edges[id]));
  const sceneEntry =
    sceneLevel < 0
      ? 'system'
      : levels[sceneLevel].focus || sceneNodes[0] || 'system';
  const scenePkg = nodes[sceneEntry]?.pkg || '';
  const sceneLast = scenario ? scenario.steps.length - 1 : 0;
  const sceneEdgeStep =
    scenario && sceneEdge
      ? scenario.steps.findIndex(
          (step, i) =>
            i < sceneLast &&
            (step.refs || []).some((ref) => edges[sceneEdge].refs.includes(ref)),
        )
      : -1;
  // A node that exists only in the remote topology belongs to the first hosted environment.
  const remoteOnly = (id) =>
    remote &&
    Object.hasOwn(remote.nodes, id) &&
    !Object.hasOwn(levels[1]?.nodes || {}, id);
  const remoteEnv = Object.keys(environments).find((code) => code !== 'local');
  const container = levels[1]?.focus || Object.keys(levels[1]?.nodes || {})[0];
  if (!scenario) $('.scene-nav').hidden = true;
  else
    $('.scene-nav [data-act="scenario"] span').textContent =
      scenario.title || scenario.question;
  $('#query').placeholder = '组件名、包路径、文件或符号';
  const files = snapshot.files.map(([path, rloc, pkg, symbols], id) => ({
    id,
    path,
    rloc,
    pkg,
    symbols,
  }));
  const metrics = files.filter((f) => f.rloc !== null);
  const relations = snapshot.imports.map(([from, to, sites], id) => ({
    id,
    from,
    to,
    sites,
  }));
  const floorIndex = createFloorIndex(
    files,
    snapshot.statements,
    snapshot.locations,
    repoName,
  );
  const semantics = createFloorSemantics(floorIndex, snapshot.packageAnalysis);
  const packages = [...new Set(files.map((f) => f.pkg).filter(Boolean))].sort();
  const labels = { map: '系统架构', deps: '架构依赖', city: '代码城市', smells: '代码异味' };
  const ownerOf = (pkg) =>
    pkg && Object.keys(nodes).find((id) => nodes[id].pkg === pkg);
  const levelOf = (id) =>
    levels.findIndex((l) => Object.hasOwn(l.nodes, id)) + 1 ||
    (remote && Object.hasOwn(remote.nodes, id) ? 2 : 1);
  const isRemote = () => remote && state.level === 2 && state.env !== 'local';
  const scopeOf = (path) =>
    Object.keys(nodes)
      .filter(
        (id) =>
          nodes[id].prefix &&
          (path + '/').startsWith(nodes[id].prefix.replace(/\/$/, '') + '/'),
      )
      .sort((a, b) => nodes[b].prefix.length - nodes[a].prefix.length)[0] ||
    'system';
  function level() {
    const base = levels[state.level - 1];
    return isRemote()
      ? {
          ...base,
          label: environments[state.env].name,
          nodes: remote.nodes,
          edges: Object.keys(remote.edges),
        }
      : base;
  }
  function focused() {
    const n = nodes[state.node];
    if (n && isRemote()) return { ...n, ...remote.overrides[state.node] };
    return n;
  }
  const selectedFile = () => files[state.file];
  const number = (n) => n.toLocaleString('en-US');
  const escape = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (c) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[c],
    );
  const button = (action, value, text, cls = 'ctl', extra = '') =>
    `<button type="button" class="${cls}" data-act="${action}" data-value="${escape(value)}" ${extra}>${text}</button>`;
  const section = (title, html) =>
    `<section><h3>${title}</h3>${html}</section>`;
  const panel = (type, body) =>
    `<div class="inspect-top"><i aria-hidden="true"></i>${type}</div><div class="inspect-body">${body}</div>`;
  const actions = (...items) => `<div class="actions">${items.join('')}</div>`;
  const code = (text) => `<code>${escape(text)}</code>`;
  const ranges = (blocks) =>
    blocks
      .map(([start, lines]) =>
        lines.length > 1 ? `${start}–${start + lines.length - 1}` : `${start}`,
      )
      .join('、');
  const refs = (ids) =>
    ids
      .map((id) =>
        button(
          'proof',
          id,
          `${escape(evidence[id].title)}<small>${escape(evidence[id].path.split('/').at(-1))} · L${evidence[id].blocks[0][0]}</small>`,
          'evidence',
        ),
      )
      .join('');
  const proofSection = (ids) =>
    ids.length ? section('源码依据', refs(ids)) : '';
  const tag = (text) => `<span class="eyebrow">${escape(text)}</span>`;
  const total = (rows) => rows.reduce((sum, row) => sum + row.rloc, 0);
  const defaults = () => ({
    view: snapshot.model ? 'map' : 'deps',
    level: 1,
    smell: '', smellMode: '', smellPath: '', smellKind: '',
    smellLayout: 'map', smellPage: 0, smellHit: '', smellCandidate: '', smellVerdict: 'all',
    node: 'system',
    edge: '',
    pkg: '',
    relation: -1,
    room: '',
    lens: Object.keys(snapshot.packageAnalysis.floors).length
      ? 'agent'
      : 'physical',
    group: '',
    pipe: '',
    floorView: 'files',
    floorObject: '',
    wiring: 'all',
    allPipes: false,
    step: -1,
    branch: scenario ? Object.keys(scenario.branches)[0] : '',
    style: 'flat',
    scope: 'focus',
    file: -1,
    env: 'local',
    stage: '',
    cityMode: 'auto',
    area: '',
  });
  let state = defaults();
  let mount = null;
  let cityLimit = 35;
  const camera = { angle: 0.55, zoom: 1, panX: 0, panY: 0 };
  function adjacency(pkg, direction) {
    return relations
      .filter((r) => r[direction] === pkg)
      .sort((a, b) => b.sites.length - a.sites.length || a.id - b.id);
  }
  function focusNode(id) {
    Object.assign(state, {
      level: levelOf(id),
      node: id,
      edge: '',
      pkg: nodes[id].pkg || '',
      file: -1,
      relation: -1,
      step: -1,
      scope: 'focus',
      stage: '',
      area: '',
      cityMode: 'auto',
    });
  }
  function focusPackage(pkg) {
    if (state.pkg === pkg && pkg) return;
    const owner = ownerOf(pkg);
    Object.assign(state, {
      pkg,
      node: owner || '',
      level: owner ? levelOf(owner) : 3,
      edge: '',
      file: -1,
      relation: -1,
      step: -1,
      scope: 'focus',
      stage: '',
      area: '',
      cityMode: 'auto',
    });
  }
  function suggestedRoom() {
    return (
      floorIndex.packagePaths.get(state.pkg) ||
      focused()?.prefix?.replace(/\/$/, '') ||
      ''
    );
  }
  function packageFloor() {
    const floor = semantics.floor(state.room, state.lens, state.group);
    return !floor.group &&
      !floor.node.file &&
      floor.node.path &&
      floorIndex.packageAt.has(floor.node.path)
      ? floor
      : null;
  }
  function enterRoom(path) {
    if (!floorIndex.tree.has(path)) return;
    const pkg = floorIndex.nearestPackage(path);
    if (pkg) focusPackage(pkg);
    else focusNode(scopeOf(path));
    Object.assign(state, {
      view: 'deps',
      room: path,
      group: '',
      pipe: '',
      floorView: 'files',
      floorObject: '',
      relation: -1,
      wiring: 'all',
      allPipes: false,
      file: -1,
      stage: '',
      edge: '',
      step: -1,
      area: '',
      cityMode: 'auto',
      scope: 'focus',
    });
  }
  function changeLevel(value) {
    if (value === 4) {
      if (state.view === 'deps') return;
      const pkg =
        state.view === 'city'
          ? selectedFile()?.pkg || cityGroups.get(state.area)?.pkg
          : '';
      enterRoom(floorIndex.packagePaths.get(pkg) || suggestedRoom());
      return;
    }
    if (value === 3 && state.view === 'deps' && ownerOf(state.pkg)) {
      focusNode(ownerOf(state.pkg));
      state.view = 'map';
      return;
    }
    const target = levels[value - 1];
    if (target) {
      focusNode(target.focus || 'system');
      state.level = value;
      state.view = 'map';
    }
  }
  function drillNode(id) {
    const n = nodes[id];
    if (!n || state.view !== 'map') return false;
    const nextLevel = Number(n.drill);
    if (Number.isInteger(nextLevel) && nextLevel > state.level) {
      focusNode(id);
      state.level = nextLevel;
      state.view = 'map';
      return true;
    }
    if (state.level >= 3 && n.pkg) {
      const room = floorIndex.packagePaths.get(n.pkg);
      if (room !== undefined) {
        enterRoom(room);
        return true;
      }
    }
    return false;
  }
  function openScene() {
    focusNode(sceneEntry);
    Object.assign(state, { view: 'map', step: 0, branch: Object.keys(scenario.branches)[0] });
  }
  function fileFocus(id, keepScope = false) {
    const file = files[id];
    if (!file) return;
    const oldScope = state.scope;
    if (file.pkg && file.pkg !== state.pkg) {
      focusPackage(file.pkg);
    }
    if (!file.pkg) {
      const owner = scopeOf(file.path);
      if (owner) focusNode(owner);
      else
        Object.assign(state, {
          node: '',
          pkg: '',
          edge: '',
          relation: -1,
          step: -1,
        });
    }
    state.view = 'city';
    state.file = id;
    state.scope = keepScope ? oldScope : 'focus';
  }
  // URLs describe the logical selection. The native back button traverses drill-downs as well as view changes.
  function loadRoute() {
    const params = new URLSearchParams(location.hash.slice(1));
    state = defaults();
    const view = params.get('view');
    if (Object.hasOwn(labels, view)) state.view = view;
    if (view === 'smells') smellView.load(state, params);
    if (Object.hasOwn(environments, params.get('env')))
      state.env = params.get('env');
    const requestedLevel = Number(params.get('level'));
    if (requestedLevel === 4 && view === 'map') state.view = 'deps';
    if ((requestedLevel === 2 || requestedLevel === 3) && view === 'map')
      changeLevel(requestedLevel);
    const node = params.get('node'),
      pkg = params.get('pkg');
    if (node && Object.hasOwn(nodes, node)) {
      if (remoteOnly(node) && remoteEnv && state.env === 'local')
        state.env = remoteEnv;
      focusNode(node);
    }
    if (packages.includes(pkg)) focusPackage(pkg);
    if (!state.pkg && params.get('unmapped') === '1')
      Object.assign(state, { node: '', level: 3 });
    const edge = params.get('edge');
    if (level().edges.includes(edge)) state.edge = edge;
    if (
      state.level === 2 &&
      environments[state.env]?.steps.some((s) => s.id === params.get('stage'))
    )
      state.stage = params.get('stage');
    if (['packages', 'files'].includes(params.get('mode')))
      state.cityMode = params.get('mode');
    if (cityGroups.has(params.get('area'))) state.area = params.get('area');
    const step = Number(params.get('step'));
    if (
      params.has('step') &&
      Number.isInteger(step) &&
      step >= 1 &&
      scenario &&
      step <= scenario.steps.length &&
      state.node === sceneEntry
    )
      state.step = step - 1;
    if (scenario && Object.hasOwn(scenario.branches, params.get('branch')))
      state.branch = params.get('branch');
    if (params.get('style') === 'iso') state.style = 'iso';
    if (params.get('scope') === 'all') state.scope = 'all';
    const path = params.get('file');
    if (path) state.file = files.findIndex((f) => f.path === path);
    if (state.view === 'deps') {
      const room = params.get('room');
      enterRoom(
        room !== null && floorIndex.tree.has(room) ? room : suggestedRoom(),
      );
      const lens = params.get('lens');
      // v3 links to physical pipes and their direction filters predate semantic rooms.
      if (
        lens === 'physical' ||
        (!lens &&
          !params.has('group') &&
          ['pipe', 'link', 'wiring', 'pipes'].some((key) => params.has(key)))
      )
        state.lens = 'physical';
      const group = params.get('group');
      if (state.lens === 'agent' && semantics.groupAt(state.room, group))
        state.group = group;
      const floor = semantics.floor(state.room, state.lens, state.group);
      if (
        params.get('detail') === 'objects' &&
        !floor.group &&
        !floor.node.file &&
        floor.node.path &&
        floorIndex.packageAt.has(floor.node.path)
      ) {
        state.floorView = 'objects';
        const graph = ObjectPlan.build(
          files,
          snapshot.objectIndex,
          floor.node.path,
        );
        const object = params.get('object');
        if (object && graph.byId.has(object)) state.floorObject = object;
      }
      const pipe = params.get(floor.mode === 'overview' ? 'flow' : 'pipe');
      if (floor.byKey.has(pipe)) state.pipe = pipe;
      const filter = params.get('wiring');
      if (
        floor.mode !== 'overview' &&
        ['inside', 'in', 'out'].includes(filter) &&
        (!state.pipe || floor.byKey.get(state.pipe).kind === filter)
      )
        state.wiring = filter;
      state.allPipes = params.get('pipes') === 'all';
    }
    const link = params.get('link');
    if (link && !state.pipe)
      state.relation = relations.findIndex(
        (r) =>
          (r.from === state.pkg || r.to === state.pkg) &&
          `${r.from}~${r.to}` === link,
      );
  }
  function saveRoute(replace = false) {
    const p = new URLSearchParams();
    p.set('view', state.view === 'deps' ? 'map' : state.view);
    if (state.view === 'deps') {
      p.set('level', '4');
      if (state.room) p.set('room', state.room);
      p.set('lens', state.lens);
      if (state.floorView === 'objects') {
        p.set('detail', 'objects');
        if (state.floorObject) p.set('object', state.floorObject);
      }
      if (state.group) p.set('group', state.group);
      if (state.pipe)
        p.set(state.pipe.startsWith('@group/') ? 'flow' : 'pipe', state.pipe);
      if (state.wiring !== 'all') p.set('wiring', state.wiring);
      if (state.allPipes) p.set('pipes', 'all');
    }
    if (state.view === 'smells') smellView.save(state, p);
    if (state.level > 1 && state.view === 'map')
      p.set('level', String(state.level));
    if (state.env !== 'local') p.set('env', state.env);
    if (state.stage) p.set('stage', state.stage);
    if (state.cityMode !== 'auto') p.set('mode', state.cityMode);
    if (state.area) p.set('area', state.area);
    if (state.node && state.node !== 'system') p.set('node', state.node);
    if (!state.node && !state.pkg) p.set('unmapped', '1');
    if (state.pkg && state.pkg !== focused()?.pkg) p.set('pkg', state.pkg);
    if (state.edge) p.set('edge', state.edge);
    if (state.step >= 0) {
      p.set('step', state.step + 1);
      if (state.branch && state.branch !== Object.keys(scenario.branches)[0])
        p.set('branch', state.branch);
    }
    if (state.style === 'iso') p.set('style', 'iso');
    if (state.scope === 'all') p.set('scope', 'all');
    if (selectedFile()) p.set('file', selectedFile().path);
    const r = relations[state.relation];
    if (r) p.set('link', `${r.from}~${r.to}`);
    const next = new URL(location.href);
    next.hash = p.toString();
    // A scanner ordinal and a candidate's review status both belong to one publication.
    if (state.view === 'smells' && (state.smellHit !== '' || state.smellCandidate) && snapshot.workspace && location.protocol !== 'file:')
      next.searchParams.set('v', snapshot.workspace.version);
    if (location.href !== next.href) {
      if (replace) history.replaceState(null, '', next);
      else history.pushState(null, '', next);
    }
  }
  function resetCamera() {
    Object.assign(camera, { angle: 0.55, zoom: 1, panX: 0, panY: 0 });
    cityLimit = 35;
  }
  function crumb() {
    const items = [button('level', 1, escape(repoName), '')];
    if (state.view === 'deps' && state.room) {
      items.push(button('level', 2, '架构下钻', ''));
      const owner = nodes[ownerOf(state.pkg)];
      if (owner) items.push(button('level', 3, escape(owner.name), ''));
      else if (state.pkg) items.push(escape(state.pkg));
    }
    if (state.level >= 2 && state.view === 'map')
      items.push(button('level', 2, '运行形态', ''));
    if (state.level === 3 && state.view === 'map')
      items.push(button('level', 3, '组件', ''));
    items.push(
      escape(
        state.view === 'map'
          ? state.step >= 0
            ? scenario.title || '业务场景'
            : level().label
          : labels[state.view],
      ),
    );
    $('#crumb').innerHTML = items.join('<span aria-hidden="true">/</span>');
  }
  function header(title, sub) {
    $('#title').textContent = title;
    $('#subtitle').textContent = sub;
  }
  function viewButton(view, label, cls = 'outline') {
    return button('view', view, escape(label), cls);
  }
  function crossLinks() {
    return actions(
      button('level', 4, '继续查看包与文件 →', 'primary'),
      viewButton('city', '在城市中定位 →'),
    );
  }
  function sceneStrip() {
    return `<div class="scene-strip"><div class="section-head"><h2>${escape(scenario.question)}</h2>${button('end-scene', '', '退出场景', 'small-link')}</div><div class="step-nav" aria-label="场景步骤">${scenario.steps.map((x, i) => button('step', i, `${i + 1} ${escape(x.label)}`, state.step === i ? 'active' : '', `aria-pressed="${state.step === i}"`)).join('<span aria-hidden="true">›</span>')}</div></div>`;
  }
  function sceneInspector() {
    const step = scenario.steps[state.step];
    const branch =
      scenario.branches[state.branch] || Object.values(scenario.branches)[0] || {};
    const options = Object.entries(scenario.branches)
      .map(([id, b]) =>
        button(
          'branch',
          id,
          escape(b.label),
          id === state.branch ? 'active' : '',
          `aria-pressed="${id === state.branch}"`,
        ),
      )
      .join('');
    return panel(
      'Agent 场景解读',
      tag(`步骤 ${state.step + 1} / ${scenario.steps.length}`) +
        `<h2>${escape(step.title)}</h2>` +
        (state.step === sceneLast
          ? `<div class="pair">${options}</div><p class="scenario-note">${escape(branch.result)}</p>`
          : `<p>${escape(step.description)}</p>`) +
        proofSection(state.step === sceneLast ? branch.refs || [] : step.refs) +
        (state.step < sceneLast
          ? actions(button('step', state.step + 1, '下一步 →', 'primary'))
          : '') +
        section(scenario.contextTitle || '相关实现', code(state.pkg) + crossLinks()) +
        reviewNote(),
    );
  }
  function reviewNote() {
    return '<div class="meta-line">证据已定位 · 业务解读待领域复核</div>';
  }
  function nodeInspector() {
    const n = focused();
    if (!n) {
      return panel(
        '当前选择',
        tag('物理实现') +
          `<h2>还没有对应的组件解读</h2><p class="filepath">${escape(state.pkg || selectedFile()?.path || '')}</p><p>这个对象可在物理视图中查看。点图中任一组件，可以继续阅读已整理的业务职责。</p>` +
          crossLinks(),
      );
    }
    const drill = n.drill
      ? actions(
          button(
            'level',
            n.drill,
            n.drill === 2 ? '进入容器图 →' : '进入组件图 →',
            'primary',
          ),
        )
      : '';
    const related = Object.values(edges).filter(
      (e) => e.crossLevel && (e.from === state.node || e.to === state.node),
    );
    return panel(
      'Agent 架构解读',
      tag(n.kind) +
        `<h2>${escape(n.name)}</h2><p>${escape(n.description)}</p>` +
        drill +
        (n.pkg
          ? actions(button('level', 4, '继续查看包与文件 →', 'primary'))
          : '') +
        (scenario && sceneNodes.includes(state.node)
          ? actions(
              button(
                'scenario',
                '',
                escape(`阅读${scenario.title || '业务场景'} →`),
                'primary',
              ),
            )
          : '') +
        section('职责边界', `<p>${escape(n.boundary)}</p>`) +
        (related.length
          ? section(
              '跨层关联',
              related
                .map((e) => {
                  const other = e.from === state.node ? e.to : e.from;
                  return (
                    `<p>${escape(e.description)}</p>` +
                    actions(
                      button(
                        'node',
                        other,
                        `C${levelOf(other)} · ${escape(nodes[other].name)} →`,
                        'outline',
                      ),
                    ) +
                    refs(e.refs)
                  );
                })
                .join(''),
            )
          : '') +
        (n.pkg
          ? section(
              '主要实现包',
              code(n.pkg) + actions(viewButton('city', '在代码城市中定位 →')),
            )
          : '') +
        proofSection(n.refs) +
        reviewNote(),
    );
  }
  function edgeInspector() {
    const e = edges[state.edge];
    return panel(
      'Agent 关系解读',
      tag(state.level === 2 ? '容器间连接' : '业务信息流') +
        `<h2>${escape(e.verb)}</h2><p class="direction">${escape(nodes[e.from].name)} → ${escape(nodes[e.to].name)}</p><p>${escape(e.description)}</p>` +
        section('成立条件', `<p>${escape(e.condition)}</p>`) +
        proofSection(e.refs) +
        (scenario && state.edge === sceneEdge
          ? actions(
              button('scenario', '', '沿场景阅读 →', 'primary'),
              viewButton('deps', '查看导入方向 →'),
            )
          : '') +
        reviewNote(),
    );
  }
  const icons = {
    gateway: '⇥',
    system: '◈',
    user: '◎',
    models: '✧',
    git: '⑂',
    web: '▣',
    backend: '◈',
    db: '▤',
    workspace: '▧',
    session: '◌',
    automation: '↻',
    project: '▧',
    batch: '▦',
  };
  function tiers(active) {
    const names = ['系统全景', '运行形态', '业务职责', '代码依赖'];
    const name = names[Math.max(0, Math.min(names.length - 1, active - 1))];
    return `<div class="drill-context" aria-label="架构下钻"><b>架构下钻</b><span aria-hidden="true">·</span><span>${escape(name)}</span></div>`;
  }
  function environmentPicker() {
    const env = environments[state.env];
    return `<div class="deployment-picker"><div class="env-row"><b>部署环境</b><div class="seg">${Object.values(
      environments,
    )
      .map((e) =>
        button(
          'environment',
          e.code,
          escape(e.name),
          '',
          `aria-pressed="${e.code === state.env}"`,
        ),
      )
      .join(
        '',
      )}</div></div><p><strong>${escape(env.shape)}</strong> · ${escape(env.summary)}</p></div>`;
  }
  function deliveryFlow() {
    const env = environments[state.env];
    return `<section class="questions"><div class="section-head"><h2>${escape(env.flow)}</h2><span class="scope-label">${state.env === 'local' ? '开发环境' : escape(env.owner || '部署环境')}</span></div><div class="flow-steps">${env.steps.map((s, i) => button('stage', s.id, `<b>${i + 1}　${escape(s.name)}</b><span>${escape(s.brief)}</span>`, 'flow-step', `aria-pressed="${state.stage === s.id}"`)).join('')}</div></section>`;
  }
  function stageInspector() {
    const env = environments[state.env],
      step = env.steps.find((s) => s.id === state.stage);
    return panel(
      'Agent 部署解读',
      tag(env.name + ' · ' + env.flow) +
        `<h2>${escape(step.name)}</h2><p>${escape(step.description)}</p>` +
        proofSection(step.refs) +
        reviewNote(),
    );
  }
  function deploymentNotes() {
    const steps = model.delivery || [];
    if (!steps.length) return '';
    return `<section class="questions"><div class="section-head"><h2>部署与交付</h2></div><div class="flow-steps">${steps.map((s) => button('proof', s.refs[0], `<b>${escape(s.name)} ↗</b><span>${escape(s.description)}</span>`, 'flow-step')).join('')}</div></section>`;
  }
  function drawMap() {
    const layer = level();
    const mobile = window.matchMedia('(max-width: 540px)').matches;
    if (!Object.keys(layer.nodes).length) {
      header(layer.title, '该提交的这一层等待 Agent 解读。');
      $('#work').innerHTML =
        `<div class="panel"><div class="toolbar">${tiers(state.level)}</div><div class="fp-intro">${button('level', 4, '继续查看包与文件 →', 'primary')}</div></div>` +
        (state.level === 2 ? deploymentNotes() : '');
      $('#inspector').innerHTML = panel(
        '快照覆盖',
        `<div>${number(snapshot.indexed + snapshot.frontendIndexed)} 个文件已有 AST 索引。${snapshot.sourceOnly ? `另有 ${number(snapshot.sourceOnly)} 个其他语言文件可查阅源码和扫描结果。` : ''}</div>`,
      );
      return;
    }
    const positions = Object.fromEntries(
      Object.entries(
        mobile
          ? isRemote()
            ? remote.compact
            : layer.compact || layer.nodes
          : layer.nodes,
      ).map(([id, [x, y]]) => [
        id,
        [x, state.style === 'iso' && !mobile ? y + (50 - x) * 0.24 : y],
      ]),
    );
    header(
      state.level === 2 && hasDeploy ? '容器与部署架构' : layer.title,
      state.level === 2 && hasDeploy
        ? '选择环境看运行拓扑，点交付步骤查看该提交的配置与脚本。'
        : mobile && state.level === 3
          ? '点选业务组件或关系，查看它的职责、成立条件和源码依据。'
          : layer.subtitle,
    );
    const tier = tiers(state.level);
    const style = ['flat', 'iso']
      .map((id, i) =>
        button(
          'style',
          id,
          ['平面', '等距'][i],
          '',
          `aria-pressed="${state.style === id}"`,
        ),
      )
      .join('');
    const activeEdge =
      scenario && state.step === sceneEdgeStep ? sceneEdge : state.edge;
    const cards = Object.entries(positions)
      .map(([id, [x, y]]) => {
        const n = nodes[id];
        return button(
          'node',
          id,
          `<small><span class="shape-icon" aria-hidden="true">${icons[id] || '◇'}</span>${escape(n.tag)}</small><b>${escape(n.name)}</b>`,
          `node ${state.node === id ? 'active' : ''}`,
          `style="left:${x}%;top:${y}%" data-tone="${escape(n.tone)}" aria-pressed="${id === state.node}"`,
        );
      })
      .join('');
    const names = layer.edges
      .map((id) => {
        const e = edges[id],
          [ax, ay] = positions[e.from],
          [bx, by] = positions[e.to];
        return button(
          'edge',
          id,
          escape(e.verb),
          `edge-label ${id === activeEdge ? 'active' : ''}`,
          `style="left:${(ax + bx) / 2}%;top:${(ay + by) / 2}%" aria-label="${escape(nodes[e.from].name + ' → ' + nodes[e.to].name + '，' + e.verb)}"`,
        );
      })
      .join('');
    const walk =
      state.level === 3 && !scenario && layer.edges.length
        ? `<section class="questions"><div class="section-head"><h2>${escape(layer.walkthrough?.title || '组件怎样协作')}</h2></div><div class="ar-flow-list">${(
            layer.walkthrough?.edges || layer.edges
          )
            .map((id) => {
              const e = edges[id];
              return button(
                'edge',
                id,
                `<b>${escape(nodes[e.from].name)} → ${escape(nodes[e.to].name)}</b><span>${escape(e.description)}</span>`,
                'flow-step',
                `aria-pressed="${state.edge === id}"`,
              );
            })
            .join('')}</div></section>`
        : '';
    const exercises = !scenario
      ? ''
      : state.step >= 0
        ? `<div class="questions"><div class="section-head"><h2>${escape(scenario.steps[sceneLast]?.title || '不同条件下的结果')}</h2></div><div class="outcome-pair">${Object.entries(
            scenario.branches,
          )
            .map(([id, b]) =>
              button(
                'branch',
                id,
                `<strong>${escape(b.label)}</strong><span>${escape(b.result)}</span><small>查看依据 →</small>`,
                'outcome',
                `aria-pressed="${state.step === sceneLast && state.branch === id}"`,
              ),
            )
            .join('')}</div></div>`
        : `<div class="questions"><div class="section-head"><h2>沿问题阅读</h2></div>${button('scenario', '', `${escape(scenario.question)}<span>场景 →</span>`, 'question')}${button('package', scenePkg, '谁导入这个包，它又导入谁？<span>依赖 →</span>', 'question')}${button('city-root', '', '整仓的有效代码行集中在哪里？<span>规模 →</span>', 'question')}</div>`;
    $('#work').innerHTML =
      (state.step >= 0 ? sceneStrip() : '') +
      `<div class="panel"><div class="toolbar">${tier}<div class="seg" aria-label="图的样式">${style}</div></div>${state.level === 2 && hasDeploy ? environmentPicker() : ''}<div class="board-scroll"><div class="board ${state.style === 'iso' ? 'iso' : ''}" aria-label="${escape(layer.label)}架构图"><canvas aria-hidden="true"></canvas><div class="board-meta">架构下钻 <span>/</span> ${escape(layer.label)}</div>${(layer.zones || []).map((z, i) => `<div class="zone z${i + 1}">${escape(z)}</div>`).join('')}${cards}${names}</div></div><div class="panel-foot"><span><i class="key" style="background:#76aa94"></i>${state.level === 2 ? '运行拓扑 · 箭头指向请求目标' : '业务关系 · 箭头旁标出动作'}</span><span>${Object.keys(layer.nodes).length} 个对象 · ${layer.edges.length} 条关系</span></div></div>` +
      (state.level === 3 && state.step < 0 && !state.edge && focused()?.pkg
        ? `<div class="c4-bridge"><span><strong>${escape(focused().name)}</strong>　${code(state.pkg)}</span>${button('level', 4, '继续查看包与文件 →', 'outline')}</div>`
        : '') +
      (state.level === 2
        ? hasDeploy
          ? deliveryFlow()
          : deploymentNotes()
        : walk + exercises);
    $('#inspector').innerHTML =
      state.level === 2 && state.stage
        ? stageInspector()
        : state.step >= 0
          ? sceneInspector()
          : state.edge
            ? edgeInspector()
            : nodeInspector();
    mount = mountConnectors(
      $('.board'),
      () =>
        layer.edges.map((id) => {
          const edge = edges[id];
          return {
            from: $(`.node[data-value="${edge.from}"]`),
            to: $(`.node[data-value="${edge.to}"]`),
            selected: id === activeEdge,
            action: () => dispatch('edge', id),
          };
        }),
      false,
    );
  }
  function mountConnectors(board, getEdges, curved) {
    const canvas = board.querySelector('canvas'),
      ctx = canvas.getContext('2d');
    let paths = [];
    function paint() {
      const w = board.clientWidth,
        h = board.clientHeight;
      if (!w || !h) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paths = [];
      const base = board.getBoundingClientRect();
      function rect(el) {
        const b = el.getBoundingClientRect();
        return {
          x: b.x - base.x + b.width / 2,
          y: b.y - base.y + b.height / 2,
          w: b.width,
          h: b.height,
        };
      }
      if (board.classList.contains('iso')) {
        for (const el of board.querySelectorAll('.node')) {
          const r = rect(el),
            cx = r.x,
            cy = r.y + r.h * 0.34,
            sx = r.w * 0.61,
            sy = r.h * 0.38;
          const vertices = [
            [cx - sx, cy],
            [cx, cy - sy],
            [cx + sx, cy],
            [cx, cy + sy],
          ];
          const paintPlate = (corners, color) => {
            ctx.beginPath();
            corners.forEach(([x, y], i) =>
              i ? ctx.lineTo(x, y) : ctx.moveTo(x, y),
            );
            ctx.closePath();
            ctx.fillStyle = color;
            ctx.fill();
          };
          paintPlate(
            [
              vertices[0],
              vertices[3],
              vertices[2],
              [cx + sx, cy + 6],
              [cx, cy + sy + 6],
              [cx - sx, cy + 6],
            ],
            '#adc3b6',
          );
          paintPlate(
            vertices,
            el.classList.contains('active') ? '#c3e4d3' : '#dce7de',
          );
        }
      }
      for (const edge of getEdges().sort(
        (a, b) => Number(a.selected) - Number(b.selected),
      )) {
        if (!edge.from || !edge.to) continue;
        const a = rect(edge.from),
          b = rect(edge.to),
          dx = b.x - a.x,
          dy = b.y - a.y,
          dir = Math.sign(dx) || 1;
        const inset = (r) =>
          Math.min(
            r.w / 2 / Math.max(0.01, Math.abs(dx)),
            r.h / 2 / Math.max(0.01, Math.abs(dy)),
          );
        const x1 = curved ? a.x + (dir * a.w) / 2 : a.x + dx * inset(a),
          y1 = curved ? a.y : a.y + dy * inset(a);
        const x2 = curved
            ? b.x - dir * (b.w / 2 + 2)
            : b.x - dx * inset(b) - dir * 2,
          y2 = curved ? b.y : b.y - dy * inset(b);
        const path = new Path2D();
        path.moveTo(x1, y1);
        if (curved) {
          const mid = (x1 + x2) / 2;
          path.bezierCurveTo(mid, y1, mid, y2, x2, y2);
        } else path.lineTo(x2, y2);
        const color = edge.selected
          ? '#087866'
          : curved
            ? '#9eb6ab'
            : '#688d80';
        ctx.lineWidth = edge.selected ? 2.6 : 1.5;
        ctx.strokeStyle = color;
        ctx.stroke(path);
        const angle = curved
          ? dir > 0
            ? 0
            : Math.PI
          : Math.atan2(y2 - y1, x2 - x1);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        for (const offset of [-0.48, 0.48])
          ctx.lineTo(
            x2 - 7.5 * Math.cos(angle + offset),
            y2 - 7.5 * Math.sin(angle + offset),
          );
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.fill();
        paths.push({ path, action: edge.action });
      }
    }
    board.onclick = (event) => {
      if (event.target.closest('button')) return;
      const b = board.getBoundingClientRect(),
        x = event.clientX - b.left,
        y = event.clientY - b.top;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.lineWidth = 11;
      const found = paths
        .slice()
        .reverse()
        .find(({ path }) => ctx.isPointInStroke(path, x, y));
      ctx.restore();
      found?.action();
    };
    const ob = new ResizeObserver(paint);
    ob.observe(board);
    paint();
    return { destroy: () => ob.disconnect() };
  }
  function packagePicker() {
    return `<label class="pkg-picker">跳到包 <select id="pkg-picker" class="pkg-select"><option value="__jump" disabled ${state.room && !floorIndex.packageAt.has(state.room) ? 'selected' : ''}>选择代码包…</option><option value="" ${state.room ? '' : 'selected'}>整仓源码</option>${packages.map((p) => `<option value="${escape(p)}" ${floorIndex.packagePaths.get(p) === state.room ? 'selected' : ''}>${escape(p)}</option>`).join('')}</select></label>`;
  }
  const floorReader = createFloorReader({
    $,
    index: floorIndex,
    semantics,
    files,
    nodes,
    snapshot,
    relations,
    ownerOf,
    button,
    section,
    panel,
    tag,
    code,
    esc: escape,
    number,
    actions,
    tiers,
    header,
    dispatch,
    paintSource,
    openSymbol,
    packagePicker,
    refs,
    refresh: render,
  });
  // Package footprints and the dependency index share exact package keys. Other paths form directory districts.
  const cityGroups = new Map();
  function groupFor(f) {
    const dirs = f.path.split('/').slice(0, -1);
    const directory =
      dirs.slice(0, dirs[1] === 'src' ? 4 : 3).join('/') || '仓库根目录';
    return f.pkg || 'dir:' + directory;
  }
  for (const f of metrics) {
    const id = groupFor(f);
    const dirs = f.path.split('/');
    if (!cityGroups.has(id)) {
      const label = f.pkg || id.slice(4);
      const sector =
        dirs[0] === 'frontend' && dirs[1] === 'src'
          ? dirs.slice(0, 3).join('/')
          : dirs.slice(0, Math.min(2, dirs.length - 1)).join('/');
      cityGroups.set(id, {
        id,
        label,
        pkg: f.pkg,
        sector,
        path: f.path,
        rloc: 0,
        members: [],
      });
    }
    const group = cityGroups.get(id);
    group.members.push(f);
    group.rloc += f.rloc;
  }
  let cityFilter = '';
  function cityFocus() {
    const area = cityGroups.get(state.area);
    if (area)
      return { label: area.label, match: (f) => groupFor(f) === area.id };
    if (state.pkg)
      return { label: state.pkg, match: (f) => f.pkg === state.pkg };
    const n = focused();
    if (n?.prefix)
      return { label: n.name, match: (f) => f.path.startsWith(n.prefix) };
    return null;
  }
  function cityLevel() {
    return state.cityMode === 'auto'
      ? state.pkg || selectedFile()
        ? 'files'
        : 'packages'
      : state.cityMode;
  }
  function cityDeps(pkg) {
    return pkg ? button('package', pkg, '继续查看包与文件 →', 'primary') : '';
  }
  function groupInspector(group) {
    return panel(
      group.pkg ? '选中的包' : '选中的目录',
      tag(group.sector) +
        `<h2 class="long-id">${escape(group.label)}</h2><div class="metric-big">${number(group.rloc)} <small>${metric}</small></div><p>${number(group.members.length)} 个文件</p>` +
        actions(
          cityDeps(group.pkg),
          button(
            'city-drill',
            group.id,
            group.pkg ? '展开包内文件 →' : '展开目录内文件 →',
            'outline',
          ),
        ) +
        (group.pkg
          ? section(
              '静态依赖',
              `<p>${adjacency(group.pkg, 'to').length} 个包导入它，它导入 ${adjacency(group.pkg, 'from').length} 个包。</p>`,
            )
          : section(
              '指标覆盖',
              '<p>此目录提供文件规模和位置。包依赖索引涵盖 Python 与 TypeScript / JavaScript 源码中的静态导入。</p>',
            )) +
        (nodes[ownerOf(group.pkg)]
          ? section(
              '对应组件',
              `<p>${escape(nodes[ownerOf(group.pkg)].description)}</p>`,
            )
          : ''),
    );
  }
  function fileInspector(file) {
    const claims = Object.entries(evidence)
      .filter(([, e]) => e.path === file.path)
      .map(([id]) => id);
    const symbolList = file.symbols
      .map(([name, line], i) =>
        button('symbol', i, `${code(name)} <small>L${line}</small>`, 'symbol'),
      )
      .join('');
    return panel(
      '选中的文件',
      tag(file.pkg || '仓库文件') +
        `<h2 class="long-id">${escape(file.path.split('/').at(-1))}</h2><p class="filepath">${escape(file.path)}</p><div class="metric-big">${file.rloc === null ? '—' : number(file.rloc)} <small>${metric}</small></div>` +
        actions(
          cityDeps(file.pkg),
          button('clear-file', '', '返回规模概览', 'outline'),
        ) +
        (symbolList
          ? section(
              `类、方法与函数 · ${file.symbols.length}`,
              `<div class="symbol-list">${symbolList}</div>`,
            )
          : '') +
        proofSection(claims),
    );
  }
  function overviewInspector(rows, grouped, scopeName, pkg) {
    return panel(
      '规模与位置',
      tag(scopeName) +
        `<h2>${grouped ? '选择一个包' : '选择一个文件'}</h2><div class="metric-big">${number(total(rows))} <small>${metric}</small></div><p>${number(rows.length)} ${grouped ? '个包或目录' : '个有指标的文件'}</p>` +
        (pkg ? actions(cityDeps(pkg)) : '') +
        section(
          '选取方式',
          `<p>${grouped ? '点一栋楼或左侧列表选中包，再继续查看包与文件。' : '点建筑、名称标注或文件列表，查看精确行数和所属包。'}</p>`,
        ),
    );
  }
  let cityEntries = [],
    cityGrouped = false;
  function renderCityList() {
    const query = cityFilter.trim().toLowerCase();
    const list = cityEntries.filter((item) => {
      const text = cityGrouped
        ? `${item.label} ${item.sector} ${nodes[ownerOf(item.pkg)]?.name || ''}`
        : item.path;
      return text.toLowerCase().includes(query);
    });
    const current = cityGrouped ? state.area || state.pkg : state.file;
    $('#city-list-count').textContent =
      `${number(list.length)} ${cityGrouped ? '个分区' : '个文件'}`;
    const visible = list.slice(0, cityLimit);
    const locked = list.find((item) => item.id === current);
    if (locked && !visible.includes(locked)) visible.unshift(locked);
    const rows = visible
      .map((item) => {
        const title = cityGrouped ? item.label : item.path,
          short = cityGrouped ? title : item.path.split('/').at(-1);
        const detail = cityGrouped
          ? `${item.pkg ? '包' : '目录'} · ${number(item.members.length)} 个文件`
          : `${item.path.slice(0, item.path.lastIndexOf('/'))}`;
        return button(
          cityGrouped ? 'city-area' : 'file',
          item.id,
          `<span class="city-list-name">${escape(short)}</span><small>${escape(detail)}</small><em>${number(item.rloc)}</em>`,
          `city-list-item ${item.id === current ? 'active' : ''}`,
          `aria-pressed="${item.id === current}" title="${escape(title)} · ${number(item.rloc)} ${metric}"`,
        );
      })
      .join('');
    $('#city-entries').innerHTML =
      (rows || '<p class="empty">没有匹配项，可尝试缩短关键词。</p>') +
      (list.length > cityLimit
        ? button('more-files', '', '显示更多', 'more')
        : '');
  }
  function drawCity() {
    const grouped = cityLevel() === 'packages',
      envPrefix = focused()?.prefix || '';
    const scope = grouped
      ? envPrefix
        ? {
            label: focused().name || envPrefix.replace(/\/$/, ''),
            match: (f) => f.path.startsWith(envPrefix),
          }
        : null
      : cityFocus();
    const local = Boolean(scope && state.scope === 'focus');
    const rows = (grouped ? [...cityGroups.values()] : metrics)
      .filter((item) => !local || scope.match(item))
      .sort((a, b) => b.rloc - a.rloc || a.path.localeCompare(b.path));
    const scopeName = local ? scope.label : '整个 ' + repoName;
    const pickedGroup = cityGroups.get(state.area || state.pkg);
    const picked = grouped ? pickedGroup?.id : state.file;
    cityEntries = rows;
    cityGrouped = grouped;
    const selectedFiles =
      !grouped && scope && !local
        ? metrics.filter(scope.match).sort((a, b) => b.rloc - a.rloc)
        : rows;
    if (!grouped) cityEntries = selectedFiles;
    header(
      '代码城市',
      `${scopeName} · ${number(rows.length)} ${grouped ? '个包或目录' : '个文件'} · ${number(total(rows))} ${metric}`,
    );
    const modes = `<div class="seg" aria-label="城市粒度">${button('city-mode', 'packages', '按包选择', '', `aria-pressed="${grouped}"`)}${button('city-mode', 'files', '按文件选择', '', `aria-pressed="${!grouped}"`)}</div>`;
    const scopes = scope
      ? `<div class="seg" aria-label="城市范围">${button('scope', 'focus', grouped ? '当前容器' : '聚焦当前选择', '', `aria-pressed="${local}"`)}${button('scope', 'all', '整仓定位', '', `aria-pressed="${!local}"`)}</div>`
      : '';
    const controls = [
      ['out', '−', '缩小'],
      ['in', '+', '放大'],
      ['rotate', '↻', '旋转'],
      ['reset', '⌂', '复位'],
    ]
      .map(([id, sym, name]) =>
        button('camera', id, sym, '', `title="${name}" aria-label="${name}"`),
      )
      .join('');
    const legend =
      scope && !grouped
        ? '<span><i class="key" style="background:#318e74"></i>当前范围</span>'
        : '<span>按源码目录分区</span>';
    $('#work').innerHTML =
      `<div class="panel city-panel"><div class="toolbar">${modes}${scopes}</div><div class="city-explorer"><div class="city-browser"><label for="city-filter">${grouped ? '包与目录' : '文件'} <small id="city-list-count"></small></label><input id="city-filter" type="search" autocomplete="off" value="${escape(cityFilter)}" placeholder="${grouped ? '搜索包名或目录' : '搜索文件名或路径'}"><div id="city-entries" class="file-list"></div></div><div class="city-wrap"><canvas aria-label="代码规模图，亦可用旁边的搜索列表选择"></canvas><div class="city-caption">${grouped ? '每栋代表一个包或目录' : '每栋代表一个文件'} · ${grouped ? '楼高为包或目录的总行数' : '楼高为文件行数'}（${metric}）</div><div class="city-tooltip" hidden></div><div class="city-tools">${controls}</div></div></div><div class="panel-foot">${legend}<span>单击锁定 · 拖动平移 · ↻ 旋转</span></div></div>`;
    if (grouped && pickedGroup) {
      const strip = document.createElement('div');
      strip.className = 'city-mobile-choice';
      strip.innerHTML = `<strong>${escape(pickedGroup.label)}</strong>${cityDeps(pickedGroup.pkg)}${button('city-drill', pickedGroup.id, '展开文件 →', 'outline')}`;
      $('.city-explorer').before(strip);
    }
    renderCityList();
    $('#inspector').innerHTML =
      grouped && pickedGroup
        ? groupInspector(pickedGroup)
        : !grouped && selectedFile()
          ? fileInspector(selectedFile())
          : overviewInspector(
              rows,
              grouped,
              scopeName,
              (!grouped && (pickedGroup?.pkg || state.pkg)) || '',
            );
    mount = FileCity.mount(
      $('.city-wrap canvas'),
      rows.slice().sort((a, b) => a.path.localeCompare(b.path)),
      {
        grouped,
        metric,
        local:
          !grouped && local && (state.area || state.pkg || rows.length < 80),
        mark: grouped ? null : scope?.match,
        file: picked,
        camera,
        pick: (id) => dispatch(grouped ? 'city-area' : 'file', id),
      },
    );
  }
  const finder = $('#finder'),
    source = $('#source');
  let sourceRequest = 0;
  function paintSource(title, type, info, blocks, footer = '', highlight = 0) {
    $('#source-title').textContent = title;
    $('#source-kind').textContent = type;
    const snippets = blocks
      .map(
        ([start, lines]) =>
          `<pre class="src-block">${lines.map((line, i) => `<span class="src-line${start + i === highlight ? ' sm-highlight' : ''}"><i>${start + i}</i>${escape(line)}</span>`).join('')}</pre>`,
      )
      .join('');
    $('#source-body').innerHTML =
      `<div class="source-info">${info}</div>${snippets}${footer}`;
    if (!source.open) source.showModal();
    source.scrollTop = 0;
  }
  function openProof(id) {
    const e = evidence[id];
    if (!e) return;
    const kind = id.endsWith('-test')
      ? '测试定义 · 固定提交'
      : '源码证据 · 固定提交';
    paintSource(
      e.title,
      kind,
      `${escape(e.path)}<br>Git ${escape(commit.slice(0, 8))} · L${ranges(e.blocks)} · blob ${escape(e.blob.slice(0, 8))}`,
      e.blocks, '', id.startsWith('scan-') || id.startsWith('smell-src-') ? e.blocks[0][0] : 0,
    );
  }
  function openSymbol(index, file = selectedFile()) {
    const symbol = file?.symbols[index];
    if (!symbol) return;
    const [name, line, text] = symbol;
    const blocks = [[line, text.split('\n')]];
    paintSource(
      name,
      (file.path.endsWith('.py') ? 'Python' : 'TypeScript / JavaScript') +
        ' AST · 符号定位',
      `${escape(file.path)}<br>Git ${commit.slice(0, 8)} · L${ranges(blocks)}`,
      blocks,
    );
  }
  function sourceEndpoint(file, line = 1) {
    const workspace = snapshot.workspace;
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
    url.searchParams.set('path', file.path);
    url.searchParams.set('line', String(Math.max(1, line)));
    return url.href;
  }
  function openFileCode(file, line = 1) {
    if (!file) return;
    const endpoint = sourceEndpoint(file, line);
    const request = ++sourceRequest;
    const language = file.path.endsWith('.py')
      ? 'Python'
      : /\.(ts|tsx|js|jsx)$/.test(file.path)
        ? 'TypeScript / JavaScript'
        : '源码';
    if (!endpoint) {
      const blocks = file.symbols
        .filter((symbol) => symbol[2])
        .map((symbol) => [symbol[1], symbol[2].split(/\r?\n/)]);
      paintSource(
        file.path.split('/').at(-1),
        `${language} · 索引摘要`,
        `${escape(file.path)}<br>Git ${escape(commit.slice(0, 8))}`,
        blocks,
        '<p class="source-hint">当前页面提供索引摘要。托管项目页可以读取固定提交的完整文件。</p>',
        line,
      );
      return;
    }
    paintSource(
      file.path.split('/').at(-1),
      `${language} · 固定提交源码`,
      `${escape(file.path)}<br>Git ${escape(commit)} · 正在读取…`,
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
          file.path.split('/').at(-1),
          `${language} · 固定提交源码`,
          `${escape(payload.path)}<br>Git ${escape(payload.commit)} · ${escape(range)}`,
          [[payload.start, payload.lines]],
          footer,
          payload.line,
        );
      })
      .catch((error) => {
        if (request !== sourceRequest) return;
        paintSource(
          file.path.split('/').at(-1),
          `${language} · 读取失败`,
          `${escape(file.path)}<br>Git ${escape(commit)}`,
          [],
          `<p class="source-error">无法读取该提交的源码。${escape(error.message || '')}</p>`,
        );
      });
  }
  // Search across the semantic names and their aliases, the physical package names and the metric paths.
  const records = [
    ...Object.entries(nodes).map(([id, n]) => ({
      act: 'find-node',
      value: id,
      type: n.kind,
      name: n.name,
      detail: n.pkg || n.tag,
      extra: n.aliases || '',
      rank: 0,
    })),
    ...(scenario
      ? [
          {
            act: 'scenario',
            value: '',
            type: '场景',
            name: scenario.question,
            detail: [scenario.title, ...scenario.steps.map((step) => step.label)]
              .filter(Boolean)
              .join(' · '),
            extra: '',
            rank: 1,
          },
        ]
      : []),
    ...packages.map((pkg) => ({
      act: 'package',
      value: pkg,
      type: '包',
      name: pkg,
      detail: snapshot.locations[pkg] || '仓库根目录',
      extra: '',
      rank: 2,
    })),
    ...files.map((f) => ({
      act: 'find-file',
      value: f.id,
      type: '文件',
      name: f.path.split('/').at(-1),
      detail: f.path,
      extra: '',
      rank: 3,
    })),
    ...files.flatMap((f) =>
      f.symbols.map(([name, line], i) => ({
        act: 'find-symbol',
        value: f.id + ':' + i,
        type: '符号',
        name,
        detail: f.path + ' · L' + line,
        extra: '',
        rank: 4,
      })),
    ),
  ];
  for (const r of records)
    r.search = `${r.name} ${r.detail} ${r.extra}`.toLowerCase();
  function matches(query) {
    const q = query.trim().toLowerCase();
    if (!q && !scenario) return records.slice(0, 6);
    if (!q) {
      // Offer the way in: the system, the scenario and where the scenario starts in the code.
      const entry = nodes[sceneEntry];
      const lead = (entry?.refs || []).map((ref) => evidence[ref]?.path).find(Boolean);
      return [
        records.find((r) => r.value === 'system'),
        records.find((r) => r.act === 'find-node' && r.value === sceneEntry),
        records.find((r) => r.act === 'scenario'),
        records.find((r) => r.act === 'package' && r.value === entry?.pkg),
        records.find((r) => r.act === 'find-file' && r.detail === lead),
      ].filter(Boolean);
    }
    const parts = q.split(/\s+/);
    return records
      .filter((r) => parts.every((p) => r.search.includes(p)))
      .sort((a, b) => {
        const score = (r) =>
          r.name.toLowerCase() === q
            ? -10
            : r.extra.toLowerCase().includes(q) && r.rank === 0
              ? -6
              : r.rank;
        return score(a) - score(b);
      })
      .slice(0, 40);
  }
  function findResults() {
    const rows = matches($('#query').value);
    $('#results').innerHTML = rows.length
      ? rows
          .map((r) =>
            button(
              r.act,
              r.value,
              `<span class="rtype">${escape(r.type)}</span><span><b>${escape(r.name)}</b><small>${escape(r.detail)}</small></span>`,
              '',
            ),
          )
          .join('')
      : '<p class="empty">没有匹配结果。可以试试包名的一部分或文件名。</p>';
  }
  function openFinder() {
    if (source.open || finder.open) return;
    $('#query').value = '';
    findResults();
    finder.showModal();
    $('#query').focus();
  }
  const smellView = createSmellView(snapshot, {
    $, escape, number, button, header, panel, section, paintSource,
    current: () => state, refresh: render, replaceRoute: () => saveRoute(true), canEnterRoom: (room) => floorIndex.tree.has(room),
  });
  const assistant = ArchitectureAgent.setup(() => {
    if (state.view === 'smells') {
      return { ...snapshot.workspace, reviewRemaining: smellView.remaining, selection: smellView.context(state) };
    }
    const group = state.view === 'city' ? cityGroups.get(state.area) : null;
    const file = selectedFile();
    const pkg = file?.pkg || group?.pkg || state.pkg || focused()?.pkg || '';
    const room =
      state.view === 'deps'
        ? state.room
        : (file?.path.split('/').slice(0, -1).join('/') ??
          floorIndex.packagePaths.get(pkg) ??
          suggestedRoom());
    const label = [
      labels[state.view],
      file?.path ||
        group?.label ||
        (state.view === 'deps'
          ? room || '仓库根目录'
          : focused()?.name || repoName),
      pkg,
    ]
      .filter(Boolean)
      .join(' · ');
    return {
      ...snapshot.workspace,
      reviewRemaining: smellView.remaining,
      selection: {
        view: state.view,
        node: state.node,
        edge: state.edge,
        pkg,
        room,
        file: file?.path || '',
        group: state.group,
        env: state.env,
        stage: state.stage,
        label,
      },
    };
  }, undefined, smellView.setJob);
  function render() {
    mount?.destroy();
    mount = null;
    $('#main').dataset.view = state.view;
    crumb();
    for (const b of document.querySelectorAll('[data-view]')) {
      const on =
        b.dataset.view === (state.view === 'deps' ? 'map' : state.view);
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
    if (state.view === 'map') drawMap();
    if (state.view === 'deps') mount = floorReader.draw(state);
    if (state.view === 'city') drawCity();
    if (state.view === 'smells') smellView.draw(state);
    assistant.sync();
    document.title = `${$('#title').textContent} · ${repoName} 架构阅读器`;
  }
  function dispatch(action, value = '') {
    if (action === 'snapshot') {
      const p = snapshot.packageAnalysis;
      const runs = Object.entries(snapshot.generation)
        .map(([scope, run]) => {
          const name =
            scope === 'system'
              ? '系统架构'
              : scope.replace(/^room:/, '') || '仓库根目录';
          return `<p><strong>${escape(name)}</strong><br>${escape(run.provider)}${run.model && run.provider !== run.model ? ' · ' + escape(run.model) : ''}${Number.isInteger(run.rounds) ? ' · ' + run.rounds + ' 轮' : ''}${run.review ? `<br>${escape(run.review)}` : ''}</p>`;
        })
        .join('');
      const issues = Object.entries(snapshot.issues);
      // Source files left out because a directory carries an excluded name. They are easy to
      // miss in a repository that keeps real code in a directory called build or test.
      const skipped = Object.entries(snapshot.skippedDirs || {});
      paintSource(
        '当前分析快照',
        `架构阅读器 ${snapshot.readerVersion}`,
        `<p>${escape(repoName)} · Git <code>${escape(commit)}</code></p><p>Python ${number(snapshot.indexed)} 个文件，TypeScript / JavaScript ${number(snapshot.frontendIndexed)} 个文件。${snapshot.sourceOnly ? `另有 ${number(snapshot.sourceOnly)} 个其他语言文件仅提供源码、规模与扫描证据。` : ''}解析到 ${number(snapshot.statements.length)} 处直接导入。</p><p>${Object.keys(p.floors).length} 个目录有职责解读，${Object.keys(evidence).length} 条证据已定位到 Git blob。</p><p>城市指标 ${metric} · ${metric === 'RLOC' ? '此提交的 CodeCharta 导出' : '非空源码行，包含注释'}</p>${runs ? `<h3>模型分析记录</h3>${runs}` : ''}${skipped.length ? `<details open><summary>按目录名跳过的源码文件 · ${number(skipped.reduce((sum, [, count]) => sum + count, 0))}</summary><p>${skipped.map(([name, count]) => `<code>${escape(name)}</code> · ${number(count)}`).join('　')}</p><p>这些目录名在任意深度都被排除，因为它们通常放依赖、构建产物或测试。确属源码的目录可以在运行阅读器前设置 <code>ARCHREADER_KEEP_DIRS=目录1,目录2</code> 保留。</p></details>` : ''}${issues.length ? `<details><summary>跳过的文件 · ${issues.length}</summary>${issues.map(([path, reason]) => `<p>${escape(path)} · ${escape(reason)}</p>`).join('')}</details>` : ''}`,
        [],
      );
      return;
    }
    if (action === 'smell-source' || action === 'smell-candidate-source')
      return smellView.openExcerpt(value, action === 'smell-candidate-source');
    if (action === 'show-code') {
      const [fileId, symbolIndex] = String(value).split(':').map(Number);
      const file = files[fileId];
      const symbol = Number.isInteger(symbolIndex) ? file?.symbols[symbolIndex] : null;
      return openFileCode(file, symbol?.[1] || 1);
    }
    if (action === 'proof') {
      openProof(value);
      return;
    }
    if (action === 'floor-site') return floorReader.openImport(Number(value));
    if (action === 'floor-symbol') return floorReader.symbol(Number(value));
    if (action === 'floor-function') {
      const [fileId, symbolIndex] = value.split(':').map(Number);
      const file = files[fileId];
      if (file) openSymbol(symbolIndex, file);
      return;
    }
    if (action === 'floor-more-rows') return floorReader.moreRows();
    if (action === 'floor-more-sites') return floorReader.moreSites();
    if (action === 'floor-object-search') return floorReader.objectSearch(value);
    if (action === 'floor-object-zoom') return floorReader.objectZoom(value);
    if (action === 'floor-object-focus') return floorReader.objectFocus();
    if (action === 'floor-object-expand') return floorReader.objectExpand();
    if (action === 'floor-object-group') return floorReader.objectGroup(value);
    if (action === 'floor-object-reset') return floorReader.resetObjectLayout();
    if (action === 'floor-object-fullscreen') return floorReader.objectFullscreen();
    if (action === 'floor-zoom') return mount?.command(value);
    if (action === 'symbol') {
      openSymbol(Number(value));
      return;
    }
    if (action === 'camera') {
      mount?.command(value);
      return;
    }
    if (action === 'find-symbol') {
      const [file, index] = value.split(':').map(Number);
      dispatch('find-file', file);
      openSymbol(index);
      return;
    }
    const before = { ...state },
      fileListScroll = $('.file-list')?.scrollTop ?? 0;
    switch (action) {
      case 'environment':
        if (!Object.hasOwn(environments, value)) return;
        state.env = value;
        focusNode(Object.hasOwn(level().nodes, state.node) ? state.node : container);
        break;
      case 'stage':
        if (!environments[state.env].steps.some((s) => s.id === value)) return;
        state.stage = value;
        state.edge = '';
        break;
      case 'smell': case 'smell-hit': case 'smell-mode': case 'smell-path':
      case 'smell-locate': case 'smell-rank-at': case 'smell-layout': case 'smell-kind': case 'smell-page':
      case 'smell-clear': case 'smell-retry': case 'smell-catalog-retry':
      case 'smell-candidate': case 'smell-open-hit': case 'smell-verdict':
        if (!smellView.apply(action, value, state)) return;
        break;
      case 'view':
        if (!Object.hasOwn(labels, value)) return;
        if (value === 'deps') changeLevel(4);
        else state.view = value;
        break;
      case 'level':
        changeLevel(Number(value));
        break;
      case 'find-node':
        if (!Object.hasOwn(nodes, value)) return;
        if (remoteOnly(value) && remoteEnv && state.env === 'local')
          state.env = remoteEnv;
        focusNode(value);
        state.view = 'map';
        break;
      case 'node':
        if (!Object.hasOwn(nodes, value)) return;
        if (remoteOnly(value) && remoteEnv && state.env === 'local')
          state.env = remoteEnv;
        if (drillNode(value)) break;
        focusNode(value);
        state.view = 'map';
        break;
      case 'edge':
        if (!Object.hasOwn(edges, value)) return;
        focusNode(edges[value].from);
        state.edge = value;
        break;
      case 'style':
        state.style = value;
        break;
      case 'scenario':
        if (!scenario) return;
        openScene();
        break;
      case 'step':
        if (!scenario || !Number.isInteger(Number(value)) || value < 0 || value > sceneLast)
          return;
        state.step = Number(value);
        state.view = 'map';
        break;
      case 'branch':
        if (!scenario || !Object.hasOwn(scenario.branches, value)) return;
        state.step = sceneLast;
        state.branch = value;
        state.view = 'map';
        break;
      case 'end-scene':
        state.step = -1;
        break;
      case 'package':
        if (value && !packages.includes(value)) return;
        enterRoom(value ? floorIndex.packagePaths.get(value) : '');
        break;
      case 'floor-follow':
      case 'floor-room':
        if (!floorIndex.tree.has(value)) return;
        if (source.open) source.close();
        enterRoom(value);
        break;
      case 'floor-family': {
        const member = semantics.member(value);
        if (member?.spec.mode !== 'clusters') return;
        enterRoom(member.room);
        state.lens = 'agent';
        state.group = member.group.id;
        break;
      }
      case 'floor-group':
        if (value && !semantics.groupAt(state.room, value)) return;
        Object.assign(state, {
          group: value,
          lens: Object.keys(snapshot.packageAnalysis.floors).length
            ? 'agent'
            : 'physical',
          pipe: '',
          floorView: 'files',
          floorObject: '',
          relation: -1,
          wiring: 'all',
          allPipes: false,
        });
        break;
      case 'floor-lens':
        if (!['agent', 'physical'].includes(value) || state.lens === value)
          return;
        Object.assign(state, {
          lens: value,
          group: '',
          pipe: '',
          floorView: 'files',
          floorObject: '',
          relation: -1,
          wiring: 'all',
          allPipes: false,
        });
        break;
      case 'floor-view': {
        if (!['files', 'objects'].includes(value) || !packageFloor()) return;
        state.floorView = value;
        if (value === 'files') state.floorObject = '';
        break;
      }
      case 'floor-object': {
        const floor = packageFloor();
        if (!floor) return;
        const graph = ObjectPlan.build(
          files,
          snapshot.objectIndex,
          floor.node.path,
        );
        if (!graph.byId.has(value)) return;
        state.floorView = 'objects';
        state.floorObject = value;
        break;
      }
      case 'floor-clear-object':
        state.floorObject = '';
        break;
      case 'floor-pair': // Follow a concrete pair underneath a group-level wire.
        if (!floorIndex.floor(state.room).byKey.has(value)) return;
        Object.assign(state, {
          lens: 'physical',
          group: '',
          pipe: value,
          floorView: 'files',
          floorObject: '',
          relation: -1,
          wiring: 'all',
          allPipes: false,
        });
        break;
      case 'floor-pipe':
        if (
          !semantics.floor(state.room, state.lens, state.group).byKey.has(value)
        )
          return;
        state.pipe = value;
        state.relation = -1;
        floorReader.firstSites();
        break;
      case 'floor-clear':
        state.pipe = '';
        state.relation = -1;
        break;
      case 'floor-filter':
        if (!['all', 'inside', 'in', 'out'].includes(value)) return;
        state.wiring = value;
        state.pipe = '';
        state.relation = -1;
        break;
      case 'floor-all':
        state.allPipes = !state.allPipes;
        break;
      case 'city-mode':
        state.cityMode = value;
        if (value === 'packages' && selectedFile())
          state.area = groupFor(selectedFile());
        if (value === 'packages') state.file = -1;
        resetCamera();
        cityFilter = '';
        break;
      case 'city-area':
        if (!cityGroups.has(value)) return;
        state.area = value;
        state.file = -1;
        state.cityMode = 'packages';
        break;
      case 'city-drill':
        if (!cityGroups.has(value)) return;
        state.area = value;
        state.file = -1;
        state.scope = 'focus';
        state.cityMode = 'files';
        resetCamera();
        cityFilter = '';
        break;
      case 'city-root':
        focusNode('system');
        state.view = 'city';
        state.scope = 'all';
        break;
      case 'scope':
        if (value === 'focus' && cityLevel() === 'packages' && state.area) {
          const prefix = focused()?.prefix || '';
          if (prefix && !cityGroups.get(state.area)?.path.startsWith(prefix))
            state.area = '';
        }
        state.scope = value;
        break;
      case 'find-file':
        fileFocus(Number(value));
        state.area = groupFor(files[Number(value)]);
        state.cityMode = 'files';
        cityFilter = '';
        break;
      case 'file': {
        const f = files[Number(value)];
        if (f && state.area && groupFor(f) === state.area) {
          state.file = f.id;
          state.cityMode = 'files';
          break;
        }
        const all = !cityFocus() || state.scope === 'all';
        fileFocus(Number(value), true);
        state.area = groupFor(f);
        state.cityMode = 'files';
        if (all) state.scope = 'all';
        break;
      }
      case 'clear-file':
        state.file = -1;
        break;
      case 'more-files':
        cityLimit += 50;
        renderCityList();
        return;
      default:
        return;
    }
    if (finder.open) finder.close();
    if (before.view !== state.view || before.scope !== state.scope)
      cityFilter = '';
    const newFloor =
      before.room !== state.room ||
      before.group !== state.group ||
      before.lens !== state.lens ||
      before.floorView !== state.floorView;
    if (newFloor || before.view !== state.view) floorReader.reset();
    if (
      before.view !== state.view ||
      before.scope !== state.scope ||
      before.pkg !== state.pkg
    ) {
      // Keep the world camera fixed when picking a building on the whole-repository map.
      if (action !== 'file' || state.scope !== 'all') resetCamera();
    }
    const active = document.activeElement;
    const focusAction = active?.dataset.act,
      focusValue = active?.dataset.value;
    saveRoute();
    render();
    if ((action === 'city-area' || action === 'file') && $('.file-list'))
      $('.file-list').scrollTop = fileListScroll;
    if (
      ['floor-room', 'floor-follow', 'floor-group', 'floor-family', 'floor-object'].includes(
        action,
      )
    )
      $('.fp-board')?.focus({ preventScroll: true });
    if (action === 'floor-pipe' && !focusAction) {
      const pipe = document.querySelector(
        `.fp-wire[data-pipe="${CSS.escape(value)}"]`,
      );
      pipe?.focus({ preventScroll: true });
    }
    if (focusAction && action !== 'floor-room' && action !== 'floor-follow') {
      const selector = `button[data-act="${CSS.escape(focusAction)}"][data-value="${CSS.escape(focusValue || '')}"]`;
      const next = [...document.querySelectorAll(selector)].find(
        (el) => el.getClientRects().length,
      );
      if (next && !document.activeElement?.closest('dialog[open]'))
        next.focus({ preventScroll: true });
    }
    if (
      before.view !== state.view ||
      before.level !== state.level ||
      newFloor ||
      action === 'scenario' || action === 'smell-locate'
    )
      window.scrollTo(0, 0);
    else if (
      window.matchMedia('(max-width:750px)').matches &&
      ['node', 'edge', 'floor-pipe', 'floor-object', 'branch', 'smell', 'smell-hit', 'smell-candidate', 'smell-open-hit'].includes(action)
    )
      $('#inspector').scrollIntoView({ block: 'start' });
  }
  document.addEventListener('input', (event) => {
    if (event.target.id === 'fp-search') floorReader.search(event.target.value);
    if (event.target.id === 'fp-object-search') floorReader.objectSearch(event.target.value);
    if (event.target.id === 'city-filter') {
      cityFilter = event.target.value;
      cityLimit = 35;
      renderCityList();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.target.id !== 'city-filter') return;
    if (event.key === 'Enter') {
      $('#city-entries .city-list-item')?.click();
      event.preventDefault();
    }
    if (event.key === 'ArrowDown') {
      $('#city-entries .city-list-item')?.focus();
      event.preventDefault();
    }
  });
  document.addEventListener('click', (event) => {
    const b = event.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.close) {
      document.getElementById(b.dataset.close).close();
      return;
    }
    if (b.id === 'find-open') {
      openFinder();
      return;
    }
    if (b.dataset.view) {
      dispatch('view', b.dataset.view);
      return;
    }
    if (b.dataset.act) dispatch(b.dataset.act, b.dataset.value);
  });
  for (const modal of [finder, source])
    modal.addEventListener('click', (event) => {
      if (event.target !== modal) return;
      const r = modal.getBoundingClientRect();
      if (
        event.clientX < r.left ||
        event.clientX > r.right ||
        event.clientY < r.top ||
        event.clientY > r.bottom
      )
        modal.close();
    });
  document.addEventListener('change', (event) => {
    if (event.target.id === 'floor-child' && event.target.value)
      dispatch('floor-room', event.target.value);
    if (event.target.id === 'pkg-picker')
      dispatch('package', event.target.value);
  });
  $('#query').addEventListener('input', findResults);
  $('#query').addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      $('#results button')?.focus();
      event.preventDefault();
    }
    if (event.key === 'Enter') {
      $('#results button')?.click();
      event.preventDefault();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (
      (event.key === '/' ||
        ((event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === 'k')) &&
      !document.querySelector('dialog[open]') &&
      !finder.open &&
      !source.open &&
      !event.target.matches('input,select,textarea')
    ) {
      event.preventDefault();
      openFinder();
    }
  });
  window.matchMedia('(max-width: 540px)').addEventListener('change', () => {
    if (state.view === 'map') render();
  });
  window.addEventListener('hashchange', () => {
    if (source.open) source.close();
    if (finder.open) finder.close();
    resetCamera();
    floorReader.reset();
    loadRoute();
    render();
  });
  loadRoute();
  render();
  loadObjectIndex();
  const linkedProof = new URLSearchParams(location.search).get('proof');
  if (linkedProof && Object.hasOwn(evidence, linkedProof))
    openProof(linkedProof);
})();
