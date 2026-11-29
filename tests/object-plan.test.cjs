'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ObjectPlan = require('../web/object-plan.js');

test('package object graph keeps objects, attaches members, and infers imports', () => {
  const files = [
    {
      id: 0,
      path: 'pkg/orders.py',
      symbols: [
        ['OrderService', 3, 'class OrderService:', 12],
        ['OrderService.run', 7, 'def run(self, order):', 10],
        ['build_order', 16, 'def build_order(data):', 18],
      ],
    },
    {
      id: 1,
      path: 'pkg/models.py',
      symbols: [['Order', 1, 'class Order:', 9]],
    },
    { id: 2, path: 'pkg/constants.py', symbols: [] },
    {
      id: 3,
      path: 'outside/other.py',
      symbols: [['Other', 1, 'class Other:', 3]],
    },
  ];
  const statements = [
    [0, 1, 0, [1]],
    [0, 2, 1, [1]],
    [1, 2, 2, [0]],
  ];
  const texts = [
    'from pkg.models import Order',
    'from pkg.models import Order',
    'from pkg.orders import OrderService',
  ];

  const graph = ObjectPlan.build(files, statements, texts, 'pkg');
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.byId.has('object:0:0'), true);
  assert.equal(graph.byId.has('object:0:1'), false);
  assert.equal(graph.byId.has('file:0'), true);
  assert.equal(graph.byId.has('file:2'), true);
  assert.equal(graph.byId.has('object:3:0'), false);

  const service = graph.byId.get('object:0:0');
  assert.equal(service.kind, 'class');
  assert.deepEqual(service.functions.map((member) => member.name), ['run']);
  assert.equal(service.functions[0].fullName, 'OrderService.run');
  assert.equal(service.functions[0].symbolIndex, 1);
  assert.equal(service.functions[0].line, 7);

  const module = graph.byId.get('file:0');
  assert.equal(module.kind, 'module');
  assert.deepEqual(module.functions.map((member) => member.name), ['build_order']);
  assert.equal(module.functions[0].symbolIndex, 2);
  assert.equal(graph.byId.get('file:2').kind, 'module');

  assert.equal(graph.nodes.some((node) => ['function', 'method'].includes(node.kind)), false);
  assert.equal(graph.edges.some((edge) => edge.kind === 'contains'), false);

  const imports = graph.edges.filter((edge) => edge.kind === 'imports');
  assert.equal(imports.length, 2);
  const orderImport = imports.find(
    (edge) => edge.from === 'object:0:0' && edge.to === 'object:1:0',
  );
  assert.ok(orderImport);
  assert.deepEqual(orderImport.sites, [0, 1]);
  assert.equal(orderImport.confidence, 'inferred');

  const reverseImport = imports.find(
    (edge) => edge.from === 'object:1:0' && edge.to === 'object:0:0',
  );
  assert.ok(reverseImport);
  assert.deepEqual(reverseImport.sites, [2]);
  assert.equal(service.degree.out, 2);
  assert.equal(service.degree.in, 1);
  assert.equal(service.degree.uniqueOut, 1);
  assert.equal(service.degree.uniqueIn, 1);
});

test('object visibility searches graph nodes while members remain in the inspector data', () => {
  const files = [
    {
      id: 0,
      path: 'pkg/widget.ts',
      symbols: [
        ['Widget', 1, 'export class Widget {}', 3],
        ['Widget.render', 4, 'render() {}', 6],
        ['createWidget', 8, 'export function createWidget() {}', 10],
        ['config', 12, 'export const config = {}', 12],
      ],
    },
  ];
  const graph = ObjectPlan.build(files, [], [], 'pkg');
  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.byId.get('object:0:0').kind, 'class');
  assert.equal(graph.byId.has('object:0:1'), false);
  assert.equal(graph.byId.has('object:0:2'), false);
  assert.equal(graph.byId.get('object:0:3').kind, 'object');
  assert.deepEqual(
    graph.byId.get('object:0:0').functions.map((member) => member.name),
    ['render'],
  );
  assert.deepEqual(
    graph.byId.get('file:0').functions.map((member) => member.name),
    ['createWidget'],
  );

  const rows = ObjectPlan.visible(graph, 'render');
  assert.deepEqual(rows, []);
  const beforeSelection = ObjectPlan.visible(graph).map((node) => node.id);
  const afterSelection = ObjectPlan.visible(graph, '', 'object:0:3').map(
    (node) => node.id,
  );
  assert.deepEqual(afterSelection, beforeSelection);
  const selected = ObjectPlan.visible(graph, 'missing', 'object:0:3');
  assert.equal(selected[0].id, 'object:0:3');
});

