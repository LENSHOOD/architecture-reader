'use strict';
// The design-intent layer's two scripts, read without a page: where the global table map puts
// its tables and how it draws its lines, and what the view makes of an address.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const IntentMap = require('../web/intent-map.js');
const { textW, wrap, fit, uniqPts, roundPath, tablesOfConcept, ownerIndex, buildGrid, layoutAndRoute } =
  IntentMap;

// An order desk in two places. The ledger lies under the interface in the overview, so the two share
// a column; the queue and the payment platform stand beside them, each in a column of its own.
function desk() {
  const concept = (id, name, role, locus, box) => ({ id, name, role, locus, box, job: `${name}做的事。` });
  return {
    loci: [
      { id: 'client', name: '前端', x: 10, y: 10, w: 230, h: 300 },
      { id: 'server', name: '服务端', x: 270, y: 10, w: 640, h: 300 },
    ],
    concepts: [
      concept('ui', '订单页面', 'support', 'client', { x: 24, y: 62, w: 190, h: 90 }),
      concept('api', '订单接口', 'support', 'server', { x: 270, y: 62, w: 200, h: 90 }),
      concept('queue', '任务队列', 'core', 'server', { x: 500, y: 62, w: 220, h: 90 }),
      concept('bank', '支付平台', 'external', 'server', { x: 750, y: 62, w: 150, h: 90 }),
      concept('ledger', '账本', 'support', 'server', { x: 270, y: 200, w: 200, h: 90 }),
    ],
    inside: {
      api: {
        pk: [{ name: 'src/api', what: '接口' }],
        ents: [
          { id: 'orders', name: 'orders', kind: '表', at: { p: 'migrations/001.sql', l: 1 } },
          { id: 'place', name: 'place_order', kind: '函数', at: { p: 'src/api/orders.py', l: 3 } },
        ],
        rels: [{ a: 'place', b: 'orders', t: '写入' }],
      },
      queue: {
        pk: [{ name: 'src/worker', what: '队列' }],
        ents: [
          { id: 'jobs', name: 'queue_jobs', kind: '表', at: { p: 'migrations/001.sql', l: 5 } },
          { id: 'dead', name: 'dead_jobs', kind: '表', at: { p: 'migrations/001.sql', l: 9 } },
          { id: 'claim', name: 'claim_job', kind: '函数', at: { p: 'src/worker/queue.py', l: 5 } },
        ],
        rels: [],
      },
      ledger: {
        pk: [{ name: 'src/ledger', what: '记账' }],
        ents: [{ id: 'lines', name: 'ledger_lines', kind: '表', at: { p: 'migrations/001.sql', l: 12 } }],
        rels: [],
      },
    },
    graph: {
      tables: [
        { name: 'orders', owner: 'api', at: { p: 'migrations/001.sql', l: 1 } },
        { name: 'queue_jobs', owner: 'queue', at: { p: 'migrations/001.sql', l: 5 } },
        { name: 'dead_jobs', owner: 'queue', at: { p: 'migrations/001.sql', l: 9 } },
        { name: 'ledger_lines', owner: 'ledger', at: { p: 'migrations/001.sql', l: 12 } },
      ],
      rels: [
        { a: 'orders', b: 'orders', t: 'parent_id', fk: true, self: true, at: { p: 'migrations/001.sql', l: 3 } },
        { a: 'queue_jobs', b: 'orders', t: 'order_id', fk: true, self: false, at: { p: 'migrations/001.sql', l: 7 } },
        { a: 'dead_jobs', b: 'queue_jobs', t: 'job_id', fk: true, self: false, at: { p: 'migrations/001.sql', l: 10 } },
        { a: 'ledger_lines', b: 'orders', t: 'order_id', fk: true, self: false, at: { p: 'migrations/001.sql', l: 14 } },
        { a: 'ledger_lines', b: 'queue_jobs', t: 'job_id', fk: false, self: false, ev: [{ p: 'src/ledger/book.py', l: 4 }] },
      ],
    },
    mechGroups: [
      { id: 'spine', name: '主干', ms: ['submit'] },
      { id: 'aux', name: '分支', ms: ['retry'] },
    ],
    mechanisms: [
      {
        id: 'submit',
        mark: '①',
        title: '下单入队',
        question: '订单提交后怎样进入队列？',
        steps: [
          { n: 1, from: 'ui', to: 'api', verb: '提交', title: '页面发出请求', does: '调用提交函数。', evidence: [{ p: 'ui/orders.ts', l: 1 }] },
          {
            n: 2,
            from: 'api',
            to: 'queue',
            verb: '入队',
            title: '接口把订单放进队列',
            does: '调用 enqueue_order。',
            why: '入队前锁订单行，免得同一下单入队两次。',
            whySrc: 'comment',
            evidence: [
              { p: 'src/api/orders.py', l: 3 },
              { p: 'src/worker/queue.py', l: 2 },
            ],
          },
          { n: 3, focus: ['queue'], branch: true, title: '领取失败时等待重试', does: '留待下一轮领取。', evidence: [{ p: 'src/worker/queue.py', l: 5 }] },
        ],
      },
      {
        id: 'retry',
        mark: '②',
        title: '失败重试',
        question: '失败后怎样重新入队？',
        reuse: [{ m: 'submit', n: 2, after: 1 }],
        steps: [{ n: 1, focus: ['queue'], title: '判断允许重试', does: '检查状态并重新走入队。', evidence: [{ p: 'src/worker/queue.py', l: 1 }] }],
      },
    ],
    crosscut: {
      topics: [
        {
          id: 'once',
          title: '避免重复任务',
          question: '怎么保证同一订单不重复入队？',
          items: [
            { t: '入队前先锁订单行。', where: ['api', 'queue'], ev: [{ p: 'src/worker/queue.py', l: 2 }], at: { m: 'submit', n: 2 } },
            { t: '队列表用外键约束订单存在。', where: ['queue'], ev: [{ p: 'migrations/001.sql', l: 7 }] },
          ],
        },
        { id: 'order', title: '先写订单再入队', question: '两步谁先谁后？', items: [{ t: '先写订单行，再写队列表。', where: ['api'], ev: [{ p: 'src/api/orders.py', l: 3 }] }] },
      ],
    },
    decisions: {
      list: [
        {
          id: 'table-queue',
          t: '用数据库表作队列',
          alt: '引入独立消息队列',
          // Attached to two steps: the page beside the overview opens on the one in view.
          at: [
            { m: 'submit', n: 2 },
            { m: 'retry', n: 1 },
          ],
          ev: [{ p: 'migrations/001.sql', l: 5 }],
          why: '单库事务简单。',
        },
        { id: 'retry-later', t: '失败后等一会儿再试', alt: '立刻重试', at: [{ m: 'retry', n: 1 }], ev: [{ p: 'src/worker/queue.py', l: 5 }] },
      ],
    },
  };
}

