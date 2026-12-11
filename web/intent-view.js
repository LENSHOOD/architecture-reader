'use strict';
// The design-intent view: eight pages read in order, drawn from `snapshot.intent`.
// A move inside the view keeps the drawing and only updates the address; arriving from
// another view, or from the back button, draws again.
function createIntentView(ctx) {
  const D = ctx.snapshot.intent;
  const hasData = () => Boolean(D);
  if (!D)
    return {
      draw: () => null,
      load() {},
      save() {},
      jump: () => false,
      hasData,
      context: () => ({}),
    };
  const $ = ctx.$;
  const esc = ctx.escape;
  const { s, st, textW, wrap, fit, pt, roundPath, addMarkers } = IntentMap;

  /* ---------- the model and what is looked up in it ---------- */
  const STAGES = ['它是什么', '全景图', '包与实体', '机制', '规则', '决定', '代码', '校准'];
  const MARKS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];
  const KICK = [
    '系统上下文 · 约 3 分钟',
    '构件视图 · 约 3 分钟',
    '构件视图 · 往里看一层 · 按需',
    '运行时视图',
    '横切概念',
    '设计决策 · 按需',
    '回到代码 · 按需',
    '校准 · 随时',
  ];
  const GROUPS = [
    { cap: '上下文', stages: [1] },
    { cap: '构件视图', stages: [2, 3] },
    { cap: '运行时视图', stages: [4] },
    { cap: '横切概念', stages: [5] },
    { cap: '设计决策', stages: [6] },
    { cap: '', stages: [7, 8] },
  ];
  const concepts = D.concepts;
  const mechs = D.mechanisms;
  const groups = D.mechGroups;
  const topics = (D.crosscut && D.crosscut.topics) || [];
  const decisions = (D.decisions && D.decisions.list) || [];
  const intro = D.intro || null;
  const features = D.features || null;
  const graph = D.graph || null;
  const graphTables = (graph && graph.tables) || [];
  const graphRels = (graph && graph.rels) || [];
  const calibrate = D.calibrate || null;
  // The names of the three roles and of the four kinds of evidence; an intent may rename them.
  const ROLES = {
    core: { name: '领域核心候选', short: '核心' },
    support: { name: '支撑', short: '支撑' },
    external: { name: '外部', short: '外部' },
    ...D.roles,
  };
  const CONF = {
    code: '已读源码',
    comment: '依据：代码注释',
    doc: '来自文档',
    none: '没写为什么',
    ...D.conf,
  };

  const conceptById = new Map(concepts.map((c) => [c.id, c]));
  const mechById = new Map(mechs.map((m) => [m.id, m]));
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const decById = new Map(decisions.map((d) => [d.id, d]));
  const stepMap = new Map(mechs.flatMap((m) => m.steps.map((x) => [`${m.id}:${x.n}`, x])));
  const ownerOf = new Map(mechs.flatMap((m) => m.steps.map((x) => [x, m])));
  const stepOf = (m, n) => stepMap.get(`${m.id}:${n}`) || m.steps[0];
  const firstOwn = (m) => (m.steps.find((x) => !x.branch) || m.steps[0]).n;
  const owners = IntentMap.ownerIndex(D);
  const fileByPath = new Map(ctx.files.map((f) => [f.path, f]));

  function actors(step) {
    return step.focus || [step.from, step.to].filter(Boolean);
  }
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const wan = (n) => (n >= 10000 ? `${Math.round(n / 100) / 10} 万` : fmt(n));
  const unique = (list) => [...new Set(list)];
  // A count in a heading is written in words up to ninety-nine, as a heading is read aloud; a bare two is 两.
  const DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const inWords = (n) => {
    if (!Number.isInteger(n) || n < 0 || n > 99) return String(n);
    if (n < 10) return n === 2 ? '两' : DIGITS[n];
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    return `${tens > 1 ? DIGITS[tens] : ''}十${ones ? DIGITS[ones] : ''}`;
  };
  const shortTitle = (m) => m.shortTitle || m.title;
  // A mechanism carries a mark (①, ② …) when the intent gives it one; every name of it starts with that mark.
  const mechTitle = (m) => (m.mark ? `${m.mark} ` : '') + m.title;
  const mechShort = (m) => (m.mark ? `${m.mark} ` : '') + shortTitle(m);
  // How one mechanism is named inside a sentence about another: the mark alone when there is one.
  const mechRef = (m) => m.mark || `「${m.title}」`;
  const mechLabel = (m, n) => `机制 ${mechTitle(m)} · 第 ${Number(n)} 步`;
  const tablesOf = (cid) => IntentMap.tablesOfConcept(D, cid);
  const insideOf = (cid) => D.inside && D.inside[cid];
  const hasGraph = () => graphTables.length > 0;
  // A component has a page of its own once something is listed for it: packages or entities.
  const hasInside = (cid) => {
    const ins = insideOf(cid);
    return Boolean(ins && ((ins.pk || []).length || (ins.ents || []).length));
  };
  // A frame of the map with no table: a component that has neither a package nor an entity of its own says
  // what it is when the intent gives it a sentence for that; any other one says where its state lies.
  const bareNote = (cid) => {
    const ins = insideOf(cid) || {};
    const bare = !(ins.pk || []).length && !(ins.ents || []).length;
    return bare && ins.emptyNote
      ? `${ins.emptyNote.replace(/[。．.]+$/, '')}。`
      : '这个框不持有表。它的状态在内存里、在界面上，或者落在别的框的表上。';
  };
  const insideList = () => concepts.filter((c) => hasInside(c.id));

  // The reading order of a mechanism: every own main step, then the steps borrowed right after it.
  // A borrowed step keeps the reuse record, so the step it stands for is looked up by a number.
  const mechMeta = new Map(
    mechs.map((m) => {
      const main = m.steps.filter((x) => !x.branch);
      const meta = { mainCount: main.length, borrowCount: (m.reuse || []).length, seq: [] };
      main.forEach((x, i) => {
        meta.seq.push({ own: x.n, borrow: null, prev: i > 0 ? main[i - 1].n : 0, next: i < main.length - 1 ? main[i + 1].n : 0 });
        (m.reuse || [])
          .filter((r) => r.after === x.n)
          .sort((p, q) => p.n - q.n)
          .forEach((r) => meta.seq.push({ own: x.n, borrow: r, prev: 0, next: 0 }));
      });
      return [m.id, meta];
    }),
  );
  const rules = topics.flatMap((t, i) => t.items.map((it, k) => ({ topic: t, i, it, k })));
  const invariantsOf = (cid) => rules.filter((r) => r.it.where.includes(cid));
  const inMechOf = (cid) => mechs.filter((m) => m.steps.some((x) => actors(x).includes(cid)));
  const firstStep = (m, cid) => {
    const hit = m.steps.find((x) => actors(x).includes(cid));
    return hit ? hit.n : firstOwn(m);
  };
  const decMeta = new Map(
    decisions.map((d, i) => [
      d,
      {
        prev: i > 0 ? decisions[i - 1].id : '',
        next: i < decisions.length - 1 ? decisions[i + 1].id : '',
        comps: unique(d.at.flatMap((a) => actors(stepOf(mechById.get(a.m), a.n)))),
      },
    ]),
  );
  const ruleComps = concepts.filter((c) => rules.some((r) => r.it.where.includes(c.id))).map((c) => c.id);
  const decComps = concepts.filter((c) => decisions.some((d) => decMeta.get(d).comps.includes(c.id))).map((c) => c.id);

  /* ---------- where the reader is ---------- */
  // m, step and b: the mechanism, its own step, and the number of the step borrowed right after
  // it that is open (b is that number as text, or '').
  // c: the component whose card is open. x, d: the topic and the decision in view.
  // lay: '' (picture beside text), 'full' (picture across the row) or 'graph' (rules and
  // decisions beside the overview). t: what is selected on the global map: a table name,
  // 'r:<component>' or 'e:<from>|<to>'. mf: which relations the map draws. mc: code entities
  // are shown. cf: component filter on the rules and decisions pages. mx: the rules matrix.
  const fresh = () => ({
    stage: 1,
    m: mechs[0].id,
    step: firstOwn(mechs[0]),
    b: '',
    c: '',
    x: topics[0] ? topics[0].id : '',
    d: '',
    lay: '',
    t: '',
    mf: 'all',
    mc: false,
    cf: '',
    mx: false,
  });
  let S = fresh();
  // mapZoom: 'r' follows the selection at a readable size, 0 is as wide as the pane, -1 the
  // whole map, a number a scale the reader chose by hand.
  let mapZoom = 0;
  // backTop: the address just read (a link, or the back button) brings the reader to another page, card or
  // map selection; the page that is drawn for it starts at the top.
  let backTop = false;

  // A selection named in an address is kept only when the map has something to select.
  function validSelection(t) {
    if (!t) return '';
    if (t.startsWith('r:')) return conceptById.has(t.slice(2)) ? t : '';
    if (t.startsWith('e:')) {
      const [a, b] = t.slice(2).split('|');
      // A relation inside one component is not drawn on the map, but the pane can still tell about it.
      return graphRels.some((r) => r.a === a && r.b === b) ? t : '';
    }
    return graphTables.some((x) => x.name === t) ? t : '';
  }
  function load(p) {
    const was = S;
    // The mechanism, its step and the topic stay as they were when the address does not name them.
    S = { ...fresh(), m: S.m, x: S.x };
    const stage = Number(p.get('stage'));
    S.stage = Number.isInteger(stage) && stage >= 1 && stage <= STAGES.length ? stage : 1;
    if (mechById.has(p.get('m'))) S.m = p.get('m');
    const step = Number(p.get('step'));
    S.step = mechById.get(S.m).steps.some((x) => x.n === step) ? step : firstOwn(mechById.get(S.m));
    S.b = /^[1-9]\d{0,5}$/.test(p.get('b') || '') ? p.get('b') : '';
    S.c = conceptById.has(p.get('c')) ? p.get('c') : '';
    S.x = topicById.has(p.get('x')) ? p.get('x') : topicById.has(S.x) ? S.x : topics[0] ? topics[0].id : '';
    S.d = decById.has(p.get('d')) ? p.get('d') : '';
    const lay = p.get('lay');
    S.lay = lay === 'full' || lay === 'graph' ? lay : '';
    S.t = validSelection(p.get('t'));
    S.mf = /^(fk|conv)$/.test(p.get('mf')) ? p.get('mf') : 'all';
    S.mc = p.get('mc') === '1';
    S.cf = conceptById.has(p.get('cf')) ? p.get('cf') : '';
    S.mx = p.get('mx') === '1';
    if (!curItem()) S.b = '';
    if (S.stage === 3 && stage3Mode() !== 'map') S.lay = S.lay === 'full' ? 'full' : '';
    if (S.stage === 3 && stage3Mode() === 'map' && S.t) mapZoom = 'r';
    // Beside the overview the rules and the decisions are read one row at a time: with no row to read,
    // the page is the empty list, whatever the address says.
    if (S.stage === 5 || S.stage === 6)
      S.lay = S.lay === 'graph' && (S.stage === 5 ? topics : decisions).length ? 'graph' : '';
    // Beside the overview one decision is always open: arriving there without one, it is the first.
    if (S.stage === 6 && S.lay === 'graph') {
      const open = decById.get(S.d) || decisions[0];
      const pick = open.at.find((a) => a.m === S.m && a.n === S.step) || open.at[0];
      S.d = open.id;
      S.m = pick.m;
      S.step = pick.n;
      S.b = '';
    }
    backTop =
      was.stage !== S.stage || Boolean(was.c) !== Boolean(S.c) || Boolean(was.t) !== Boolean(S.t);
  }
  function save(p) {
    p.set('stage', String(S.stage));
    // The calibrate page is not about one mechanism.
    if (S.stage >= 4 && S.stage <= 7) {
      p.set('m', S.m);
      p.set('step', String(S.step));
      if (S.b) p.set('b', S.b);
    }
    if (S.c) p.set('c', S.c);
    if (S.stage === 5 && S.x) p.set('x', S.x);
    if (S.stage === 6 && S.d) p.set('d', S.d);
    if (S.lay && S.stage >= 2 && S.stage <= 6) p.set('lay', S.lay);
    if (S.stage === 3 && stage3Mode() === 'map') {
      if (S.t) p.set('t', S.t);
      if (S.mf !== 'all') p.set('mf', S.mf);
      if (S.mc) p.set('mc', '1');
    }
    if (S.stage === 5 || S.stage === 6) {
      if (S.cf) p.set('cf', S.cf);
      if (S.mx && S.stage === 5) p.set('mx', '1');
    }
  }
  // A search result or a link names a concept, a mechanism, a topic, a decision or a table.
  function jump(kind, id) {
    if (kind === 'concept' && conceptById.has(id)) {
      Object.assign(S, { c: id, t: '', lay: '', stage: hasInside(id) ? 3 : 2 });
      if (!hasInside(id) && !hasGraph()) S.stage = 2;
    } else if (kind === 'mechanism' && mechById.has(id)) {
      Object.assign(S, { stage: 4, m: id, step: firstOwn(mechById.get(id)), b: '', c: '', t: '' });
    } else if (kind === 'topic' && topicById.has(id)) {
      Object.assign(S, { stage: 5, x: id, lay: '', cf: '', mx: false });
    } else if (kind === 'decision' && decById.has(id)) {
      const at = decById.get(id).at[0];
      Object.assign(S, { stage: 6, d: id, lay: '', cf: '', m: at.m, step: at.n, b: '' });
    } else if (kind === 'table' && validSelection(id)) {
      Object.assign(S, { stage: 3, c: '', t: id, lay: '' });
      mapZoom = 'r';
    } else return false;
    return true;
  }
  // What the assistant is asked about: the page, and what is selected on it. A mechanism and its step are
  // named by the pages that show them: the steps, their code, and the decision that is open, which names
  // the steps it appears at.
  function context() {
    const pick = { view: 'intent', intentStage: S.stage };
    const label = ['设计意图', STAGES[S.stage - 1]];
    let step = null;
    if (S.stage === 4 || S.stage === 7) step = curStep();
    else if (S.stage === 6 && decById.has(S.d)) {
      // Of the steps a decision appears at, the one in view, or the first as its card lists them.
      const at = decById.get(S.d).at;
      const shown = at.find((a) => a.m === S.m && a.n === S.step) || at[0];
      step = stepOf(mechById.get(shown.m), shown.n);
    }
    if (step) {
      const owner = ownerOf.get(step);
      pick.mechanism = owner.id;
      pick.intentStep = step.n;
      label.push(owner.title, `第 ${step.n} 步`);
    }
    if (S.c) {
      pick.concept = S.c;
      label.push(conceptById.get(S.c).name);
    }
    if (S.stage === 5 && topicById.has(S.x)) {
      pick.topic = S.x;
      label.push(topicById.get(S.x).title);
    }
    if (S.stage === 6 && decById.has(S.d)) {
      pick.decision = S.d;
      label.push(decById.get(S.d).t.slice(0, 24));
    }
    if (S.stage === 3 && stage3Mode() === 'map' && S.t) {
      // A table, the tables of one component, or the line between two tables.
      const kind = S.t.slice(0, 2);
      const names = S.t.slice(2);
      if (kind === 'r:') {
        pick.concept = names;
        label.push(conceptById.get(names).name);
      } else if (kind === 'e:') {
        [pick.fromTable, pick.toTable] = names.split('|');
        label.push(`${pick.fromTable} → ${pick.toTable}`);
      } else {
        pick.table = S.t;
        label.push(S.t);
      }
    }
    return { ...pick, label: label.filter(Boolean).join(' · ') };
  }

  /* ---------- what is in view ---------- */
  // The row of the reading order that is open: an own step, and the step borrowed after it when one is open.
  const curItem = () =>
    mechMeta.get(S.m).seq.find((it) => it.own === S.step && String(it.borrow ? it.borrow.n : '') === S.b) || null;
  const borrowed = () => {
    const it = curItem();
    return it && it.borrow ? it : null;
  };
  // The step on the screen: on a borrowed row it is the other mechanism's step.
  function curStep() {
    const it = curItem();
    if (it && it.borrow) return stepOf(mechById.get(it.borrow.m), it.borrow.n);
    return stepOf(mechById.get(S.m), S.step);
  }
  // The third page is the global map when the component in view has no page of its own.
  function stage3Mode() {
    if (hasInside(S.c)) return 'inside';
    if (hasGraph()) return 'map';
    return insideList().length ? 'inside' : 'none';
  }
  function insideId() {
    if (hasInside(S.c)) return S.c;
    return actors(curStep()).find(hasInside) || (insideList()[0] || {}).id || '';
  }
  // A decision without a why of its own takes the why of the step it is attached to.
  function decWhy(d) {
    const at = d.at.map((a) => stepOf(mechById.get(a.m), a.n)).find(Boolean);
    if (d.why) return { text: d.why, src: d.src || (at && at.whySrc) || 'code' };
    if (at && at.why) return { text: at.why, src: at.whySrc || 'code' };
    return { text: '', src: 'none' };
  }
  function tableRels(name) {
    const out = { outs: [], ins: [], selves: [], inner: [] };
    const owner = owners[name];
    for (const r of graphRels) {
      if (r.a === name && r.b === name) out.selves.push(r);
      else if (r.a === name) (owners[r.b] === owner ? out.inner : out.outs).push(r);
      else if (r.b === name) (owners[r.a] === owner ? out.inner : out.ins).push(r);
    }
    return out;
  }
  const tableEnt = (name) => ((insideOf(owners[name]) || {}).ents || []).find((e) => e.name === name);
  const partPkg = (c) => {
    for (const part of c.parts || []) {
      const file = fileByPath.get(part.door);
      if (file && ctx.packages.includes(file.pkg)) return file.pkg;
    }
    return (c.alias || []).find((alias) => ctx.packages.includes(alias)) || '';
  };

  /* ---------- evidence: every cited line opens in the source dialog ---------- */
  const tail = (path) => path.split('/').slice(-2).join('/');
  const isDoc = (path) => /\.(md|mdx)$/i.test(path);
  function evBtn(ev, text, cls) {
    const sym = ev.sym || '';
    const line = Number(ev.l) || 1;
    return `<button type="button" class="${cls}" data-p="${esc(ev.p)}" data-l="${line}"${sym ? ` data-s="${esc(sym)}"` : ''} title="${esc(`${ev.p}:${line}${sym ? ` · ${sym}` : ''}`)}">${text}</button>`;
  }
  function evidence(ev) {
    if (!ev) return '';
    const sym = ev.sym || ev.label || '';
    const text = `<span class="it-pl"><code>${esc(tail(ev.p))}</code><span class="it-ln">:${Number(ev.l) || 1}</span></span>${sym ? `<span class="it-sym">${esc(sym)}</span>` : ''}`;
    return evBtn(ev, text, `it-ev${ev.doc || isDoc(ev.p) ? ' doc' : ''}`);
  }
  function evRow(ev) {
    const sym = ev.sym || '';
    return `<div class="it-evrow"><code>${esc(ev.p)}</code><span class="it-ln">:${Number(ev.l) || 1}</span>${sym ? `<span class="it-sym">${esc(sym)}</span>` : ''}${evBtn(ev, '打开这一处 ↗', 'it-ev it-open-btn')}</div>`;
  }
  function openEvidence(el) {
    ctx.openAnchor(el.dataset.p, Number(el.dataset.l) || 1, el.dataset.s || '');
  }

  /* ---------- the drawing and its lifetime ---------- */
  let root = null;
  let body = null;
  let dia = null;
  let bar = null;
  let right = null;
  let legend = null;
  let crumbEl = null;
  let life = null;
  let topObserver = null;
  let shell = ''; // '' | 'intro' | 'list' | 'work'
  let mode = ''; // 'overview' | 'map' | 'inside:<component>'
  let mapApi = null;
  let mapRebuild = false;
  // mapKeep: where the pane was scrolled when the page was drawn again, put back once the new picture has its size.
  // mapRevealWanted: the selection changed; the next layout of the map brings the new one into view.
  let mapKeep = null;
  let mapRevealWanted = false;
  let graphW = 0;
  let returnScroll = 0;
  let layer = { edges: null, concepts: null };

  const q = (selector, scope = root) => (scope ? scope.querySelector(selector) : null);
  const qa = (selector, scope = root) => (scope ? [...scope.querySelectorAll(selector)] : []);
  const topOffset = () => {
    const top = q('.it-top');
    return top ? top.getBoundingClientRect().height : 0;
  };
  // Where this view starts in the page, and how much of what lies above it (the reader's own mast) still
  // covers the top of the window. A pane that ends at the bottom of the window is shorter by as long as that
  // has not scrolled away.
  const viewTop = () => {
    const work = $('#work');
    return work ? work.getBoundingClientRect().top + window.scrollY : 0;
  };
  const mastCover = () => Math.max(0, viewTop() - window.scrollY);
  let mastShown = -1;
  function syncTop() {
    if (!root) return;
    root.style.setProperty('--it-top', `${Math.round(topOffset())}px`);
    const shown = Math.round(mastCover());
    if (shown === mastShown) return;
    mastShown = shown;
    root.style.setProperty('--it-mast', `${shown}px`);
  }
  function destroy() {
    if (life) life.abort();
    life = null;
    if (topObserver) topObserver.disconnect();
    topObserver = null;
    dropShell();
    root = body = null;
    const work = $('#work');
    if (work) work.setAttribute('aria-label', '当前视图');
  }
  function draw() {
    const work = $('#work');
    work.setAttribute('aria-label', '设计意图');
    root = document.createElement('div');
    root.className = 'it-root';
    root.innerHTML = '<div class="it-top"><nav class="it-stages" aria-label="阅读的页面"></nav></div><div class="it-body"></div>';
    work.replaceChildren(root);
    mastShown = -1;
    body = q('.it-body');
    shell = '';
    life = new AbortController();
    root.addEventListener('click', onClick, { signal: life.signal });
    document.addEventListener('keydown', onKey, { signal: life.signal });
    document.addEventListener('scroll', onScroll, { passive: true, signal: life.signal });
    window.addEventListener('resize', fitDiagram, { signal: life.signal });
    if (typeof ResizeObserver !== 'undefined') {
      topObserver = new ResizeObserver(() => {
        syncTop();
        fitDiagram();
      });
      topObserver.observe(q('.it-top'));
    }
    render();
    if (backTop) {
      window.scrollTo(0, 0);
      backTop = false;
    }
    return { destroy };
  }
  // Forgets the split workspace and the picture in it.
  function dropDiagram() {
    if (mapApi) mapApi.destroy();
    mapApi = null;
    mapKeep = null;
    layer = { edges: null, concepts: null };
    mode = '';
  }
  function dropShell() {
    dropDiagram();
    shell = '';
    dia = bar = right = legend = crumbEl = null;
  }

  /* ---------- moving inside the view ---------- */
  function go(patch) {
    const next = { ...patch };
    let stageChanged = next.stage != null && next.stage !== S.stage;
    let mechChanged = next.m != null && next.m !== S.m;
    const opening = next.c != null && next.c !== '' && next.c !== S.c;
    const closing = next.c != null && next.c === '' && S.c !== '';
    const jumped = next.step != null && (next.step !== S.step || (next.b || '') !== (S.b || ''));
    const decChanged = next.d != null && next.d !== S.d;
    const topicChanged = next.x != null && next.x !== S.x;
    const mapToggled =
      S.stage === 3 &&
      next.t != null &&
      Boolean(next.t) !== Boolean(S.t) &&
      (next.stage == null || next.stage === 3) &&
      (next.c == null ? stage3Mode() === 'map' : !hasInside(next.c));
    // Beside the overview one decision is always open: arriving there it is the first one, unless one is open already.
    const toGraph = next.lay === 'graph' && (next.stage === 6 || (S.stage === 6 && next.stage == null));
    if (toGraph && next.d == null && next.m == null && !decById.has(S.d) && decisions.length) {
      const first = decisions[0];
      Object.assign(next, { d: first.id, m: first.at[0].m, step: first.at[0].n, b: '' });
      mechChanged = true;
    }
    const wasT = S.t;
    Object.assign(S, next);
    if (next.step != null && next.b == null) S.b = '';
    // The inspector opens: the map zooms to what was picked, at a size that can be read. Not when the reader has
    // set the zoom by hand: then the zoom is theirs, and the selection is only brought into view.
    if (mapToggled && S.t && !(typeof mapZoom === 'number' && mapZoom > 0)) mapZoom = 'r';
    if (next.t != null && next.t !== wasT) mapRevealWanted = true;
    // Coming to another page, mechanism or card is a step in history; the rest replaces the address.
    ctx.syncRoute(!(stageChanged || mechChanged || opening));
    render();
    if (opening) {
      returnScroll = window.scrollY;
      window.scrollTo(0, 0);
    } else if (closing) window.scrollTo(0, returnScroll);
    else if (stageChanged || mechChanged || mapToggled) window.scrollTo(0, 0);
    else if (jumped) revealStep();
    else if (decChanged) revealEl(q('.it-dec.sel'));
    else if (topicChanged) {
      const section = document.getElementById(`it-x-${S.x}`);
      if (section) revealEl(section);
      else window.scrollTo(0, 0);
    }
    ctx.syncAssistant();
  }
  function revealEl(node) {
    if (!node) return;
    const box = node.getBoundingClientRect();
    // What still covers the top of the window: the reader's mast that has not scrolled away, then the stage nav.
    const top = topOffset() + mastCover();
    if (box.top < top || box.bottom > window.innerHeight) window.scrollTo(0, placeBelow(box.top - 12));
  }
  // Where the page must be for a point that is now so many pixels below the top of the window to sit a gap below
  // everything that covers that top once the page is there: the mast has scrolled away by then, or was never
  // in the way, and only the stage nav remains.
  function placeBelow(now) {
    const at = window.scrollY + now;
    return at - topOffset() >= viewTop() ? at - topOffset() : 0;
  }
  function revealStep() {
    const on = q('.it-steps > li.on');
    if (!on) return;
    const box = on.getBoundingClientRect();
    const top = topOffset() + mastCover();
    if (box.top < top || box.bottom > window.innerHeight) window.scrollTo(0, placeBelow(box.top - 16));
  }
  // The group the index marks is the one the reader is in: ← and → go from there, and from what is open.
  function markedGroup() {
    return (q('.it-index .it-toc > li.on') || {}).dataset?.itKey || '';
  }
  function navigate(forward) {
    const step = curItem() ? null : curStep();
    if (S.stage === 3 && stage3Mode() !== 'map') {
      const list = insideList();
      const target = list[list.findIndex((c) => c.id === insideId()) + (forward ? 1 : -1)];
      if (!target) return;
      go({ c: target.id, t: '' });
      window.scrollTo(0, 0);
    } else if (S.stage === 5) {
      const marked = markedGroup();
      const from = S.lay !== 'graph' && topicById.has(marked) ? marked : S.x;
      const target = topics[topics.findIndex((t) => t.id === from) + (forward ? 1 : -1)];
      if (target) go({ x: target.id });
    } else if (S.stage === 6) {
      let target;
      if (decById.has(S.d)) target = decisions[decisions.findIndex((d) => d.id === S.d) + (forward ? 1 : -1)];
      else if (S.lay !== 'graph') {
        // None is open: the way in is the first decision of the group the index marks, or the last one going back.
        const group = markedGroup();
        const ids = decisions.filter((x) => x.at[0].m === group).map((x) => x.id);
        target = decisions.find((d) => d.id === (forward ? ids[0] : ids.at(-1)));
      }
      if (target) go({ d: target.id });
    } else if (S.stage === 4 || S.stage === 7) {
      const it = curItem();
      if (it) {
        const seq = mechMeta.get(S.m).seq;
        const target = seq[seq.indexOf(it) + (forward ? 1 : -1)];
        if (target) go({ step: target.own, b: target.borrow ? String(target.borrow.n) : '', c: '' });
      } else if (step) {
        const meta = mechMeta.get(S.m).seq.find((item) => item.own === step.n);
        const target = forward ? meta && meta.next : meta && meta.prev;
        if (target) go({ step: target, c: '' });
      }
    }
  }
  function onKey(event) {
    if (event.key === 'Escape' && S.lay === 'graph' && (S.stage === 5 || S.stage === 6)) {
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      go({ lay: '' });
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (document.querySelector('dialog[open]') || event.target.closest?.('input, textarea, select')) return;
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    if (S.stage === 5 && S.mx) return;
    if (S.stage < 4 || S.stage === 8) return;
    event.preventDefault();
    navigate(event.key === 'ArrowRight');
  }

  /* ---------- clicks: one listener routes every button by what it carries ---------- */
  function onClick(event) {
    const el = event.target.closest('button');
    if (!el || el.disabled || !root.contains(el)) {
      const card = event.target.closest('.it-dec');
      if (card && root.contains(card)) go({ d: S.d === card.dataset.itD ? '' : card.dataset.itD });
      return;
    }
    const data = el.dataset;
    if (data.p) return openEvidence(el);
    if (data.itStage) return go({ stage: Number(data.itStage), c: '', t: '', b: '' });
    // The small picture beside a rule or a decision carries where to jump to as well, so it comes first.
    if (data.itMini) {
      go({ lay: 'graph', ...(data.itX ? { x: data.itX } : {}), ...(data.itD ? { d: data.itD } : {}) });
      return litConcepts((data.ids || '').split(',').filter(Boolean));
    }
    if (data.itM) {
      const m = mechById.get(data.itM);
      if (!m) return undefined;
      const own = Number(data.itStep);
      // The mechanism tabs of the bar stay on the page they are on; a mechanism named elsewhere leads to its steps.
      const stay = S.stage === 4 || S.stage === 7;
      return go({
        ...(stay ? {} : { stage: 4 }),
        m: m.id,
        step: m.steps.some((x) => x.n === own) ? own : firstOwn(m),
        c: '',
        b: '',
        t: '',
      });
    }
    if (data.itStep) return go({ step: Number(data.itStep), b: data.itB || '', c: '' });
    // A component's name opens its card. The code page has no room for a card: there it leads to the overview.
    if (data.itC)
      return go(
        data.itAct === 'inside-step'
          ? { stage: 3, c: data.itC, t: '' }
          : S.stage === 7
            ? { stage: 2, c: data.itC }
            : { c: data.itC },
      );
    // A compact card is one button: the whole card opens the component.
    if (data.id && el.classList.contains('it-card')) return go({ c: data.id });
    if ('itCf' in data) {
      if (S.stage === 6) {
        // The component filter also decides which decision is open: one that passes it, or none.
        const cf = S.cf === data.itCf ? '' : data.itCf;
        const rows = cf ? decisions.filter((x) => decMeta.get(x).comps.includes(cf)) : decisions;
        const patch = { cf };
        if (!rows.length) patch.d = '';
        else if (!rows.some((x) => x.id === S.d)) {
          Object.assign(patch, { d: rows[0].id, m: rows[0].at[0].m, step: rows[0].at[0].n, b: '' });
        }
        return go(patch);
      }
      if (el.closest('.it-matrix')) {
        // A column header of the matrix leaves the matrix and shows that component's rules.
        go({ cf: data.itCf, mx: false });
        window.scrollTo(0, 0);
        return;
      }
      return go({ cf: S.cf === data.itCf ? '' : data.itCf });
    }
    if ('itFcls' in data) {
      for (const b of qa('[data-it-fcls]', el.closest('.it-fpick'))) b.setAttribute('aria-pressed', String(b === el));
      for (const row of qa('.it-feat')) row.hidden = Boolean(data.itFcls) && row.dataset.itCls !== data.itFcls;
      return;
    }
    if (data.itInside != null) {
      go({ c: data.itInside, t: '' });
      return window.scrollTo(0, 0);
    }
    if (data.itInsideFor) return go({ stage: 3, c: data.itInsideFor, t: '' });
    if ('itT' in data) return go({ t: data.itT });
    if ('itLay' in data) return go({ lay: data.itLay });
    if (data.itX) return go({ x: data.itX });
    if (data.itG) {
      const first = decisions.find((x) => x.at[0].m === data.itG && (!S.cf || decMeta.get(x).comps.includes(S.cf)));
      if (first) go({ d: first.id });
      return;
    }
    if (data.itK) return revealEl(document.getElementById(`it-k-${data.itK}`));
    if (data.itGoto) {
      go({ mx: false });
      return revealEl(document.getElementById(data.itGoto));
    }
    if (data.itPkg) return ctx.dispatch('package', data.itPkg);
    if (data.itObjPkg) {
      // The package's own page, opened on the tab that shows how its objects use one another.
      ctx.dispatch('package', data.itObjPkg);
      return ctx.dispatch('floor-view', 'objects');
    }
    // A symbol chip opens that definition alone, as the floor plan's function buttons do, not the whole file.
    if (data.itSymbol) return ctx.dispatch('floor-function', data.itSymbol);
    if (data.itObj) return openObject(el.closest('[data-path]')?.dataset.path, data.itObj);
    if (data.itZoom) {
      if (!mapApi) return;
      if (data.itZoom === 'in') mapApi.zoomBy(1.2);
      else if (data.itZoom === 'out') mapApi.zoomBy(1 / 1.2);
      else {
        mapZoom = data.itZoom === 'all' ? -1 : data.itZoom === 'width' ? 0 : 'r';
        mapRevealWanted = true;
        fitDiagram();
      }
      return;
    }
    if (data.itMf) return go({ mf: data.itMf });
    if ('itMt' in data) {
      S.mc = !S.mc;
      mapRebuild = true; // the regions change height: draw the map again
      return go({});
    }
    if ('itMx' in data) {
      go({ mx: !S.mx });
      return window.scrollTo(0, 0);
    }
    const act = data.itAct;
    const card = el.closest('[data-id]');
    if (act === 'back') return go({ c: '' });
    if (act === 'inside') return go({ stage: 3, c: card?.dataset.id || '', t: '' });
    if (act === 'inside-step') return go({ stage: 3, c: data.itC || '', t: '' });
    if (act === 'map') return go({ stage: 3, c: '', t: '' });
    if (act === 'map-region') {
      mapZoom = 'r';
      return go({ stage: 3, c: '', t: `r:${card?.dataset.id || ''}` });
    }
    if (act === 'code') return go({ stage: 7, c: '' });
    if (act === 'zoomfocus') {
      mapZoom = 'r';
      return fitDiagram();
    }
    if (act === 'prev' || act === 'next') return navigate(act === 'next');
    return undefined;
  }
  // An entity's key into the object graph: the id the graph gives its symbol, when the snapshot has one.
  function openObject(path, key) {
    const file = fileByPath.get(path);
    if (!file || !file.pkg || !ctx.packages.includes(file.pkg)) return;
    ctx.dispatch('package', file.pkg);
    let id = /^(object|member|file):\d+(:\d+)?$/.test(key) ? key : '';
    if (!id) {
      const index = (file.symbols || []).findIndex(
        ([name]) => name === key || name.endsWith(`.${key}`) || key.endsWith(`.${name}`),
      );
      if (index < 0) return;
      id = `object:${file.id}:${index}`;
    }
    ctx.dispatch('floor-object', id);
  }

  /* ---------- the page of each stage ---------- */
  function syncStages() {
    const nav = q('.it-stages');
    if (!nav.children.length) {
      nav.innerHTML = GROUPS.map(
        (g) =>
          `<span class="it-grp">${g.cap ? `<span class="it-cap">${esc(g.cap)}</span>` : ''}${g.stages
            .map(
              (n) =>
                `<button type="button" class="it-stage" data-it-stage="${n}"><span class="it-n" aria-hidden="true">${n}</span>${esc(STAGES[n - 1])}</button>`,
            )
            .join('')}</span>`,
      ).join('');
    }
    for (const b of qa('.it-stage', nav)) {
      if (Number(b.dataset.itStage) === S.stage) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
  }
  function setTitle() {
    let detail = '';
    if (S.stage === 2 && S.c) detail = conceptById.get(S.c).name;
    else if (S.stage === 3)
      detail =
        stage3Mode() === 'map' ? '全局图' : stage3Mode() === 'inside' ? `${conceptById.get(insideId()).name} 里面有什么` : '';
    else if (S.stage === 4 || S.stage === 7) detail = `${mechTitle(ownerOf.get(curStep()))} · 第 ${curStep().n} 步`;
    else if (S.stage === 5) detail = topicById.has(S.x) ? topicById.get(S.x).title : '';
    else if (S.stage === 6) detail = decById.has(S.d) ? `第 ${decisions.indexOf(decById.get(S.d)) + 1} 个决定` : '';
    // The page's own core sets the browser tab's title after it draws; a move inside the view does it here.
    const title =
      S.stage === 1 && intro
        ? intro.title
        : [STAGES[S.stage - 1], S.stage === 3 && stage3Mode() === 'none' ? '' : detail].filter(Boolean).join(' · ');
    ctx.header(title, '');
    document.title = `${title} · ${ctx.repoName} 架构阅读器`;
  }
  function stageRefs(text) {
    return [...String(text)]
      .filter((ch) => MARKS.includes(ch))
      .map((mark) => {
        const n = MARKS.indexOf(mark) + 1;
        return `<button type="button" class="it-chip" data-it-stage="${n}" title="到「${esc(STAGES[n - 1])}」这一页">${mark} ${esc(STAGES[n - 1])}</button>`;
      })
      .join(' ');
  }
  const nextBtn = (stage, label) =>
    `<p class="it-next"><button type="button" class="it-stage" data-it-stage="${stage}"><span class="it-n" aria-hidden="true">${stage}</span>${esc(label)}</button></p>`;
  function journeyCard(item, cls) {
    const m = mechById.get(item.m);
    if (!m) return '';
    const n = item.n || firstOwn(m);
    return `<button type="button" class="${cls}" data-it-m="${esc(m.id)}" data-it-step="${Number(n)}"><b>${esc(item.t)}</b>${
      item.do ? `<span class="it-do">${esc(item.do)}</span>` : item.hint ? `<span class="it-hint-line">${esc(item.hint)}</span>` : ''
    }${item.see ? `<span class="it-see">${esc(item.see)}</span>` : ''}<span class="it-m">${esc(mechLabel(m, n))} →</span></button>`;
  }
  function introHtml() {
    if (!intro)
      return `<section class="it-intro"><p class="it-kicker">${esc(KICK[0])}</p><h1>${esc(ctx.repoName)}</h1><p class="it-lede">这一页的导览还没有写。可以先看全景图，再顺着机制读。</p>${nextBtn(2, '看全景图')}</section>`;
    const loops = intro.loops || [];
    const more = intro.more || [];
    let html = `<section class="it-intro"><p class="it-kicker">${esc(KICK[0])}</p><h1>${esc(intro.title)}</h1>${
      intro.lede
        ? `<p class="it-lede">${esc(intro.lede)}${
            intro.src
              ? evBtn(intro.src, `改写自 ${esc(intro.src.label || String(intro.src.p).split('/').at(-1).replace(/\.[^.]*$/, ''))}`, 'it-chip doc')
              : ''
          }</p>`
        : ''
    }`;
    if ((intro.map || []).length)
      html += `<h2>先数清：一共有哪些功能</h2><p class="it-note">${esc(intro.mapNote || '')}</p>${intro.map
        .map(
          (row) =>
            `<div class="it-map-row"><div class="it-mh"><h3>${esc(row.t)}</h3>${row.note ? `<p class="it-note">${esc(row.note)}</p>` : ''}${
              row.src ? `<p class="it-src">${evidence(row.src)}</p>` : ''
            }</div><div class="it-loop tight">${(row.items || []).map((item) => journeyCard(item, 'it-loop-card small')).join('')}</div></div>`,
        )
        .join('')}`;
    if (loops.length)
      html += `<h2>${inWords(loops.length)}条主循环：先去用一遍</h2><p class="it-note">${esc(intro.loopNote || '')}</p>${loops
        .map(
          (loop) =>
            `<h3 class="it-loop-title">${esc(loop.t)}${loop.note ? `<span class="it-note">　${esc(loop.note)}</span>` : ''}</h3><div class="it-loop">${(loop.cards || [])
              .map((item) => journeyCard(item, 'it-loop-card'))
              .join('')}</div>`,
        )
        .join('')}`;
    if (more.length)
      html += `<h3 class="it-loop-title">另外${inWords(more.length)}条主线<span class="it-note">　同样是用户旅程</span></h3><p class="it-note">${esc(
        intro.moreNote || '',
      )}</p><div class="it-loop">${more.map((item) => journeyCard(item, 'it-loop-card')).join('')}</div>`;
    if ((intro.vocab || []).length)
      html += `<h2>名词表</h2><p class="it-note">${esc(intro.vocabNote || '')}</p><table class="it-vocab"><thead><tr><th>用户看到的词</th><th>它是什么</th><th>在代码里</th></tr></thead><tbody>${intro.vocab
        .map(
          (row) =>
            `<tr><td>${esc(row.t)}</td><td>${esc(row.d)}</td><td>${evBtn(row, `<code>${esc(row.code)}</code> <span class="it-ln">:${Number(row.l)}</span> ↗`, 'it-def')}${
              row.label ? `<span class="it-chip ext" title="${esc(row.label)}">${esc(row.label)}</span>` : ''
            }</td></tr>`,
        )
        .join('')}</tbody></table>`;
    if ((intro.blocks || []).length)
      html += `<h2>这份解读里的几块</h2><p class="it-note">${esc(intro.blocksNote || '')}</p><table class="it-blocks"><thead><tr><th>块</th><th>回答什么</th><th>在哪一页</th><th>现在的阅读器能不能给出</th></tr></thead><tbody>${intro.blocks
        .map(
          (row) =>
            `<tr${row.intent ? ' class="intent"' : ''}><td>${esc(row.name)}</td><td>${esc(row.what)}</td><td>${stageRefs(row.where)}</td><td>${esc(row.has)}</td></tr>`,
        )
        .join('')}</tbody></table>`;
    if (features) html += featuresHtml();
    if ((intro.about || []).length)
      html += `<h2>关于这份解读</h2><div class="it-about">${intro.about.map((line) => `<p>${esc(line)}</p>`).join('')}</div>`;
    return `${html}${nextBtn(2, '看全景图')}</section>`;
  }
  function featuresHtml() {
    const sources = features.sources || [];
    const classes = features.classes || [];
    const rows = features.rows || [];
    const nameOf = (id) => (classes.find((c) => c.id === id) || {}).name || id;
    const clsChip = (id) => `<span class="it-chip${id === 'main' ? ' core' : ''}">${esc(nameOf(id))}</span>`;
    const short = (src) => src.short || src.name;
    return `<h2>功能清单：${sources.length} 张清单，逐项归类</h2><p class="it-note">${esc(features.note || '')}</p>` +
      `<table class="it-srctable"><thead><tr><th>清单</th><th>有多少</th><th>从哪里读出来的</th></tr></thead><tbody>${sources
        .map((src) => `<tr><td>${esc(src.name)}</td><td>${esc(src.count)}</td><td><code>${esc(src.file)}</code></td></tr>`)
        .join('')}</tbody></table>` +
      `<div class="it-classes">${classes
        .map((c) => `<div class="it-cls">${clsChip(c.id)}<p class="it-note">${esc(c.rule)}</p></div>`)
        .join('')}</div>` +
      `<div class="it-pick it-fpick">${classes
        .map(
          (c) =>
            `<button type="button" class="it-chip" data-it-fcls="${esc(c.id)}" aria-pressed="false">${esc(c.name)} ${rows.filter((r) => r.cls === c.id).length}</button>`,
        )
        .join('')}<button type="button" class="it-chip" data-it-fcls="" aria-pressed="true">全部 ${rows.length}</button></div>` +
      `<div class="it-ftable"><table class="it-feat"><thead><tr><th>功能</th><th>类别</th><th>归到哪一步</th><th>在 ${sources.length} 张清单里</th><th>说明</th></tr></thead><tbody>${rows
        .map((r) => {
          const m = r.m ? mechById.get(r.m) : null;
          const tags = sources
            .map((src) => {
              const list = r[src.id] || [];
              return list.length
                ? `<span class="it-src-tag" title="${esc(`${src.name}：${list.join('、')}`)}">${esc(short(src))}${list.length > 1 ? ` ×${list.length}` : ''}</span>`
                : '';
            })
            .join('');
          return `<tr class="it-feat" data-it-cls="${esc(r.cls)}"><td><b>${esc(r.name)}</b>${r.sub ? `<span class="it-sub-text">${esc(r.sub)}</span>` : ''}</td><td>${clsChip(r.cls)}</td><td>${
            m && m.steps.some((x) => x.n === r.n) ? `<button type="button" class="it-chip" data-it-m="${esc(m.id)}" data-it-step="${Number(r.n)}">${esc(mechLabel(m, r.n))}</button>` : '<span class="it-note">—</span>'
          }</td><td>${tags}</td><td class="it-where">${esc(r.where || '')}</td></tr>`;
        })
        .join('')}</tbody></table></div>`;
  }

  /* ---------- shared pieces of the right pane ---------- */
  const roleChip = (role) =>
    `<span class="it-chip${role === 'core' ? ' core' : role === 'external' ? ' ext' : ''}">${esc((ROLES[role] || { name: role }).name)}</span>`;
  const compChip = (id, attr = 'data-it-c') =>
    `<button type="button" class="it-chip${conceptById.get(id).role === 'core' ? ' core' : conceptById.get(id).role === 'external' ? ' ext' : ''}" ${attr}="${esc(id)}">${esc(
      conceptById.get(id).name,
    )}</button> `;
  const confChip = (kind) => `<span class="it-chip${kind === 'doc' ? ' doc' : ''}">${esc(CONF[kind] || kind)}</span>`;
  const whyChip = (step) =>
    step.why ? `<span class="it-chip why">${esc(CONF[step.whySrc || 'code'])}</span>` : `<span class="it-chip why">${esc(CONF.none)}</span>`;
  function doors(c) {
    if (!(c.parts || []).length)
      return `<span class="it-note">${c.role === 'external' ? '外部系统，没有可以打开的前门。' : '还没有登记前门。'}</span>`;
    return c.parts
      .map(
        (part) =>
          `<div class="it-door"><span class="it-dn">${esc(part.name)}</span>${evidence({ p: part.door, l: part.l, sym: part.sym })}</div>`,
      )
      .join('');
  }
  function conceptFacts(c) {
    const invariants = invariantsOf(c.id);
    const inMech = inMechOf(c.id);
    // What was not written for this component is said, not left blank.
    const said = (lines) => lines.map(esc).join('；') || '没有记录。';
    return `<dl class="it-facts"><dt>决定</dt><dd>${said(c.decides || [])}</dd><dt>持有</dt><dd>${said(c.owns || [])}</dd>${
      invariants.length
        ? `<dt>不变量</dt><dd>${invariants
            .map((r) => `<div class="it-inv">${esc(r.it.t)}<div>${(r.it.ev || []).map(evidence).join('')}</div></div>`)
            .join('')}</dd>`
        : ''
    }<dt>前门</dt><dd>${doors(c)}</dd><dt>角色</dt><dd>${esc(c.roleWhy)}</dd><dt>出场</dt><dd>${
      inMech.length
        ? inMech.map((m) => `<button type="button" class="it-chip" data-it-m="${esc(m.id)}" data-it-step="${firstStep(m, c.id)}">${esc(mechTitle(m))}</button> `).join('')
        : '没有出现在任何机制里'
    }</dd></dl>`;
  }
  // Where the existing views take this component: the package floor when the snapshot indexed one of its files.
  function readerHints(c) {
    const pkg = partPkg(c);
    if (pkg)
      return `<p class="it-hint"><button type="button" class="it-chip" data-it-pkg="${esc(pkg)}">在架构依赖图里看这个包 ↗</button></p>`;
    if (!hasInside(c.id)) {
      const ins = insideOf(c.id) || {};
      const emptyNote = !(ins.pk || []).length && !(ins.ents || []).length ? ins.emptyNote : '';
      if (emptyNote && hasGraph())
        return `<p class="it-hint">${esc(c.name)}没有自己的代码包。${esc(emptyNote.replace(/[。．.]+$/, ''))}，按组件分区画在全局图上。</p>`;
      return hasGraph()
        ? '<p class="it-hint">仓库里没有属于它的代码包，所以没有「包与实体」页；和它有关的表按组件分区画在全局图上。</p>'
        : '<p class="it-hint">仓库里没有属于它的代码包，也没有登记表，所以没有「包与实体」页。</p>';
    }
    if (c.role === 'external') return '';
    return '<p class="it-hint">当前快照没有这个组件的包依赖索引，它的文件可以从各处证据打开。</p>';
  }
  const insideBtn = (id, text = '③ 进去看它由哪些包、哪些实体组成 →') =>
    `<button type="button" class="it-chip" data-it-act="inside-step" data-it-c="${esc(id)}">${text}</button>`;
  // A compact card is one button (the whole card opens the component); the open card is an article that holds
  // buttons of its own, so nothing sits inside a button.
  function conceptCard(c, full) {
    const tables = tablesOf(c.id);
    const tag = full ? 'article' : 'button';
    const attrs = full ? '' : ' type="button"';
    let out = `<${tag}${attrs} class="it-card${full ? ' sel' : ' click'}" data-id="${esc(c.id)}" data-path="${esc((c.parts || [])[0]?.door || '')}"><div class="it-t"><b>${esc(c.name)}</b>${roleChip(c.role)}<span class="it-chip">${esc(CONF.code)}</span></div>${
      c.size ? `<code class="it-size">${esc(c.size)}</code>` : ''
    }<p>${esc(c.job)}</p>`;
    if (full) {
      out += '<p class="it-toc-row">';
      if (hasInside(c.id)) out += insideBtn(c.id);
      // The way into the third page is there for every component: its own packages and entities, or, failing
      // those, the map with every component's tables.
      if (hasGraph() && tables.length)
        out += '<button type="button" class="it-chip" data-it-act="map-region">③ 在全局图上看它的表和别的关系 →</button>';
      else if (hasGraph() && !hasInside(c.id))
        out += '<button type="button" class="it-chip" data-it-act="map">③ 仓库里没有属于它的代码包，表都在全局图上 →</button>';
      else if (hasGraph()) out += '<span class="it-note">　它没有属于自己的表</span>';
      out += `</p>${conceptFacts(c)}${readerHints(c)}`;
    }
    return `${out}</${tag}>`;
  }
  function hopText(step) {
    const name = (id) =>
      `<button type="button" class="it-hop-c" data-it-c="${esc(id)}" title="看这个组件的卡片">${esc(conceptById.get(id).name)}</button>`;
    if (step.from)
      return `<div class="it-hop">${name(step.from)}<i>›</i><span class="it-v">${esc(step.verb || '')}</span><i>›</i>${name(step.to)}</div>`;
    return `<div class="it-hop">${actors(step).map(name).join('<i>·</i>')}${step.part ? `<i>·</i>${esc(step.part)}` : ''}</div>`;
  }
  function stepDetail(step) {
    let out = '<dl class="it-detail">';
    if (step.does) out += `<div class="it-row"><dt>做什么</dt><dd>${esc(step.does)}</dd></div>`;
    if (!step.branch) {
      const why = step.why ? esc(step.why) : '<span class="it-note">我没有找到写出理由的地方。</span>';
      out += `<div class="it-row"><dt>为什么</dt><dd>${why}${whyChip(step)}</dd></div>`;
    }
    if (step.state) out += `<div class="it-row"><dt>状态</dt><dd class="it-state">${esc(step.state)}</dd></div>`;
    out += '</dl>';
    if ((step.evidence || []).length) out += `<div class="it-evs">${step.evidence.map(evidence).join('')}</div>`;
    if (!step.branch) {
      const inner = actors(step).find(hasInside);
      out += `<div class="it-toc-row"><button type="button" class="it-chip" data-it-act="inside-step"${inner ? ` data-it-c="${esc(inner)}"` : ''}>③ 看这一步碰到的包与实体</button><button type="button" class="it-chip" data-it-act="code">⑦ 看这一步的代码 →</button></div>`;
    }
    return out;
  }

  // ---------- the second page: the overview ----------
  function overviewHtml() {
    const passed = (m) => unique(m.steps.filter((x) => !x.branch).flatMap(actors));
    const head = `<p class="it-kicker">${esc(KICK[1])}</p><h2>全景图</h2><p class="it-sub">${esc((D.overview && D.overview.note) || '')}</p>`;
    if (S.c)
      return `${head}<p class="it-back"><button type="button" class="it-chip" data-it-act="back">← 返回组件列表</button></p>${conceptCard(
        conceptById.get(S.c),
        true,
      )}`;
    return head +
      '<p class="it-note it-mt">带左侧色条的是领域核心候选：判断依据写在每张卡片里，可以由人改。点一个框看它的卡片，从卡片可以进去看包与实体。</p>' +
      `<details class="it-skip" open><summary>${inWords(mechs.length)}条机制各经过哪些框</summary><div class="it-mechmap">${groups
        .map(
          (g) =>
            `<div class="it-mg"><span class="it-cap">${esc(g.name)}</span>${g.note ? `<span class="it-note">${esc(g.note)}</span>` : ''}${g.ms
              .filter((id) => mechById.has(id))
              .map((id) => {
                const m = mechById.get(id);
                return `<div class="it-mline"><button type="button" class="it-chip" data-it-m="${esc(m.id)}" data-it-step="${firstOwn(m)}">${esc(mechTitle(m))}</button><span class="it-boxes">${passed(m)
                  .map((cid) => `<button type="button" class="it-bx" data-it-c="${esc(cid)}">${esc(conceptById.get(cid).name)}</button>`)
                  .join('<i>›</i>')}</span></div>`;
              })
              .join('')}</div>`,
        )
        .join('')}</div></details>` +
      D.loci
        .map((locus) => {
          const list = concepts.filter((c) => c.locus === locus.id);
          return list.length ? `<h3>${esc(locus.name)}</h3>${list.map((c) => conceptCard(c, false)).join('')}` : '';
        })
        .join('');
  }

  // ---------- the third page with one component: its packages and entities ----------
  function insideHtml() {
    const cid = insideId();
    const c = conceptById.get(cid);
    const ins = insideOf(cid) || {};
    const step = curStep();
    const owner = ownerOf.get(step);
    const hot = hotLines();
    const isHot = (ent) => (hot[ent.at.p] || []).some((l) => Math.abs(l - ent.at.l) <= 12);
    const hotList = (ins.ents || []).filter(isHot);
    const stepRef = mechLabel(owner, step.n);
    let html = `<p class="it-kicker">${esc(KICK[2])}</p><h2>${esc(c.name)} 里面有什么</h2><div class="it-chip-row">${roleChip(c.role)}${confChip('code')}</div><p class="it-sub">${esc(c.job)}</p>${
      ins.note ? `<p class="it-note it-mt">${esc(ins.note)}</p>` : ''
    }<h3>换一个组件</h3><p class="it-pick"><button type="button" class="it-chip" data-it-inside="" aria-pressed="false">全部组件${
      hasGraph() ? '（全局图）' : ''
    }</button> ${insideList()
      .map(
        (x) =>
          `<button type="button" class="it-chip${x.role === 'core' ? ' core' : x.role === 'external' ? ' ext' : ''}" data-it-inside="${esc(x.id)}" aria-pressed="${x.id === cid}">${esc(x.name)}</button>`,
      )
      .join(' ')}</p>`;
    html += `<h3>和当前步骤的关系</h3><p class="it-note">${
      hotList.length
        ? `图上的粗框是这一步的证据落点：${esc(stepRef)}「${esc(step.title)}」→ ${hotList.map((e) => `<b>${esc(e.name)}</b>`).join('、')}。`
        : `这一步的证据没有直接落在这个组件的实体上（相差超过 12 行），图上没有粗框：${esc(stepRef)}「${esc(step.title)}」。`
    } <button type="button" class="it-chip" data-it-m="${esc(owner.id)}" data-it-step="${Number(step.n)}">回到那一步 →</button></p>`;
    html += `<h3>包</h3><p class="it-note">${
      (ins.pk || []).length
        ? '对应左边的分包图。当前快照建了索引的包，可以在架构依赖图里打开。'
        : c.role === 'external'
          ? '外部系统，没有仓库里的包。'
          : '没有可列的包。'
    }</p>${(ins.pk || [])
      .map((pk) => {
        const links = [];
        const key = [pk.ts, pk.name].find((name) => name && ctx.packages.includes(name));
        if (key)
          links.push(
            `<button type="button" class="it-chip" data-it-pkg="${esc(key)}">架构依赖图 ↗</button>`,
            '<button type="button" class="it-chip" data-it-obj-pkg="' + esc(key) + '" title="这个包的对象关系图">对象关系 ↗</button>',
          );
        else if (pk.name && fileByPath.has(pk.name))
          links.push(evBtn({ p: pk.name, l: 1 }, '打开文件 ↗', 'it-ev'));
        else if (c.role !== 'external') links.push('<span class="it-note">当前快照没有这个包的依赖索引</span>');
        return `<div class="it-pkrow"><div class="it-t"><code>${esc(pk.name)}</code><span class="it-meta">${esc(
          [pk.files ? `${pk.files} 个文件` : '', pk.lines ? `${wan(pk.lines)} 行` : ''].filter(Boolean).join(' · '),
        )}</span></div>${pk.what ? `<p>${esc(pk.what)}</p>` : ''}${
          (pk.subs || []).length
            ? `<p class="it-subs">${pk.subs.map((x) => `${esc(x.name)} ${x.lines ? wan(x.lines) : ''}`.trim()).join(' · ')}</p>`
            : ''
        }${links.length ? `<p class="it-links">${links.join(' ')}</p>` : ''}</div>`;
      })
      .join('')}`;
    html +=
      '<h3>实体</h3><p class="it-note">对应左边的实体图。带底色的表是这个组件持有的状态；其余是做决定的代码。每一张卡片都点得到定义处。表和其他组件之间的关系（外键、代码约定）画在全局图上。</p>';
    html += (ins.ents || [])
      .map((ent) => {
        const file = fileByPath.get(ent.at.p);
        const objLink =
          ent.obj && file && file.pkg && ctx.packages.includes(file.pkg)
            ? `<button type="button" class="it-ev" data-it-obj="${esc(ent.obj)}" title="在架构依赖图里定位到它">对象关系 ↗</button>`
            : '';
        const mapLink =
          ent.kind === '表' && hasGraph() && validSelection(ent.name)
            ? ` <button type="button" class="it-chip" data-it-t="${esc(ent.name)}">在全局图上看它的关系 →</button>`
            : '';
        return `<div class="it-card it-ent-card${isHot(ent) ? ' sel' : ''}" data-path="${esc(ent.at.p)}"><div class="it-t"><b><code>${esc(ent.name)}</code></b><span class="it-chip">${esc(
          ent.kind,
        )}</span>${isHot(ent) ? `<span class="it-chip core">第 ${step.n} 步碰到</span>` : ''}</div>${
          (ent.fields || []).length ? `<code class="it-size">${ent.fields.map(esc).join('　·　')}</code>` : ''
        }${ent.note ? `<p>${esc(ent.note)}</p>` : ''}<div class="it-evs">${evidence({ p: ent.at.p, l: ent.at.l, sym: ent.at.sym })}${objLink}${mapLink}</div></div>`;
      })
      .join('');
    if (hasGraph())
      html += `<p class="it-toc-row"><button type="button" class="it-chip" data-it-act="map">看全部组件的包与实体：全局图 →</button></p>`;
    // With no door to show, one sentence stands in place of the card that would list them.
    const doorList =
      (c.parts || []).length
        ? `<div class="it-card"><dl class="it-facts"><dt>前门</dt><dd>${doors(c)}</dd></dl></div>`
        : `<p class="it-note">${c.role === 'external' ? '外部系统，没有可以打开的前门。' : '还没有登记前门。'}</p>`;
    html += `<h3>然后才读代码</h3><p class="it-note">先读前门：进入这个组件最该先读的几个函数。再从机制页的「看这一步的代码」到 ⑦。</p>${doorList}<details class="it-skip"><summary>它在全景图上的角色：决定、持有、不变量、出场</summary><div class="it-card it-mt">${conceptFacts(c)}</div></details><p class="it-hint">这一页只列了机制经过的包和实体。完整的包依赖在「架构依赖」里，对象关系在包的「对象」视图里。</p>`;
    return html;
  }

  // ---------- the third page without a component: the global map and its right pane ----------
  function crossRows(list, sel) {
    return list.map((r) => ({
      key: `${r.a}|${r.b}`,
      n: 0,
      other: r.a === sel ? r.b : r.a,
      link: r.self ? '' : `data-it-t="${esc(r.a === sel ? r.b : r.a)}"`,
      title: (conceptById.get(owners[r.a === sel ? r.b : r.a]) || {}).name || '',
      kind: r.fk ? '外键' : '代码约定',
      fk: Boolean(r.fk),
      cols: r.t,
      ev: r.ev || [r.at],
    }));
  }
  function relRows(title, rows) {
    if (!rows.length) return '';
    return `<h4 class="it-gap-l">${esc(title)}<span class="it-note">　${rows.length} 条</span></h4>${rows
      .map(
        (r) =>
          `<div class="it-relrow"${r.key ? ` data-e="${esc(r.key)}"` : ''}><span class="it-num">${r.n || ''}</span>${
            r.link
              ? `<button type="button" class="it-chip${r.table ? ' tbl' : ''}" ${r.link} title="${esc(r.title || '')}"><code>${esc(r.other)}</code></button>`
              : `<span class="it-chip tbl"><code>${esc(r.other)}</code></span>`
          }<span class="it-chip${r.kind ? (r.fk ? ' core' : r.fk === false ? ' ext' : '') : ''}">${esc(r.kind || '')}</span><span class="it-cols">${esc(
            r.cols,
          )}</span><span class="it-evs">${(r.ev || []).map(evidence).join('')}</span></div>`,
      )
      .join('')}`;
  }
  function mapPaneHtml() {
    const sel = S.t;
    const withTables = concepts.filter((c) => tablesOf(c.id).length);
    const back = '<p class="it-back tight"><button type="button" class="it-chip" data-it-t="">← 返回总览</button></p>';
    const zoomBtn = '<button type="button" class="it-chip" data-it-act="zoomfocus">在图上放大看它</button> ';
    if (!sel) {
      const crossFk = graphRels.filter((r) => r.fk && !r.self && owners[r.a] !== owners[r.b]).length;
      const crossConv = graphRels.filter((r) => !r.fk && !r.self && owners[r.a] !== owners[r.b]).length;
      return `<p class="it-kicker">${esc(KICK[2])}</p><h2>全局图：所有组件的表</h2><p class="it-sub">${esc(graph.note || '')}</p><div class="it-tiles">` +
        `<div class="it-tile"><b>${graphTables.length}${graph.stat && graph.stat.tables ? ` / ${fmt(graph.stat.tables)}` : ''}</b><span>张表在图上${
          graph.stat && graph.stat.tables ? ' / 数据库里一共' : ''
        }</span></div>` +
        `<div class="it-tile"><b>${crossFk}</b><span>条外键跨组件，画在图上${
          graph.stat && graph.stat.fkEdges ? `（共 ${fmt(graph.stat.fkEdges)} 条）` : ''
        }</span></div>` +
        `<div class="it-tile"><b>${crossConv}</b><span>条代码约定跨组件，画在图上${
          graph.stat && graph.stat.convEdges ? `（共 ${fmt(graph.stat.convEdges)} 条）` : ''
        }</span></div>` +
        `<div class="it-tile"><b>${withTables.length} + ${concepts.length - withTables.length}</b><span>个组件有自己的表 + 没有的</span></div></div>` +
        (graph.how ? `<details class="it-skip"><summary>这张图怎么来的</summary><p class="it-note">${esc(graph.how)}</p></details>` : '') +
        `<h3>有表的组件</h3>${withTables
          .map(
            (c) =>
              `<div class="it-card"><div class="it-t"><b>${esc(c.name)}</b>${roleChip(c.role)}<span class="it-note">${tablesOf(c.id).length} 张表</span></div><p class="it-toc-row it-mt-s">${tablesOf(
                c.id,
              )
                .map((n) => `<button type="button" class="it-chip tbl" data-it-t="${esc(n)}"><code>${esc(n)}</code></button>`)
                .join(' ')}</p><p class="it-toc-row"><button type="button" class="it-chip" data-it-t="r:${esc(c.id)}">在图上看这个组件 →</button>${hasInside(c.id) ? `<button type="button" class="it-chip" data-it-inside="${esc(c.id)}">③ 进它的包与实体页 →</button>` : ''}</p></div>`,
          )
          .join('')}${concepts.length > withTables.length ? `<h3>没有自己的表的组件</h3><p class="it-pick">${concepts
          .filter((c) => !tablesOf(c.id).length)
          .map((c) => `<button type="button" class="it-chip${c.role === 'core' ? ' core' : c.role === 'external' ? ' ext' : ''}" data-it-t="r:${esc(c.id)}">${esc(c.name)}</button>`)
          .join(' ')}</p>` : ''}`;
    }
    if (sel.startsWith('r:')) {
      const c = conceptById.get(sel.slice(2));
      const ins = insideOf(c.id) || {};
      const code = (ins.ents || []).filter((e) => e.kind !== '表');
      const tables = tablesOf(c.id);
      const pks = ins.pk || [];
      return `${back}<h3>${esc(c.name)}</h3><div class="it-chip-row">${roleChip(c.role)}<span class="it-chip">${esc(CONF.code)}</span></div><p class="it-sub">${esc(c.job)}</p>` +
        `<h4 class="it-gap-l">表</h4>${
          tables.length
            ? `<p class="it-pick">${tables.map((n) => `<button type="button" class="it-chip tbl" data-it-t="${esc(n)}"><code>${esc(n)}</code></button>`).join(' ')}</p>`
            : `<p class="it-note">${bareNote(c.id)}</p>`
        }<h4 class="it-gap-l">包</h4>${
          pks.length
            ? pks
                .map(
                  (pk) =>
                    `<div class="it-pkrow"><div class="it-t"><code>${esc(pk.name)}</code><span class="it-meta">${esc(
                      [pk.files ? `${pk.files} 个文件` : '', pk.lines ? `${wan(pk.lines)} 行` : ''].filter(Boolean).join(' · '),
                    )}</span></div>${pk.what ? `<p>${esc(pk.what)}</p>` : ''}</div>`,
                )
                .join('')
            : '<p class="it-note">没有代码包。</p>'
        }<h4 class="it-gap-l">代码里的实体</h4>${
          code.length
            ? code
                .map(
                  (e) =>
                    `<div class="it-card" data-path="${esc(e.at.p)}"><div class="it-t"><b><code>${esc(e.name)}</code></b><span class="it-chip">${esc(e.kind)}</span></div>${
                      e.note ? `<p>${esc(e.note)}</p>` : ''
                    }<div class="it-evs">${evidence(e.at)}</div></div>`,
                )
                .join('')
            : '<p class="it-note">没有。</p>'
        }<p class="it-toc-row">${zoomBtn}${hasInside(c.id) ? `<button type="button" class="it-chip" data-it-inside="${esc(c.id)}">③ 进这个组件的包与实体页 →</button>` : ''}</p><details class="it-skip"><summary>它在全景图上的角色：决定、持有、不变量、出场</summary><div class="it-card it-mt">${conceptFacts(c)}</div></details>`;
    }
    if (sel.startsWith('e:')) {
      const [a, b] = sel.slice(2).split('|');
      const rel = graphRels.find((r) => r.a === a && r.b === b);
      if (!rel) return `${back}<p class="it-note">图上没有这条关系。</p>`;
      const ownerBtn = (name) => `<button type="button" class="it-chip" data-it-t="r:${esc(owners[name])}">${esc(conceptById.get(owners[name]).name)}</button>`;
      return `${back}<h3>一条${rel.self ? '指向自己的' : ''}关系</h3><div class="it-hop big"><button type="button" class="it-chip tbl" data-it-t="${esc(rel.a)}"><code>${esc(
        rel.a,
      )}</code></button><i>›</i><span class="it-v">${esc(rel.t)}</span><i>›</i><button type="button" class="it-chip tbl" data-it-t="${esc(rel.b)}"><code>${esc(
        rel.b,
      )}</code></button></div><p class="it-sub it-mt">${
        rel.fk
          ? '外键。数据库强制：这一列的值必须是那张表里存在的一行，删除和更新按定义里的规则处理。'
          : '代码约定。这一列存的是另一张表的主键，但表上没有外键，数据库不强制，靠应用代码维护。'
      }</p><dl class="it-facts"><dt>属于</dt><dd>${ownerBtn(rel.a)}${rel.self ? '' : ` ${ownerBtn(rel.b)}`}</dd><dt>出处</dt><dd class="it-evs">${(
        rel.ev || [rel.at]
      )
        .map(evidence)
        .join('')}</dd></dl><p class="it-toc-row">${zoomBtn}</p>`;
    }
    const ent = tableEnt(sel);
    const owner = conceptById.get(owners[sel]);
    if (!owner || !(mapApi && mapApi.rects[sel])) return `${back}<p class="it-note">图上没有这张表。</p>`;
    const tr = tableRels(sel);
    let n = 0;
    const numbered = (list) => crossRows(list, sel).map((r) => ({ ...r, n: ++n }));
    const ents = insideOf(owner.id)?.ents || [];
    const inner = crossRows(tr.inner, sel)
      .map((r) => ({ ...r, title: '在图上看这张表' }))
      .concat(
        (insideOf(owner.id)?.rels || [])
          .filter((r) => ent && (r.a === ent.id || r.b === ent.id))
          .map((r) => {
            const oid = r.a === ent.id ? r.b : r.a;
            const oe = ents.find((x) => x.id === oid);
            if (!oe) return null;
            return {
              other: oe.name,
              table: oe.kind === '表',
              link: oe.kind === '表' ? `data-it-t="${esc(oe.name)}"` : `data-it-inside="${esc(owner.id)}"`,
              title: oe.kind === '表' ? '在图上看这张表' : `在${owner.name}的包与实体页里`,
              kind: oe.kind,
              cols: r.t,
              ev: [oe.at],
            };
          })
          .filter(Boolean),
      );
    // Where the table is defined: the graph names it, and failing that the entity list of its component.
    const at = (graphTables.find((t) => t.name === sel) || {}).at || (ent && ent.at);
    return `${back}<h3><code>${esc(sel)}</code></h3><div class="it-chip-row"><span class="it-chip core">表</span> 属于 <button type="button" class="it-chip" data-it-t="r:${esc(
      owner.id,
    )}">${esc(owner.name)}</button></div>${
      ent
        ? `${(ent.fields || []).length ? `<code class="it-size">${ent.fields.map(esc).join('　·　')}</code>` : ''}${ent.note ? `<p class="it-sub">${esc(ent.note)}</p>` : ''}`
        : ''
    }<div class="it-evs">${at ? evidence({ ...at, sym: 'CREATE TABLE' }) : ''}</div>` +
      `<h4 class="it-gap-l">跨组件的关系</h4><p class="it-note">图上这条表的线带编号，下面的编号和它一一对应。</p>` +
      relRows('它指向', numbered(tr.outs)) +
      relRows('指向它', numbered(tr.ins)) +
      relRows('指向自己', numbered(tr.selves)) +
      relRows('组件内部（不画线）', inner) +
      '<p class="it-note">图上只画跨组件的线。和同一个组件里其他表的关系、和这个组件代码的关系都不画线，只列在这里，画在它自己的包与实体页上。</p>' +
      `<p class="it-toc-row">${zoomBtn}${hasInside(owner.id) ? `<button type="button" class="it-chip" data-it-inside="${esc(owner.id)}">③ 在包与实体页里看 ${esc(owner.name)} →</button>` : ''}<button type="button" class="it-chip" data-it-t="r:${esc(
        owner.id,
      )}">这个组件在图上 →</button></p>`;
  }

  // ---------- the fourth page: one mechanism, step by step ----------
  function mechanismHtml() {
    const m = mechById.get(S.m);
    const meta = mechMeta.get(S.m);
    if (S.c)
      return `<p class="it-back"><button type="button" class="it-chip" data-it-act="back">← 返回步骤列表</button></p>${conceptCard(conceptById.get(S.c), true)}`;
    const from = unique((m.reuse || []).map((r) => r.m));
    // No heading above the list, as in the prototype: the crumb and the bar name the mechanism, and the steps
    // start level with the top of the picture beside them. The mechanism's question is not shown on this page.
    let html = from.length
      ? `<p class="it-note it-mt-s">带虚线圆的是从${from.map((id) => `机制 ${mechRef(mechById.get(id))}`).join('、')}原样借来的步骤：路和那边一模一样，这里只列出来，不重写。展开能看到同一段说明和同一批证据。</p>`
      : '';
    html += `<ol class="it-steps">${meta.seq
      .map((item) => {
        const own = stepOf(m, item.own);
        const on = item.own === S.step && String(item.borrow ? item.borrow.n : '') === S.b;
        if (!item.borrow)
          return `<li class="${on ? 'on' : ''}"><div class="it-bead">${own.n}</div><div class="it-sbody"><button type="button" class="it-step-btn" data-it-step="${
            own.n
          }" aria-expanded="${on}"><b>${esc(own.title)}</b></button>${hopText(own)}${on ? stepDetail(own) : ''}</div></li>`;
        const src = mechById.get(item.borrow.m);
        const os = stepOf(src, item.borrow.n);
        return `<li class="borrow${on ? ' on' : ''}"><div class="it-bead" title="借来的步骤：机制 ${mechRef(src)} 第 ${
          item.borrow.n
        } 步">${item.borrow.n}</div><div class="it-sbody"><button type="button" class="it-step-btn" data-it-step="${own.n}" data-it-b="${item.borrow.n}" aria-expanded="${on}"><b><span class="it-same">借 ${mechRef(src)} 第 ${item.borrow.n} 步</span>${esc(os.title)}</b></button>${hopText(os)}${
          on ? `<p class="it-note it-mt-s">这一步和机制 ${mechTitle(src)}的第 ${item.borrow.n} 步是同一处代码。</p>${stepDetail(os)}` : ''
        }</div></li>`;
      })
      .join('')}${m.steps
      .filter((x) => x.branch)
      .map((step) => {
        const on = step.n === S.step && !S.b;
        return `<li class="branch${on ? ' on' : ''}"><div class="it-bead">岔</div><div class="it-sbody"><button type="button" class="it-step-btn" data-it-step="${
          step.n
        }" aria-expanded="${on}"><b>如果：${esc(step.title)}</b></button>${hopText(step)}${on ? stepDetail(step) : ''}</div></li>`;
      })
      .join('')}</ol>`;
    if (m.takeaway) html += `<p class="it-takeaway"><b>读完记住一句：</b>${esc(m.takeaway)}</p>`;
    html += '<p class="it-hint">点图上的框看组件卡片，从卡片可以进去看包与实体。<kbd>←</kbd> <kbd>→</kbd> 按顺序走过每一步，借来的步骤也会走到。</p>';
    return html;
  }

  // ---------- the seventh page: the code of the step in view ----------
  // A cited file is read through the symbols this step touches; the rest of its symbols are one fold away.
  function symbolFilter(path, anchors) {
    const file = fileByPath.get(path);
    if (!file) return '';
    const symbols = file.symbols || [];
    if (!symbols.length)
      return '<p class="it-evrow-note">当前快照没有为这个文件建立符号索引，这一步只能按行定位。</p>';
    const hit = new Set();
    for (const ev of anchors) {
      const line = Number(ev.l);
      let inner = -1;
      let before = -1;
      symbols.forEach(([name, start, , end], i) => {
        if (start <= line && line <= (end || start) && (inner < 0 || start > symbols[inner][1])) inner = i;
        if (start <= line && (before < 0 || start > symbols[before][1])) before = i;
        if (ev.sym && (name === ev.sym || name.endsWith(`.${ev.sym}`))) hit.add(i);
      });
      hit.add(inner >= 0 ? inner : before);
    }
    hit.delete(-1);
    const rest = symbols.map((_, i) => i).filter((i) => !hit.has(i));
    const btn = (i) =>
      `<button type="button" class="it-chip it-sym" data-it-symbol="${file.id}:${i}" title="打开这个符号的定义"><code>${esc(symbols[i][0])}</code> · L${Number(
        symbols[i][1],
      )}</button>`;
    return `<div class="it-syms">${hit.size ? `<span class="it-label">这一步用到</span>${[...hit].sort((a, b) => symbols[a][1] - symbols[b][1]).map(btn).join('')}` : ''}${
      rest.length
        ? `<details class="it-skip it-sym-more"><summary>这个文件另有 ${rest.length} 个符号，与这一步无关</summary><div class="it-syms-list">${rest.map(btn).join('')}</div></details>`
        : ''
    }</div>`;
  }
  function codeHtml() {
    const step = curStep();
    const owner = ownerOf.get(step);
    const br = borrowed();
    let html = `<p class="it-kicker">${esc(KICK[6])}</p><h2>这一步的代码</h2><p class="it-sub">${esc(mechTitle(owner))} · 第 ${step.n} 步 · ${esc(step.title)}</p>`;
    if (br) html += `<p class="it-note it-mt-s">这一步是从机制 ${mechRef(owner)} 借到机制 ${mechRef(mechById.get(S.m))} 里的，代码是同一处。</p>`;
    html += `<p class="it-note it-mt-s">${hopText(step)}</p>`;
    const byPath = new Map();
    for (const ev of step.evidence || []) {
      if (!byPath.has(ev.p)) byPath.set(ev.p, []);
      byPath.get(ev.p).push(ev);
    }
    if (byPath.size)
      html += `<h3>先读这几处</h3>${[...byPath]
        .map(([path, list]) => `${list.map(evRow).join('')}${symbolFilter(path, list)}`)
        .join('')}`;
    html +=
      '<h3>这一步经过的组件</h3><p class="it-note">读完上面的几处之后，先看每个组件由哪些包和实体组成，再从上面这些符号进入。</p>';
    for (const id of actors(step)) {
      const c = conceptById.get(id);
      html += `<div class="it-card"><div class="it-t"><b>${esc(c.name)}</b>${roleChip(c.role)}</div>${
        hasInside(id) ? `<p class="it-toc-row"><button type="button" class="it-chip" data-it-act="inside-step" data-it-c="${esc(id)}">③ 看它的包与实体 →</button></p>` : ''
      }<dl class="it-facts"><dt>前门</dt><dd>${doors(c)}</dd></dl></div>`;
    }
    if (step.skip)
      html += `<details class="it-skip"><summary>先不用读：这一步之外的东西</summary><p class="it-note">${esc(step.skip)}</p></details>`;
    html += '<p class="it-hint">点一处证据直接打开那一行。托管的项目页还可以打开固定提交里的完整文件。</p>';
    return html;
  }

  /* ---------- the fifth and sixth pages: the list is the main thing, the big picture is optional ---------- */
  // Default: a sticky index on the left and a wide reading column. Every rule and decision carries a small
  // picture of the overview with its own boxes lit. 「在大图上看这些框」 puts the overview beside the list instead.
  function mini(ids, label) {
    return `<svg class="it-mini" viewBox="0 0 ${Number(D.canvas.w)} ${Number(D.canvas.h)}" role="img" aria-label="${esc(label || '')}">${D.loci
      .map(
        (l) =>
          `<rect class="ml" x="${Number(l.x)}" y="${Number(l.y)}" width="${Number(l.w)}" height="${Number(l.h)}" rx="8"/>`,
      )
      .join('')}${concepts
      .map(
        (c) =>
          `<rect class="mb${ids.includes(c.id) ? ' lit' : ''}" x="${Number(c.box.x)}" y="${Number(c.box.y)}" width="${Number(c.box.w)}" height="${Number(
            c.box.h,
          )}" rx="5"><title>${esc(c.name)}</title></rect>`,
      )
      .join('')}</svg>`;
  }
  // The boxes that stay lit while nothing is hovered: the current topic's rules, or the open decision.
  function baseLit() {
    if (S.stage === 5) {
      const topic = topicById.get(S.x) || topics[0];
      return topic ? unique(topic.items.filter((it) => !S.cf || it.where.includes(S.cf)).flatMap((it) => it.where)) : [];
    }
    return decById.has(S.d) ? decMeta.get(decById.get(S.d)).comps : [];
  }
  // The two ways to read these pages: as a list, where every line carries a small picture; or beside the
  // overview, which carries the position. The switch stands at the top both ways, with the way in use
  // marked, so that the way back is where the way in was.
  function viewSwitch() {
    if (S.stage !== 5 && S.stage !== 6) return '';
    const graphMode = S.lay === 'graph';
    return `<span class="it-seg" role="group" aria-label="清单还是大图"><button type="button" class="it-seg-btn" data-it-lay="" aria-pressed="${!graphMode}" title="清单：左边是目录，每一条旁边带一张小图">清单</button><button type="button" class="it-seg-btn" data-it-lay="graph" aria-pressed="${graphMode}" title="大图：左边是全景图，右边只留当前这一组">大图</button></span>`;
  }
  function filterTools(kind, graphMode) {
    const ids = kind === 'rules' ? ruleComps : decComps;
    // Next to the overview the first thing in this row is the way back to the list.
    return `<div class="it-tools">${graphMode ? '<button type="button" class="it-chip back" data-it-lay="" title="回到清单：左边是目录，每一条旁边带一张小图（Esc）">← 回到清单</button><span class="it-sep"></span>' : ''}<span class="it-label">按组件筛</span><button type="button" class="it-chip" data-it-cf="" aria-pressed="${!S.cf}">全部</button> ${ids
      .map((id) =>
        compChip(id, `data-it-cf="${esc(id)}" aria-pressed="${S.cf === id}" title="只看这个组件参与的"`),
      )
      .join('')}<span class="it-sep"></span>${
      kind === 'rules' && !graphMode
        ? `<button type="button" class="it-chip tool" data-it-mx="1" aria-pressed="${S.mx}">规则 × 组件 矩阵</button><span class="it-sep"></span>`
        : ''
    }${graphMode ? '' : '<button type="button" class="it-chip tool" data-it-lay="graph" aria-pressed="false" title="左边换成全景图，看这些框各在哪里">在大图上看这些框</button>'}</div>`;
  }
  function listShell(indexHtml, pageHtml) {
    if (S.lay === 'graph') {
      if (shell !== 'work') buildWork();
      right.innerHTML = indexHtml + pageHtml;
    } else {
      dropShell();
      shell = 'list';
      body.innerHTML = `<div class="it-work list"><aside class="it-index" aria-label="目录"><div class="it-crumb"></div>${indexHtml}</aside><div class="it-page">${pageHtml}</div></div>`;
      q('.it-index .it-crumb').innerHTML = crumbText() + (indexHtml ? viewSwitch() : '');
    }
    // Resting on a card lights its boxes on the overview, where that is drawn.
    for (const card of qa('.it-dec')) {
      card.onmouseenter = () => litConcepts(decMeta.get(decById.get(card.dataset.itD)).comps);
      card.onmouseleave = () => litConcepts(baseLit());
      card.onkeydown = (event) => {
        if (event.target !== card || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        go({ d: S.d === card.dataset.itD ? '' : card.dataset.itD });
      };
    }
    for (const card of qa('.it-rule')) {
      const ids = (card.dataset.ids || '').split(',').filter(Boolean);
      card.onmouseenter = () => litConcepts(ids);
      card.onmouseleave = () => litConcepts(baseLit());
    }
  }
  // Scrolling the page moves the mast away, and so changes the height of a pane that ends at the bottom of the window.
  function onScroll() {
    syncTop();
    spy();
  }
  // The index follows the page: the group under the reader's eyes is the one marked.
  function spy() {
    if ((S.stage !== 5 && S.stage !== 6 && S.stage !== 8) || S.lay === 'graph' || S.mx) return;
    const index = q('.it-index .it-toc');
    if (!index) return;
    const top = topOffset() + 120;
    const sections = qa(S.stage === 6 ? '.it-dgroup' : '.it-topic');
    let best = '';
    let bestTop = -Infinity;
    for (const section of sections) {
      const at = section.getBoundingClientRect().top;
      const key = section.dataset.itX || section.dataset.itG || section.dataset.itK;
      if (at <= top && at > bestTop) {
        bestTop = at;
        best = key;
      }
    }
    if (!best && sections.length) {
      const first = sections[0].dataset;
      best = first.itX || first.itG || first.itK;
    }
    for (const li of qa('li', index)) li.classList.toggle('on', (li.dataset.itKey || '') === best);
    const on = q('li.on', index);
    if (!on) return;
    const box = on.getBoundingClientRect();
    const pane = index.getBoundingClientRect();
    if (box.top < pane.top || box.bottom > pane.bottom) index.scrollTop += box.top - pane.top - index.clientHeight / 2;
  }
  // One line of the index: a button of its own, so that the index can be walked with the keyboard.
  function tocItem(key, title, count, on, empty) {
    return `<li class="${on ? 'on' : ''}" data-it-key="${esc(key.id)}"${empty ? ' data-empty="1"' : ''}><button type="button" class="it-toc-btn" data-it-${key.type}="${esc(
      key.id,
    )}"><b>${key.mark ? `<i>${esc(key.mark)}</i>` : ''}${esc(title)}</b><span>${esc(count)}</span></button></li>`;
  }
  function matrixHtml() {
    return `<div class="it-matrix-wrap"><table class="it-matrix"><thead><tr><th class="sticky"><span class="it-cap">规则（${rules.length} 条，分 ${topics.length} 组）</span></th>${ruleComps
      .map(
        (id) =>
          `<th><button type="button" class="it-mh" data-it-cf="${esc(id)}" title="${esc(`${conceptById.get(id).name}：只看它参与的规则`)}"><span>${esc(
            conceptById.get(id).name,
          )}</span></button></th>`,
      )
      .join('')}</tr></thead><tbody>${topics
      .map((t, ti) => {
        const head = `<tr class="grp"><td class="sticky" colspan="${ruleComps.length + 1}">${ti + 1}　${esc(t.title)}</td></tr>`;
        return (
          head +
          t.items
            .map(
              (it, i) =>
                `<tr><td class="sticky"><button type="button" data-it-goto="it-r-${esc(t.id)}-${i}" title="${esc(it.t)}">${ti + 1}.${i + 1}　${esc(
                  it.t.length > 26 ? `${it.t.slice(0, 26)}…` : it.t,
                )}</button></td>${ruleComps.map((id) => `<td class="${it.where.includes(id) ? 'it-dot' : ''}"></td>`).join('')}</tr>`,
            )
            .join('')
        );
      })
      .join('')}</tbody></table><p class="it-note">一行是一条规则，一列是一个组件。点列头只看这个组件参与的规则，点一行回到那条规则。</p></div>`;
  }
  function ruleCard(r, num) {
    const it = r.it;
    const at = it.at ? mechById.get(it.at.m) : null;
    const step = it.at ? stepOf(at, it.at.n) : null;
    const ids = esc(it.where.join(','));
    return `<article class="it-rule" id="it-r-${esc(r.topic.id)}-${r.k}" data-ids="${ids}"><div class="it-rb"><div class="it-rt"><span class="it-rn">${num}.${r.k + 1}</span><b>${esc(
      it.t,
    )}</b></div><div class="it-where-row">${it.where.map((id) => compChip(id, 'data-it-cf')).join('')}</div><div class="it-evs">${(it.ev || [])
      .map(evidence)
      .join('')}</div>${
      at && step
        ? `<div class="it-toc-row"><button type="button" class="it-chip" data-it-m="${esc(at.id)}" data-it-step="${Number(step.n)}">${esc(mechLabel(at, step.n))} →</button></div>`
        : ''
    }</div><button type="button" class="it-mini-wrap" data-it-mini="1" data-it-x="${esc(r.topic.id)}" data-ids="${ids}" title="这些框在全景图上的位置。点开，到大图旁边读">${mini(
      it.where,
      '这条规则涉及的框',
    )}</button></article>`;
  }
  function renderRulesList() {
    if (!topics.length) return listShell('', emptyPage(5, '还没有整理出横切规则。'));
    const graphMode = S.lay === 'graph';
    const cf = S.cf;
    const rows = rules.filter((r) => !cf || r.it.where.includes(cf));
    const counts = {};
    for (const r of rows) counts[r.topic.id] = (counts[r.topic.id] || 0) + 1;
    const cur = topicById.get(S.x) || topics[0];
    const chip = (t) =>
      `<button type="button" class="it-mech topic${t.id === cur.id ? ' on' : ''}" data-it-x="${esc(t.id)}" aria-pressed="${t.id === cur.id}">${esc(t.title)}</button> `;
    const indexHtml = graphMode
      ? `<div class="it-indexrow"><span class="it-label">主题</span>${topics.map(chip).join('')}</div>`
      : `<h2 class="it-ih">横切概念</h2><p class="it-note">${cf ? `筛出 ${rows.length} 条` : `${rules.length} 条规则`}，分 ${topics.length} 组。点一组跳过去。</p><ol class="it-toc">${topics
          .map((t) => {
            const n = counts[t.id] || 0;
            return tocItem(
              { type: 'x', id: t.id, mark: '' },
              t.title,
              cf ? `${n}/${t.items.length}` : String(n),
              t.id === cur.id,
              !n,
            );
          })
          .join('')}</ol><p class="it-hint"><kbd>←</kbd> <kbd>→</kbd> 换一组</p>`;
    const shown = graphMode ? topics.filter((t) => t.id === cur.id) : topics;
    const page =
      `<div class="it-page-inner"><p class="it-kicker">${esc(KICK[4])}</p><h1>横切概念：要几个框一起守的规则</h1><p class="it-sub">${esc((D.crosscut && D.crosscut.note) || '')}</p>` +
      filterTools('rules', graphMode) +
      (S.mx && !graphMode
        ? matrixHtml()
        : shown
            .map((t) => {
              const mine = rows.filter((r) => r.topic === t);
              return `<section class="it-topic" id="it-x-${esc(t.id)}" data-it-x="${esc(t.id)}"><h2><span class="it-num">${topics.indexOf(t) + 1}</span>${esc(
                t.title,
              )}<span class="it-count">${mine.length ? `${mine.length} 条` : ''}</span></h2>${t.question ? `<p class="it-question">${esc(t.question)}</p>` : ''}${
                mine.length
                  ? `<p class="it-who"><span>一起守</span>${unique(mine.flatMap((r) => r.it.where))
                      .map((id) => compChip(id, 'data-it-cf'))
                      .join('')}</p>`
                  : cf
                    ? '<p class="it-note">这个组件不出现在这一组里。</p>'
                    : ''
              }${mine.map((r) => ruleCard(r, topics.indexOf(t) + 1)).join('')}</section>`;
            })
            .join('')) +
      '</div>';
    listShell(indexHtml, page);
    spy();
  }
  function decCard(x, num, miniToo) {
    const on = x.id === S.d;
    const why = decWhy(x);
    const kind = why.text ? `<span class="it-chip${why.src === 'doc' ? ' doc' : ''}">${esc(CONF[why.src] || why.src)}</span>` : `<span class="it-chip why">${esc(CONF.none)}</span>`;
    return `<article class="it-dec${on ? ' open sel' : ''}" data-it-d="${esc(x.id)}" tabindex="0" aria-expanded="${on}" id="it-dec-${esc(x.id)}"><div class="it-db"><div class="it-rt"><span class="it-rn">${num}</span><b>${esc(
      x.t,
    )}</b>${kind}</div><p class="it-alt"><span>代价</span>${esc(x.alt)}</p>${
      on
        ? `<dl class="it-dc"><dt>为什么</dt><dd>${why.text ? esc(why.text) : '<span class="it-note">我没有找到写出理由的地方。</span>'}</dd><dt>出现在</dt><dd>${x.at
            .map((a) => {
              const m = mechById.get(a.m);
              return `<button type="button" class="it-chip" data-it-m="${esc(m.id)}" data-it-step="${Number(a.n)}">${esc(mechLabel(m, a.n))}</button> `;
            })
            .join('')}</dd><dt>证据</dt><dd class="it-evs">${(x.ev || []).map(evidence).join('')}</dd></dl>`
        : '<p class="it-more">点开看为什么、证据和它出现在哪一步</p>'
    }</div>${
      miniToo
        ? `<button type="button" class="it-mini-wrap" data-it-mini="1" data-it-d="${esc(x.id)}" data-ids="${esc(decMeta.get(x).comps.join(','))}" title="这个决定涉及的框在全景图上的位置。点开，到大图旁边读">${mini(
            decMeta.get(x).comps,
            '这个决定涉及的框',
          )}</button>`
        : ''
    }</article>`;
  }
  function renderDecisionsList() {
    if (!decisions.length) return listShell('', emptyPage(6, '还没有整理出设计决策。'));
    const graphMode = S.lay === 'graph';
    const cf = S.cf;
    const rows = decisions.filter((x) => !cf || decMeta.get(x).comps.includes(cf));
    const all = mechs.map((m) => ({ m, list: decisions.filter((x) => x.at[0].m === m.id) }));
    const groupsShown = all.map((g) => ({ ...g, list: g.list.filter((x) => rows.includes(x)) })).filter((g) => g.list.length);
    const cur = decById.has(S.d) ? decById.get(S.d).at[0].m : '';
    const chip = (g) =>
      `<button type="button" class="it-mech topic${g.m.id === cur ? ' on' : ''}" data-it-g="${esc(g.m.id)}" title="${esc(g.m.title)}">${esc(mechShort(g.m))} ${
        g.list.length
      }</button> `;
    const indexHtml = graphMode
      ? `<div class="it-indexrow"><span class="it-label">按机制</span>${groupsShown.map(chip).join('')}</div>`
      : `<h2 class="it-ih">设计决策</h2><p class="it-note">${cf ? `筛出 ${rows.length} 个` : `${decisions.length} 个决定`}，按它们出现的那条机制分组。点一组跳过去。</p><ol class="it-toc">${groupsShown
          .map((g) =>
            tocItem({ type: 'g', id: g.m.id, mark: g.m.mark || groupsShown.indexOf(g) + 1 }, g.m.title, String(g.list.length), g.m.id === cur, false),
          )
          .join('')}</ol><p class="it-hint"><kbd>←</kbd> <kbd>→</kbd> 上一个、下一个决定</p>`;
    const shown = graphMode ? groupsShown.filter((g) => g.m.id === cur) : groupsShown;
    const page =
      `<div class="it-page-inner"><p class="it-kicker">${esc(KICK[5])}</p><h1>设计决策：选了什么，放弃了什么，为什么</h1><p class="it-sub">${esc((D.decisions && D.decisions.note) || '')}</p>` +
      filterTools('decisions', graphMode) +
      (shown.length
        ? shown
            .map((g) => {
              const gi = groupsShown.indexOf(g);
              return `<section class="it-dgroup" id="it-g-${esc(g.m.id)}" data-it-g="${esc(g.m.id)}"><h2><span class="it-num">${esc(g.m.mark || gi + 1)}</span>${esc(
                g.m.title,
              )}<span class="it-count">${g.list.length} 个</span></h2><p class="it-question">${esc(g.m.question)}</p>${g.list
                .map((x, k) => decCard(x, `${gi + 1}.${k + 1}`, !graphMode))
                .join('')}</section>`;
            })
            .join('')
        : '<p class="it-note">这个组件不出现在任何决定里。</p>') +
      '</div>';
    listShell(indexHtml, page);
    spy();
  }

  // ---------- the eighth page: a list page like rules and decisions, about how far the picture can be trusted ----------
  function allAnchors() {
    const out = [];
    (function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (typeof node.p === 'string' && Number.isInteger(node.l)) out.push(node);
      Object.values(node).forEach(walk);
    })(D);
    for (const c of concepts) for (const part of c.parts || []) out.push({ p: part.door, l: part.l });
    return out;
  }
  function emptyPage(stage, note) {
    return `<div class="it-page-inner"><p class="it-kicker">${esc(KICK[stage - 1])}</p><h1>${esc(STAGES[stage - 1])}</h1><p class="it-sub">${esc(note)}</p><p class="it-toc-row"><button type="button" class="it-chip" data-it-stage="4">先去读机制 →</button></p></div>`;
  }
  // A plain sentence in a calibrate list: its first sentence is the title when it is short enough to be one.
  function calCard(x, num, warn) {
    const obj = typeof x !== 'string';
    let t;
    let d;
    if (obj) {
      t = x.t;
      d = x.d || '';
    } else {
      const cut = x.indexOf('。');
      t = cut > 0 && cut <= 36 ? x.slice(0, cut + 1) : '';
      d = t ? x.slice(cut + 1) : x;
    }
    const kind = warn || (obj && x.kind) || '';
    return `<article class="it-rule cal"><div class="it-rb"><div class="it-rt"><span class="it-rn">${num}</span>${t ? `<b>${esc(t)}</b>` : ''}${
      kind ? `<span class="it-chip warn">${esc(kind)}</span>` : ''
    }</div>${d ? `<p>${esc(d)}</p>` : ''}${obj && (x.ev || []).length ? `<div class="it-evs">${x.ev.map(evidence).join('')}</div>` : ''}</div></article>`;
  }
  function renderCalibrate() {
    let total = 0;
    let withWhy = 0;
    let borrowedN = 0;
    const src = { comment: 0, doc: 0, code: 0 };
    for (const m of mechs) {
      borrowedN += (m.reuse || []).length;
      for (const step of m.steps) {
        total++;
        if (step.why) {
          withWhy++;
          src[step.whySrc || 'code']++;
        }
      }
    }
    const anchors = unique(allAnchors().map((a) => `${a.p}:${a.l}`));
    const files = unique(anchors.map((a) => a.replace(/:\d+$/, '')));
    let entities = 0;
    for (const ins of Object.values(D.inside || {})) entities += (ins.ents || []).length;
    const fk = graphRels.filter((r) => r.fk).length;
    const conv = graphRels.length - fk;
    const secs = calibrate
      ? [
          { id: 'open', t: calibrate.openTitle || '还没弄清的', list: calibrate.open || [] },
          { id: 'wrong', t: calibrate.wrongTitle || '写错后改正的', list: calibrate.wrong || [] },
          { id: 'drift', t: calibrate.driftTitle || '文档与代码不一致的', list: calibrate.drift || [], warn: '文档与代码不一致' },
          { id: 'recon', t: '图与代码的对账', list: calibrate.reflexion || [], note: calibrate.reflexionNote || '' },
        ]
      : [];
    const tiles = [
      [String(mechs.length), `条机制，${total} 个步骤${borrowedN ? `，另有 ${borrowedN} 步是从别的机制借来的` : ''}`],
      [fmt(anchors.length), `处证据，落在 ${fmt(files.length)} 个文件`],
      [`${withWhy}/${total}`, '步写得出「为什么」'],
      [fmt(entities), `个实体，${rules.length} 条横切规则，${decisions.length} 个决定`],
    ];
    if (hasGraph()) {
      const all = graph.stat && graph.stat.tables ? `/${fmt(graph.stat.tables)}` : '';
      tiles.push([`${graphTables.length}${all}`, `张表画在全局图上，${concepts.length} 个框`]);
      tiles.push([`${fk} + ${conv}`, `条关系：${fk} 条外键，${conv} 条代码约定（表上没有外键）`]);
    }
    const indexHtml = `<h2 class="it-ih">校准</h2><p class="it-note">这一页回答「这张图可信吗」。先看数字，再看每一类是怎么来的。</p><ol class="it-toc">${tocItem(
      { type: 'k', id: 'num' },
      '这张解读的数字',
      `${tiles.length} 项`,
      false,
      false,
    )}${tocItem({ type: 'k', id: 'ev', mark: 1 }, '证据说明什么、不说明什么', '', false, false)}${secs
      .map((x, i) =>
        tocItem({ type: 'k', id: x.id, mark: i + 2 }, x.t.length > 13 ? `${x.t.slice(0, 13)}…` : x.t, `${x.list.length} 条`, false, false),
      )
      .join('')}</ol><p class="it-hint">「为什么」写得出多少、哪些是读代码得出的解释、哪些文档和代码对不上，都在这里。读的时候带着这一页。</p>`;
    const page =
      `<div class="it-page-inner"><p class="it-kicker">${esc(KICK[7])}</p><h1>校准：这张图可信到什么程度</h1><p class="it-sub">${esc((calibrate && calibrate.note) || '')}</p>` +
      `<section class="it-topic" id="it-k-num" data-it-k="num"><div class="it-tiles">${tiles
        .map((tile) => `<div class="it-tile"><b>${tile[0]}</b><span>${esc(tile[1])}</span></div>`)
        .join('')}</div></section>` +
      `<section class="it-topic" id="it-k-ev" data-it-k="ev"><h2><span class="it-num">1</span>证据说明什么、不说明什么<span class="it-count"></span></h2><p class="it-note">每个步骤的「做什么」都读到了实现。但「为什么」这种东西代码本身不表达：${src.comment} 条来自注释，${src.doc} 条来自文档，${src.code} 条是我读代码得出的解释，其余 ${
        total - withWhy
      } 步我没有找到理由。这几类证据分开标出，不混成一个「已核实」。</p></section>` +
      (secs.length
        ? secs
            .map(
              (x, i) =>
                `<section class="it-topic" id="it-k-${x.id}" data-it-k="${x.id}"><h2><span class="it-num">${i + 2}</span>${esc(x.t)}<span class="it-count">${
                  x.list.length
                } 条</span></h2>${x.note ? `<p class="it-note">${esc(x.note)}</p>` : ''}${x.list
                  .map((item, k) => calCard(item, `${i + 2}.${k + 1}`, x.warn))
                  .join('')}</section>`,
            )
            .join('')
        : '<p class="it-note">这份解读还没有记录校准条目：哪些还没弄清、哪些写错后改正过、文档和代码哪里对不上。</p>') +
      '</div>';
    listShell(indexHtml, page);
    spy();
  }

  /* ---------- the left column ---------- */
  function crumbText() {
    let out = '<b>全景图</b>';
    const m = mechById.get(S.m);
    const step = stepOf(m, S.step);
    const br = borrowed();
    const sep = '<i>›</i>';
    if (S.stage === 3) {
      if (stage3Mode() === 'inside')
        return `${out}${sep}<b>全局图</b>${sep}${esc(conceptById.get(insideId()).name)}${sep}<b>包与实体</b>`;
      if (stage3Mode() === 'none') return `${out}${sep}<b>包与实体</b>`;
      out += `${sep}<b>全局图：所有组件的表</b>`;
      const sel = S.t;
      if (sel.startsWith('r:')) out += sep + esc(conceptById.get(sel.slice(2)).name);
      else if (sel.startsWith('e:')) {
        const parts = sel.slice(2).split('|');
        out += `${sep}<span class="it-mono">${esc(parts[0])}</span>${sep}<span class="it-mono">${esc(parts[1])}</span>`;
      } else if (sel) out += `${sep}<span class="it-mono">${esc(sel)}</span>`;
      return out;
    }
    if (S.stage === 8) return `${out}${sep}<b>校准</b>`;
    if (S.stage === 4 || S.stage === 7) {
      if (br) {
        const shown = curStep();
        out += `${sep}${esc(mechTitle(m))}${sep}<b>借来的步骤</b>${sep}同 ${mechRef(mechById.get(br.borrow.m))} 第 ${br.borrow.n} 步${sep}${esc(shown.title)}`;
      } else out += `${sep}${esc(mechTitle(m))}${sep}<b>${step.branch ? '岔路' : `第 ${step.n} 步`}</b>${sep}${esc(step.title)}`;
    } else if (S.stage === 5) {
      out += `${sep}<b>横切概念</b>`;
      if (topicById.get(S.x) || topics[0]) out += sep + esc((topicById.get(S.x) || topics[0]).title);
    } else if (S.stage === 6) {
      out += `${sep}<b>设计决策</b>`;
      if (decById.has(S.d) && S.lay === 'graph') {
        const d = decById.get(S.d);
        out += sep + esc(d.t.length > 18 ? `${d.t.slice(0, 18)}…` : d.t);
      } else if (decById.has(S.d)) out += sep + esc(mechTitle(mechById.get(decById.get(S.d).at[0].m)));
    }
    if (S.c && S.stage !== 3) out += sep + esc(conceptById.get(S.c).name);
    return out;
  }
  function layToggle() {
    if (S.stage < 2 || S.stage > 4 || (S.stage === 3 && stage3Mode() === 'map' && !S.t)) return '';
    const full = S.lay === 'full';
    return `<button type="button" class="it-chip it-laybtn" data-it-lay="${full ? '' : 'full'}" title="${
      full ? '回到左图右文的并排布局' : '图占满整行，文字排在图的下面'
    }">${full ? '← 回到并排' : '⤢ 放大图'}</button>`;
  }
  function roleKeys() {
    return Object.keys(ROLES)
      .map((k) => `<span><i class="it-key${k === 'core' ? ' core' : k === 'external' ? ' ext' : ''}"></i>${esc(ROLES[k].name)}</span>`)
      .join('');
  }
  function renderLegend() {
    if (!legend) return;
    const stage = S.stage;
    let html = roleKeys();
    const sel = S.t || '';
    const selKind = !sel ? 'none' : sel.startsWith('r:') ? 'region' : sel.startsWith('e:') ? 'edge' : 'table';
    if (stage === 2) html += '<span>点框看组件卡片 · 卡片里可以进去看包与实体，或在全局图上看它的表 · 点线跳到那一步</span>';
    else if (stage === 3 && stage3Mode() === 'map') {
      // How the picture can be moved is said in every state of the map: the gesture cannot be seen in a still picture.
      const hand =
        '<span class="it-hand" title="鼠标：按住拖动，⌘ 或 Ctrl 加滚轮缩放。触控板：拖动平移，捏合缩放。触屏：一根手指拖动，两根手指捏合">拖动平移 · 捏合缩放（鼠标：⌘/Ctrl 加滚轮）</span>';
      if (!sel)
        html =
          '<span><i class="it-key region"></i>虚线框是一个组件的边界</span><span><i class="it-key tint"></i>表</span><span><i class="it-key line"></i>外键，数据库强制</span><span><i class="it-key line conv"></i>代码约定，数据库不强制</span><span>线只走框与框之间的空白处 · 点一张表或一个组件，图放大跟着它走</span>' +
          hand;
      else if (selKind === 'table')
        html =
          '<span><i class="it-key tint"></i>选中的表和与它有关系的表</span><span><i class="it-key line"></i>它的外键</span><span><i class="it-key line conv"></i>它的代码约定</span><span>线上的编号对应右栏的列表 · 把鼠标放在线上看列名</span>' +
          hand;
      else if (selKind === 'region')
        html =
          '<span><i class="it-key region"></i>选中的组件</span><span><i class="it-key tint"></i>它的表</span><span><i class="it-key line"></i>外键</span><span><i class="it-key line conv"></i>代码约定</span><span>都只亮跨组件的 · 点一张表，右栏逐条列出它的关系</span>' +
          hand;
      else html = `<span><i class="it-key tint"></i>这条关系的两端</span><span>点一张表看它的全部关系 · 把鼠标放在线上看列名</span>${hand}`;
    } else if (stage === 3 && stage3Mode() === 'inside')
      html +=
        '<span><i class="it-key tint"></i>持有状态的表</span><span><i class="it-key"></i>做决定的代码</span><span><i class="it-key hot"></i>当前步骤碰到的</span><span><i class="it-key dash"></i>代码约定，数据库不强制</span>';
    else if (stage === 5 || stage === 6)
      html +=
        '<span><i class="it-key lit"></i>这一条涉及的框</span><span><i class="it-key dim"></i>和它无关的框</span><span>把鼠标放在右边的一条上，左边亮出它的框 · 点框看组件卡片</span>';
    else {
      html +=
        `<span><i class="it-key line"></i>当前机制的步骤</span>${
          (mechById.get(S.m).reuse || []).length ? '<span><i class="it-key line soft"></i>从别的机制借来的步骤</span>' : ''
        }<span><i class="it-key line it-quiet"></i>其他机制的路径</span><span>点框看组件卡片 · 点线跳到那一步 · <kbd>←</kbd> <kbd>→</kbd> 翻步</span>`;
    }
    legend.innerHTML = html;
  }
  function mechTabs(m) {
    return `<span class="it-label">机制</span>${groups
      .map(
        (g) =>
          `<span class="it-mgroup"><span class="it-cap"${g.note ? ` title="${esc(g.note)}"` : ''}>${esc(g.name)}</span>${g.ms
            .filter((id) => mechById.has(id))
            .map(
              (id) =>
                `<button type="button" class="it-mech" data-it-m="${esc(id)}" aria-pressed="${id === m.id}"${g.note ? ` title="${esc(g.note)}"` : ''}>${esc(
                  mechShort(mechById.get(id)),
                )}</button>`,
            )
            .join('')}</span>`,
      )
      .join('')}`;
  }
  function navi(prev, next, pos, prevLabel = '上一步', nextLabel = '下一步') {
    return `<div class="it-navi"><button type="button" data-it-act="prev"${prev ? '' : ' disabled'}>← ${esc(prevLabel)}</button><span class="it-pos">${esc(
      pos,
    )}</span><button type="button" data-it-act="next"${next ? '' : ' disabled'}>${esc(nextLabel)} →</button></div>`;
  }
  function renderBar() {
    if (!bar) return;
    const stage = S.stage;
    // The topic chips stand on top of the list.
    if (stage === 2 || (stage === 5 && S.lay === 'graph') || (stage === 3 && stage3Mode() === 'none')) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const m = mechById.get(S.m);
    const step = stepOf(m, S.step);
    const meta = mechMeta.get(S.m);
    bar.className = `it-bar${stage === 4 || stage === 7 ? ' tabs' : ''}`;
    // Every branch below writes the bar's content.
    let html;
    if (stage === 3 && stage3Mode() === 'map') {
      html =
        `<span class="it-label">画哪些关系</span>${[['all', '全部'], ['fk', '只看外键'], ['conv', '只看代码约定']]
          .map((f) => `<button type="button" class="it-mech" data-it-mf="${f[0]}" aria-pressed="${S.mf === f[0]}">${f[1]}</button>`)
          .join('')}<span class="it-label it-bar-note">显示</span><button type="button" class="it-mech" data-it-mt="mc" aria-pressed="${S.mc}">代码里的实体</button>` +
        // The zoom controls are there with and without a selection; "跟着选中" needs something to follow.
        `<span class="it-navi">${S.t ? '' : '<span class="it-note it-bar-note">点一张表或一个组件，图会放大跟着它走，右边列出它的关系</span>'}<button type="button" data-it-zoom="out" title="缩小（也可以在图上捏合，或 ⌘/Ctrl 加滚轮）">−</button><span class="it-pos wide it-zoom-pos"></span><button type="button" data-it-zoom="in" title="放大（也可以在图上捏合，或 ⌘/Ctrl 加滚轮）">＋</button>${
          S.t ? `<button type="button" data-it-zoom="r" title="图跟着选中的表或组件走，放大到看得清" aria-pressed="${mapZoom === 'r'}">跟着选中</button>` : ''
        }<button type="button" data-it-zoom="width" title="和左边这一栏一样宽" aria-pressed="${mapZoom === 0}">适应宽度</button><button type="button" data-it-zoom="all" title="整张图都看得见" aria-pressed="${mapZoom === -1}">整张图</button></span>`;
    } else if (stage === 3) {
      const list = insideList();
      const i = list.findIndex((c) => c.id === insideId());
      html = `<span class="it-label">组件</span><span class="it-chip">${esc(conceptById.get(insideId()).name)}</span>${
        hasGraph() ? '<button type="button" class="it-chip" data-it-act="map">全部组件 · 全局图</button>' : ''
      }${navi(i > 0, i < list.length - 1, `${i + 1} / ${list.length}`, '上一个组件', '下一个组件')}`;
    } else if (stage === 5) {
      html =
        `<span class="it-label">主题</span>${topics
          .map((x) => `<button type="button" class="it-mech topic${x.id === S.x ? ' on' : ''}" data-it-x="${esc(x.id)}" aria-pressed="${x.id === S.x}">${esc(x.title)}</button>`)
          .join('')}<span class="it-note it-bar-note"><kbd>←</kbd> <kbd>→</kbd> 换主题</span>`;
    } else if (stage === 6) {
      const i = decisions.findIndex((d) => d.id === S.d);
      html = `<span class="it-label">决定</span>${navi(i > 0, i >= 0 && i < decisions.length - 1, `${Math.max(0, i) + 1} / ${decisions.length}`, '上一个决定', '下一个决定')}`;
    } else {
      const item = curItem();
      const at = item ? meta.seq.indexOf(item) : -1;
      html =
        mechTabs(m) +
        navi(
          item ? at > 0 : Boolean(meta.seq.find((x) => x.own === step.n && !x.borrow)?.prev),
          item ? at < meta.seq.length - 1 : Boolean(meta.seq.find((x) => x.own === step.n && !x.borrow)?.next),
          item
            ? item.borrow
              ? mechById.get(item.borrow.m).mark
                ? `借 ${mechRef(mechById.get(item.borrow.m))} ${item.borrow.n}`
                : `借「${mechById.get(item.borrow.m).title}」第 ${item.borrow.n} 步`
              : `${step.n} / ${meta.mainCount}`
            : '岔路',
        );
    }
    bar.innerHTML = html;
  }
  function workClass() {
    let cls = 'it-work';
    if (S.lay === 'full' && S.stage >= 2 && S.stage <= 4) cls += ' full';
    if (S.stage === 3 && stage3Mode() === 'map') {
      cls += ' map';
      // Nothing selected: the map has the whole row.
      if (!S.t || S.lay === 'full') cls += ' full';
    }
    if ((S.stage === 5 || S.stage === 6) && S.lay === 'graph') cls += ' list graph';
    return cls;
  }
  function buildWork() {
    dropShell();
    shell = 'work';
    body.innerHTML = `<div class="${workClass()}"><div class="it-left"><div class="it-crumb"></div><div class="it-diagram"></div><div class="it-legend"></div><div class="it-bar" hidden></div></div><div class="it-grip" title="左右拖动：改变右边列表的宽度" aria-hidden="true"></div><aside class="it-right" aria-label="详情"></aside></div>`;
    dia = q('.it-diagram');
    bar = q('.it-bar');
    right = q('.it-right');
    legend = q('.it-legend');
    crumbEl = q('.it-crumb');
    wireGrip();
    buildOverview();
    mode = 'overview';
  }
  // The divider between the big picture and the list is dragged to give one or the other more room.
  function syncRightWidth() {
    if (right) right.style.width = S.lay === 'graph' && graphW ? `${graphW}px` : '';
  }
  function wireGrip() {
    const grip = q('.it-grip');
    grip.onpointerdown = (event) => {
      const w0 = right.getBoundingClientRect().width;
      const x0 = event.clientX;
      event.preventDefault();
      grip.classList.add('is-dragging');
      grip.setPointerCapture(event.pointerId);
      grip.onpointermove = (ev) => {
        graphW = Math.round(Math.max(340, Math.min(window.innerWidth - 480, w0 + x0 - ev.clientX)));
        syncRightWidth();
        fitDiagram();
      };
      grip.onpointerup = grip.onpointercancel = () => {
        grip.onpointermove = null;
        grip.classList.remove('is-dragging');
      };
    };
  }

  /* ---------- overview diagram ---------- */
  function anchor(box, port, offset) {
    const o = offset || 0;
    if (port === 'r') return [box.x + box.w, box.y + box.h / 2 + o];
    if (port === 'l') return [box.x, box.y + box.h / 2 + o];
    if (port === 't') return [box.x + box.w / 2 + o, box.y];
    return [box.x + box.w / 2 + o, box.y + box.h];
  }
  function bezier(a, b, pa, pb) {
    const dx = Math.abs(b[0] - a[0]);
    const dy = Math.abs(b[1] - a[1]);
    const hx = Math.min(35, Math.max(12, dx * 0.5));
    const vy = Math.min(20, Math.max(12, dy * 0.5));
    let c1;
    let c2;
    if (pa === 'r' || pa === 'l') {
      c1 = [a[0] + (pa === 'r' ? hx : -hx), a[1]];
      c2 = pb === 't' || pb === 'b' ? [b[0], b[1] + (pb === 't' ? -vy : vy)] : [b[0] + (pb === 'l' ? -hx : hx), b[1]];
    } else {
      c1 = [a[0], a[1] + (pa === 't' ? -vy : vy)];
      c2 = pb === 'l' || pb === 'r' ? [b[0] + (pb === 'l' ? -hx : hx), b[1]] : [b[0], b[1] + (pb === 't' ? -vy : vy)];
    }
    return `M${pt(a)} C${pt(c1)} ${pt(c2)} ${pt(b)}`;
  }
  function stepPath(step) {
    const pa = step.fp || 'r';
    const pb = step.tp || { r: 'l', l: 'r', b: 't', t: 'b' }[pa];
    const start = anchor(conceptById.get(step.from).box, pa, step.fo);
    const end = anchor(conceptById.get(step.to).box, pb, step.to_);
    return step.via ? roundPath([start, ...step.via, end], 10) : bezier(start, end, pa, pb);
  }
  function buildOverview() {
    const svg = s('svg', { viewBox: `0 0 ${Number(D.canvas.w)} ${Number(D.canvas.h)}`, role: 'img', 'aria-label': '全景图' });
    addMarkers(svg);
    for (const locus of D.loci) {
      svg.appendChild(
        s('g', { class: 'locus' }, [
          s('rect', { x: locus.x, y: locus.y, width: locus.w, height: locus.h, rx: 8 }),
          st(locus.name, { x: locus.x + 14, y: locus.y + 23 }),
          st(locus.sub || '', { x: locus.x + 14, y: locus.y + 41, class: 'sub' }),
        ]),
      );
    }
    layer.edges = s('g');
    svg.appendChild(layer.edges);
    layer.concepts = s('g');
    svg.appendChild(layer.concepts);
    for (const m of mechs)
      for (const step of m.steps) {
        if (!step.from) continue;
        const g = s('g', { class: `edge${step.branch ? ' branch' : ''}`, tabindex: '0', role: 'button' });
        g.dataset.m = m.id;
        g.dataset.n = step.n;
        g.appendChild(s('title')).textContent = `${mechTitle(m)} · 第 ${step.n} 步 ${step.title}`;
        g.appendChild(s('path', { class: 'hit', d: stepPath(step) }));
        g.appendChild(s('path', { class: 'line', d: stepPath(step) }));
        g.appendChild(s('g', { class: 'bead' }));
        g.appendChild(st(step.verb || '', { class: `verb ${step.label || 'above'}` }));
        layer.edges.appendChild(g);
      }
    for (const c of concepts) {
      const b = c.box;
      const external = c.role === 'external';
      const g = s('g', { class: `concept ${c.role}`, tabindex: '0', role: 'button', 'aria-label': c.name });
      g.dataset.id = c.id;
      g.appendChild(s('rect', { class: 'box', x: b.x, y: b.y, width: b.w, height: b.h, rx: 6 }));
      if (c.role === 'core') g.appendChild(s('rect', { class: 'accent', x: b.x, y: b.y + 8, width: 4, height: b.h - 16, rx: 2 }));
      const lines = c.alias || [];
      const chipW = external ? 0 : textW((ROLES[c.role] || { short: c.role }).short, 11) + 14;
      const avail = b.w - 21 - (external ? 0 : chipW + 14);
      const size = Math.min(14.5, Math.floor((avail / Math.max(1, c.name.length)) * 10) / 10);
      g.appendChild(st(c.name, { x: b.x + 13, y: b.y + 23, 'font-size': size }));
      lines.forEach((line, i) => g.appendChild(st(line, { x: b.x + 13, y: b.y + 38 + i * 13, class: 'alias' })));
      if (!external) {
        g.appendChild(s('rect', { class: 'chipbox', x: b.x + b.w - chipW - 8, y: b.y + 8, width: chipW, height: 17, rx: 3 }));
        g.appendChild(
          st((ROLES[c.role] || { short: c.role }).short, {
            x: b.x + b.w - chipW / 2 - 8,
            y: b.y + 16.5,
            class: 'chiptext',
            'text-anchor': 'middle',
            'dominant-baseline': 'central',
          }),
        );
      }
      const inner = b.w - 26;
      let x = b.x + 13;
      let y = b.y + (lines.length ? 47 + (lines.length - 1) * 13 : 36);
      for (const part of c.parts || []) {
        const w = textW(part.name, 11.5) + 14;
        if (x > b.x + 13 && x + w > b.x + 13 + inner) {
          x = b.x + 13;
          y += 21;
        }
        g.appendChild(s('rect', { class: 'pill', 'data-part': part.name, x, y, width: w, height: 18, rx: 4 }));
        g.appendChild(st(part.name, { class: 'ptext', 'data-part': part.name, x: x + 7, y: y + 9, 'dominant-baseline': 'central' }));
        x += w + 6;
      }
      layer.concepts.appendChild(g);
    }
    // The number of each step sits on its line, where the model placed it.
    for (const g of layer.edges.children) {
      const line = g.querySelector('.line');
      const len = line.getTotalLength();
      const step = stepOf(mechById.get(g.dataset.m), Number(g.dataset.n));
      const pos = line.getPointAtLength(len * (step.at == null ? 0.5 : step.at));
      const bead = g.querySelector('.bead');
      if (step.branch) {
        bead.appendChild(
          s('rect', { class: 'badge-shape', x: pos.x - 6.5, y: pos.y - 6.5, width: 13, height: 13, transform: `rotate(45 ${pos.x} ${pos.y})` }),
        );
        bead.appendChild(st('岔', { class: 'snum', x: pos.x, y: pos.y, 'font-size': 10 }));
      } else {
        bead.appendChild(s('circle', { class: 'badge', cx: pos.x, cy: pos.y, r: 9.5 }));
        bead.appendChild(st(String(step.n), { class: 'snum', x: pos.x, y: pos.y }));
      }
      const verb = g.querySelector('text.verb');
      const mode = step.label || 'above';
      verb.setAttribute('x', pos.x + (mode === 'side' ? 16 : mode === 'side-left' ? -16 : 0));
      verb.setAttribute('y', pos.y + (mode === 'above' ? -16 : mode === 'below' ? 16 : 0));
    }
    dia.appendChild(svg);
    function activate(event) {
      const edge = event.target.closest('.edge');
      const node = event.target.closest('.concept');
      if (edge) go({ stage: 4, m: edge.dataset.m, step: Number(edge.dataset.n), c: '', b: '' });
      else if (node) go({ c: node.dataset.id === S.c ? '' : node.dataset.id });
    }
    svg.addEventListener('click', activate);
    svg.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      activate(event);
    });
  }
  // Light a set of boxes (used by the rules and decisions list when it sits next to the overview).
  function litConcepts(ids) {
    if (!layer.concepts) return;
    for (const g of layer.concepts.children) {
      const on = ids.includes(g.dataset.id);
      g.classList.toggle('is-end', on);
      g.classList.toggle('is-dim', ids.length > 0 && !on);
    }
  }
  function updateDiagram() {
    // Only the overview has boxes to light; the page of one component and the global map are drawn with their own.
    if (!layer.concepts || !layer.edges) return;
    const m = S.stage === 4 || S.stage === 7 ? mechById.get(S.m) : null;
    const inMech = {};
    const ends = {};
    let lit = [];
    if (m) {
      for (const step of m.steps) for (const id of actors(step)) inMech[id] = 1;
      for (const r of m.reuse || []) for (const id of actors(stepOf(mechById.get(r.m), r.n))) inMech[id] = 1;
      for (const id of actors(curStep())) ends[id] = 1;
    } else if (S.stage === 6 && S.lay === 'graph' && decById.has(S.d)) lit = decMeta.get(decById.get(S.d)).comps;
    const cur = m ? curStep() : null;
    for (const g of layer.concepts.children) {
      const id = g.dataset.id;
      g.classList.toggle('is-dim', Boolean(m && !inMech[id]) || (lit.length > 0 && !lit.includes(id)));
      g.classList.toggle('is-end', Boolean(ends[id]) || lit.includes(id));
      g.classList.toggle('is-pick', S.c === id);
      for (const node of g.querySelectorAll('[data-part]')) {
        node.classList.toggle('is-on', Boolean(cur && cur.part === node.dataset.part && actors(cur).includes(id)));
      }
    }
    for (const g of layer.edges.children) {
      const active = Boolean(m) && g.dataset.m === m.id;
      const reuse =
        Boolean(m && !active && (m.reuse || []).some((r) => r.m === g.dataset.m && r.n === Number(g.dataset.n)));
      const isCur = Boolean(cur) && ownerOf.get(cur).id === g.dataset.m && cur.n === Number(g.dataset.n);
      g.classList.toggle('faint', !m);
      g.classList.toggle('is-dim', Boolean(m && !active && !reuse));
      g.classList.toggle('is-reuse', reuse);
      g.classList.toggle('is-path', active);
      g.classList.toggle('is-current', isCur);
      g.querySelector('.line').setAttribute(
        'marker-end',
        isCur || active ? 'url(#it-arrow-teal)' : reuse ? 'url(#it-arrow-soft)' : 'url(#it-arrow-quiet)',
      );
    }
  }

  /* ---------- the inside view: packages and entities of one component ---------- */
  const IW = 1166;
  const EW = 228;
  const GX = 76;
  function cutCombos(n, k) {
    const out = [];
    (function rec(start, acc) {
      if (acc.length === k - 1) {
        out.push(acc.slice());
        return;
      }
      for (let i = start; i <= n - 1; i++) {
        acc.push(i);
        rec(i + 1, acc);
        acc.pop();
      }
    })(1, []);
    return out;
  }
  // Split n weighted items into k rows so that the fullest row is as light as can be.
  function partitionRows(weights, k) {
    const n = weights.length;
    const parts = Math.min(k, n);
    let best = null;
    let bestScore = Infinity;
    for (const base of cutCombos(n, parts)) {
      const cuts = [...base, n];
      const rows = [];
      const sum = [];
      let start = 0;
      for (let r = 0; r < parts; r++) {
        const row = [];
        let total = 0;
        for (let i = start; i < cuts[r]; i++) {
          row.push(i);
          total += weights[i];
        }
        rows.push(row);
        sum.push(total);
        start = cuts[r];
      }
      const score = Math.max(...sum) * 4 + Math.max(...sum) / Math.min(...sum);
      if (score < bestScore) {
        bestScore = score;
        best = rows;
      }
    }
    return best;
  }
  function rowWidths(weights, total) {
    const MIN = 150;
    const w = weights.map(() => MIN);
    let rest = total;
    const free = weights.map((x, i) => i);
    while (free.length) {
      const sFree = free.reduce((a, i) => a + weights[i], 0);
      let at = null;
      for (let j = 0; j < free.length; j++) {
        if ((rest * weights[free[j]]) / sFree < MIN) {
          at = j;
          break;
        }
      }
      if (at == null) {
        for (const i of free) w[i] = (rest * weights[i]) / sFree;
        break;
      }
      w[free[at]] = MIN;
      rest -= MIN;
      free.splice(at, 1);
    }
    return w.map(Math.round);
  }
  // The files and lines the step in view cites: an entity defined there is "touched" by the step.
  function hotLines() {
    const out = {};
    for (const ev of curStep().evidence || []) (out[ev.p] = out[ev.p] || []).push(Number(ev.l));
    return out;
  }
  function buildInside(cid) {
    const c = conceptById.get(cid);
    const ins = insideOf(cid) || {};
    const hot = hotLines();
    const isHot = (ent) => (hot[ent.at.p] || []).some((l) => Math.abs(l - Number(ent.at.l)) <= 12);
    const pad = 12;
    const inner = IW - pad * 2;
    const x0 = pad;
    let y = 12;
    const svg = s('svg', { class: 'inside', viewBox: `0 0 ${IW} 900`, role: 'img', 'aria-label': `${c.name}的包与实体` });
    addMarkers(svg);
    const relLayer = s('g');
    const boxLayer = s('g');
    const pks = ins.pk || [];
    if (!pks.length) {
      svg.appendChild(st('没有属于自己的包', { x: x0, y: y + 12, class: 'ilabel' }));
      svg.appendChild(st(fit(ins.emptyNote || '这个框没有可以列出来的包。', inner - 130, 12), { x: x0 + 130, y: y + 12, class: 'inote' }));
      y += 34;
    } else {
      svg.appendChild(st('分包图', { x: x0, y: y + 12, class: 'ilabel' }));
      svg.appendChild(st('这个框由哪些目录组成。数字是非测试代码的行数。', { x: x0 + 62, y: y + 12, class: 'inote' }));
      y += 24;
      for (const pk of pks) {
        const subs = pk.subs || [];
        const rows = subs.length ? partitionRows(subs.map((x) => x.lines || 1), subs.length <= 3 ? 1 : subs.length <= 6 ? 2 : 3) : [];
        const h = 50 + rows.length * 54 - (rows.length ? 6 : 0);
        const g = s('g');
        g.appendChild(s('rect', { class: 'pk', x: x0, y, width: inner, height: h, rx: 6 }));
        g.appendChild(st(pk.name, { x: x0 + 14, y: y + 21, class: 'pkname' }));
        if (pk.lines)
          g.appendChild(st(`${pk.files ? `${pk.files} 个文件 · ` : ''}${wan(pk.lines)} 行`, { x: x0 + inner - 14, y: y + 21, class: 'meta', 'text-anchor': 'end' }));
        if (pk.what) g.appendChild(st(fit(pk.what, inner - 28, 12.5), { x: x0 + 14, y: y + 39, class: 'what' }));
        rows.forEach((row, ri) => {
          const ws = rowWidths(
            row.map((i) => subs[i].lines || 1),
            inner - 28 - (row.length - 1) * 8,
          );
          let x = x0 + 14;
          const yy = y + 48 + ri * 54;
          row.forEach((i, j) => {
            const sub = subs[i];
            const w = ws[j];
            g.appendChild(s('rect', { class: 'subpk', x, y: yy, width: w, height: 46, rx: 4 }));
            g.appendChild(st(fit(sub.name, w - 20, 12, true), { x: x + 10, y: yy + 17, class: 'subname' }));
            if (sub.lines) g.appendChild(st(`${wan(sub.lines)} 行`, { x: x + w - 10, y: yy + 17, class: 'lines', 'text-anchor': 'end' }));
            if (sub.what) g.appendChild(st(fit(sub.what, w - 20, 12), { x: x + 10, y: yy + 34, class: 'subwhat' }));
            x += w + 8;
          });
        });
        svg.appendChild(g);
        y += h + 10;
      }
    }
    const ents = ins.ents || [];
    if (ents.length) {
      y += 12;
      svg.appendChild(st('实体图', { x: x0, y: y + 12, class: 'ilabel' }));
      svg.appendChild(st('持有状态的东西（带底色的表）和做决定的东西（白底的类型、函数）。粗框是当前步骤碰到的。', { x: x0 + 62, y: y + 12, class: 'inote' }));
      let rise = 0;
      const posOf = (ent, k) => ent.pos || [k % 4, Math.floor(k / 4)];
      for (const rel of ins.rels || []) {
        if ((rel.mode || 'free') !== 'arc') continue;
        let ia = -1;
        let ib = -1;
        ents.forEach((x, k) => {
          if (x.id === rel.a) ia = k;
          if (x.id === rel.b) ib = k;
        });
        if (ia < 0 || ib < 0) continue;
        const pa = posOf(ents[ia], ia);
        const pb = posOf(ents[ib], ib);
        if (pa[1] === 0) rise = Math.max(rise, 36 + Math.max(0, Math.abs(pa[0] - pb[0]) - 2) * 6 + 20);
      }
      y += 56 + rise;
      const cols = Math.min(4, ents.length);
      const startX = Math.max(pad, (IW - (cols * EW + (cols - 1) * GX)) / 2);
      const pos = {};
      const rowsE = {};
      const lines = {};
      ents.forEach((ent, i) => {
        const p = ent.pos || [i % 4, Math.floor(i / 4)];
        pos[ent.id] = { col: p[0], row: p[1] };
        (rowsE[p[1]] = rowsE[p[1]] || []).push(ent.id);
        lines[ent.id] = { fields: ent.fields || [], note: wrap(ent.note || '', EW - 20, 12) };
      });
      for (const id of Object.keys(rowsE).flatMap((r) => rowsE[r])) {
        const L = lines[id];
        pos[id].h = 10 + 17 + 6 + 15 + L.fields.length * 17 + (L.note.length ? L.note.length * 15 + 4 : 0) + 10;
      }
      const rowKeys = Object.keys(rowsE)
        .map(Number)
        .sort((a, b) => a - b);
      let top0 = y;
      for (const r of rowKeys) {
        let rh = 0;
        for (const id of rowsE[r]) rh = Math.max(rh, pos[id].h);
        for (const id of rowsE[r]) {
          const p = pos[id];
          p.x = startX + p.col * (EW + GX);
          p.y = top0;
          p.cx = p.x + EW / 2;
        }
        top0 += rh + 56;
      }
      svg.appendChild(relLayer);
      svg.appendChild(boxLayer);
      for (const rel of ins.rels || []) {
        const a = pos[rel.a];
        const b = pos[rel.b];
        if (!a || !b) continue;
        const mode = rel.mode || 'free';
        let d;
        let label;
        let anchorMode = 'middle';
        if (mode === 'h' && a.row === b.row) {
          const ly = a.y + 24;
          if (b.col > a.col) {
            d = `M${a.x + EW},${ly} L${b.x},${ly}`;
            label = [(a.x + EW + b.x) / 2, ly - 11];
          } else {
            d = `M${a.x},${ly} L${b.x + EW},${ly}`;
            label = [(a.x + b.x + EW) / 2, ly - 11];
          }
        } else if (mode === 'v' && a.col === b.col) {
          const vx = a.cx;
          if (b.row > a.row) {
            d = `M${vx},${a.y + a.h} L${vx},${b.y}`;
            label = [vx + 8, (a.y + a.h + b.y) / 2 + 4];
          } else {
            d = `M${vx},${a.y} L${vx},${b.y + b.h}`;
            label = [vx + 8, (b.y + b.h + a.y) / 2 + 4];
          }
          anchorMode = 'start';
        } else if (mode === 'arc' && a.row === b.row) {
          const peak = a.y - 36 - Math.max(0, Math.abs(a.col - b.col) - 2) * 6;
          let x1;
          let x2;
          if (b.col > a.col) {
            x1 = a.x + EW - 34;
            x2 = b.x + 34;
          } else {
            x1 = a.x + 34;
            x2 = b.x + EW - 34;
          }
          d = `M${x1},${a.y} C${x1},${peak} ${x2},${peak} ${x2},${a.y}`;
          label = [(x1 + x2) / 2, peak - 5];
        } else {
          const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
          let p1;
          let p2;
          if (b.row > a.row) {
            p1 = [a.cx + clamp((b.cx - a.cx) * 0.18, -64, 64), a.y + a.h];
            p2 = [b.cx + clamp((a.cx - b.cx) * 0.18, -64, 64), b.y];
          } else {
            p1 = [a.cx + clamp((b.cx - a.cx) * 0.18, -64, 64), a.y];
            p2 = [b.cx + clamp((a.cx - b.cx) * 0.18, -64, 64), b.y + b.h];
          }
          d = `M${pt(p1)} L${pt(p2)}`;
          const k = rel.at == null ? 0.5 : rel.at;
          label = [p1[0] + (p2[0] - p1[0]) * k, p1[1] + (p2[1] - p1[1]) * k - 12];
        }
        relLayer.appendChild(s('path', { class: `rel${rel.dim ? ' dim' : ''}`, d, 'marker-end': 'url(#it-arrow-teal)' }));
        if (rel.t) relLayer.appendChild(st(rel.t, { x: label[0], y: label[1], class: 'reltext', 'text-anchor': anchorMode }));
      }
      for (const ent of ents) {
        const p = pos[ent.id];
        const L = lines[ent.id];
        const isTable = ent.kind === '表';
        const g = s('g', { class: `ent${isTable ? ' table' : ''}${isHot(ent) ? ' is-hot' : ''}` });
        g.appendChild(s('title')).textContent = `${ent.kind} ${ent.name}${ent.note || ''}`;
        g.appendChild(s('rect', { class: 'box', x: p.x, y: p.y, width: EW, height: p.h, rx: 6 }));
        const kw = textW(ent.kind, 11) + 12;
        g.appendChild(s('rect', { class: 'kind', x: p.x + 10, y: p.y + 9, width: kw, height: 17, rx: 3 }));
        g.appendChild(st(ent.kind, { x: p.x + 16, y: p.y + 17.5, class: 'kindtext', 'dominant-baseline': 'central' }));
        const nameSize = Math.min(13, Math.floor((EW - 20) / Math.max(1, textW(ent.name, 1, true)) / 0.6 * 10) / 10);
        g.appendChild(st(ent.name, { x: p.x + 10, y: p.y + 42, class: 'name', 'font-size': nameSize }));
        let ty = p.y + 42 + 17;
        for (const f of L.fields) {
          const fs = Math.min(11.5, Math.floor(((EW - 20) / Math.max(1, textW(f, 1, true))) * 10) / 10);
          g.appendChild(st(f, { x: p.x + 10, y: ty, class: 'field', 'font-size': fs }));
          ty += 17;
        }
        if (L.note.length) {
          ty += 3;
          for (const lineText of L.note) {
            g.appendChild(st(lineText, { x: p.x + 10, y: ty, class: 'note' }));
            ty += 15;
          }
        }
        if (isHot(ent)) g.appendChild(s('circle', { class: 'it-dot', cx: p.x + EW - 10, cy: p.y + 10, r: 5 }));
        boxLayer.appendChild(g);
      }
      const last = rowsE[rowKeys[rowKeys.length - 1]];
      y = top0 - 56 + Math.max(...last.map((id) => pos[id].h)) + 8;
    } else y += 4;
    svg.setAttribute('viewBox', `0 0 ${IW} ${Math.ceil(y)}`);
    dia.appendChild(svg);
    return ents.filter(isHot).length;
  }

  /* ---------- the global map ---------- */
  function buildMap() {
    mapApi = IntentMap.mount(dia, {
      intent: D,
      roles: ROLES,
      showCode: S.mc,
      tableRels,
      getSelection: () => S.t,
      getFilter: () => S.mf,
      getZoom: () => mapZoom,
      setZoom: (zoom) => {
        mapZoom = zoom;
      },
      onSelect: (t) => go({ t }),
      // A picture that takes the whole row gets a window counted from where its pane starts in the page, the
      // mast above this view included: that page is brought back to its top.
      getTopOffset: () => viewTop() + topOffset(),
      barEl: () => bar,
      zoomPosEl: () => q('.it-zoom-pos'),
    });
  }

  /* ---------- drawing the page ---------- */
  function render() {
    syncStages();
    setTitle();
    if (S.stage === 1) {
      dropShell();
      shell = 'intro';
      body.innerHTML = introHtml();
      return;
    }
    if (S.stage === 8 || ((S.stage === 5 || S.stage === 6) && S.lay !== 'graph')) {
      dropShell();
      shell = 'list';
      if (S.stage === 5) renderRulesList();
      else if (S.stage === 6) renderDecisionsList();
      else renderCalibrate();
      return;
    }
    // The map keeps its place every time the page is drawn again. The layout may change under it (the whole
    // row, the inspector): a pane that is tall for a moment, before its window is set again, loses its scroll.
    // So the place is written down before anything in the layout moves.
    mapKeep = mapApi && mode === 'map' ? mapApi.captureKeep() : null;
    if (shell !== 'work') buildWork();
    else q('.it-work').className = workClass();
    syncRightWidth();
    const want =
      S.stage === 3
        ? stage3Mode() === 'map'
          ? 'map'
          : stage3Mode() === 'inside'
            ? `inside:${insideId()}`
            : 'overview'
        : 'overview';
    const changing = mode !== want;
    if (changing || mapRebuild) {
      dropDiagram();
      dia.replaceChildren();
      // Another picture starts from its corner; the same map drawn again (its regions changed height) keeps its place.
      if (changing) mapKeep = null;
      mapRebuild = false;
      if (want === 'map') buildMap();
      else if (want.startsWith('inside:')) buildInside(insideId());
      else buildOverview();
      mode = want;
    }
    if (mode === 'map') mapApi.update();
    else updateDiagram();
    crumbEl.innerHTML = `<span class="it-ct">${crumbText()}</span>${layToggle()}${viewSwitch()}`;
    renderLegend();
    renderBar();
    if (S.stage === 2) right.innerHTML = overviewHtml();
    else if (S.stage === 3) {
      if (mode === 'map') paintMapPane();
      else right.innerHTML = hasInside(insideId()) ? insideHtml() : emptyPage(3, '还没有整理出组件的包和实体，也没有登记表和它的关系。');
    } else if (S.stage === 4) right.innerHTML = mechanismHtml();
    else if (S.stage === 5) renderRulesList();
    else if (S.stage === 6) renderDecisionsList();
    else right.innerHTML = codeHtml();
    if (S.stage === 5 || S.stage === 6) litConcepts(baseLit());
    syncTop();
    fitDiagram();
  }
  function paintMapPane() {
    right.innerHTML = mapPaneHtml();
    // Resting on a row in the list lights its line on the map and shows the columns on it.
    for (const row of qa('.it-relrow[data-e]', right)) {
      const line = mapApi && mapApi.edgeByKey[row.dataset.e];
      if (!line) continue;
      // A relation the filter hides keeps its number here, and says so.
      if (line.classList.contains('is-hidden')) {
        row.classList.add('off');
        const cols = q('.it-cols', row);
        if (cols) cols.insertAdjacentHTML('beforeend', '<span class="it-note">　图上没画：被上面的筛选隐藏了</span>');
      }
      row.onmouseenter = () => line.classList.add('is-hover');
      row.onmouseleave = () => line.classList.remove('is-hover');
    }
  }
  // The overview takes the width of its pane, in proportion, never below a readable size. The map keeps
  // the size it was given: laid out at 100% first, a picture wider than its pane would throw the reader
  // back to its corner. In follow mode the selection is brought to the middle; at a zoom the reader chose,
  // only into view when it is outside it.
  function fitDiagram() {
    const left = q('.it-left');
    const svg = dia && dia.firstElementChild;
    if (!left || !svg) return;
    if (svg.classList.contains('map') && mapApi) {
      mapApi.applyZoom();
      if (mapKeep) {
        // A zoom of the reader's keeps its place whatever the layout did. A named zoom is an absolute view:
        // when the layout made the picture another size, it starts again from its corner; at the same size it
        // keeps its place, as with a filter.
        mapApi.restoreKeep(mapKeep);
        mapKeep = null;
      }
      if (!S.t) {
        mapRevealWanted = false;
        return;
      }
      if (mapZoom === 'r') {
        mapRevealWanted = false;
        mapApi.focusSelection();
      } else if (mapRevealWanted) {
        mapRevealWanted = false;
        mapApi.revealSelection();
      }
      return;
    }
    svg.style.width = '';
    svg.style.height = '';
    if (dia.style.maxHeight) dia.style.maxHeight = ''; // the window the map was given in this layout is not for the other pictures
    if (getComputedStyle(left).position !== 'sticky' || svg.classList.contains('inside')) return;
    const width = dia.clientWidth - 32; // inside the pane's side padding
    let others = 0;
    for (const node of left.children) {
      if (!node.classList.contains('it-diagram')) others += node.getBoundingClientRect().height;
    }
    const maxH = left.getBoundingClientRect().height - others - 2;
    const ratio = svg.viewBox.baseVal.width / svg.viewBox.baseVal.height;
    const w = Math.min(width, Math.max(maxH * ratio, 820));
    svg.style.width = `${Math.floor(w)}px`;
    svg.style.height = `${Math.floor(w / ratio)}px`;
  }

  return { draw, load, save, jump, hasData, context };
}
