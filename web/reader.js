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
  const labels = { intent: '设计意图', map: '系统架构', deps: '架构依赖', city: '代码城市', smells: '代码异味' };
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
  // An interpretation that carries a design intent opens on it: it is the reading order everything else hangs on.
  const defaults = () => ({
    view: snapshot.intent ? 'intent' : snapshot.model ? 'map' : 'deps',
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
          ? selectedFile()?.pkg || cityView.groups.get(state.area)?.pkg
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
    // The intent view exists only where the interpretation carries a design intent.
    if (state.view === 'intent' && !intentView.hasData()) state.view = defaults().view;
    if (state.view === 'intent') intentView.load(params);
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
    // The scenario's step count belongs to the map view; the intent view keeps a step of its own in the same name.
    if (
      state.view !== 'intent' &&
      state.level === 2 &&
      environments[state.env]?.steps.some((s) => s.id === params.get('stage'))
    )
      state.stage = params.get('stage');
    if (['packages', 'files'].includes(params.get('mode')))
      state.cityMode = params.get('mode');
    if (cityView.groups.has(params.get('area'))) state.area = params.get('area');
    const step = Number(params.get('step'));
    if (
      state.view !== 'intent' &&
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
    // Last, so that the page and step of the intent view win over parameters of the same name.
    if (state.view === 'intent') intentView.save(p);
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
  // A link may name one line of one file: `#view=city&file=<path>&line=<n>`. The address is read here, each
  // time it arrives; the next move in the page writes the address without the line, as no view keeps one selected.
  function openLinkedLine() {
    const params = new URLSearchParams(location.hash.slice(1));
    const line = Number(params.get('line'));
    if (params.get('view') !== 'city' || !Number.isInteger(line) || line < 1) return;
    const file = files.find((f) => f.path === params.get('file'));
    if (file) sourceView.openPathLine(file.path, line);
  }
  function resetCamera() {
    Object.assign(camera, { angle: 0.55, zoom: 1, panX: 0, panY: 0 });
    cityView.reset();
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
  function reviewNote() {
    return '<div class="meta-line">证据已定位 · 业务解读待领域复核</div>';
  }
  function packagePicker() {
    return `<label class="pkg-picker">跳到包 <select id="pkg-picker" class="pkg-select"><option value="__jump" disabled ${state.room && !floorIndex.packageAt.has(state.room) ? 'selected' : ''}>选择代码包…</option><option value="" ${state.room ? '' : 'selected'}>整仓源码</option>${packages.map((p) => `<option value="${escape(p)}" ${floorIndex.packagePaths.get(p) === state.room ? 'selected' : ''}>${escape(p)}</option>`).join('')}</select></label>`;
  }
  const finder = $('#finder'),
    source = $('#source');
  // The views and dialogs below read and call the reader through one context. `state` and
  // `mount` are accessors because the core replaces them.
  const ctx = {
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    get mount() {
      return mount;
    },
    set mount(value) {
      mount = value;
    },
    $,
    actions,
    adjacency,
    button,
    camera,
    code,
    commit,
    crossLinks,
    dispatch,
    edges,
    environments,
    escape,
    evidence,
    files,
    finder,
    focused,
    hasDeploy,
    header,
    isRemote,
    level,
    levelOf,
    metric,
    metrics,
    model,
    nodes,
    number,
    openAnchor: (path, line, sym) => sourceView.openAnchor(path, line, sym),
    ownerOf,
    packages,
    panel,
    proofSection,
    ranges,
    refs,
    remote,
    repoName,
    reviewNote,
    scenario,
    sceneEdge,
    sceneEdgeStep,
    sceneEntry,
    sceneLast,
    sceneNodes,
    scenePkg,
    section,
    selectedFile,
    snapshot,
    source,
    syncAssistant: () => assistant.sync(),
    syncRoute: saveRoute,
    tag,
    total,
    viewButton,
  };
  const sourceView = createSourceView(ctx);
  const finderView = createFinderView(ctx);
  const cityView = createCityView(ctx);
  const curatedView = createCuratedView(ctx);
  const intentView = createIntentView(ctx);
  // The diagram calls the curated walkthrough; its context extends the shared one.
  const mapView = createMapView(Object.assign(Object.create(ctx), curatedView));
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
    tiers: mapView.tiers,
    header,
    dispatch,
    paintSource: sourceView.paintSource,
    openSymbol: sourceView.openSymbol,
    packagePicker,
    refs,
    refresh: render,
  });
  const smellView = createSmellView(snapshot, {
    $, escape, number, button, header, panel, section, paintSource: sourceView.paintSource,
    current: () => state, refresh: render, replaceRoute: () => saveRoute(true), canEnterRoom: (room) => floorIndex.tree.has(room),
  });
  const assistant = ArchitectureAgent.setup(() => {
    if (state.view === 'intent') {
      // The intent view keeps its own state; it says what page and what selection the question is about.
      return {
        ...snapshot.workspace,
        reviewRemaining: smellView.remaining,
        selection: intentView.context(),
      };
    }
    if (state.view === 'smells') {
      return { ...snapshot.workspace, reviewRemaining: smellView.remaining, selection: smellView.context(state) };
    }
    const group = state.view === 'city' ? cityView.groups.get(state.area) : null;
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
    if (state.view === 'map') mapView.draw();
    if (state.view === 'deps') mount = floorReader.draw(state);
    if (state.view === 'city') cityView.draw();
    if (state.view === 'smells') smellView.draw(state);
    if (state.view === 'intent') mount = intentView.draw();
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
      sourceView.paintSource(
        '当前分析快照',
        `架构阅读器 ${snapshot.readerVersion}`,
        `<p>${escape(repoName)} · Git <code>${escape(commit)}</code></p><p>Python ${number(snapshot.indexed)} 个文件，TypeScript / JavaScript ${number(snapshot.frontendIndexed)} 个文件${snapshot.goIndexed ? `，Go ${number(snapshot.goIndexed)} 个文件` : ''}。${snapshot.sourceOnly ? `另有 ${number(snapshot.sourceOnly)} 个其他语言文件仅提供源码、规模与扫描证据。` : ''}解析到 ${number(snapshot.statements.length)} 处直接导入。</p><p>${Object.keys(p.floors).length} 个目录有职责解读，${Object.keys(evidence).length} 条证据已定位到 Git blob。</p><p>城市指标 ${metric} · ${metric === 'RLOC' ? '此提交的 CodeCharta 导出' : '非空源码行，包含注释'}</p>${runs ? `<h3>模型分析记录</h3>${runs}` : ''}${skipped.length ? `<details open><summary>按目录名跳过的源码文件 · ${number(skipped.reduce((sum, [, count]) => sum + count, 0))}</summary><p>${skipped.map(([name, count]) => `<code>${escape(name)}</code> · ${number(count)}`).join('　')}</p><p>这些目录名在任意深度都被排除，因为它们通常放依赖、构建产物或测试。确属源码的目录可以在运行阅读器前设置 <code>ARCHREADER_KEEP_DIRS=目录1,目录2</code> 保留。</p></details>` : ''}${issues.length ? `<details><summary>跳过的文件 · ${issues.length}</summary>${issues.map(([path, reason]) => `<p>${escape(path)} · ${escape(reason)}</p>`).join('')}</details>` : ''}`,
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
      return sourceView.openFileCode(file, symbol?.[1] || 1);
    }
    // The whole file a cited line is in, at the pinned commit. It is named by its path, as a document or a
    // migration is not in the index: `<path>:<line>`.
    if (action === 'open-path-line') {
      const text = String(value);
      const cut = text.lastIndexOf(':');
      const line = Number(text.slice(cut + 1));
      sourceView.openPathLine(text.slice(0, cut), Number.isInteger(line) && line >= 1 ? line : 1);
      return;
    }
    if (action === 'proof') {
      sourceView.openProof(value);
      return;
    }
    if (action === 'floor-site') return floorReader.openImport(Number(value));
    if (action === 'floor-symbol') return floorReader.symbol(Number(value));
    if (action === 'floor-function') {
      const [fileId, symbolIndex] = value.split(':').map(Number);
      const file = files[fileId];
      if (file) sourceView.openSymbol(symbolIndex, file);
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
      sourceView.openSymbol(Number(value));
      return;
    }
    if (action === 'camera') {
      mount?.command(value);
      return;
    }
    if (action === 'find-symbol') {
      const [file, index] = value.split(':').map(Number);
      dispatch('find-file', file);
      sourceView.openSymbol(index);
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
        if (value === 'intent' && !intentView.hasData()) return;
        if (value === 'deps') changeLevel(4);
        else state.view = value;
        break;
      // A search result of the intent view: `<concept|mechanism|topic|decision|table>:<id>`.
      case 'find-intent': {
        const cut = value.indexOf(':');
        if (cut < 0 || !intentView.jump(value.slice(0, cut), value.slice(cut + 1))) return;
        state.view = 'intent';
        break;
      }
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
          state.area = cityView.groupFor(selectedFile());
        if (value === 'packages') state.file = -1;
        resetCamera();
        cityView.clear();
        break;
      case 'city-area':
        if (!cityView.groups.has(value)) return;
        state.area = value;
        state.file = -1;
        state.cityMode = 'packages';
        break;
      case 'city-drill':
        if (!cityView.groups.has(value)) return;
        state.area = value;
        state.file = -1;
        state.scope = 'focus';
        state.cityMode = 'files';
        resetCamera();
        cityView.clear();
        break;
      case 'city-root':
        focusNode('system');
        state.view = 'city';
        state.scope = 'all';
        break;
      case 'scope':
        if (value === 'focus' && cityView.cityLevel() === 'packages' && state.area) {
          const prefix = focused()?.prefix || '';
          if (prefix && !cityView.groups.get(state.area)?.path.startsWith(prefix))
            state.area = '';
        }
        state.scope = value;
        break;
      case 'find-file':
        fileFocus(Number(value));
        state.area = cityView.groupFor(files[Number(value)]);
        state.cityMode = 'files';
        cityView.clear();
        break;
      case 'file': {
        const f = files[Number(value)];
        if (f && state.area && cityView.groupFor(f) === state.area) {
          state.file = f.id;
          state.cityMode = 'files';
          break;
        }
        const all = !cityView.cityFocus() || state.scope === 'all';
        fileFocus(Number(value), true);
        state.area = cityView.groupFor(f);
        state.cityMode = 'files';
        if (all) state.scope = 'all';
        break;
      }
      case 'clear-file':
        state.file = -1;
        break;
      case 'more-files':
        cityView.more();
        return;
      default:
        return;
    }
    if (finder.open) finder.close();
    if (before.view !== state.view || before.scope !== state.scope)
      cityView.clear();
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
    if (event.target.id === 'city-filter') cityView.filter(event.target.value);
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
      finderView.open();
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
  $('#query').addEventListener('input', finderView.update);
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
      finderView.open();
    }
  });
  window.matchMedia('(max-width: 540px)').addEventListener('change', () => {
    if (state.view === 'map') render();
  });
  // The intent view is offered only where the interpretation carries one.
  for (const b of document.querySelectorAll('[data-view="intent"]')) b.hidden = !intentView.hasData();
  window.addEventListener('hashchange', () => {
    if (source.open) source.close();
    if (finder.open) finder.close();
    resetCamera();
    floorReader.reset();
    loadRoute();
    render();
    openLinkedLine();
  });
  loadRoute();
  render();
  openLinkedLine();
  loadObjectIndex();
  const linkedProof = new URLSearchParams(location.search).get('proof');
  if (linkedProof && Object.hasOwn(evidence, linkedProof))
    sourceView.openProof(linkedProof);
})();
