'use strict';
// The interpretation changes the rooms, never the underlying import sites.
function createFloorSemantics(index, analysis) {
  const members = new Map();
  const join = (room, name) => (room ? room + '/' + name : name);
  for (const [room, spec] of Object.entries(analysis.floors)) {
    for (const group of spec.groups) {
      for (const name of group.members) {
        const path = join(room, name);
        members.set(path, {
          room,
          path,
          spec,
          group,
          note: analysis.notes[path],
        });
      }
    }
  }
  function context(path) {
    const result = [];
    for (let p = path; p; p = index.parentOf(p)) {
      if (members.has(p)) result.unshift(members.get(p));
    }
    return result;
  }
  function groupAt(room, id) {
    const spec = analysis.floors[room];
    return spec?.mode === 'clusters' && spec.groups.find((g) => g.id === id);
  }
  const groupKey = (id) => '@group/' + id;
  function order(a, b) {
    return b.sites.length - a.sites.length || a.key.localeCompare(b.key, 'en');
  }
  function overview(raw, spec) {
    const nodes = new Map(
      spec.groups.map((group) => {
        const path = groupKey(group.id);
        return [path, { path, name: group.name, group }];
      }),
    );
    const keyFor = (path) => {
      const member = members.get(path);
      return member?.room === raw.node.path ? groupKey(member.group.id) : null;
    };
    const byKey = new Map();
    for (const edge of raw.edges) {
      if (edge.kind !== 'inside') continue;
      const from = keyFor(edge.from),
        to = keyFor(edge.to);
      if (!from || !to || from === to) continue;
      const key = from + '~' + to;
      if (!byKey.has(key))
        byKey.set(key, {
          key,
          from,
          to,
          kind: 'inside',
          sites: new Set(),
          pairs: [],
        });
      const combined = byKey.get(key);
      for (const site of edge.sites) combined.sites.add(site);
      combined.pairs.push(edge);
    }
    for (const e of byKey.values())
      e.sites = [...e.sites].sort((a, b) => a - b);
    return {
      ...raw,
      mode: 'overview',
      spec,
      internal: [...nodes.values()],
      edges: [...byKey.values()].sort(order),
      byKey,
      ports: new Map(),
      nodeFor: (path) => nodes.get(path),
      nameFor: (path) => nodes.get(path)?.name || path,
      endpoint: (id) => keyFor(raw.endpoint(id)),
      label: '业务分组',
      annotation: (path) => nodes.get(path)?.group,
    };
  }
  function groupFloor(raw, spec, group) {
    const internal = group.members.map((m) =>
      index.tree.get(join(raw.node.path, m)),
    );
    const local = new Set(internal.map((n) => n.path));
    const edges = [],
      ports = new Map(),
      incoming = new Set(),
      outgoing = new Set();
    for (const e of raw.edges) {
      const from = local.has(e.from),
        to = local.has(e.to);
      if (!from && !to) continue;
      const kind = !from ? 'in' : !to ? 'out' : 'inside';
      edges.push({ ...e, kind });
      if (kind === 'inside') continue;
      const port = from ? e.to : e.from;
      if (!ports.has(port)) ports.set(port, { in: new Set(), out: new Set() });
      for (const site of e.sites) {
        ports.get(port)[kind].add(site);
        (from ? outgoing : incoming).add(site);
      }
    }
    return {
      ...raw,
      mode: 'group',
      spec,
      group,
      internal,
      edges,
      byKey: new Map(edges.map((e) => [e.key, e])),
      ports,
      incoming: incoming.size,
      outgoing: outgoing.size,
      label: '组内代码包',
      portLabel: '组外包与目录',
      annotation: (path) =>
        members.get(path)?.room === raw.node.path
          ? members.get(path).group
          : null,
    };
  }
  let last;
  function floor(room, lens, groupId) {
    const raw = index.floor(room);
    if (lens === 'physical') return raw;
    if (last?.raw === raw && last.groupId === groupId) return last.value;
    const spec = analysis.floors[room];
    const group = groupAt(room, groupId);
    let value = raw;
    if (spec?.mode === 'clusters')
      value = group ? groupFloor(raw, spec, group) : overview(raw, spec);
    if (spec?.mode === 'roles') {
      const ordered = spec.groups.flatMap((g) =>
        g.members.map((m) => index.tree.get(join(room, m))),
      );
      const colored = new Set(ordered.map((n) => n.path));
      value = {
        ...raw,
        mode: 'roles',
        spec,
        internal: [
          ...ordered,
          ...raw.internal.filter((n) => !colored.has(n.path)),
        ],
        annotation: (path) =>
          colored.has(path) ? members.get(path).group : null,
      };
    }
    last = { raw, groupId, value };
    return value;
  }
  return { floor, context, groupAt, member: (path) => members.get(path) };
}