// A market stall. One place, one component, one mechanism with one step: every other part of an intent
// is missing, so every page that needs one has to do without.
function stall() {
  return {
    loci: [{ id: 'stall', name: '摊位', x: 20, y: 20, w: 560, h: 260 }],
    concepts: [
      {
        id: 'till',
        name: '收银盒',
        role: 'core',
        locus: 'stall',
        job: '收钱并记一笔。',
        roleWhy: '唯一的业务落点。',
        box: { x: 200, y: 100, w: 200, h: 100 },
      },
    ],
    mechGroups: [{ id: 'main', name: '主干', ms: ['sell'] }],
    mechanisms: [
      {
        id: 'sell',
        title: '卖一件',
        question: '一件商品怎样卖出去？',
        steps: [{ n: 1, focus: ['till'], title: '记下这一笔', does: '写一行。' }],
      },
    ],
  };
}

// --- Text in the picture ------------------------------------------------------------------------

test('a Chinese character is measured at full width and an ASCII one narrower; a long name is cut with an ellipsis', () => {
  assert.equal(textW('收银', 12), 24);
  assert.ok(Math.abs(textW('ab', 10) - 11.2) < 1e-9);
  assert.equal(textW('ab', 10, true), 12);
  assert.equal(textW(null, 12), 0);
  assert.deepEqual(wrap('收银台货架', 24, 12), ['收银', '台货', '架']);
  assert.deepEqual(wrap('收银', 24, 12), ['收银']);
  assert.equal(fit('收银台货架', 24, 12), '收…');
  assert.equal(fit('收银', 24, 12), '收银');
  // A name that does not fit even once is cut to the ellipsis alone, never to nothing wider than the box.
  assert.equal(fit('收', 6, 12), '…');
});

test('a path drops a point that repeats the one before it and rounds each corner', () => {
  assert.deepEqual(uniqPts([[1, 1], [1, 1.2], [5, 1], [5, 1], [5, 9]]), [[1, 1], [5, 1], [5, 9]]);
  assert.equal(roundPath([[0, 0], [10, 0], [10, 10]], 5), 'M0,0 L5,0 Q10,0 10,5 L10,10');
  // A corner closer than the radius to both ends is rounded less.
  assert.equal(roundPath([[0, 0], [3, 0], [3, 3]], 5), 'M0,0 L1.5,0 Q3,0 3,1.5 L3,3');
  assert.equal(roundPath([[0, 0], [10, 0]], 5), 'M0,0 L10,0');
});

// --- Which tables a component holds --------------------------------------------------------------

test('a component lists each of its tables once: its entity list first, then what the global map registers', () => {
  const intent = desk();
  intent.inside.queue.ents.splice(1, 0, { name: 'late_jobs', kind: '表' });
  assert.deepEqual(tablesOfConcept(intent, 'queue'), ['queue_jobs', 'late_jobs', 'dead_jobs']);
  assert.deepEqual(tablesOfConcept(intent, 'api'), ['orders']);
  assert.deepEqual(tablesOfConcept(intent, 'ui'), []);
  // Without an entity list, the registration alone names the tables, in its order.
  assert.deepEqual(
    tablesOfConcept(
      { graph: { tables: [{ name: 'a', owner: 'x' }, { name: 'b', owner: 'x' }, { name: 'c', owner: 'y' }] } },
      'x',
    ),
    ['a', 'b'],
  );
  assert.deepEqual(tablesOfConcept({}, 'x'), []);
});

test('a table belongs to the component the global map registers it under, or else to the one whose entity list marks it', () => {
  const owners = ownerIndex({
    inside: {
      a: { ents: [{ name: 't', kind: '表' }, { name: 'f', kind: '函数' }] },
      b: { ents: [{ name: 't', kind: '表' }] },
    },
    graph: { tables: [{ name: 't', owner: 'b' }, { name: 'u', owner: 'c' }] },
  });
  assert.deepEqual(owners, { t: 'b', u: 'c' });
  assert.deepEqual(ownerIndex({}), {});
});