test('imports of a top-level function resolve to the containing module node', () => {
  const files = [
    {
      id: 0,
      path: 'pkg/consumer.py',
      symbols: [['Consumer', 1, 'class Consumer:', 4]],
    },
    {
      id: 1,
      path: 'pkg/factory.py',
      symbols: [['create', 1, 'def create():', 4]],
    },
  ];
  const graph = ObjectPlan.build(
    files,
    [[0, 1, 0, [1]]],
    ['from pkg.factory import create'],
    'pkg',
  );
  assert.equal(graph.nodes.length, 2);
  const edge = graph.edges.find((item) => item.kind === 'imports');
  assert.ok(edge);
  assert.equal(edge.from, 'object:0:0');
  assert.equal(edge.to, 'file:1');
});

test('initializer nodes and members are omitted from object views but preserved in source', () => {
  const files = [
    {
      id: 0,
      path: 'pkg/service.py',
      symbols: [
        ['Service', 1, 'class Service:', 12],
        ['Service.__init__', 2, 'def __init__(self):', 4],
        ['Service.__post_init__', 5, 'def __post_init__(self):', 5],
        ['Service.init', 6, 'def init(self):', 6],
        ['Service.run', 7, 'def run(self):', 8],
      ],
    },
    {
      id: 1,
      path: 'pkg/factory.py',
      symbols: [
        ['__init__', 1, 'def __init__():', 2],
        ['__post_init__', 3, 'def __post_init__():', 3],
        ['create', 5, 'def create():', 6],
      ],
    },
    { id: 2, path: 'pkg/__init__.py', symbols: [] },
    { id: 3, path: 'pkg/sub/__init__.py', symbols: [
      ['InitialState', 1, 'class InitialState:', 3],
      ['createState', 5, 'def createState():', 6],
    ] },
    { id: 4, path: 'pkg/init.ts', symbols: [['init', 1, 'export const init = {}', 1]] },
  ];
  const graph = ObjectPlan.build(files, [], [], 'pkg');
  assert.deepEqual(graph.nodes.map(node => node.name), ['Service', 'factory', 'InitialState']);
  const service = graph.byId.get('object:0:0');
  assert.deepEqual(service.functions.map((member) => member.name), ['run']);
  assert.deepEqual(
    graph.byId.get('file:1').functions.map((member) => member.name),
    ['create'],
  );
  assert.equal(files[0].symbols[1][0], 'Service.__init__');
  assert.equal(files[1].symbols[0][0], '__init__');
});

test('relationship-aware layout is deterministic and separates connected nodes', () => {
  const files = [
    {
      id: 0,
      path: 'pkg/a.py',
      symbols: [['A', 1, 'class A:', 3]],
    },
    {
      id: 1,
      path: 'pkg/b.py',
      symbols: [['B', 1, 'class B:', 3]],
    },
    {
      id: 2,
      path: 'pkg/c.py',
      symbols: [['C', 1, 'class C:', 3]],
    },
  ];
  const graph = ObjectPlan.build(
    files,
    [
      [0, 1, 0, [1]],
      [0, 2, 1, [2]],
    ],
    ['from pkg.b import B', 'from pkg.c import C'],
    'pkg',
  );
  const first = ObjectPlan.layout(graph.nodes, graph.edges, 760);
  const second = ObjectPlan.layout(graph.nodes, graph.edges, 760);
  for (const node of graph.nodes) {
    assert.deepEqual(first.positions.get(node.id), second.positions.get(node.id));
  }
  const a = first.positions.get('object:0:0');
  const b = first.positions.get('object:1:0');
  const c = first.positions.get('object:2:0');
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.ok(first.width >= 760);
  assert.ok(first.height > 320);
});

