'use strict';
// A compact object graph for package-level reading. Functions and methods stay
// attached to their owning object so the graph can focus on the structure a
// person needs to navigate. Edges are derived from the existing file-level
// AST import statements and are intentionally labelled as inferred relations.
const ObjectPlan = (() => {
  const kindNames = {
    class: '类 / 类型',
    object: '对象',
    module: '模块',
  };
  const memberKindNames = {
    function: '函数',
    method: '方法',
  };
  const extensions = /\.[cm]?[jt]sx?$|\.py$/;
  const baseName = (path) => path.split('/').at(-1) || path;
  const stem = (path) => baseName(path).replace(extensions, '');
  const inScope = (path, scope) =>
    !scope || path === scope || path.startsWith(scope + '/');
  const lastName = (name) => name.split('.').at(-1) || name;
  const isInitializer = (name) => /^(?:init|__init__|__post_init__)$/i.test(lastName(name));

  function importedNames(text) {
    const names = new Set();
    const add = (value) => value.split(',').map((part) => part.trim()).filter(Boolean).forEach((part) => {
      const clean = part.replace(/^type\s+/, '').split(/\s+as\s+/i)[0].replace(/[{};]/g, '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(clean)) names.add(clean);
    });
    const py = text.match(/\bfrom\s+[^\n]+?\s+import\s+([\s\S]+)/);
    if (py) add(py[1].replace(/[\n()]/g, ','));
    const ts = text.match(/\bimport\s+([\s\S]+?)\s+from\s+['"]|\bimport\s+([\s\S]+?)\s+from\s+['"]/);
    if (ts) {
      const value = (ts[1] || ts[2]).replace(/^type\s+/, '').trim();
      const braces = value.match(/\{([^}]+)\}/);
      if (braces) add(braces[1]); else add(value.split(',')[0]);
    }
    return [...names];
  }

  const topLevel = (node) => node.kind === 'module' || !node.fullName.includes('.');

  function classifySymbol(name, text) {
    if (name.includes('.')) return 'method';
    if (/\b(class|interface|type|enum)\b/.test(text)) return 'class';
    if (/\b(def|function)\b|=>|\basync\b/.test(text)) return 'function';
    return 'object';
  }

  function makeModule(file) {
    return {
      id: `file:${file.id}`,
      name: stem(file.path),
      fullName: file.path,
      kind: 'module',
      fileId: file.id,
      symbolIndex: -1,
      line: 1,
      end: 1,
      text: '',
      path: file.path,
      functions: [],
    };
  }

  function makeMember(file, index, symbol, kind) {
    const [name, line, text = '', end = line] = symbol;
    return {
      id: `member:${file.id}:${index}`,
      name: lastName(name),
      fullName: name,
      kind,
      fileId: file.id,
      symbolIndex: index,
      line,
      end,
      text,
      path: file.path,
    };
  }

  function makeNode(file, index, symbol, kind) {
    if (!symbol) return makeModule(file);
    const [name, line, text = '', end = line] = symbol;
    return {
      id: `object:${file.id}:${index}`,
      name: lastName(name),
      fullName: name,
      kind,
      fileId: file.id,
      symbolIndex: index,
      line,
      end,
      text,
      path: file.path,
      functions: [],
    };
  }

  function relativePath(path, scope) {
    return scope && path.startsWith(scope + '/') ? path.slice(scope.length + 1) : path;
  }

  function groupFor(path, scope, semantic) {
    const rest = relativePath(path, scope);
    const group = semantic?.groups?.find((candidate) =>
      candidate.members?.some((member) => rest === member || rest.startsWith(member + '/')),
    );
    if (group) {
      return {
        id: group.id,
        name: group.name,
        tone: group.tone || 'neutral',
        why: group.why || '',
        basis: group.basis || semantic.basis || 'Agent 源码解读',
        source: 'agent',
      };
    }
    const id = rest.split('/')[0] || '包根';
    return {
      id,
      name: id === 'model' ? '领域模型' : id === 'service' ? '领域服务' : id === 'repository' ? '持久化' : id,
      tone: 'neutral',
      why: '',
      basis: '物理目录',
      source: 'physical',
    };
  }

  function groupSlice(graph, groupId) {
    const nodes = graph.nodes.filter((node) => node.group === groupId);
    const ids = new Set(nodes.map((node) => node.id));
    const edges = graph.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
    return {
      ...graph,
      nodes,
      edges,
      byId: new Map(nodes.map((node) => [node.id, node])),
      totalNodes: graph.totalNodes,
      totalEdges: graph.totalEdges,
      diagnostics: graphDiagnostics(nodes, edges),
      groupMode: graph.groupMode,
    };
  }

  function build(files, objectIndexOrStatements, scopeOrTexts, legacyScope, semanticSpec) {
    const legacy = legacyScope !== undefined || Array.isArray(objectIndexOrStatements);
    const objectIndex = legacy ? null : objectIndexOrStatements;
    const statements = legacy ? objectIndexOrStatements : [];
    const texts = legacy ? scopeOrTexts : [];
    const scope = legacy ? legacyScope : scopeOrTexts;
    const semantic = semanticSpec;
    const localFiles = files.filter((file) => inScope(file.path, scope));
    const byFile = new Map(localFiles.map((file) => [file.id, file]));
    const nodes = [];
    const byId = new Map();
    const byFileId = new Map();
    const targets = new Map();
    const topByFile = new Map();
    for (const file of localFiles) {
      const symbols = file.symbols || [];
      const entries = [];
      const members = [];
      for (const [index, symbol] of symbols.entries()) {
        if (isInitializer(symbol[0])) continue;
        const kind = classifySymbol(symbol[0], symbol[2] || '');
        if (kind === 'function' || kind === 'method') {
          members.push(makeMember(file, index, symbol, kind));
          continue;
        }
        entries.push(makeNode(file, index, symbol, kind));
      }

      const classes = entries.filter((node) => node.kind === 'class');
      const moduleMembers = [];
      for (const member of members) {
        const ownerName = member.fullName.split('.')[0];
        const owner =
          member.kind === 'method'
            ? classes.find((candidate) => candidate.fullName === ownerName)
            : null;
        if (owner) {
          member.ownerId = owner.id;
          owner.functions.push(member);
        } else {
          moduleMembers.push(member);
        }
      }

      // A module node is the home for top-level functions. It also preserves
      // files that contain no class, type, or object declaration.
      if (!isInitializer(stem(file.path)) && (moduleMembers.length || !entries.length)) {
        const module = makeModule(file);
        module.functions = moduleMembers;
        entries.push(module);
      }

      byFileId.set(file.id, entries);
      for (const node of entries) {
        nodes.push(node);
        byId.set(node.id, node);
      }
      const names = new Map();
      for (const node of entries) {
        names.set(node.kind === 'module' ? '' : node.fullName, node);
        node.fields = objectIndex?.fields?.[file.id]?.[node.fullName] || [];
        node.pkg = file.pkg;
        node.groupInfo = groupFor(file.path, scope, semantic);
        node.group = node.groupInfo.id;
        for (const member of node.functions) if (node.kind === 'module') names.set(member.fullName, node);
      }
      targets.set(file.id, names);
      topByFile.set(file.id, entries.filter(topLevel));
    }

    const edges = [];
    const edgeByKey = new Map();
    const addEdge = (from, to, kind, site = -1, confidence = 'high') => {
      if (!from || !to || from === to) return;
      const key = `${from}->${to}:${kind}`;
      if (!edgeByKey.has(key)) {
        const edge = { key, from, to, kind, sites: [], confidence };
        edgeByKey.set(key, edge);
        edges.push(edge);
      }
      const edge = edgeByKey.get(key);
      if (site !== -1 && !edge.sites.includes(site)) edge.sites.push(site);
    };
    const findTarget = (fileId, name) => {
      const entries = targets.get(fileId);
      if (!entries) return null;
      return entries.get(name) || [...entries.values()].find((node) =>
        node.fullName === name || node.name === name || node.fullName.endsWith('.' + name),
      );
    };
    if (objectIndex?.refs) {
      for (const file of localFiles) {
        for (const [owner, targetId, name, kind, method, line, text] of objectIndex.refs[file.id] || []) {
          const from = findTarget(file.id, owner)?.id;
          const to = findTarget(targetId, name)?.id;
          if (!from || !to || from === to) continue;
          const key = `${from}->${to}:usage`;
          if (!edgeByKey.has(key)) {
            const edge = { key, from, to, kind: 'usage', sites: [], confidence: 'bound' };
            edgeByKey.set(key, edge);
            edges.push(edge);
          }
          edgeByKey.get(key).sites.push({ kind, method, line, text, fileId: file.id });
        }
      }
    } else {
      const matchesNodeOrMember = (node, name) =>
        node.fullName === name || node.name === name || node.fullName.endsWith('.' + name) ||
        (node.functions || []).some((member) => member.fullName === name || member.name === name || member.fullName.endsWith('.' + name));
      const bestTargets = (targetId, names) => {
        const entries = byFileId.get(targetId) || [];
        const exact = names.flatMap((name) => entries.filter((node) => matchesNodeOrMember(node, name)));
        return [...new Set(exact.length ? exact : entries.filter(topLevel).slice(0, 2))];
      };
      const bestSources = (sourceId, line, names) => {
        const entries = topByFile.get(sourceId) || [];
        const symbols = entries.filter((node) => node.kind !== 'module');
        const using = entries.filter((node) => names.some((name) => new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(node.text)));
        const after = symbols.filter((node) => node.line >= line);
        return (using.length ? using : after.length ? after : symbols.length ? symbols : entries).slice(0, 3);
      };
      statements.forEach(([sourceId, line, textId, targetIds], site) => {
        if (!byFile.has(sourceId)) return;
        const names = importedNames(texts[textId] || '');
        for (const targetId of targetIds) {
          if (!byFile.has(targetId)) continue;
          for (const from of bestSources(sourceId, line, names))
            for (const to of bestTargets(targetId, names)) addEdge(from.id, to.id, 'imports', site, 'inferred');
        }
      });
    }
    const degree = new Map(nodes.map((node) => [node.id, { in: 0, out: 0 }]));
    const neighbors = new Map(nodes.map((node) => [node.id, { in: new Set(), out: new Set() }]));
    for (const edge of edges) {
      const weight = edge.sites.length || 1;
      degree.get(edge.from).out += weight;
      degree.get(edge.to).in += weight;
      neighbors.get(edge.from).out.add(edge.to);
      neighbors.get(edge.to).in.add(edge.from);
    }
    for (const node of nodes) {
      const weighted = degree.get(node.id);
      const unique = neighbors.get(node.id);
      node.degree = {
        ...weighted,
        uniqueIn: unique.in.size,
        uniqueOut: unique.out.size,
        unique: new Set([...unique.in, ...unique.out]).size,
      };
    }
    const groupMap = new Map();
    for (const node of nodes) {
      const info = node.groupInfo || groupFor(node.path, scope, semantic);
      if (!groupMap.has(node.group))
        groupMap.set(node.group, { ...info, id: node.group, nodeIds: [] });
      groupMap.get(node.group).nodeIds.push(node.id);
    }
    const groups = [...groupMap.values()].sort(
      (a, b) => b.nodeIds.length - a.nodeIds.length || a.id.localeCompare(b.id, 'en'),
    );
    const diagnostics = graphDiagnostics(nodes, edges);
    return {
      scope,
      nodes,
      edges,
      byId,
      byFileId,
      groups,
      groupMode: semantic?.groups?.length ? 'agent' : 'physical',
      groupBasis: semantic?.basis || (semantic?.groups?.length ? 'Agent 源码解读' : '物理目录'),
      diagnostics,
      totalNodes: nodes.length,
      totalEdges: edges.length,
    };
  }

  function visible(graph, query = '', selected = '', limit = 72) {
    const q = query.trim().toLowerCase();
    const compareNodes = (a, b) =>
      (b.degree.in + b.degree.out) - (a.degree.in + a.degree.out) ||
      a.path.localeCompare(b.path, 'en') ||
      a.line - b.line;
    let rows = graph.nodes.filter(
      (node) =>
        !q ||
        `${node.name} ${node.fullName} ${node.path}`.toLowerCase().includes(q),
    );
    rows.sort(compareNodes);
    if (selected) {
      const picked = graph.byId.get(selected);
      if (picked && !rows.includes(picked)) {
        const index = rows.findIndex((node) => compareNodes(picked, node) < 0);
        rows.splice(index < 0 ? rows.length : index, 0, picked);
      }
    }
    return rows.slice(0, limit);
  }

  function layout(nodes, graphEdges = [], width = 760) {
    // Keep the old two-argument shape usable for callers that only need a
    // disconnected layout.
    if (typeof graphEdges === 'number') {
      width = graphEdges;
      graphEdges = [];
    }
    const nodeWidth = 188;
    const nodeHeight = 58;
    const componentGap = 72;
    const nodeGap = 38;
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const adjacency = new Map(nodes.map((node) => [node.id, new Set()]));
    for (const edge of graphEdges) {
      if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) continue;
      adjacency.get(edge.from).add(edge.to);
      adjacency.get(edge.to).add(edge.from);
    }

    const components = [];
    const seen = new Set();
    for (const node of nodes) {
      if (seen.has(node.id)) continue;
      const queue = [node.id];
      const ids = [];
      seen.add(node.id);
      while (queue.length) {
        const id = queue.shift();
        ids.push(id);
        for (const neighbor of adjacency.get(id) || []) {
          if (!seen.has(neighbor)) {
            seen.add(neighbor);
            queue.push(neighbor);
          }
        }
      }
      components.push(ids);
    }

    const degree = (id) => adjacency.get(id)?.size || 0;
    components.sort(
      (a, b) =>
        b.length - a.length ||
        Math.max(...b.map(degree)) - Math.max(...a.map(degree)) ||
        a[0].localeCompare(b[0], 'en'),
    );

    const plans = components.map((ids, componentIndex) => {
      const radius = ids.length === 1
        ? 0
        : Math.max(150, 90 + 45 * Math.sqrt(Math.max(0, ids.length - 1)));
      const diameter = Math.ceil(radius * 2 + nodeWidth + nodeGap * 2);
      return {
        ids,
        radius,
        diameter,
        center: { x: 0, y: 0 },
        componentIndex,
      };
    });
    const packWidth = Math.max(width, 1800, ...plans.map((plan) => plan.diameter));
    let cursorX = componentGap;
    let cursorY = componentGap;
    let rowHeight = 0;
    let boardWidth = width;
    for (const plan of plans) {
      if (
        cursorX > componentGap &&
        cursorX + plan.diameter > packWidth - componentGap
      ) {
        cursorX = componentGap;
        cursorY += rowHeight + componentGap;
        rowHeight = 0;
      }
      plan.center = {
        x: cursorX + plan.diameter / 2,
        y: cursorY + plan.diameter / 2,
      };
      cursorX += plan.diameter + componentGap;
      rowHeight = Math.max(rowHeight, plan.diameter);
      boardWidth = Math.max(boardWidth, cursorX);
    }
    const boardHeight = Math.max(320, cursorY + rowHeight + componentGap);

    const componentFor = new Map();
    plans.forEach((plan) => plan.ids.forEach((id) => componentFor.set(id, plan)));
    const points = new Map();
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (const plan of plans) {
      const ranked = [...plan.ids].sort(
        (a, b) => degree(b) - degree(a) || a.localeCompare(b, 'en'),
      );
      const root = ranked[0];
      points.set(root, { ...plan.center });
      ranked.slice(1).forEach((id, index) => {
        const radius = 112 + 58 * Math.sqrt(index + 1);
        const angle = plan.componentIndex * 0.83 + index * goldenAngle;
        points.set(id, {
          x: plan.center.x + Math.cos(angle) * radius,
          y: plan.center.y + Math.sin(angle) * radius,
        });
      });
    }

    const edgePairs = graphEdges.filter(
      (edge) => nodeById.has(edge.from) && nodeById.has(edge.to),
    );
    for (let iteration = 0; iteration < 64; iteration += 1) {
      const forces = new Map(nodes.map((node) => [node.id, { x: 0, y: 0 }]));
      for (let i = 0; i < nodes.length; i += 1) {
        for (let j = i + 1; j < nodes.length; j += 1) {
          const a = nodes[i];
          const b = nodes[j];
          const pa = points.get(a.id);
          const pb = points.get(b.id);
          let dx = pa.x - pb.x;
          let dy = pa.y - pb.y;
          let distance = Math.hypot(dx, dy);
          if (!distance) {
            dx = 0.01;
            dy = 0.01;
            distance = Math.hypot(dx, dy);
          }
          const sameComponent = componentFor.get(a.id) === componentFor.get(b.id);
          const minimum = sameComponent ? nodeWidth + nodeGap : nodeWidth + 96;
          if (distance >= minimum) continue;
          const push = ((minimum - distance) / distance) * (sameComponent ? 2.4 : 1.1);
          const fx = dx * push;
          const fy = dy * push;
          forces.get(a.id).x += fx;
          forces.get(a.id).y += fy;
          forces.get(b.id).x -= fx;
          forces.get(b.id).y -= fy;
        }
      }
      for (const edge of edgePairs) {
        const from = points.get(edge.from);
        const to = points.get(edge.to);
        let dx = to.x - from.x;
        let dy = to.y - from.y;
        let distance = Math.hypot(dx, dy);
        if (!distance) {
          dx = 0.01;
          dy = 0.01;
          distance = Math.hypot(dx, dy);
        }
        const ideal = 210 - Math.min(52, Math.log2(Math.max(1, edge.sites.length || 1)) * 12);
        const pull = ((distance - ideal) / distance) * 0.055;
        const fx = dx * pull;
        const fy = dy * pull;
        forces.get(edge.from).x += fx;
        forces.get(edge.from).y += fy;
        forces.get(edge.to).x -= fx;
        forces.get(edge.to).y -= fy;
      }
      for (const node of nodes) {
        const point = points.get(node.id);
        const plan = componentFor.get(node.id);
        const force = forces.get(node.id);
        force.x += (plan.center.x - point.x) * 0.006;
        force.y += (plan.center.y - point.y) * 0.006;
        point.x += Math.max(-14, Math.min(14, force.x));
        point.y += Math.max(-14, Math.min(14, force.y));
        const limit = plan.radius + nodeWidth / 2 + nodeGap;
        point.x = Math.max(plan.center.x - limit, Math.min(plan.center.x + limit, point.x));
        point.y = Math.max(plan.center.y - limit, Math.min(plan.center.y + limit, point.y));
      }
    }

    const positions = new Map();
    for (const node of nodes) {
      const point = points.get(node.id);
      positions.set(node.id, {
        x: point.x - nodeWidth / 2,
        y: point.y - nodeHeight / 2,
        w: nodeWidth,
        h: nodeHeight,
      });
    }
    return { positions, width: boardWidth, height: boardHeight };
  }

  function neighborhood(graph, id, expand) {
    const incident = graph.edges.filter(e => e.from === id || e.to === id);
    const light = (e) => {
      const n = graph.byId.get(e.to);
      return e.from === id && (e.sites.every(s => s.kind === 'type') ||
        /\b(?:StrEnum|IntEnum|Enum|enum)\b/.test(n.text.split('\n')[0]) ||
        (n.fields.length && !n.functions.length));
    };
    const edges = expand ? incident : incident.filter(e => !light(e));
    const ids = new Set([id, ...edges.flatMap(e => [e.from, e.to])]);
    return {...graph, nodes: graph.nodes.filter(n => ids.has(n.id)), edges,
      hidden: incident.length - incident.filter(e => !light(e)).length};
  }
  function focusLayout(nodes, edges, id, width) {
    const peers = nodes.filter(n => n.id !== id);
    const incoming = new Set(edges.filter(e => e.to === id).map(e => e.from));
    const left = peers.filter(n => incoming.has(n.id)), right = peers.filter(n => !incoming.has(n.id));
    const w = Math.max(190, ...nodes.map(n => Math.min(400, n.name.length * 8 + 46)));
    const height = Math.max(250, Math.max(left.length, right.length) * 78 + 44);
    const positions = new Map(), step = w + 74;
    width = Math.max(width, step * 3);
    const put = (group, column) => group.forEach((n, i) => positions.set(n.id, {
      x: (width - w) / 2 + column * step, y: (height - group.length * 78) / 2 + i * 78 + 8, w, h: 56,
    }));
    put(left, -1); put(nodes.filter(n => n.id === id), 0); put(right, 1);
    return {positions, width, height};
  }
  // Each back edge is a witnessed directed cycle, not an exhaustive cycle enumeration.
  function cycles(pairs, limit = 12) {
    const out = new Map(), seen = new Set(), stack = [], active = new Map(), paths = [];
    for (const [a,b] of pairs) {
      if (a === b) continue;
      if (!out.has(a)) out.set(a, new Set());
      out.get(a).add(b);
    }
    function visit(a) {
      seen.add(a); active.set(a, stack.length); stack.push(a);
      for (const b of out.get(a) || []) {
        if (paths.length >= limit) break;
        if (active.has(b)) paths.push([...stack.slice(active.get(b)), b]);
        else if (!seen.has(b)) visit(b);
      }
      stack.pop(); active.delete(a);
    }
    for (const a of out.keys()) if (!seen.has(a) && paths.length < limit) visit(a);
    return paths;
  }
  function graphDiagnostics(nodes, edges) {
    const pairs = edges.map((edge) => [edge.from, edge.to]);
    const cyclePaths = cycles(pairs);
    const uniquePairs = new Set(edges.map((edge) => `${edge.from}->${edge.to}`));
    const hubs = nodes
      .map((node) => ({
        id: node.id,
        name: node.name,
        degree: node.degree.in + node.degree.out,
        incoming: node.degree.in,
        outgoing: node.degree.out,
        uniqueDegree: node.degree.unique,
        uniqueIncoming: node.degree.uniqueIn,
        uniqueOutgoing: node.degree.uniqueOut,
      }))
      .sort((a, b) =>
        b.uniqueDegree - a.uniqueDegree ||
        b.degree - a.degree ||
        a.name.localeCompare(b.name, 'en'),
      )
      .slice(0, 5);
    const possible = Math.max(1, nodes.length * Math.max(1, nodes.length - 1));
    const density = uniquePairs.size / possible;
    const maxUniqueDegree = hubs[0]?.uniqueDegree || 0;
    const complex = nodes.length >= 8 &&
      (cyclePaths.length > 0 || maxUniqueDegree >= Math.max(6, Math.ceil(nodes.length * 0.4)) || density >= 0.22);
    return { cyclePaths, hubs, density, uniqueEdges: uniquePairs.size, complex };
  }

  function escText(value) {
    return String(value).replace(/[&<>"']/g, (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
    );
  }

  function boundaryPoint(box, target) {
    const center = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    const dx = target.x - center.x;
    const dy = target.y - center.y;
    if (!dx && !dy) return center;
    const scale = Math.min(
      Math.abs(dx) ? box.w / 2 / Math.abs(dx) : Infinity,
      Math.abs(dy) ? box.h / 2 / Math.abs(dy) : Infinity,
    );
    return { x: center.x + dx * scale, y: center.y + dy * scale };
  }

  function curvePoint(start, control, end, t) {
    const inverse = 1 - t;
    return {
      x: inverse * inverse * start.x + 2 * inverse * t * control.x + t * t * end.x,
      y: inverse * inverse * start.y + 2 * inverse * t * control.y + t * t * end.y,
    };
  }

  function routeEdge(from, to, boxes, fromId, toId, preferredOffset) {
    const fromCenter = { x: from.x + from.w / 2, y: from.y + from.h / 2 };
    const toCenter = { x: to.x + to.w / 2, y: to.y + to.h / 2 };
    const start = boundaryPoint(from, toCenter);
    const end = boundaryPoint(to, fromCenter);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const distance = Math.max(1, Math.hypot(dx, dy));
    const perpendicular = { x: -dy / distance, y: dx / distance };
    const offsets = [
      preferredOffset,
      -preferredOffset,
      0,
      80,
      -80,
      160,
      -160,
      240,
      -240,
      320,
      -320,
    ];
    let best;
    for (const offset of offsets) {
      const midpoint = {
        x: (start.x + end.x) / 2 + perpendicular.x * offset,
        y: (start.y + end.y) / 2 + perpendicular.y * offset,
      };
      let crossings = 0;
      for (const item of boxes) {
        if (item.id === fromId || item.id === toId) continue;
        for (let sample = 1; sample < 30; sample += 1) {
          const point = curvePoint(start, midpoint, end, sample / 30);
          if (
            point.x > item.box.x - 8 &&
            point.x < item.box.x + item.box.w + 8 &&
            point.y > item.box.y - 8 &&
            point.y < item.box.y + item.box.h + 8
          ) {
            crossings += 1;
            break;
          }
        }
      }
      const candidate = { midpoint, crossings };
      if (!best || crossings < best.crossings) best = candidate;
      if (crossings === 0) break;
    }
    const path = `M${start.x},${start.y} Q${best.midpoint.x},${best.midpoint.y} ${end.x},${end.y}`;
    return { path, crossings: best.crossings };
  }

  function render(
    host,
    graph,
    { query = '', selected = '', zoom = 1, pins = {}, onMove, focus = false, esc = escText, onNode, onEdge } = {},
  ) {
    if (!host || !graph) return { visible: 0, total: 0 };
    const width = Math.max(320, host.clientWidth || 760);
    const nodes = focus ? graph.nodes : visible(graph, query, selected);
    const included = new Set(nodes.map((node) => node.id));
    const edges = graph.edges.filter(
      (edge) => included.has(edge.from) && included.has(edge.to),
    );
    const layoutValue = focus ? focusLayout(nodes, edges, selected, width) : layout(nodes, edges, width);
    const position = layoutValue.positions;
    for (const [id, box] of position) {
      const pin = pins[id];
      if (!pin || !Number.isFinite(pin.x) || !Number.isFinite(pin.y)) continue;
      box.x = Math.max(0, pin.x);
      box.y = Math.max(0, pin.y);
      layoutValue.width = Math.max(layoutValue.width, box.x + box.w);
      layoutValue.height = Math.max(layoutValue.height, box.y + box.h);
    }
    const scale = Math.max(0.75, Math.min(2, Number(zoom) || 1));
    const svgWidth = Math.round(layoutValue.width * scale);
    const svgHeight = Math.round(layoutValue.height * scale);
    const marker = `op-arrow-${Math.random().toString(36).slice(2)}`;
    const boxes = nodes.map((node) => ({ id: node.id, box: position.get(node.id) }));
    const pairCounts = new Map();
    const pairIndexes = new Map();
    for (const edge of edges) {
      const pair = [edge.from, edge.to].sort().join('~');
      pairCounts.set(pair, (pairCounts.get(pair) || 0) + 1);
    }
    const offsets = new Map();
    function edgePath(edge, obstacles) {
      const from = position.get(edge.from), to = position.get(edge.to);
      const distance = Math.hypot(to.x - from.x, to.y - from.y);
      const bend = Math.min(88, Math.max(24, distance * 0.16)) + offsets.get(edge.key);
      return routeEdge(from, to, obstacles, edge.from, edge.to, bend).path;
    }
    const paths = edges
      .map((edge) => {
        const pair = [edge.from, edge.to].sort().join('~');
        const pairIndex = pairIndexes.get(pair) || 0;
        pairIndexes.set(pair, pairIndex + 1);
        offsets.set(edge.key, (pairIndex - (pairCounts.get(pair) - 1) / 2) * 24);
        const path = edgePath(edge, boxes);
        const widthValue =
          1.2 + Math.min(4.6, Math.log2(Math.max(1, edge.sites.length || 1)));
        const title = `${graph.byId.get(edge.from).name} → ${graph.byId.get(edge.to).name} · ${edge.sites.length} 处源码证据`;
        return `<g class="op-edge op-${edge.kind}" role="button" tabindex="0" data-object-edge="${esc(edge.key)}" data-edge-from="${esc(edge.from)}" data-edge-to="${esc(edge.to)}" aria-label="${esc(title)}"><title>${esc(title)}</title><path class="op-edge-halo" d="${path}" stroke-width="${widthValue + 5}"/><path class="op-edge-line" d="${path}" stroke-width="${widthValue}" marker-end="url(#${marker})"/></g>`;
      })
      .join('');
    const blocks = nodes
      .map((node) => {
        const p = position.get(node.id);
        const degree = node.degree.in + node.degree.out;
        const tone = node.groupInfo?.tone || 'neutral';
        const groupName = node.groupInfo?.name || node.group || '';
        const title = `${node.fullName} · ${node.path} · L${node.line}–${node.end} · ${kindNames[node.kind]}${groupName ? ` · ${groupName}` : ''}`;
        return `<g class="op-node op-${node.kind}${node.id === selected ? ' selected' : ''}" role="button" tabindex="0" data-tone="${esc(tone)}" data-object="${esc(node.id)}" transform="translate(${p.x},${p.y})" aria-label="${esc(node.name)}"><title>${esc(title)}</title><rect width="${p.w}" height="${p.h}" rx="7"/><rect class="op-group-band" width="5" height="${p.h}" rx="3"/><text x="14" y="23">${esc(node.name)}</text><text class="op-degree" x="${p.w - 12}" y="23" text-anchor="end">${degree || ''}</text></g>`;
      })
      .join('');
    host.innerHTML = `<svg class="op-svg" width="${svgWidth}" height="${svgHeight}" viewBox="0 0 ${layoutValue.width} ${layoutValue.height}" role="group" aria-label="包内对象关系图"><defs><marker id="${marker}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z"/></marker></defs>${paths}${blocks}</svg>`;
    const svg = host.firstElementChild;
    const setHover = (objectId) => {
      const hasHover = Boolean(objectId);
      const relatedNodes = new Set(objectId ? [objectId] : []);
      if (objectId) {
        for (const edge of edges) {
          if (edge.from === objectId) relatedNodes.add(edge.to);
          if (edge.to === objectId) relatedNodes.add(edge.from);
        }
      }
      host.dataset.hoverObject = objectId || '';
      for (const edge of host.querySelectorAll('[data-object-edge]')) {
        const related = hasHover &&
          (edge.dataset.edgeFrom === objectId || edge.dataset.edgeTo === objectId);
        edge.classList.toggle('related', related);
        edge.classList.toggle('muted', hasHover && !related);
      }
      for (const node of host.querySelectorAll('[data-object]')) {
        const related = hasHover && relatedNodes.has(node.dataset.object);
        node.classList.toggle('hovered', node.dataset.object === objectId);
        node.classList.toggle('related', related && node.dataset.object !== objectId);
        node.classList.toggle('muted', hasHover && !related);
      }
    };
    const activate = (target) => {
      const object = target.closest('[data-object]')?.dataset.object;
      const edge = target.closest('[data-object-edge]')?.dataset.objectEdge;
      if (object) onNode?.(object);
      else if (edge) onEdge?.(edge);
    };
    const lines = [...svg.querySelectorAll('[data-object-edge]')].map((el, index) => ({
      edge: edges[index], paths: el.querySelectorAll('path'),
    }));
    const localPoint = (event) => new DOMPoint(event.clientX, event.clientY)
      .matrixTransform(svg.getScreenCTM().inverse());
    let drag, suppressClick = false;
    function repaint(moving) {
      const { el, box, id } = drag;
      el.setAttribute('transform', `translate(${box.x},${box.y})`);
      for (const { edge, paths } of lines) {
        if (moving && edge.from !== id && edge.to !== id) continue;
        const path = edgePath(edge, moving ? [] : boxes);
        for (const line of paths) line.setAttribute('d', path);
      }
    }
    svg.onpointerdown = (event) => {
      if (drag || !event.isPrimary || event.button !== 0) return;
      suppressClick = false;
      const el = event.target.closest('[data-object]');
      if (!el) return;
      const id = el.dataset.object, box = position.get(id);
      drag = { id, el, box, x: box.x, y: box.y, start: localPoint(event),
        clientX: event.clientX, clientY: event.clientY, pointer: event.pointerId };
      el.setPointerCapture(event.pointerId);
    };
    svg.onpointermove = (event) => {
      if (!drag || event.pointerId !== drag.pointer) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) < 4) return;
      drag.moved = true;
      const point = localPoint(event), { box } = drag;
      box.x = Math.max(0, Math.min(layoutValue.width - box.w, drag.x + point.x - drag.start.x));
      box.y = Math.max(0, Math.min(layoutValue.height - box.h, drag.y + point.y - drag.start.y));
      drag.el.classList.add('dragging');
      repaint(true);
    };
    function finish(event) {
      if (!drag || event.pointerId !== drag.pointer) return;
      if (drag.moved) {
        suppressClick = true;
        if (event.type === 'pointerup') onMove?.(drag.id, { x: drag.box.x, y: drag.box.y });
        else Object.assign(drag.box, { x: drag.x, y: drag.y });
        repaint(false);
      }
      drag.el.classList.remove('dragging');
      drag = null;
    }
    svg.onpointerup = svg.onpointercancel = svg.onlostpointercapture = finish;
    host.onclick = (event) => {
      if (!suppressClick) activate(event.target);
      suppressClick = false;
    };
    host.onpointerover = (event) => {
      if (!drag) setHover(event.target.closest('[data-object]')?.dataset.object || '');
    };
    host.onpointerleave = () => { if (!drag) setHover(''); };
    host.onkeydown = (event) => {
      if (!['Enter', ' '].includes(event.key)) return;
      const target = event.target.closest('[data-object], [data-object-edge]');
      if (!target) return;
      event.preventDefault();
      activate(target);
    };
    return {
      visible: nodes.length,
      total: graph.totalNodes,
      edges: edges.length,
      height: layoutValue.height,
      zoom: scale,
      svg,
    };
  }

  return { build, visible, neighborhood, groupSlice, cycles, layout, render, kindNames, memberKindNames };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ObjectPlan;
