'use strict';
// Global table map for the design-intent layer: dynamic column/row layout from
// overview coordinates, orthogonal non-overlapping lane routing, and direct
// drag / pinch-zoom gestures.
const IntentMap = (() => {
  const SVG = 'http://www.w3.org/2000/svg';
  const LANE = 9;
  const GUT_PAD = 10;
  const BAND_PAD = 7;
  const ROW0 = 46;
  const Z_MIN = 0.2;
  const Z_MAX = 3;

  function cjk(ch) {
    return ch.charCodeAt(0) > 0x2e7f;
  }
  function textW(str, size, mono) {
    let w = 0;
    const text = String(str == null ? '' : str);
    for (let i = 0; i < text.length; i++) {
      w += cjk(text[i]) ? size : size * (mono ? 0.6 : 0.56);
    }
    return w;
  }
  function wrap(str, width, size, mono) {
    const out = [];
    let line = '';
    const text = String(str == null ? '' : str);
    for (let i = 0; i < text.length; i++) {
      if (textW(line + text[i], size, mono) > width && line) {
        out.push(line);
        line = text[i];
      } else {
        line += text[i];
      }
    }
    if (line) out.push(line);
    return out;
  }
  function fit(str, width, size, mono) {
    let text = String(str == null ? '' : str);
    if (textW(text, size, mono) <= width) return text;
    while (text.length && textW(text + '…', size, mono) > width) {
      text = text.slice(0, -1);
    }
    return text + '…';
  }
  function pt(a) {
    return `${a[0]},${a[1]}`;
  }
  function uniqPts(pts) {
    const out = [];
    for (const p of pts) {
      const q = out[out.length - 1];
      if (!q || Math.abs(q[0] - p[0]) > 0.5 || Math.abs(q[1] - p[1]) > 0.5) {
        out.push(p);
      }
    }
    return out;
  }
  function roundPath(points, r) {
    let d = 'M' + pt(points[0]);
    for (let i = 1; i < points.length - 1; i++) {
      const p0 = points[i - 1];
      const p1 = points[i];
      const p2 = points[i + 1];
      const v1 = [p1[0] - p0[0], p1[1] - p0[1]];
      const v2 = [p2[0] - p1[0], p2[1] - p1[1]];
      const l1 = Math.hypot(v1[0], v1[1]);
      const l2 = Math.hypot(v2[0], v2[1]);
      if (!l1 || !l2) {
        d += ' L' + pt(p1);
        continue;
      }
      const rr = Math.min(r, l1 / 2, l2 / 2);
      const a = [p1[0] - (v1[0] / l1) * rr, p1[1] - (v1[1] / l1) * rr];
      const b = [p1[0] + (v2[0] / l2) * rr, p1[1] + (v2[1] / l2) * rr];
      d += ' L' + pt(a) + ' Q' + pt(p1) + ' ' + pt(b);
    }
    return d + ' L' + pt(points[points.length - 1]);
  }
  function s(tag, attrs, children) {
    const node = document.createElementNS(SVG, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    }
    if (children) {
      for (const child of children) {
        if (child) node.appendChild(child);
      }
    }
    return node;
  }
  function st(text, attrs) {
    const node = s('text', attrs);
    node.textContent = text;
    return node;
  }
  function addMarkers(svg) {
    const defs = s('defs');
    for (const [name, color] of [
      ['teal', '#006c65'],
      ['quiet', '#68767d'],
      ['soft', '#6fb5ac'],
      ['conv', '#6a8c87'],
    ]) {
      defs.appendChild(
        s(
          'marker',
          {
            id: 'it-arrow-' + name,
            viewBox: '0 0 10 10',
            refX: '9',
            refY: '5',
            markerWidth: '7',
            markerHeight: '7',
            orient: 'auto-start-reverse',
            markerUnits: 'userSpaceOnUse',
          },
          [s('path', { d: 'M0,0 L10,5 L0,10 z', fill: color })],
        ),
      );
    }
    svg.appendChild(defs);
  }

  // The tables a component holds: those the global map registers under it, and those
  // its own entity list marks as tables. A name is listed once.
  function tablesOfConcept(intent, cid) {
    // The entity list comes first: its order is the one the author chose.
    const names = [
      ...((intent.inside?.[cid]?.ents) || [])
        .filter((e) => e.kind === '表')
        .map((e) => e.name),
      ...(intent.graph?.tables || []).filter((t) => t.owner === cid).map((t) => t.name),
    ];
    return [...new Set(names)];
  }
  // Which component holds each table: the global map's registration first, the entity lists for the rest.
  function ownerIndex(intent) {
    const map = {};
    for (const [cid, ins] of Object.entries(intent.inside || {})) {
      for (const e of ins.ents || []) if (e.kind === '表' && !map[e.name]) map[e.name] = cid;
    }
    for (const t of intent.graph?.tables || []) map[t.name] = t.owner;
    return map;
  }

  // Derive columns (per locus, clustered by box.x) and rows (global, clustered by box.y)
  // directly from the overview coordinates so the two pictures share one geography on any repo.
  function buildGrid(intent) {
    const loci = [...(intent.loci || [])].sort((a, b) => a.x - b.x);
    const concepts = intent.concepts || [];
    const cols = [];
    const colW = {};
    const colOrder = {};
    const frames = [];
    const colByConcept = {};

    for (const locus of loci) {
      const members = concepts
        .filter((c) => c.locus === locus.id)
        .sort((a, b) => a.box.x - b.box.x || a.box.y - b.box.y);
      const locusCols = [];
      if (!members.length) {
        const key = `${locus.id}:0`;
        cols.push(key);
        colW[key] = 180;
        locusCols.push(key);
      } else {
        // Boxes that lie side by side in the overview (no horizontal overlap) are different columns.
        const clusters = [];
        for (const c of members) {
          const last = clusters[clusters.length - 1];
          if (!last || c.box.x >= last.right - 1) {
            clusters.push({ right: c.box.x + c.box.w, items: [c] });
          } else {
            last.right = Math.max(last.right, c.box.x + c.box.w);
            last.items.push(c);
          }
        }
        clusters.forEach((cluster, idx) => {
          const key = `${locus.id}:${idx}`;
          cols.push(key);
          locusCols.push(key);
          const hasTables = cluster.items.some(
            (c) => tablesOfConcept(intent, c.id).length > 0,
          );
          const allExternal = cluster.items.every((c) => c.role === 'external');
          const maxBoxW = Math.max(...cluster.items.map((c) => c.box.w));
          colW[key] = hasTables
            ? 278
            : allExternal
              ? 160
              : maxBoxW <= 195
                ? 190
                : 230;
          for (const c of cluster.items) colByConcept[c.id] = key;
        });
      }
      frames.push({ id: locus.id, name: locus.name, cols: locusCols });
    }

    cols.forEach((col, i) => {
      colOrder[col] = i;
    });

    // Global rows: boxes that lie one above the other in the overview (no vertical overlap).
    const ySorted = [...concepts].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    const rowClusters = [];
    for (const c of ySorted) {
      const last = rowClusters[rowClusters.length - 1];
      if (!last || c.box.y >= last.bottom - 1) {
        rowClusters.push({ bottom: c.box.y + c.box.h, items: [c] });
      } else {
        last.bottom = Math.max(last.bottom, c.box.y + c.box.h);
        last.items.push(c);
      }
    }
    const rowByConcept = {};
    const occupied = new Set();
    let rowCount = Math.max(1, rowClusters.length);
    rowClusters.forEach((cluster, rIdx) => {
      for (const c of cluster.items) {
        const col = colByConcept[c.id];
        let r = rIdx;
        while (occupied.has(`${col}|${r}`)) r++;
        occupied.add(`${col}|${r}`);
        rowByConcept[c.id] = r;
        if (r + 1 > rowCount) rowCount = r + 1;
      }
    });

    // Gutters: g0 sits left of cols[0], g_{i+1} sits right of cols[i].
    // Unused outer gutters take zero extra width; used ones expand automatically.
    const guts = [];
    for (let i = 0; i <= cols.length; i++) guts.push(`g${i}`);
    const side = {};
    cols.forEach((col, i) => {
      side[col] = { l: guts[i], r: guts[i + 1] };
    });

    return {
      cols,
      colW,
      colOrder,
      frames,
      guts,
      side,
      rows: rowCount,
      colOf: (c) => colByConcept[c.id] || cols[0],
      rowOf: (c) => rowByConcept[c.id] || 0,
    };
  }

  function flowChips(names, x0, y0, inner) {
    const half = (inner - 8) / 2;
    let x = x0;
    let y = y0;
    const chips = [];
    for (const name of names) {
      const w = textW(name, 13, true) + 16 > half ? inner : half;
      if (x > x0 && x + w > x0 + inner + 0.5) {
        x = x0;
        y += 34;
      }
      chips.push({ name, x, y, w, h: 28 });
      x += w + 8;
    }
    return { chips, bottom: names.length ? y + 28 : y0 };
  }

  function codeLines(code, inner) {
    const out = [];
    let line = '';
    for (const name of code) {
      const next = line ? `${line} · ${name}` : (out.length ? '' : '代码：') + name;
      if (line && textW(next, 12, true) > inner - 24) {
        out.push(line);
        line = name;
      } else {
        line = next;
      }
    }
    if (line) out.push(line);
    return out.map((l) => fit(l, inner - 6, 12, true));
  }

  function regionHeight(intent, c, inner, showCode) {
    const ins = intent.inside?.[c.id] || { pk: [], ents: [] };
    const tables = tablesOfConcept(intent, c.id);
    const code = (ins.ents || []).filter((e) => e.kind !== '表').map((e) => e.name);
    let y = 52;
    y += tables.length ? flowChips(tables, 0, 0, inner).bottom + 10 : 24;
    if ((ins.pk || []).length || code.length || tables.length) y += 20;
    if (showCode && code.length) y += Math.min(3, codeLines(code, inner).length) * 16 + 2;
    return Math.max(78, y + 6);
  }

  function chipLayout(intent, grid, c, rx, ry) {
    const pad = 12;
    const col = grid.colOf(c);
    const inner = grid.colW[col] - pad * 2;
    return flowChips(tablesOfConcept(intent, c.id), rx + pad, ry + 52, inner).chips.map(
      (ch) => ({
        name: ch.name,
        x: ch.x,
        y: ch.y,
        w: ch.w,
        h: ch.h,
        col,
        row: grid.rowOf(c),
        sides:
          ch.w > inner - 20 ? ['l', 'r'] : [ch.x - rx < 30 ? 'l' : 'r'],
      }),
    );
  }

  function mapLayout(intent, grid, gutN, bandN, showCode) {
    const strip = (n, pad) => (n ? 2 * pad + n * LANE : 0);
    const colX = {};
    const gutX = {};
    const gutK = {};
    let x = 10;

    // Outer left gutter g0: only allocates room when lanes actually use it.
    const leftG = grid.guts[0];
    const leftN = gutN[leftG] || 0;
    if (leftN) {
      const sw = strip(leftN, GUT_PAD);
      gutX[leftG] = [x, x + sw];
      gutK[leftG] = leftN;
      x += sw + 8;
    } else {
      gutX[leftG] = [x, x];
      gutK[leftG] = 0;
    }

    grid.cols.forEach((col, i) => {
      colX[col] = x;
      x += grid.colW[col];
      const g = grid.guts[i + 1];
      const n = gutN[g] || 0;
      const sw = strip(n, GUT_PAD);
      if (i < grid.cols.length - 1) {
        gutX[g] = [x + 6, x + 6 + sw];
        gutK[g] = n;
        x += sw + 12;
      } else if (n) {
        gutX[g] = [x + 6, x + 6 + sw];
        gutK[g] = n;
        x += sw + 8;
      } else {
        gutX[g] = [x + 4, x + 4];
        gutK[g] = 0;
      }
    });

    const mh = {};
    for (const c of intent.concepts || []) {
      const r = grid.rowOf(c);
      const h = regionHeight(intent, c, grid.colW[grid.colOf(c)] - 24, showCode);
      mh[r] = Math.max(mh[r] || 0, h);
    }
    const rowTop = [];
    const rowBottom = [];
    const bandR = {};
    const bandK = {};
    let y = ROW0;
    for (let r = 0; r < grid.rows; r++) {
      rowTop[r] = y;
      rowBottom[r] = y + (mh[r] || 78);
      const bn = bandN[r] || 0;
      const sh = strip(bn, BAND_PAD);
      bandR[r] = [rowBottom[r] + 6, rowBottom[r] + 6 + sh];
      bandK[r] = bn;
      y = rowBottom[r] + 12 + sh;
    }

    const rects = {};
    for (const c of intent.concepts || []) {
      for (const rect of chipLayout(
        intent,
        grid,
        c,
        colX[grid.colOf(c)],
        rowTop[grid.rowOf(c)],
      )) {
        rects[rect.name] = rect;
      }
    }

    return {
      w: x + 10,
      h: y + 4,
      colX,
      gutX,
      gutK,
      rowTop,
      rowBottom,
      bandR,
      bandK,
      rects,
    };
  }

  function assignLanes(list, keyOf, apply) {
    const used = {};
    list.sort((p, q) => q.y2 - q.y1 - (p.y2 - p.y1));
    for (const run of list) {
      const key = keyOf(run);
      const lanes = used[key] || (used[key] = []);
      let k = 0;
      while (
        (lanes[k] || []).some(
          (o) => run.y1 < o[1] + 14 && o[0] < run.y2 + 14,
        )
      ) {
        k++;
      }
      (lanes[k] || (lanes[k] = [])).push([run.y1, run.y2]);
      run.k = k;
    }
    for (const run of list) apply(run, run.k);
  }

  function mapRoute(intent, grid, geo, owners) {
    const rects = geo.rects;
    const cross = [];
    const useCount = {};
    for (const rel of intent.graph?.rels || []) {
      const a = rects[rel.a];
      const b = rects[rel.b];
      if (!a || !b) continue;
      if (!rel.self && owners[rel.a] === owners[rel.b]) continue;
      cross.push({ rel, a, b });
    }
    for (const e of cross) {
      if (e.rel.self) continue;
      const A = e.a;
      const B = e.b;
      if (grid.colOrder[A.col] < grid.colOrder[B.col]) {
        e.sa = A.sides.includes('r') ? 'r' : 'l';
        e.sb = B.sides.includes('l') ? 'l' : 'r';
      } else if (grid.colOrder[A.col] > grid.colOrder[B.col]) {
        e.sa = A.sides.includes('l') ? 'l' : 'r';
        e.sb = B.sides.includes('r') ? 'r' : 'l';
      } else {
        const both = A.sides.filter((side) => B.sides.includes(side));
        if (both.length) {
          e.sa = e.sb = both[0];
        } else {
          e.sa = A.sides[0];
          e.sb = B.sides[0];
        }
      }
      const ka = `${e.rel.a}:${e.sa}`;
      const kb = `${e.rel.b}:${e.sb}`;
      e.ia = useCount[ka] || 0;
      e.ib = useCount[kb] || 0;
      useCount[ka] = e.ia + 1;
      useCount[kb] = e.ib + 1;
    }
    function spread(total, i) {
      const span = Math.min(9, 20 / Math.max(1, total));
      return (i - (total - 1) / 2) * span;
    }
    const runs = [];
    const bands = [];
    const bandLoad = {};
    function chooseBand(ra, rb) {
      const list = [];
      if (ra < rb) {
        for (let k = ra; k < rb; k++) list.push(k);
      } else if (ra > rb) {
        for (let k = rb; k < ra; k++) list.push(k);
      } else {
        if (ra > 0) list.push(ra - 1);
        if (ra < grid.rows - 1) list.push(ra);
      }
      if (!list.length) list.push(0);
      list.sort(
        (p, q) =>
          Math.abs(p - (ra + rb) / 2) * 100 +
          (bandLoad[p] || 0) -
          (Math.abs(q - (ra + rb) / 2) * 100 + (bandLoad[q] || 0)),
      );
      bandLoad[list[0]] = (bandLoad[list[0]] || 0) + 1;
      return list[0];
    }
    for (const e of cross) {
      if (e.rel.self) continue;
      e.ga = grid.side[e.a.col][e.sa];
      e.gb = grid.side[e.b.col][e.sb];
      const ya = e.a.y + e.a.h / 2 + spread(useCount[`${e.rel.a}:${e.sa}`], e.ia);
      const yb = e.b.y + e.b.h / 2 + spread(useCount[`${e.rel.b}:${e.sb}`], e.ib);
      e.pa = [e.sa === 'r' ? e.a.x + e.a.w : e.a.x, ya];
      e.pb = [e.sb === 'r' ? e.b.x + e.b.w : e.b.x, yb];
      if (e.ga === e.gb) {
        runs.push({ g: e.ga, y1: Math.min(ya, yb), y2: Math.max(ya, yb), e, part: 'a' });
        continue;
      }
      e.band = chooseBand(e.a.row, e.b.row);
      const by = (geo.bandR[e.band][0] + geo.bandR[e.band][1]) / 2;
      runs.push({ g: e.ga, y1: Math.min(ya, by), y2: Math.max(ya, by), e, part: 'a' });
      runs.push({ g: e.gb, y1: Math.min(yb, by), y2: Math.max(yb, by), e, part: 'b' });
    }
    const gutN = {};
    const bandN = {};
    assignLanes(
      runs,
      (run) => run.g,
      (run, k) => {
        gutN[run.g] = Math.max(gutN[run.g] || 0, k + 1);
        if (run.part === 'a') run.e.ka = k;
        else run.e.kc = k;
      },
    );
    for (const e of cross) {
      if (e.band != null) {
        bands.push({
          band: e.band,
          y1: Math.min(geo.gutX[e.ga][0], geo.gutX[e.gb][1]),
          y2: Math.max(geo.gutX[e.ga][0], geo.gutX[e.gb][1]),
          e,
        });
      }
    }
    assignLanes(
      bands,
      (run) => 'b' + run.band,
      (run, k) => {
        bandN[run.band] = Math.max(bandN[run.band] || 0, k + 1);
        run.e.kb = k;
      },
    );
    return { cross, gutN, bandN };
  }

  function layoutAndRoute(intent, showCode = false) {
    const grid = buildGrid(intent);
    const owners = ownerIndex(intent);
    const gutN = {};
    const bandN = {};
    let geo = null;
    let routes = null;
    let pass = 0;
    for (; pass < 8; pass++) {
      geo = mapLayout(intent, grid, gutN, bandN, showCode);
      routes = mapRoute(intent, grid, geo, owners);
      let grew = false;
      for (const [g, count] of Object.entries(routes.gutN)) {
        if (count > (gutN[g] || 0)) {
          gutN[g] = count;
          grew = true;
        }
      }
      for (const [b, count] of Object.entries(routes.bandN)) {
        if (count > (bandN[b] || 0)) {
          bandN[b] = count;
          grew = true;
        }
      }
      if (!grew) break;
    }
    if (pass === 8) {
      geo = mapLayout(intent, grid, gutN, bandN, showCode);
      routes = mapRoute(intent, grid, geo, owners);
    }

    const laneX = (g, k) => geo.gutX[g][0] + GUT_PAD + k * LANE;
    const laneY = (b, k) => geo.bandR[b][0] + BAND_PAD + k * LANE;
    for (const e of routes.cross) {
      if (e.rel.self) {
        e.cx = e.a.x + e.a.w - 15;
        e.cy = e.a.y + e.a.h / 2;
        e.d = `M${e.cx + 6},${e.cy} a 6 6 0 1 1 -3,-5.2`;
        e.mid = [e.cx + 7, e.cy - 8];
        continue;
      }
      const ya = e.pa[1];
      const yb = e.pb[1];
      const xa = laneX(e.ga, e.ka);
      const pts = uniqPts(
        e.ga === e.gb
          ? [e.pa, [xa, ya], [xa, yb], e.pb]
          : [
              e.pa,
              [xa, ya],
              [xa, laneY(e.band, e.kb)],
              [laneX(e.gb, e.kc), laneY(e.band, e.kb)],
              [laneX(e.gb, e.kc), yb],
              e.pb,
            ],
      );
      e.d =
        pts.length > 2
          ? roundPath(pts, 5)
          : `M${pt(pts[0])} L${pt(pts[pts.length - 1])}`;
      let best = null;
      for (let i = 1; i < pts.length; i++) {
        const len =
          Math.abs(pts[i][0] - pts[i - 1][0]) +
          Math.abs(pts[i][1] - pts[i - 1][1]);
        if (!best || len > best.len) best = { len, p: pts[i - 1], q: pts[i] };
      }
      e.best = best;
    }

    const placed = [];
    const nonSelf = routes.cross
      .filter((e) => !e.rel.self)
      .sort((p, q) => q.best.len - p.best.len);
    const tries = [0.5, 0.3, 0.7, 0.15, 0.85, 0.4, 0.6, 0.25, 0.75, 0.08, 0.92];
    for (const e of nonSelf) {
      const { p, q } = e.best;
      let pick = null;
      for (const k of tries) {
        const m = [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k];
        if (
          !placed.some(
            (o) => Math.abs(o[0] - m[0]) < 24 && Math.abs(o[1] - m[1]) < 24,
          )
        ) {
          pick = m;
          break;
        }
      }
      if (!pick) pick = [p[0] + (q[0] - p[0]) * 0.5, p[1] + (q[1] - p[1]) * 0.5];
      placed.push(pick);
      e.mid = pick;
    }

    return { grid, geo, routes, owners, w: geo.w, h: geo.h };
  }

  function mount(container, options) {
    const {
      intent,
      roles,
      showCode,
      tableRels,
      getSelection,
      getFilter,
      getZoom,
      setZoom,
      onSelect,
      getTopOffset,
      barEl,
      zoomPosEl,
    } = options;

    const built = layoutAndRoute(intent, showCode);
    const { grid, geo, routes } = built;
    const MG = { w: built.w, h: built.h };

    const svg = s('svg', {
      class: 'map',
      viewBox: `0 0 ${geo.w} ${geo.h}`,
      role: 'img',
      'aria-label': '全局图：所有组件的表，按组件分区',
    });
    addMarkers(svg);

    for (const frame of grid.frames) {
      let x0 = Infinity;
      let x1 = -Infinity;
      for (const col of frame.cols) {
        x0 = Math.min(x0, geo.colX[col]);
        x1 = Math.max(x1, geo.colX[col] + grid.colW[col]);
      }
      svg.appendChild(
        s('g', { class: 'locus mloc' }, [
          s('rect', {
            x: x0 - 6,
            y: 6,
            width: x1 - x0 + 12,
            height: geo.h - 14,
            rx: 8,
          }),
          st(frame.name, { x: x0 + 6, y: 26 }),
        ]),
      );
    }

    const regionLayer = s('g');
    const edgeLayer = s('g');
    const chipLayer = s('g');
    const selfLayer = s('g');
    const edgeByKey = {};
    const selfOf = {};
    for (const r of intent.graph?.rels || []) {
      if (r.self) selfOf[r.a] = r;
    }
    svg.appendChild(regionLayer);
    svg.appendChild(edgeLayer);
    svg.appendChild(chipLayer);
    svg.appendChild(selfLayer);

    const eachEdge = (fn) => {
      for (const child of edgeLayer.children) fn(child);
      for (const child of selfLayer.children) fn(child);
    };

    for (const c of intent.concepts || []) {
      const col = grid.colOf(c);
      const row = grid.rowOf(c);
      const ins = intent.inside?.[c.id] || { pk: [], ents: [] };
      const rx = geo.colX[col];
      const rw = grid.colW[col];
      const ry = geo.rowTop[row];
      const tables = tablesOfConcept(intent, c.id);
      const code = (ins.ents || [])
        .filter((e) => e.kind !== '表')
        .map((e) => e.name);
      const pad = 12;
      const x0 = rx + pad;
      const inner = rw - pad * 2;
      const g = s('g', {
        class: 'region' + (tables.length ? '' : ' none'),
        tabindex: '0',
        role: 'button',
        'aria-label': c.name,
      });
      g.dataset.id = c.id;
      const box = s('rect', {
        class: 'rbox',
        x: rx,
        y: ry,
        width: rw,
        height: 100,
        rx: 8,
      });
      g.appendChild(box);
      g.appendChild(st(c.name, { x: x0, y: ry + 22, class: 'rname' }));
      const roleShort = (roles[c.role] || { short: c.role }).short;
      const kw = textW(roleShort, 11) + 14;
      g.appendChild(
        s('rect', {
          class: 'chipbox',
          x: rx + rw - kw - 10,
          y: ry + 8,
          width: kw,
          height: 18,
          rx: 3,
        }),
      );
      g.appendChild(
        st(roleShort, {
          x: rx + rw - kw / 2 - 10,
          y: ry + 17,
          class: 'chiptext',
          'text-anchor': 'middle',
          'dominant-baseline': 'central',
        }),
      );
      g.appendChild(
        st(fit((c.alias || []).join(' · '), inner, 12, true), {
          x: x0,
          y: ry + 41,
          class: 'ralias',
        }),
      );
      let y = ry + 52;
      if (tables.length) {
        for (const ch of flowChips(tables, x0, y, inner).chips) {
          const cg = s('g', {
            class: 'tchip',
            tabindex: '0',
            role: 'button',
            'aria-label': '表 ' + ch.name,
          });
          cg.dataset.t = ch.name;
          cg.appendChild(s('title')).textContent = `${ch.name} · ${c.name}`;
          cg.appendChild(
            s('rect', { x: ch.x, y: ch.y, width: ch.w, height: ch.h, rx: 5 }),
          );
          cg.appendChild(
            st(fit(ch.name, ch.w - 16 - (selfOf[ch.name] ? 22 : 0), 13, true), {
              x: ch.x + 8,
              y: ch.y + 14.5,
              'dominant-baseline': 'central',
            }),
          );
          chipLayer.appendChild(cg);
        }
        y += flowChips(tables, 0, 0, inner).bottom + 10;
      } else {
        // A component with nothing of its own says what it is; one that holds entities only says it holds no table.
        const bare = !(ins.pk || []).length && !(ins.ents || []).length;
        const emptyLabel = bare && ins.emptyNote ? fit(ins.emptyNote, inner, 12.5) : '没有属于自己的表';
        g.appendChild(st(emptyLabel, { x: x0, y: y + 14, class: 'rno' }));
        y += 24;
      }
      const pkN = (ins.pk || []).length;
      if (pkN || code.length || tables.length) {
        g.appendChild(
          st(
            [
              tables.length ? `${tables.length} 张表` : '',
              pkN ? `${pkN} 个包` : '没有包',
              code.length ? `代码里的实体 ${code.length} 个` : '',
            ]
              .filter(Boolean)
              .join(' · '),
            { x: x0, y: y + 15, class: 'rmeta' },
          ),
        );
        y += 20;
      }
      if (showCode && code.length) {
        const allLines = codeLines(code, inner);
        const lines = allLines.slice(0, 3);
        if (allLines.length > 3) {
          lines[2] = fit(lines[2] + ' …', inner - 6, 12, true);
        }
        lines.forEach((line, i) => {
          g.appendChild(
            st(line, { x: x0, y: y + 15 + i * 16, class: 'rcode' }),
          );
        });
        y += lines.length * 16 + 2;
      }
      box.setAttribute('height', Math.max(78, y - ry + 6));
      regionLayer.appendChild(g);
    }

    for (const e of routes.cross) {
      const rel = e.rel;
      const g = s('g', {
        class: `gedge ${rel.fk ? 'fk' : 'conv'}${rel.self ? ' self' : ''}`,
        tabindex: '0',
        role: 'button',
      });
      g.dataset.e = `${rel.a}|${rel.b}`;
      edgeByKey[g.dataset.e] = g;
      g.appendChild(s('title')).textContent =
        `${rel.a} → ${rel.b}：${rel.t}${rel.fk ? '（外键）' : '（代码约定，表上没有外键）'}`;
      g.appendChild(
        s('path', {
          class: 'line',
          d: e.d,
          'marker-end': rel.fk ? 'url(#it-arrow-teal)' : 'url(#it-arrow-conv)',
        }),
      );
      g.appendChild(
        s('circle', {
          class: 'gnum-bg',
          cx: e.mid[0],
          cy: e.mid[1],
          r: rel.self ? 8 : 9,
        }),
      );
      g.appendChild(st('', { class: 'gnum', x: e.mid[0], y: e.mid[1] }));
      if (rel.self) {
        g.appendChild(
          st('自己：' + rel.t, {
            x: e.cx - 10,
            y: e.cy - 15,
            class: 'glabel self',
            'text-anchor': 'end',
          }),
        );
      } else {
        g.appendChild(
          st(
            fit(rel.t, 260, 11.5),
            e.best.p[0] === e.best.q[0]
              ? { x: e.mid[0] + 12, y: e.mid[1], class: 'glabel side' }
              : { x: e.mid[0], y: e.mid[1] - 12, class: 'glabel' },
          ),
        );
      }
      (rel.self ? selfLayer : edgeLayer).appendChild(g);
    }

    container.appendChild(svg);

    let mapHover = null;
    let dragging = false;
    let wheelBusy = false;
    let moved = false;
    let mapGesture = 0;
    let mapTrace = null;
    let mapTraceTimer = 0;
    const ac = new AbortController();
    const sig = { signal: ac.signal };

    function scaleNow() {
      const w = svg.getBoundingClientRect().width;
      return w > 0 ? w / MG.w : 1;
    }
    function atOnce(box, fn) {
      const smooth = box.style.scrollBehavior;
      box.style.scrollBehavior = 'auto';
      fn();
      box.style.scrollBehavior = smooth;
    }
    function scrollMapTo(box, left, top, smooth) {
      if (smooth) box.scrollTo({ left, top, behavior: 'smooth' });
      else
        atOnce(box, () => {
          box.scrollLeft = left;
          box.scrollTop = top;
        });
    }
    function applyZoom() {
      const box = container;
      const work = box.closest('.it-work');
      const left = box.closest('.it-left');
      if (!work || !left) return;
      const full = work.classList.contains('full');
      const sticky = getComputedStyle(left).position === 'sticky';
      const avail = Math.max(
        320,
        box.clientWidth - 34 - (box.offsetWidth - box.clientWidth),
      );
      const top = getTopOffset ? getTopOffset() : 0;
      let others = 0;
      for (const node of left.children) {
        if (node.classList.contains('it-diagram')) continue;
        others += node.getBoundingClientRect().height;
        // A pane that is as tall as its content counts the room its other rows keep around themselves.
        if (!sticky) {
          const style = getComputedStyle(node);
          others += (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
        }
      }
      const free = Math.max(
        240,
        (sticky ? left.getBoundingClientRect().height - others - 4 : window.innerHeight - top - others),
      );
      box.style.maxHeight = sticky ? '' : `${Math.max(240, Math.floor(free))}px`;

      const mapZoom = getZoom();
      let z;
      if (full) {
        const zw = avail / MG.w;
        const zh = free / MG.h;
        const manual = typeof mapZoom === 'number' && mapZoom > 0;
        z =
          mapZoom === -1
            ? Math.min(zw, zh)
            : manual
              ? mapZoom
              : zh >= zw * 0.78
                ? Math.min(zw, zh)
                : zw;
      } else if (mapZoom === 0) {
        z = avail / MG.w;
      } else if (mapZoom === -1) {
        z = Math.min(avail / MG.w, free / MG.h);
      } else {
        z = mapZoom === 'r' ? 1 : mapZoom;
      }

      const pxW = Math.round(MG.w * z);
      svg.style.width = `${pxW}px`;
      svg.style.height = `${((pxW * MG.h) / MG.w).toFixed(3)}px`;
      svg.classList.toggle(
        'can-drag',
        box.scrollWidth > box.clientWidth + 1 ||
          box.scrollHeight > box.clientHeight + 1,
      );
      const pos = zoomPosEl ? zoomPosEl() : null;
      if (pos) {
        const prefix =
          full && mapZoom !== -1 && !(typeof mapZoom === 'number' && mapZoom > 0)
            ? '整行 '
            : mapZoom === 'r'
              ? '跟随选中 '
              : mapZoom === 0
                ? '适应宽度 '
                : mapZoom === -1
                  ? '整张图 '
                  : '';
        pos.textContent = prefix + Math.round(z * 100) + '%';
      }
      const bar = barEl ? barEl() : null;
      if (bar) {
        for (const b of bar.querySelectorAll('[data-it-zoom]')) {
          const v = b.dataset.itZoom;
          let on =
            v === 'r'
              ? mapZoom === 'r'
              : v === 'width'
                ? mapZoom === 0
                : v === 'all'
                  ? mapZoom === -1
                  : false;
          if (v === 'width' && full && mapZoom === 'r') on = true;
          if (b.getAttribute('aria-pressed') !== String(on)) {
            b.setAttribute('aria-pressed', String(on));
          }
        }
      }
    }
    function takeView() {
      const z = getZoom();
      if (typeof z === 'number' && z > 0) return;
      setZoom(scaleNow());
      applyZoom();
    }
    function pictureAt(clientX, clientY) {
      const at = svg.getBoundingClientRect();
      const z = scaleNow();
      return { x: (clientX - at.left) / z, y: (clientY - at.top) / z };
    }
    function placeMap(unit, scale, clientX, clientY) {
      setZoom(Math.max(Z_MIN, Math.min(Z_MAX, scale)));
      applyZoom();
      const z = scaleNow();
      const at = svg.getBoundingClientRect();
      scrollMapTo(
        container,
        container.scrollLeft + at.left + unit.x * z - clientX,
        container.scrollTop + at.top + unit.y * z - clientY,
        false,
      );
    }
    function selectionRect() {
      const sel = getSelection() || '';
      if (sel.startsWith('e:')) {
        const ps = sel.slice(2).split('|');
        const ra = geo.rects[ps[0]];
        const rb = geo.rects[ps[1]];
        if (ra && rb) {
          const x0 = Math.min(ra.x, rb.x);
          const y0 = Math.min(ra.y, rb.y);
          return {
            x: x0,
            y: y0,
            w: Math.max(ra.x + ra.w, rb.x + rb.w) - x0,
            h: Math.max(ra.y + ra.h, rb.y + rb.h) - y0,
          };
        }
      } else if (sel.startsWith('r:')) {
        const cid = sel.slice(2);
        const g = [...regionLayer.children].find((n) => n.dataset.id === cid);
        if (g) {
          const bb = g.getBBox();
          return { x: bb.x, y: bb.y, w: bb.width, h: bb.height };
        }
      } else if (sel) {
        const ra = geo.rects[sel];
        if (ra) return { x: ra.x, y: ra.y, w: ra.w, h: ra.h };
      }
      return null;
    }
    function focusSelection() {
      const rect = selectionRect();
      if (!rect) return;
      let z = scaleNow();
      if (rect.w * z > container.clientWidth - 48) {
        setZoom(
          Math.max(
            0.5,
            Math.round(((container.clientWidth - 48) / rect.w) * 20) / 20,
          ),
        );
        applyZoom();
        z = scaleNow();
      }
      const br = container.getBoundingClientRect();
      const sr = svg.getBoundingClientRect();
      scrollMapTo(
        container,
        container.scrollLeft +
          (sr.left + (rect.x + rect.w / 2) * z) -
          (br.left + container.clientWidth / 2),
        container.scrollTop +
          (sr.top + (rect.y + rect.h / 2) * z) -
          (br.top + container.clientHeight / 2),
        true,
      );
    }
    function revealSelection() {
      const rect = selectionRect();
      if (!rect) return;
      const z = scaleNow();
      const sr = svg.getBoundingClientRect();
      const br = container.getBoundingClientRect();
      const pad = 24;
      let dx = 0;
      let dy = 0;
      const x0 = sr.left + rect.x * z;
      const x1 = x0 + rect.w * z;
      const y0 = sr.top + rect.y * z;
      const y1 = y0 + rect.h * z;
      if (x1 - x0 > container.clientWidth - 2 * pad) {
        dx = (x0 + x1) / 2 - (br.left + container.clientWidth / 2);
      } else if (x0 < br.left + pad) {
        dx = x0 - (br.left + pad);
      } else if (x1 > br.left + container.clientWidth - pad) {
        dx = x1 - (br.left + container.clientWidth - pad);
      }
      if (y1 - y0 > container.clientHeight - 2 * pad) {
        dy = (y0 + y1) / 2 - (br.top + container.clientHeight / 2);
      } else if (y0 < br.top + pad) {
        dy = y0 - (br.top + pad);
      } else if (y1 > br.top + container.clientHeight - pad) {
        dy = y1 - (br.top + container.clientHeight - pad);
      }
      if (dx || dy) {
        scrollMapTo(container, container.scrollLeft + dx, container.scrollTop + dy, true);
      }
    }
    function zoomBy(factor) {
      const now = scaleNow();
      const br = container.getBoundingClientRect();
      const x = br.left + container.clientWidth / 2;
      const y = br.top + container.clientHeight / 2;
      placeMap(
        pictureAt(x, y),
        Math.max(Z_MIN, Math.min(Z_MAX, Math.round(now * factor * 20) / 20)),
        x,
        y,
      );
      revealSelection();
    }
    function showBusy() {
      container.classList.toggle('is-dragging', dragging || wheelBusy);
    }
    function beginMap() {
      if (mapHover) mapHover.classList.remove('is-hover');
      mapHover = null;
      svg.classList.remove('on-line');
      takeView();
    }
    function holdMap(on) {
      dragging = on;
      showBusy();
      if (on) beginMap();
    }
    function traceZoom(x, y) {
      let unit = null;
      if (mapTrace && mapTrace.svg === svg) {
        const at = svg.getBoundingClientRect();
        const z = scaleNow();
        if (
          Math.hypot(
            at.left + mapTrace.unit.x * z - mapTrace.x,
            at.top + mapTrace.unit.y * z - mapTrace.y,
          ) < 2
        ) {
          unit = mapTrace.unit;
        }
      }
      if (!unit) {
        unit = pictureAt(x, y);
        wheelBusy = true;
        showBusy();
        beginMap();
      }
      const mine = { svg, unit, x, y };
      mapTrace = mine;
      clearTimeout(mapTraceTimer);
      mapTraceTimer = setTimeout(() => {
        if (mapTrace === mine) {
          mapTrace = null;
          wheelBusy = false;
          showBusy();
        }
      }, 320);
      return unit;
    }

    function nearestLine(event) {
      const m = svg.getScreenCTM();
      if (!m || !m.a || !m.d) return null;
      let best = null;
      let bd = 7 / Math.abs(m.a);
      const px = (event.clientX - m.e) / m.a;
      const py = (event.clientY - m.f) / m.d;
      eachEdge((g) => {
        if (g.classList.contains('is-hidden')) return;
        let samples = g.__samples;
        if (!samples) {
          const line = g.querySelector('.line');
          const total = line.getTotalLength();
          const n = Math.max(2, Math.ceil(total / 5));
          samples = g.__samples = [];
          for (let i = 0; i <= n; i++) {
            const q = line.getPointAtLength((total * i) / n);
            samples.push([q.x, q.y]);
          }
        }
        for (const q of samples) {
          const d = Math.hypot(q[0] - px, q[1] - py);
          if (d < bd) {
            bd = d;
            best = g;
          }
        }
      });
      return best;
    }
    function setHover(g) {
      if (g === mapHover) return;
      if (mapHover) mapHover.classList.remove('is-hover');
      mapHover = g;
      if (g) g.classList.add('is-hover');
      svg.classList.toggle('on-line', Boolean(g));
    }

    svg.addEventListener(
      'mousemove',
      (event) => {
        if (dragging || wheelBusy) return;
        setHover(event.target.closest('.tchip, .rname') ? null : nearestLine(event));
      },
      sig,
    );
    svg.addEventListener('mouseleave', () => setHover(null), sig);
    function activate(event) {
      const chip = event.target.closest('.tchip');
      const edge = event.target.closest('.gedge') || mapHover;
      const region = event.target.closest('.region');
      const cur = getSelection() || '';
      if (chip) onSelect(cur === chip.dataset.t ? '' : chip.dataset.t);
      else if (edge) {
        const next = 'e:' + edge.dataset.e;
        onSelect(cur === next ? '' : next);
      } else if (region) {
        const next = 'r:' + region.dataset.id;
        onSelect(cur === next ? '' : next);
      }
    }
    svg.addEventListener(
      'click',
      (event) => {
        if (moved) {
          moved = false;
          return;
        }
        activate(event);
      },
      sig,
    );
    svg.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        activate(event);
      },
      sig,
    );

    // Direct pan & pinch gestures.
    const pointers = {};
    let press = null;
    let pinch = null;
    let drag = null;
    let gesture = null;
    const pts = () => Object.values(pointers);
    const span = (p) => Math.max(1, Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y));
    const middle = (p) => ({ x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 });
    const centre = () => {
      const br = container.getBoundingClientRect();
      return {
        x: br.left + container.clientWidth / 2,
        y: br.top + container.clientHeight / 2,
      };
    };

    svg.addEventListener(
      'pointerdown',
      (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        pointers[event.pointerId] = { x: event.clientX, y: event.clientY };
        moved = false;
        const p = pts();
        press = p.length === 1 ? { x: event.clientX, y: event.clientY } : null;
        if (p.length === 2) {
          drag = null;
          pinch = { d: span(p), at: middle(p) };
        }
      },
      sig,
    );
    svg.addEventListener(
      'pointermove',
      (event) => {
        if (!pointers[event.pointerId]) return;
        pointers[event.pointerId] = { x: event.clientX, y: event.clientY };
        if (pinch) {
          const p = pts();
          const d = span(p);
          const at = middle(p);
          if (
            !pinch.unit &&
            Math.abs(d / pinch.d - 1) < 0.03 &&
            Math.hypot(at.x - pinch.at.x, at.y - pinch.at.y) < 6
          ) {
            return;
          }
          if (!pinch.unit) {
            moved = true;
            holdMap(true);
            pinch.unit = pictureAt(pinch.at.x, pinch.at.y);
            pinch.z = scaleNow();
          }
          placeMap(pinch.unit, (pinch.z * d) / pinch.d, at.x, at.y);
        } else if (press) {
          if (!drag) {
            if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < 4) {
              return;
            }
            moved = true;
            if (!svg.classList.contains('can-drag')) {
              press = null;
              return;
            }
            holdMap(true);
            drag = {
              x: press.x + container.scrollLeft,
              y: press.y + container.scrollTop,
            };
            try {
              svg.setPointerCapture(event.pointerId);
            } catch (err) {
              /* capture only keeps the drag alive outside the SVG */
            }
          }
          scrollMapTo(
            container,
            drag.x - event.clientX,
            drag.y - event.clientY,
            false,
          );
        }
      },
      sig,
    );
    function release(event) {
      if (!pointers[event.pointerId]) return;
      delete pointers[event.pointerId];
      if (pinch && Object.keys(pointers).length < 2) pinch = null;
      if (!Object.keys(pointers).length) {
        press = null;
        drag = null;
        if (dragging) holdMap(false);
      }
    }
    window.addEventListener('pointerup', release, { capture: true, signal: ac.signal });
    window.addEventListener('pointercancel', release, { capture: true, signal: ac.signal });

    svg.addEventListener(
      'gesturestart',
      (event) => {
        event.preventDefault();
        mapGesture = 1;
        gesture = { scale: 1, unit: null };
      },
      sig,
    );
    svg.addEventListener(
      'gesturechange',
      (event) => {
        event.preventDefault();
        if (!mapGesture || !event.scale) return;
        const c =
          event.clientX > 0 ? { x: event.clientX, y: event.clientY } : centre();
        if (!gesture.unit) {
          moved = true;
          holdMap(true);
          gesture.unit = pictureAt(c.x, c.y);
          gesture.z = scaleNow();
        }
        placeMap(gesture.unit, gesture.z * event.scale, c.x, c.y);
      },
      sig,
    );
    svg.addEventListener(
      'gestureend',
      (event) => {
        event.preventDefault();
        mapGesture = 0;
        gesture = null;
        if (dragging) holdMap(false);
      },
      sig,
    );
    container.addEventListener(
      'wheel',
      (event) => {
        if (mapGesture || (!event.ctrlKey && !event.metaKey)) return;
        event.preventDefault();
        const unit =
          event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
        placeMap(
          traceZoom(event.clientX, event.clientY),
          scaleNow() *
            Math.max(0.8, Math.min(1.25, Math.exp(-event.deltaY * unit * 0.01))),
          event.clientX,
          event.clientY,
        );
      },
      { passive: false, signal: ac.signal },
    );

    function update() {
      const sel = getSelection() || '';
      const filter = getFilter() || 'all';
      const hot = {};
      let region = '';
      let only = '';
      const nums = {};
      if (sel.startsWith('r:')) {
        region = sel.slice(2);
        for (const t of intent.graph?.tables || []) {
          if (t.owner === region) hot[t.name] = 1;
        }
      } else if (sel.startsWith('e:')) {
        only = sel.slice(2);
        for (const n of only.split('|')) hot[n] = 1;
      } else if (sel && geo.rects[sel]) {
        hot[sel] = 1;
        const tr = tableRels(sel);
        tr.outs.concat(tr.ins, tr.selves).forEach((rel, i) => {
          nums[`${rel.a}|${rel.b}`] = i + 1;
        });
      }
      svg.classList.toggle('show-code', Boolean(showCode));
      eachEdge((g) => {
        const parts = g.dataset.e.split('|');
        const fk = g.classList.contains('fk');
        const shown = filter === 'all' || (filter === 'fk') === fk;
        const lit =
          Boolean(sel) &&
          (Boolean(hot[parts[0]]) || Boolean(hot[parts[1]])) &&
          (!only || g.dataset.e === only);
        g.classList.toggle('is-hidden', !shown);
        g.classList.toggle('is-hot', lit);
        g.classList.toggle('is-dim', Boolean(sel) && !lit);
        g.classList.toggle('has-num', lit && Boolean(nums[g.dataset.e]));
        g.querySelector('.gnum').textContent = nums[g.dataset.e] || '';
      });
      for (const g of chipLayer.children) {
        g.classList.toggle('is-hot', Boolean(hot[g.dataset.t]));
        g.classList.toggle('is-dim', Boolean(sel) && !hot[g.dataset.t]);
      }
      for (const g of regionLayer.children) {
        g.classList.toggle('is-pick', g.dataset.id === region);
      }
    }

    function captureKeep() {
      return [container.scrollLeft, container.scrollTop, scaleNow()];
    }
    function restoreKeep(keep) {
      if (!keep) return;
      const z = getZoom();
      const own = typeof z === 'number' && z > 0;
      const same = own || Math.abs(keep[2] - scaleNow()) < 0.001;
      scrollMapTo(container, same ? keep[0] : 0, same ? keep[1] : 0, false);
    }
    function destroy() {
      clearTimeout(mapTraceTimer);
      ac.abort();
      container.classList.remove('is-dragging');
    }

    return {
      svg,
      rects: geo.rects,
      edgeByKey,
      update,
      applyZoom,
      zoomBy,
      focusSelection,
      revealSelection,
      scale: scaleNow,
      captureKeep,
      restoreKeep,
      destroy,
    };
  }

  return {
    s,
    st,
    textW,
    wrap,
    fit,
    pt,
    uniqPts,
    roundPath,
    addMarkers,
    tablesOfConcept,
    ownerIndex,
    buildGrid,
    layoutAndRoute,
    mount,
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = IntentMap;