// --- Columns and rows -----------------------------------------------------------------------------

test('boxes side by side are columns of their own place, and boxes one above the other are rows', () => {
  const intent = desk();
  const grid = buildGrid(intent);
  assert.deepEqual(grid.cols, ['client:0', 'server:0', 'server:1', 'server:2']);
  assert.deepEqual(grid.colW, { 'client:0': 190, 'server:0': 278, 'server:1': 278, 'server:2': 160 });
  assert.deepEqual(grid.frames, [
    { id: 'client', name: '前端', cols: ['client:0'] },
    { id: 'server', name: '服务端', cols: ['server:0', 'server:1', 'server:2'] },
  ]);
  assert.deepEqual(grid.colOrder, { 'client:0': 0, 'server:0': 1, 'server:1': 2, 'server:2': 3 });
  assert.equal(grid.rows, 2);
  const placed = Object.fromEntries(intent.concepts.map((c) => [c.id, [grid.colOf(c), grid.rowOf(c)]]));
  assert.deepEqual(placed, {
    ui: ['client:0', 0],
    api: ['server:0', 0],
    ledger: ['server:0', 1],
    queue: ['server:1', 0],
    bank: ['server:2', 0],
  });
  // One gutter to the left of the first column, one to the right of each.
  assert.deepEqual(grid.guts, ['g0', 'g1', 'g2', 'g3', 'g4']);
  assert.deepEqual(grid.side['server:1'], { l: 'g2', r: 'g3' });
});

test('a column is as wide as what it holds: tables, or only outside systems, or a box', () => {
  const one = (role, w, ents) => ({
    loci: [{ id: 'hall', name: '厅', x: 0, y: 0, w: 400, h: 100 }],
    concepts: [{ id: 'c', name: '甲', role, locus: 'hall', box: { x: 0, y: 0, w, h: 60 } }],
    inside: ents ? { c: { ents } } : undefined,
  });
  assert.equal(buildGrid(one('support', 150)).colW['hall:0'], 190);
  assert.equal(buildGrid(one('support', 260)).colW['hall:0'], 230);
  assert.equal(buildGrid(one('external', 260)).colW['hall:0'], 160);
  assert.equal(buildGrid(one('support', 150, [{ name: 't', kind: '表' }])).colW['hall:0'], 278);
  // An outside system that stands with a component of its own tables makes that column no narrower.
  assert.equal(
    buildGrid({
      ...one('external', 260),
      concepts: [
        ...one('support', 260).concepts,
        { id: 'd', name: '乙', role: 'support', locus: 'hall', box: { x: 100, y: 0, w: 200, h: 60 } },
      ],
      inside: { d: { ents: [{ name: 't', kind: '表' }] } },
    }).colW['hall:0'],
    278,
  );
  // A place with no component still gets a column, so that its frame can be drawn.
  const intent = desk();
  const empty = buildGrid({
    ...intent,
    loci: [...intent.loci, { id: 'yard', name: '院子', x: 950, y: 10, w: 100, h: 100 }],
  });
  assert.deepEqual(empty.cols, [...buildGrid(intent).cols, 'yard:0']);
  assert.equal(empty.colW['yard:0'], 180);
  assert.deepEqual(empty.frames.at(-1), { id: 'yard', name: '院子', cols: ['yard:0'] });
});

test('the places are taken in the order of the overview, whatever order the intent lists them in', () => {
  const intent = desk();
  intent.loci.reverse();
  intent.concepts.reverse();
  const grid = buildGrid(intent);
  assert.deepEqual(grid.cols, ['client:0', 'server:0', 'server:1', 'server:2']);
  assert.equal(grid.rowOf({ id: 'ledger' }), 1);
});

// --- The picture and its lines -------------------------------------------------------------------

// The points a path names: where it starts, the ends of its lines and curves, and the corners the curves round.
function anchors(d) {
  const out = [];
  for (const [, command, args] of d.matchAll(/([MLQ])([^MLQ]+)/g)) {
    const points = args.trim().split(/\s+/).map((pair) => pair.split(',').map(Number));
    if (command === 'Q') out.push(points[0], points[1]);
    else out.push(points[0]);
  }
  return out;
}
function between(p, q, step = 2) {
  const n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / step));
  return Array.from({ length: n + 1 }, (_, i) => [
    p[0] + ((q[0] - p[0]) * i) / n,
    p[1] + ((q[1] - p[1]) * i) / n,
  ]);
}
const inside = (p, r, pad = 0) => p[0] > r.x + pad && p[0] < r.x + r.w - pad && p[1] > r.y + pad && p[1] < r.y + r.h - pad;

