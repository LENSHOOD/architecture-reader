'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  geography,
  series,
  candidateIndex,
  visible,
  layout,
  originKey,
  band,
} = require('../web/smell-map.js');

test('candidate maps count implementations once per status and retain both originals and clone locations', () => {
  const tree = geography([
    ['pkg/a.ts', 100],
    ['pkg-b/b.ts', 200],
  ]);
  const a = { path: 'pkg/a.ts' },
    b = { path: 'pkg-b/b.ts' };
  const groups = [
    {
      id: 'a',
      kind: 'duplicate',
      status: 'confirmed',
      sites: [a, b],
      hits: [{ id: 0 }, { id: 4 }],
    },
    {
      id: 'b',
      kind: 'long-function',
      status: 'pending',
      sites: [b],
      hits: [{ id: 1 }],
    },
    { id: 'c', kind: 'large-class', status: 'dismissed', sites: [a], hits: [] },
  ];
  const index = candidateIndex(groups, tree);
  assert.equal(index.filtered('all').count(''), 3);
  assert.deepEqual(index.filtered('confirmed').rows('pkg', 'duplicate'), [
    groups[0],
  ]);
  assert.equal(index.filtered('confirmed').count('pkg-b'), 0);
  assert.equal(index.filtered('pending').count('pkg'), 0);
  assert.deepEqual(index.filtered('dismissed').rows('', ''), [groups[2]]);
  assert.equal(index.byHit.get(0)[0], index.byId.get('a'));
  assert.equal(index.byHit.get(4)[0], index.byId.get('a'));
});

test('clone evidence counts once, directory boundaries and the unfiltered LOC denominator survive drill-down', () => {
  const tree = geography([
    ['pkg/a.ts', 100],
    ['pkg/b.ts', 300],
    ['pkg-other/c.ts', 600],
  ]);
  const raw = series(
    [
      {
        kind: 'duplicate',
        sites: [{ path: 'pkg/a.ts' }, { path: 'pkg-other/c.ts' }],
      },
      { kind: 'complex-flow', sites: [{ path: 'pkg-other/c.ts' }] },
    ],
    tree,
  );
  assert.equal(raw.count(''), 2);
  assert.equal(raw.count('pkg', 'duplicate'), 1);
  assert.equal(raw.count('pkg-other', 'duplicate'), 0);
  assert.equal(raw.rows('pkg', '').length, 1);
  assert.equal(raw.density('pkg', 'duplicate'), 2.5);
  assert.equal(raw.density('', 'duplicate'), 1);
  assert.deepEqual(
    raw.children('', '').map((n) => n.count),
    [1, 1],
  );
  const reviewed = series([], tree);
  assert.equal(reviewed.count(''), 0);
  assert.equal(band(null, 1), 'na');
  assert.equal(series([], geography([['a.py', null]])).density('', ''), null);
});

test('small-item aggregation and responsive rectangular packing preserve the visible population', () => {
  const nodes = [719, 520, 90, 18, 12, 9, 3, 3, 1].map((count, i) => ({
    name: String(i),
    count,
  }));
  const total = nodes.reduce((n, row) => n + row.count, 0);
  const packed = visible(nodes, 0.04, 5);
  assert.equal(packed.at(-1).rest, 6);
  for (const width of [320, 960]) {
    const tiles = layout(packed, width, 240);
    for (const t of tiles) {
      assert.ok(t.w > 0 && t.h > 0);
      assert.ok(t.x + t.w <= width + 1e-8 && t.y + t.h <= 240 + 1e-8);
      assert.ok(
        Math.abs((t.w * t.h) / (width * 240) - t.node.count / total) < 1e-10,
      );
    }
    assert.ok(
      Math.abs(tiles.reduce((sum, t) => sum + t.w * t.h, 0) - width * 240) <
        1e-8,
    );
  }
});

test('a confirmed origin matches only its tool, rule and set of exact locations', () => {
  const a = { path: 'x.ts', start: 12, end: 16 },
    b = { path: 'y.ts', start: 21, end: 25 };
  const origin = { tool: 'jscpd', rule: 'duplicate', sites: [a, b] };
  assert.equal(originKey(origin), originKey({ ...origin, sites: [b, a] }));
  assert.notEqual(
    originKey(origin),
    originKey({ ...origin, sites: [a, { ...b, end: 26 }] }),
  );
  assert.notEqual(originKey(origin), originKey({ ...origin, tool: 'AST' }));
});
