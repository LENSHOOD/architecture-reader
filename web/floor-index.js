'use strict';
// One statement can import several files. Project its real targets to the visible
// floor BEFORE counting so that a single statement lights each directed pipe once.
function createFloorIndex(files, statements, locations, projectName) {
  const tree = new Map();
  const packagePaths = new Map();
  const packageAt = new Map();
  const baseName = (path) => path.split('/').at(-1);
  const parentOf = (path) => path.split('/').slice(0, -1).join('/');
  function addDirectory(path) {
    if (!tree.has(path)) {
      const node = {
        path,
        name: baseName(path) || projectName,
        children: [],
        count: 0,
      };
      tree.set(path, node);
      if (path) addDirectory(parentOf(path)).children.push(node);
    }
    return tree.get(path);
  }
  addDirectory('');
  const indexed = files.filter((file) => file.pkg);
  for (const file of indexed) {
    const directory = addDirectory(parentOf(file.path));
    const node = { path: file.path, name: baseName(file.path), file, count: 1 };
    directory.children.push(node);
    tree.set(node.path, node);
    let ancestor = directory.path;
    for (;;) {
      tree.get(ancestor).count++;
      if (!ancestor) break;
      ancestor = parentOf(ancestor);
    }
    if (!packagePaths.has(file.pkg)) {
      const path = locations[file.pkg];
      packagePaths.set(file.pkg, path);
      packageAt.set(path, file.pkg);
    }
  }
  for (const node of tree.values()) {
    node.children?.sort(
      (a, b) =>
        Number(!!a.file) - Number(!!b.file) ||
        a.name.localeCompare(b.name, 'en'),
    );
  }
  const contains = (parent, path) =>
    !parent || path === parent || path.startsWith(parent + '/');
  function nearestPackage(path) {
    const file = tree.get(path)?.file;
    if (file) return file.pkg;
    for (let p = path; p; p = parentOf(p))
      if (packageAt.has(p)) return packageAt.get(p);
    return packageAt.get('') || '';
  }
  function childOnPath(parent, path) {
    if (path === parent) return path;
    const next = path.indexOf('/', parent ? parent.length + 1 : 0);
    return next < 0 ? path : path.slice(0, next);
  }
  function outside(path, file, leaf) {
    if (leaf) return file.path;
    const pkg = packagePaths.get(file.pkg);
    if (tree.has(pkg) && contains(pkg, file.path) && !contains(pkg, path))
      return pkg;
    // For a service next to model/ in the same package use the sibling, not
    // their common parent. A boundary port must always lead outside the room.
    let fork = parentOf(path);
    while (!contains(fork, file.path)) fork = parentOf(fork);
    return childOnPath(fork, file.path);
  }
  let lastFloor;
  function floor(path) {
    if (lastFloor?.node.path === path) return lastFloor;
    const node = tree.get(path);
    if (!node) throw Error('Unknown floor: ' + path);
    const endpoints = new Map();
    for (const file of indexed) {
      const local = contains(path, file.path);
      endpoints.set(file.id, {
        local,
        path: local
          ? childOnPath(path, file.path)
          : outside(path, file, !!node.file),
      });
    }
    const byKey = new Map(),
      nested = new Set(),
      incoming = new Set(),
      outgoing = new Set();
    statements.forEach(([sourceId, , , targetIds], site) => {
      const from = endpoints.get(sourceId);
      const perStatement = new Set();
      for (const id of targetIds) {
        const to = endpoints.get(id);
        if (!from.local && !to.local) continue;
        if (from.path === to.path) {
          nested.add(site);
          continue;
        }
        if (perStatement.has(to.path)) continue;
        perStatement.add(to.path);
        const kind = !from.local ? 'in' : !to.local ? 'out' : 'inside';
        const key = from.path + '~' + to.path;
        if (!byKey.has(key))
          byKey.set(key, {
            key,
            from: from.path,
            to: to.path,
            kind,
            sites: [],
          });
        byKey.get(key).sites.push(site);
        if (kind === 'in') incoming.add(site);
        if (kind === 'out') outgoing.add(site);
      }
    });
    const edges = [...byKey.values()].sort(
      (a, b) =>
        b.sites.length - a.sites.length || a.key.localeCompare(b.key, 'en'),
    );
    const ports = new Map();
    for (const edge of edges) {
      if (edge.kind === 'inside') continue;
      const port = edge.kind === 'in' ? edge.from : edge.to;
      if (!ports.has(port)) ports.set(port, { in: new Set(), out: new Set() });
      for (const site of edge.sites) ports.get(port)[edge.kind].add(site);
    }
    lastFloor = {
      node,
      internal: node.children || [node],
      edges,
      byKey,
      ports,
      nested: nested.size,
      incoming: incoming.size,
      outgoing: outgoing.size,
      endpoint: (id) => endpoints.get(id).path,
    };
    return lastFloor;
  }
  function nameFor(path, boundary = false) {
    if (boundary && packageAt.has(path)) return packageAt.get(path);
    return tree.get(path)?.name || path;
  }
  return {
    tree,
    packagePaths,
    packageAt,
    nearestPackage,
    floor,
    parentOf,
    nameFor,
  };
}