// Lay an intent out and check everything the picture promises. Returns what was laid out.
function checkLayout(intent, showCode = false) {
  const before = JSON.stringify(intent);
  const layout = layoutAndRoute(intent, showCode);
  assert.equal(JSON.stringify(intent), before, 'laying the map out changed the intent');
  assert.equal(JSON.stringify(layoutAndRoute(intent, showCode)), JSON.stringify(layout), 'the map is not the same each time it is laid out');
  const { grid, geo, routes, w, h } = layout;

  const tables = (intent.graph && intent.graph.tables) || [];
  const rects = Object.values(geo.rects);
  // Each table is one chip, inside the column and the row of the component that holds it.
  assert.deepEqual(Object.keys(geo.rects).sort(), tables.map((t) => t.name).sort());
  for (const table of tables) {
    const rect = geo.rects[table.name];
    const left = geo.colX[rect.col];
    assert.ok(rect.x >= left && rect.x + rect.w <= left + grid.colW[rect.col], `${table.name} lies outside its column`);
    assert.ok(
      rect.y >= geo.rowTop[rect.row] && rect.y + rect.h <= geo.rowBottom[rect.row],
      `${table.name} lies outside its row`,
    );
  }
  for (let i = 0; i < rects.length; i++)
    for (let j = 0; j < i; j++)
      assert.ok(
        !(
          rects[i].x < rects[j].x + rects[j].w &&
          rects[j].x < rects[i].x + rects[i].w &&
          rects[i].y < rects[j].y + rects[j].h &&
          rects[j].y < rects[i].y + rects[i].h
        ),
        `${rects[i].name} and ${rects[j].name} overlap`,
      );
  // The picture holds its chips and the last of its rows.
  assert.ok(rects.every((r) => r.x + r.w <= w && r.y + r.h <= h));
  assert.ok(Math.max(...geo.rowBottom) <= h);
  // A gutter is as wide as the lanes it carries, and no wider; so is a band.
  for (const [g, lanes] of Object.entries(geo.gutK))
    assert.ok(Math.abs(geo.gutX[g][1] - geo.gutX[g][0] - (lanes ? 20 + lanes * 9 : 0)) < 1e-9, `gutter ${g}`);
  for (const [b, lanes] of Object.entries(geo.bandK))
    assert.ok(Math.abs(geo.bandR[b][1] - geo.bandR[b][0] - (lanes ? 14 + lanes * 9 : 0)) < 1e-9, `band ${b}`);

  // A line for a relation between two components and for a self relation; none for one inside a component.
  const owner = Object.fromEntries(tables.map((t) => [t.name, t.owner]));
  const drawn = (intent.graph && intent.graph.rels) || [];
  assert.deepEqual(
    routes.cross.map((e) => e.rel),
    drawn.filter((r) => r.self || owner[r.a] !== owner[r.b]),
  );

  const runs = [];
  const bands = [];
  for (const e of routes.cross) {
    if (e.rel.self) {
      assert.ok(inside([e.cx, e.cy], e.a, 1), 'a self relation is drawn inside its table');
      assert.match(e.d, /^M[\d.,-]+ a 6 6 0 1 1 /);
      continue;
    }
    // It starts at a side of its table and ends at a side of the other.
    for (const [end, chip] of [
      [e.pa, e.a],
      [e.pb, e.b],
    ]) {
      assert.ok(end[0] === chip.x || end[0] === chip.x + chip.w, `${e.rel.a} → ${e.rel.b} does not start at an edge`);
      assert.ok(end[1] >= chip.y && end[1] <= chip.y + chip.h);
    }
    // From its first corner to its last it runs in a gutter between columns or a band between rows,
    // and crosses no table.
    const pts = anchors(e.d);
    assert.deepEqual(pts[0], e.pa);
    assert.deepEqual(pts.at(-1), e.pb);
    const inGutter = (p) =>
      Object.entries(geo.gutX).some(([g, [x0, x1]]) => geo.gutK[g] > 0 && p[0] >= x0 - 2 && p[0] <= x1 + 2);
    const inBand = (p) =>
      Object.entries(geo.bandR).some(([b, [y0, y1]]) => geo.bandK[b] > 0 && p[1] >= y0 - 2 && p[1] <= y1 + 2);
    const corners = pts.slice(1, -1);
    corners.forEach((p, i) => {
      assert.ok(inGutter(p) || inBand(p), `${e.rel.a} → ${e.rel.b} leaves the gutters and bands at ${p}`);
      for (const at of i ? between(corners[i - 1], p, 4) : []) {
        const hit = rects.find((chip) => inside(at, chip, 0.5));
        assert.equal(hit, undefined, `${e.rel.a} → ${e.rel.b} crosses ${hit && hit.name} at ${at}`);
      }
    });
    // The lanes it was given exist.
    assert.ok(e.ka < geo.gutK[e.ga], `${e.rel.a} → ${e.rel.b} runs in a lane gutter ${e.ga} does not have`);
    const turn = e.ga === e.gb ? e.pb[1] : (geo.bandR[e.band][0] + geo.bandR[e.band][1]) / 2;
    runs.push({ g: e.ga, from: e.pa[1], to: turn, lane: e.ka, name: `${e.rel.a} → ${e.rel.b}` });
    if (e.ga !== e.gb) {
      assert.ok(e.kc < geo.gutK[e.gb]);
      assert.ok(e.kb < geo.bandK[e.band]);
      runs.push({ g: e.gb, from: e.pb[1], to: turn, lane: e.kc, name: `${e.rel.a} → ${e.rel.b}` });
      bands.push({
        band: e.band,
        from: geo.gutX[e.ga][0],
        to: geo.gutX[e.gb][1],
        lane: e.kb,
        name: `${e.rel.a} → ${e.rel.b}`,
      });
    }
    // Its label sits on its longest stretch.
    const [p, q] = [e.best.p, e.best.q];
    assert.ok(Math.abs((q[0] - p[0]) * (e.mid[1] - p[1]) - (q[1] - p[1]) * (e.mid[0] - p[0])) < 1e-6);
    assert.ok(e.mid[0] >= Math.min(p[0], q[0]) - 1e-9 && e.mid[0] <= Math.max(p[0], q[0]) + 1e-9);
    assert.ok(e.mid[1] >= Math.min(p[1], q[1]) - 1e-9 && e.mid[1] <= Math.max(p[1], q[1]) + 1e-9);
  }
  // Two lines that share a gutter, or a band, and run beside each other do not share a lane.
  const beside = (p, q) => Math.min(p.from, p.to) < Math.max(q.from, q.to) && Math.min(q.from, q.to) < Math.max(p.from, p.to);
  for (const list of [runs, bands])
    for (let i = 0; i < list.length; i++)
      for (let j = 0; j < i; j++) {
        const [p, q] = [list[i], list[j]];
        const shared = list === bands ? p.band === q.band : p.g === q.g;
        if (shared && beside(p, q)) assert.notEqual(p.lane, q.lane, `${p.name} and ${q.name} share a lane`);
      }
  return layout;
}

