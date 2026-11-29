'use strict';
// All series use identical geography. A record belongs to its first site;
// additional clone sites remain evidence, rather than adding to the area twice.
const SmellMap = (() => {
  const parent = (path) =>
    path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const inside = (path, scope) =>
    !scope || path === scope || path.startsWith(scope + '/');
  function geography(files) {
    const tree = new Map();
    function ensure(path) {
      if (!tree.has(path)) {
        const node = {
          path,
          name: path.split('/').pop(),
          children: [],
          files: 0,
          lines: 0,
          missing: 0,
        };
        tree.set(path, node);
        if (path) ensure(parent(path)).children.push(node);
      }
      return tree.get(path);
    }
    ensure('');
    for (const [file, lines] of files) {
      let path = file;
      while (true) {
        const node = ensure(path);
        node.files++;
        if (Number.isFinite(lines)) node.lines += lines;
        else node.missing++;
        if (!path) break;
        path = parent(path);
      }
    }
    return tree;
  }
  function series(records, tree) {
    const counts = new Map();
    for (const record of records) {
      let path = record.sites[0].path;
      if (!tree.has(path)) throw Error('明细包含当前索引以外的文件');
      while (true) {
        if (!counts.has(path)) counts.set(path, new Map());
        const kinds = counts.get(path);
        for (const key of ['', record.kind])
          kinds.set(key, (kinds.get(key) || 0) + 1);
        if (!path) break;
        path = parent(path);
      }
    }
    const count = (path, kind = '') => counts.get(path)?.get(kind) || 0;
    function density(path, kind) {
      const node = tree.get(path);
      return node && node.lines && !node.missing
        ? (1000 * count(path, kind)) / node.lines
        : null;
    }
    function children(path, kind) {
      return (tree.get(path)?.children || [])
        .map((node) => ({ ...node, count: count(node.path, kind) }))
        .filter((node) => node.count)
        .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
    }
    function rows(scope, kind) {
      return records.filter(
        (r) => (!kind || r.kind === kind) && inside(r.sites[0].path, scope),
      );
    }
    return { count, children, density, rows };
  }
  function originKey(o) {
    const sites = o.sites
      .map((s) => [s.path, s.start, s.end])
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1] || a[2] - b[2]);
    return JSON.stringify([o.tool, o.rule, sites]);
  }
  function candidateIndex(groups, tree) {
    const byId = new Map(),
      byHit = new Map();
    const lists = { all: groups, pending: [], confirmed: [], dismissed: [] };
    for (const group of groups) {
      if (
        !['pending', 'confirmed', 'dismissed'].includes(group.status) ||
        byId.has(group.id)
      )
        throw Error('候选 ID 或复核状态无效');
      byId.set(group.id, group);
      lists[group.status].push(group);
      for (const hit of group.hits) {
        if (!byHit.has(hit.id)) byHit.set(hit.id, []);
        byHit.get(hit.id).push(group);
      }
    }
    // Validate all primary sites when the archive loads, before rendering any filter.
    const seriesByStatus = new Map([['all', series(groups, tree)]]);
    function filtered(status) {
      if (!seriesByStatus.has(status))
        seriesByStatus.set(status, series(lists[status], tree));
      return seriesByStatus.get(status);
    }
    return { byId, byHit, filtered };
  }
  // Give small siblings one proportional tile and a route to the full ranking.
  function visible(nodes, minShare, limit) {
    const sum = nodes.reduce((v, n) => v + n.count, 0);
    const stop = nodes.findIndex(
      (n, i) => i >= limit || (i >= 2 && n.count < sum * minShare),
    );
    if (stop < 0 || nodes.length - stop < 2) return nodes;
    const rest = nodes.slice(stop);
    return [
      ...nodes.slice(0, stop),
      { rest: rest.length, count: rest.reduce((v, n) => v + n.count, 0) },
    ];
  }
  // Weighted bisection along the longer physical side conserves the rectangle's area.
  function layout(nodes, width, height) {
    const result = [];
    function split(items, x, y, w, h) {
      if (!items.length) return;
      if (items.length === 1) {
        result.push({ node: items[0], x, y, w, h });
        return;
      }
      const sum = items.reduce((v, n) => v + n.count, 0);
      let end = 1,
        weight = items[0].count;
      while (
        end < items.length - 1 &&
        Math.abs(sum / 2 - weight - items[end].count) <
          Math.abs(sum / 2 - weight)
      ) {
        weight += items[end++].count;
      }
      const fraction = weight / sum;
      if (w >= h) {
        split(items.slice(0, end), x, y, w * fraction, h);
        split(items.slice(end), x + w * fraction, y, w * (1 - fraction), h);
      } else {
        split(items.slice(0, end), x, y, w, h * fraction);
        split(items.slice(end), x, y + h * fraction, w, h * (1 - fraction));
      }
    }
    // The aggregated tail can outweigh several named children. Place it by weight too.
    split(
      nodes.slice().sort((a, b) => b.count - a.count),
      0,
      0,
      width,
      height,
    );
    return result;
  }
  function band(density, base) {
    if (density === null || !base) return 'na';
    const ratio = density / base;
    return ratio < 0.75 ? 0 : ratio < 1.25 ? 1 : ratio < 2 ? 2 : 3;
  }
  return {
    parent,
    inside,
    geography,
    series,
    originKey,
    candidateIndex,
    visible,
    layout,
    band,
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = SmellMap;
