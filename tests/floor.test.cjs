const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const src = ['floor-index.js', 'floor-semantics.js']
  .map((name) => readFileSync(join(__dirname, '../web', name), 'utf8'))
  .join('\n');
const { createFloorIndex, createFloorSemantics } = vm.runInNewContext(
  src + '\n;({createFloorIndex,createFloorSemantics})',
);
test('one statement targeting two physical packages in one group lights its group wire once', () => {
  const paths = ['src/basket/x.py', 'src/tax/y.py', 'src/payment/z.py'];
  const files = paths.map((path, id) => ({
    id,
    path,
    pkg: path.split('/').slice(0, -1).join('/'),
  }));
  const index = createFloorIndex(
    files,
    [[0, 1, 0, [1, 2]]],
    Object.fromEntries(files.map((f) => [f.pkg, f.pkg])),
    'Shop',
  );
  const groups = [
    { id: 'orders', members: ['basket'] },
    { id: 'billing', members: ['tax', 'payment'] },
  ];
  const semantics = createFloorSemantics(index, {
    floors: { src: { mode: 'clusters', groups } },
    notes: {},
  });
  const overview = semantics.floor('src', 'agent', '');
  assert.equal(overview.edges.length, 1);
  assert.equal(overview.edges[0].sites.length, 1);
  assert.equal(overview.edges[0].pairs.length, 2);
  assert.equal(overview.endpoint(2), '@group/billing');
  const group = semantics.floor('src', 'agent', 'orders');
  assert.equal(group.outgoing, 1);
  assert.equal(group.ports.size, 2);
  assert.equal(semantics.floor('src', 'physical', '').edges.length, 2);
});