test('every table is placed once inside its component, and a line joins tables of different components', () => {
  const intent = desk();
  const { routes, geo } = checkLayout(intent);
  // The queue's two tables are in one component: the line between them is the component's own to draw.
  assert.deepEqual(
    routes.cross.map((e) => `${e.rel.a}-${e.rel.b}${e.rel.self ? ' (self)' : ''}`).sort(),
    ['ledger_lines-orders', 'ledger_lines-queue_jobs', 'orders-orders (self)', 'queue_jobs-orders'],
  );
  // Tables of one component sit side by side: two half-width chips in the 278-wide column.
  assert.equal(geo.rects.queue_jobs.x + geo.rects.queue_jobs.w + 8, geo.rects.dead_jobs.x);
  assert.ok(Math.abs(geo.rects.queue_jobs.w - geo.rects.dead_jobs.w) < 1e-9);
});

test('labels of different lines do not sit on top of each other', () => {
  const { routes } = checkLayout(desk());
  const labels = routes.cross.filter((e) => !e.rel.self).map((e) => e.mid);
  for (let i = 0; i < labels.length; i++)
    for (let j = 0; j < i; j++)
      assert.ok(
        Math.abs(labels[i][0] - labels[j][0]) >= 24 || Math.abs(labels[i][1] - labels[j][1]) >= 24,
        `labels ${labels[i]} and ${labels[j]} are too close`,
      );
});

test('a gutter grows with the lines that share it', () => {
  const { geo } = checkLayout(desk());
  const busy = Object.entries(geo.gutK).filter(([, lanes]) => lanes > 1);
  assert.ok(busy.length > 0, 'no gutter carries two lanes in this intent');
  for (const [g, lanes] of busy)
    assert.equal(geo.gutX[g][1] - geo.gutX[g][0], 20 + lanes * 9);
});

test('with the code shown, a row grows only where a component has code of its own', () => {
  const intent = desk();
  const plain = checkLayout(intent);
  const code = checkLayout(intent, true);
  assert.ok(code.h > plain.h);
  const height = (layout, row) => layout.geo.rowBottom[row] - layout.geo.rowTop[row];
  // The interface and the queue have functions; the ledger has only a table.
  assert.ok(height(code, 0) > height(plain, 0));
  assert.equal(height(code, 1), height(plain, 1));
});

test('an intent without tables has no chips and draws no line', () => {
  const intent = desk();
  delete intent.graph;
  delete intent.inside;
  const layout = checkLayout(intent);
  assert.deepEqual(layout.geo.rects, {});
  assert.deepEqual(layout.routes.cross, []);
});

// Places, boxes, tables and relations chosen by a fixed sequence of numbers: many shapes, the same each run.
function randomIntent(seed) {
  let state = (seed * 2654435761) >>> 0;
  const next = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  const oneOf = (list) => list[Math.floor(next() * list.length)];
  const loci = [];
  const concepts = [];
  const tables = [];
  const rels = [];
  const inside = {};
  let count = 0;
  for (let l = 0; l < 2 + Math.floor(next() * 3); l++) {
    const locus = `p${l}`;
    loci.push({ id: locus, name: `场所${l}`, x: l * 420, y: 0, w: 400, h: 320 });
    for (let k = 0, n = Math.floor(next() * 6); k < n; k++) {
      const id = `c${l}_${k}`;
      const box = {
        x: l * 420 + 10 + Math.floor(next() * 3) * 125,
        y: 10 + Math.floor(next() * 3) * 100,
        w: oneOf([120, 150, 200]),
        h: 80,
      };
      concepts.push({ id, name: id, role: oneOf(['core', 'support', 'external', 'external']), locus, box });
      const ents = [];
      for (let i = 0, t = Math.floor(next() * 6); i < t; i++) {
        const name = `t${count++}`;
        ents.push({ name, kind: '表' });
        tables.push({ name, owner: id });
      }
      if (next() < 0.6) ents.push({ name: `f${count++}`, kind: oneOf(['结构体', '函数', '接口']) });
      if (ents.length) inside[id] = { ents };
    }
  }
  for (let i = 0; i < tables.length; i++)
    for (let j = 0; j < tables.length; j++)
      if (next() < 0.15) rels.push({ a: tables[i].name, b: tables[j].name, fk: next() < 0.5, self: i === j });
  return { loci, concepts, inside, graph: { tables, rels } };
}

test('whatever places, boxes, tables and relations an intent has, every table is placed once and every line keeps to its channels', () => {
  for (let seed = 1; seed <= 300; seed++) checkLayout(randomIntent(seed));
});

// --- The view without a page ---------------------------------------------------------------------