test('bound object references keep data objects as leaves and expose evidence', () => {
  const files = [
    {
      id: 0,
      path: 'pkg/service.py',
      symbols: [
        ['Service', 1, 'class Service:', 12],
        ['Service.run', 4, 'def run(self) -> Plan:', 8],
      ],
    },
    {
      id: 1,
      path: 'pkg/plan.py',
      symbols: [['Plan', 1, 'class Plan:', 4]],
    },
  ];
  const graph = ObjectPlan.build(
    files,
    {
      fields: { 1: { Plan: ['items: tuple[str, ...]'] } },
      refs: {
        0: [
          ['Service', 1, 'Plan', 'type', 'run', 4, 'def run(self) -> Plan:'],
          ['Service', 1, 'Plan', 'call', 'run', 7, 'return Plan()'],
        ],
      },
    },
    'pkg',
  );
  const service = graph.byId.get('object:0:0');
  const plan = graph.byId.get('object:1:0');
  assert.deepEqual(plan.fields, ['items: tuple[str, ...]']);
  assert.equal(service.degree.out, 2);
  assert.equal(service.degree.uniqueOut, 1);
  assert.equal(plan.degree.out, 0);
  assert.equal(plan.degree.uniqueIn, 1);
  assert.equal(graph.edges.length, 1);
  assert.deepEqual(graph.edges[0].sites.map((site) => site.kind), ['type', 'call']);
  assert.equal(ObjectPlan.neighborhood(graph, plan.id, false).nodes.length, 2);
});

test('object groups can narrow a dense package without changing the full graph', () => {
  const files = [
    { id: 0, path: 'pkg/model/order.py', symbols: [['Order', 1, 'class Order:', 3]] },
    { id: 1, path: 'pkg/service/order_service.py', symbols: [['OrderService', 1, 'class OrderService:', 3]] },
    { id: 2, path: 'pkg/repository/order_repo.py', symbols: [['OrderRepository', 1, 'class OrderRepository:', 3]] },
  ];
  const graph = ObjectPlan.build(files, { refs: {} }, 'pkg');
  assert.deepEqual(graph.groups.map((group) => group.id), ['model', 'repository', 'service']);
  const services = ObjectPlan.groupSlice(graph, 'service');
  assert.deepEqual(services.nodes.map((node) => node.name), ['OrderService']);
  assert.equal(services.totalNodes, graph.totalNodes);
});


test('agent package analysis becomes the object grouping when supplied', () => {
  const files = [
    { id: 0, path: 'pkg/model/order.py', pkg: 'pkg', symbols: [['Order', 1, 'class Order:', 3]] },
    { id: 1, path: 'pkg/service/order_service.py', pkg: 'pkg', symbols: [['OrderService', 1, 'class OrderService:', 3]] },
    { id: 2, path: 'pkg/adapter/order_repo.py', pkg: 'pkg', symbols: [['OrderRepository', 1, 'class OrderRepository:', 3]] },
  ];
  const graph = ObjectPlan.build(
    files,
    { refs: {} },
    'pkg',
    undefined,
    {
      basis: 'Agent 源码解读',
      groups: [
        { id: 'domain-model', name: '领域模型', tone: 'jade', why: '聚合根', members: ['model'] },
        { id: 'domain-service', name: '领域服务', tone: 'violet', why: '业务协作', members: ['service'] },
        { id: 'persistence', name: '持久化', tone: 'gold', why: '保存数据', members: ['adapter'] },
      ],
    },
  );
  assert.equal(graph.groupMode, 'agent');
  assert.equal(graph.groupBasis, 'Agent 源码解读');
  assert.deepEqual(graph.groups.map((group) => group.name), ['领域模型', '领域服务', '持久化']);
  assert.equal(graph.byId.get('object:1:0').group, 'domain-service');
  assert.equal(graph.byId.get('object:1:0').groupInfo.why, '业务协作');
});

test('object diagnostics expose cycles and high-coupling hubs', () => {
  const files = Array.from({ length: 8 }, (_, id) => ({
    id,
    path: `pkg/${String.fromCharCode(97 + id)}.py`,
    symbols: [[`Node${id}`, 1, `class Node${id}:`, 3]],
  }));
  const refs = { 0: [] };
  for (let id = 1; id < 8; id += 1)
    refs[0].push(['Node0', id, `Node${id}`, 'call', 'run', id, `Node${id}()`]);
  refs[7] = [['Node7', 0, 'Node0', 'call', 'run', 9, 'Node0()']];
  const graph = ObjectPlan.build(files, { refs, fields: {} }, 'pkg');
  assert.equal(graph.diagnostics.complex, true);
  assert.equal(graph.diagnostics.hubs[0].name, 'Node0');
  assert.ok(graph.diagnostics.cyclePaths.some((path) => path.includes('object:0:0')));
});