// Both scripts as the page assembles them, in a context where touching the page is an error.
const source = ['intent-map.js', 'intent-view.js']
  .map((name) => readFileSync(join(__dirname, '../web', name), 'utf8'))
  .join('\n');
const noPage = new Proxy(
  {},
  {
    get: (_, name) => () => {
      throw new Error(`the view touched ${String(name)} with no page to draw`);
    },
  },
);
const { createIntentView } = vm.runInNewContext(source + '\n;({createIntentView})', {
  document: noPage,
  window: noPage,
});
const viewOf = (intent) =>
  createIntentView({ snapshot: { intent }, files: [], $: noPage, escape: (text) => String(text) });

// What the view writes into an address after it read `query`, as an object.
function address(view, query) {
  view.load(new URLSearchParams(query));
  return saved(view);
}
function saved(view) {
  const out = new URLSearchParams();
  view.save(out);
  return Object.fromEntries(out);
}
// Where a search result or a link takes the reader. Reading an address again starts from
// the first page, so the address is taken from where the jump left the view.
function afterJump(view, kind, id) {
  const found = view.jump(kind, id);
  return [found, saved(view)];
}
// What the assistant is told after the view read `query`. The view was made in another
// context, so what it returns is copied into this one before it is compared.
function told(view, query) {
  address(view, query);
  return JSON.parse(JSON.stringify(view.context()));
}

test('an address names a page, and keeps only what the intent has', () => {
  const view = viewOf(desk());
  assert.deepEqual(address(view, ''), { stage: '1' });
  assert.deepEqual(address(view, 'stage=0'), { stage: '1' });
  assert.deepEqual(address(view, 'stage=8.5'), { stage: '1' });
  assert.deepEqual(address(view, 'stage=8'), { stage: '8' });
  assert.deepEqual(address(view, 'stage=9'), { stage: '1' });
  // Nothing of this is in the intent, so none of it reaches the page.
  assert.deepEqual(
    address(
      view,
      'stage=4&m=nope&step=7&b=0&c=nope&t=nope&x=nope&d=nope&lay=odd&mf=odd&cf=nope&mx=1&mc=1',
    ),
    { stage: '4', m: 'submit', step: '1' },
  );
  // A selection that is a table, a component's own tables or a relation between two tables is kept.
  assert.deepEqual(address(view, 'stage=3&t=e:queue_jobs%7Corders&mf=conv&mc=1'), {
    stage: '3',
    t: 'e:queue_jobs|orders',
    mf: 'conv',
    mc: '1',
  });
  assert.deepEqual(address(view, 'stage=3&t=e:queue_jobs%7Cnope'), { stage: '3' });
});

test('each page comes back from its address as it was written', () => {
  const view = viewOf(desk());
  const pages = [
    'stage=1',
    'stage=2',
    'stage=2&lay=full',
    'stage=3&c=api',
    'stage=3&t=orders&mf=fk&mc=1',
    'stage=4&m=submit&step=2',
    'stage=4&m=retry&step=1&b=2',
    'stage=5&m=retry&step=1&x=order&cf=queue&mx=1&lay=graph',
    'stage=6&m=retry&step=1&d=retry-later&cf=api',
    'stage=7&m=submit&step=3',
    'stage=8',
  ];
  for (const page of pages) assert.deepEqual(address(view, page), Object.fromEntries(new URLSearchParams(page)), page);
  // The first page and the last say nothing about a mechanism, a rule or a decision.
  assert.deepEqual(address(view, 'stage=8&m=submit&step=2&c=api'), { stage: '8', c: 'api' });
});

test('the mechanism and the rule stay as they were when the address does not name them', () => {
  const view = viewOf(desk());
  address(view, 'stage=5&m=retry&step=1&x=order');
  assert.deepEqual(address(view, 'stage=4'), { stage: '4', m: 'retry', step: '1' });
  assert.deepEqual(address(view, 'stage=5'), { stage: '5', m: 'retry', step: '1', x: 'order' });
  // A mechanism named without a step opens on its first own step; a step it does not have is not one.
  assert.deepEqual(address(view, 'stage=4&m=submit'), { stage: '4', m: 'submit', step: '1' });
  assert.deepEqual(address(view, 'stage=4&m=submit&step=9'), { stage: '4', m: 'submit', step: '1' });
});

test('a borrowed row is named by the number of the step it borrows, and only where one is borrowed', () => {
  const view = viewOf(desk());
  // The second mechanism borrows the second step of the first right after its own first step.
  assert.deepEqual(address(view, 'stage=4&m=retry&step=1&b=2'), { stage: '4', m: 'retry', step: '1', b: '2' });
  // The first mechanism borrows nothing, and the second mechanism borrows nothing after a step it has not.
  assert.deepEqual(address(view, 'stage=4&m=submit&step=2&b=2'), { stage: '4', m: 'submit', step: '2' });
  assert.deepEqual(address(view, 'stage=4&m=retry&step=1&b=3'), { stage: '4', m: 'retry', step: '1' });
  assert.deepEqual(address(view, 'stage=4&m=retry&step=1&b=02'), { stage: '4', m: 'retry', step: '1' });
});

test('the assistant is told the page and what is selected on it', () => {
  const view = viewOf(desk());
  assert.deepEqual(told(view, ''), { view: 'intent', intentStage: 1, label: '设计意图 · 它是什么' });
  assert.deepEqual(told(view, 'stage=2'), { view: 'intent', intentStage: 2, label: '设计意图 · 全景图' });
  assert.deepEqual(told(view, 'stage=3&c=api'), {
    view: 'intent',
    intentStage: 3,
    concept: 'api',
    label: '设计意图 · 包与实体 · 订单接口',
  });
  assert.deepEqual(told(view, 'stage=3&m=retry&step=1&t=orders'), {
    view: 'intent',
    intentStage: 3,
    table: 'orders',
    label: '设计意图 · 包与实体 · orders',
  });
  // A component's frame on the map is its component; the line between two tables is told by both ends.
  assert.deepEqual(told(view, 'stage=3&t=r:queue'), {
    view: 'intent',
    intentStage: 3,
    concept: 'queue',
    label: '设计意图 · 包与实体 · 任务队列',
  });
  assert.deepEqual(told(view, 'stage=3&t=e:queue_jobs%7Corders'), {
    view: 'intent',
    intentStage: 3,
    fromTable: 'queue_jobs',
    toTable: 'orders',
    label: '设计意图 · 包与实体 · queue_jobs → orders',
  });
  // The pages that show a mechanism's steps name the mechanism and the step.
  assert.deepEqual(told(view, 'stage=4&m=submit&step=2'), {
    view: 'intent',
    intentStage: 4,
    mechanism: 'submit',
    intentStep: 2,
    label: '设计意图 · 机制 · 下单入队 · 第 2 步',
  });
  assert.deepEqual(told(view, 'stage=7&m=submit&step=2'), {
    view: 'intent',
    intentStage: 7,
    mechanism: 'submit',
    intentStep: 2,
    label: '设计意图 · 代码 · 下单入队 · 第 2 步',
  });
  assert.deepEqual(told(view, 'stage=8'), { view: 'intent', intentStage: 8, label: '设计意图 · 校准' });
});

test("on a borrowed row the assistant is told the step on the screen, which is the other mechanism's", () => {
  const view = viewOf(desk());
  // The row belongs to the second mechanism, but what the page shows is step 2 of the first.
  assert.deepEqual(told(view, 'stage=4&m=retry&step=1&b=2'), {
    view: 'intent',
    intentStage: 4,
    mechanism: 'submit',
    intentStep: 2,
    label: '设计意图 · 机制 · 下单入队 · 第 2 步',
  });
  assert.deepEqual(told(view, 'stage=4&m=retry&step=1'), {
    view: 'intent',
    intentStage: 4,
    mechanism: 'retry',
    intentStep: 1,
    label: '设计意图 · 机制 · 失败重试 · 第 1 步',
  });
});

test('the rules page names its rule and the decisions page the decision that is open, not a mechanism picked up elsewhere', () => {
  const view = viewOf(desk());
  // Coming from the steps of the first mechanism must not leave that mechanism in what is told.
  address(view, 'stage=4&m=submit&step=2');
  assert.deepEqual(told(view, 'stage=5&m=submit&step=2&x=once&cf=queue'), {
    view: 'intent',
    intentStage: 5,
    topic: 'once',
    label: '设计意图 · 规则 · 避免重复任务',
  });
  assert.deepEqual(told(view, 'stage=6&m=submit&step=2'), {
    view: 'intent',
    intentStage: 6,
    label: '设计意图 · 决定',
  });
  // An open decision names the steps it appears at: the one in view when it is one of them.
  assert.deepEqual(told(view, 'stage=6&m=submit&step=2&d=table-queue'), {
    view: 'intent',
    intentStage: 6,
    decision: 'table-queue',
    mechanism: 'submit',
    intentStep: 2,
    label: '设计意图 · 决定 · 下单入队 · 第 2 步 · 用数据库表作队列',
  });
  assert.deepEqual(told(view, 'stage=6&m=retry&step=1&d=table-queue'), {
    view: 'intent',
    intentStage: 6,
    decision: 'table-queue',
    mechanism: 'retry',
    intentStep: 1,
    label: '设计意图 · 决定 · 失败重试 · 第 1 步 · 用数据库表作队列',
  });
  assert.deepEqual(told(view, 'stage=6&m=retry&step=1&d=retry-later&lay=graph'), {
    view: 'intent',
    intentStage: 6,
    decision: 'retry-later',
    mechanism: 'retry',
    intentStep: 1,
    label: '设计意图 · 决定 · 失败重试 · 第 1 步 · 失败后等一会儿再试',
  });
});

test('beside the overview a decision is always open, and it opens on the step of it that is in view', () => {
  const view = viewOf(desk());
  // Arriving without a decision opens the first, at its first step.
  address(view, 'stage=4&m=submit&step=1');
  assert.deepEqual(address(view, 'stage=6&lay=graph'), {
    stage: '6',
    lay: 'graph',
    m: 'submit',
    step: '2',
    d: 'table-queue',
  });
  // The decision is attached to two steps: the one in view is chosen, here the second mechanism's.
  address(view, 'stage=4&m=retry&step=1');
  assert.deepEqual(address(view, 'stage=6&lay=graph'), {
    stage: '6',
    lay: 'graph',
    m: 'retry',
    step: '1',
    d: 'table-queue',
  });
  // A step it is not attached to falls back to its first.
  address(view, 'stage=4&m=submit&step=3');
  assert.deepEqual(address(view, 'stage=6&lay=graph'), {
    stage: '6',
    lay: 'graph',
    m: 'submit',
    step: '2',
    d: 'table-queue',
  });
  // A decision named in the address is the one that is open, at a step of its own.
  assert.deepEqual(address(view, 'stage=6&lay=graph&d=retry-later&m=submit&step=2'), {
    stage: '6',
    lay: 'graph',
    m: 'retry',
    step: '1',
    d: 'retry-later',
  });
});

test('a search result or a link opens the page that shows what it names', () => {
  const view = viewOf(desk());
  // A component with a page of its own opens it; one without opens the overview.
  assert.deepEqual(afterJump(view, 'concept', 'queue'), [true, { stage: '3', c: 'queue' }]);
  assert.deepEqual(afterJump(view, 'concept', 'bank'), [true, { stage: '2', c: 'bank' }]);
  assert.deepEqual(afterJump(view, 'mechanism', 'retry'), [true, { stage: '4', m: 'retry', step: '1' }]);
  assert.deepEqual(afterJump(view, 'topic', 'order'), [true, { stage: '5', m: 'retry', step: '1', x: 'order' }]);
  assert.deepEqual(afterJump(view, 'decision', 'retry-later'), [true, { stage: '6', m: 'retry', step: '1', d: 'retry-later' }]);
  assert.deepEqual(afterJump(view, 'table', 'queue_jobs'), [true, { stage: '3', t: 'queue_jobs' }]);
  // A table's relations are part of the map: a relation names the page too.
  assert.deepEqual(afterJump(view, 'table', 'e:queue_jobs|orders'), [true, { stage: '3', t: 'e:queue_jobs|orders' }]);
  // What the intent does not have is not found, and the reader stays where they were.
  for (const [kind, id] of [['concept', 'nope'], ['mechanism', 'nope'], ['topic', 'nope'], ['decision', 'nope'], ['table', 'nope'], ['page', '1']])
    assert.deepEqual(afterJump(view, kind, id), [false, { stage: '3', t: 'e:queue_jobs|orders' }], `${kind}: ${id}`);
});

test('a table leads to the map even when the address names a component page', () => {
  const view = viewOf(desk());
  address(view, 'stage=3&c=api');
  assert.deepEqual(afterJump(view, 'table', 'orders'), [true, { stage: '3', t: 'orders' }]);
});

test('without an intent the view has nothing to show, to save or to find', () => {
  const view = createIntentView({ snapshot: {} });
  assert.equal(view.hasData(), false);
  assert.equal(view.jump('mechanism', 'submit'), false);
  assert.deepEqual(told(view, ''), {});
  const saved = new URLSearchParams('stage=4');
  view.load(new URLSearchParams('stage=7'));
  view.save(saved);
  assert.deepEqual(Object.fromEntries(saved), { stage: '4' });
});

test('with one component and one step, every address is read as one of the pages that exist', () => {
  const view = viewOf(stall());
  assert.equal(view.hasData(), true);
  // No component page, no map, no rule and no decision: an address that selects one, or that asks for
  // the picture beside a list that has no row, is read as the empty page.
  assert.deepEqual(address(view, 'stage=3&c=till'), { stage: '3', c: 'till' });
  for (const page of ['stage=3&c=nope', 'stage=3&t=orders&mf=fk&mc=1', 'stage=3&t=r:till', 'stage=3&t=e:a%7Cb'])
    assert.deepEqual(address(view, page), { stage: '3' }, page);
  for (const page of ['stage=5', 'stage=5&lay=graph', 'stage=5&lay=graph&x=once'])
    assert.deepEqual(address(view, page), { stage: '5', m: 'sell', step: '1' }, page);
  for (const page of ['stage=6', 'stage=6&lay=graph', 'stage=6&lay=graph&d=once'])
    assert.deepEqual(address(view, page), { stage: '6', m: 'sell', step: '1' }, page);
  // The one mechanism and its one step are what the pages about a mechanism open on.
  for (const page of ['stage=4', 'stage=4&m=sell&step=1&b=1', 'stage=4&m=nope&step=7'])
    assert.deepEqual(address(view, page), { stage: '4', m: 'sell', step: '1' }, page);
  assert.deepEqual(address(view, 'stage=7'), { stage: '7', m: 'sell', step: '1' });
  assert.deepEqual(address(view, 'stage=8'), { stage: '8' });
  // The assistant is told the page, and what is selected on it when there is something to select.
  assert.deepEqual(told(view, 'stage=3'), { view: 'intent', intentStage: 3, label: '设计意图 · 包与实体' });
  assert.deepEqual(told(view, 'stage=3&c=till'), {
    view: 'intent',
    intentStage: 3,
    concept: 'till',
    label: '设计意图 · 包与实体 · 收银盒',
  });
  assert.deepEqual(told(view, 'stage=5&lay=graph'), { view: 'intent', intentStage: 5, label: '设计意图 · 规则' });
  assert.deepEqual(told(view, 'stage=6&lay=graph'), { view: 'intent', intentStage: 6, label: '设计意图 · 决定' });
  // A search result opens the page that exists: the component's card on the overview, the mechanism's steps.
  assert.deepEqual(afterJump(view, 'concept', 'till'), [true, { stage: '2', c: 'till' }]);
  assert.deepEqual(afterJump(view, 'mechanism', 'sell'), [true, { stage: '4', m: 'sell', step: '1' }]);
  for (const [kind, id] of [['topic', 'once'], ['decision', 'once'], ['table', 'orders']])
    assert.deepEqual(afterJump(view, kind, id), [false, { stage: '4', m: 'sell', step: '1' }], `${kind}: ${id}`);
});
