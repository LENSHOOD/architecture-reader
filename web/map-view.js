'use strict';
// The C1–C3 diagram: nodes, relations and the reading aids around them, for agent-generated and curated models alike.
function createMapView(ctx) {
    function nodeInspector() {
      const n = ctx.focused();
      if (!n) {
        return ctx.panel(
          '当前选择',
          ctx.tag('物理实现') +
            `<h2>还没有对应的组件解读</h2><p class="filepath">${ctx.escape(ctx.state.pkg || ctx.selectedFile()?.path || '')}</p><p>这个对象可在物理视图中查看。点图中任一组件，可以继续阅读已整理的业务职责。</p>` +
            ctx.crossLinks(),
        );
      }
      const drill = n.drill
        ? ctx.actions(
            ctx.button(
              'level',
              n.drill,
              n.drill === 2 ? '进入容器图 →' : '进入组件图 →',
              'primary',
            ),
          )
        : '';
      const related = Object.values(ctx.edges).filter(
        (e) => e.crossLevel && (e.from === ctx.state.node || e.to === ctx.state.node),
      );
      return ctx.panel(
        'Agent 架构解读',
        ctx.tag(n.kind) +
          `<h2>${ctx.escape(n.name)}</h2><p>${ctx.escape(n.description)}</p>` +
          drill +
          (n.pkg
            ? ctx.actions(ctx.button('level', 4, '继续查看包与文件 →', 'primary'))
            : '') +
          (ctx.scenario && ctx.sceneNodes.includes(ctx.state.node)
            ? ctx.actions(
                ctx.button(
                  'scenario',
                  '',
                  ctx.escape(`阅读${ctx.scenario.title || '业务场景'} →`),
                  'primary',
                ),
              )
            : '') +
          ctx.section('职责边界', `<p>${ctx.escape(n.boundary)}</p>`) +
          (related.length
            ? ctx.section(
                '跨层关联',
                related
                  .map((e) => {
                    const other = e.from === ctx.state.node ? e.to : e.from;
                    return (
                      `<p>${ctx.escape(e.description)}</p>` +
                      ctx.actions(
                        ctx.button(
                          'node',
                          other,
                          `C${ctx.levelOf(other)} · ${ctx.escape(ctx.nodes[other].name)} →`,
                          'outline',
                        ),
                      ) +
                      ctx.refs(e.refs)
                    );
                  })
                  .join(''),
              )
            : '') +
          (n.pkg
            ? ctx.section(
                '主要实现包',
                ctx.code(n.pkg) + ctx.actions(ctx.viewButton('city', '在代码城市中定位 →')),
              )
            : '') +
          ctx.proofSection(n.refs) +
          ctx.reviewNote(),
      );
    }
    function edgeInspector() {
      const e = ctx.edges[ctx.state.edge];
      return ctx.panel(
        'Agent 关系解读',
        ctx.tag(ctx.state.level === 2 ? '容器间连接' : '业务信息流') +
          `<h2>${ctx.escape(e.verb)}</h2><p class="direction">${ctx.escape(ctx.nodes[e.from].name)} → ${ctx.escape(ctx.nodes[e.to].name)}</p><p>${ctx.escape(e.description)}</p>` +
          ctx.section('成立条件', `<p>${ctx.escape(e.condition)}</p>`) +
          ctx.proofSection(e.refs) +
          (ctx.scenario && ctx.state.edge === ctx.sceneEdge
            ? ctx.actions(
                ctx.button('scenario', '', '沿场景阅读 →', 'primary'),
                ctx.viewButton('deps', '查看导入方向 →'),
              )
            : '') +
          ctx.reviewNote(),
      );
    }
    const icons = {
      gateway: '⇥',
      system: '◈',
      user: '◎',
      models: '✧',
      git: '⑂',
      web: '▣',
      backend: '◈',
      db: '▤',
      workspace: '▧',
      session: '◌',
      automation: '↻',
      project: '▧',
      batch: '▦',
    };
    function tiers(active) {
      const names = ['系统全景', '运行形态', '业务职责', '代码依赖'];
      const name = names[Math.max(0, Math.min(names.length - 1, active - 1))];
      return `<div class="drill-context" aria-label="架构下钻"><b>架构下钻</b><span aria-hidden="true">·</span><span>${ctx.escape(name)}</span></div>`;
    }
    function drawMap() {
      const layer = ctx.level();
      const mobile = window.matchMedia('(max-width: 540px)').matches;
      if (!Object.keys(layer.nodes).length) {
        ctx.header(layer.title, '该提交的这一层等待 Agent 解读。');
        ctx.$('#work').innerHTML =
          `<div class="panel"><div class="toolbar">${tiers(ctx.state.level)}</div><div class="fp-intro">${ctx.button('level', 4, '继续查看包与文件 →', 'primary')}</div></div>` +
          (ctx.state.level === 2 ? ctx.deploymentNotes() : '');
        ctx.$('#inspector').innerHTML = ctx.panel(
          '快照覆盖',
          `<div>${ctx.number(ctx.snapshot.indexed + ctx.snapshot.frontendIndexed + (ctx.snapshot.goIndexed || 0))} 个文件已有静态索引。${ctx.snapshot.sourceOnly ? `另有 ${ctx.number(ctx.snapshot.sourceOnly)} 个其他语言文件可查阅源码和扫描结果。` : ''}</div>`,
        );
        return;
      }
      const positions = Object.fromEntries(
        Object.entries(
          mobile
            ? ctx.isRemote()
              ? ctx.remote.compact
              : layer.compact || layer.nodes
            : layer.nodes,
        ).map(([id, [x, y]]) => [
          id,
          [x, ctx.state.style === 'iso' && !mobile ? y + (50 - x) * 0.24 : y],
        ]),
      );
      ctx.header(
        ctx.state.level === 2 && ctx.hasDeploy ? '容器与部署架构' : layer.title,
        ctx.state.level === 2 && ctx.hasDeploy
          ? '选择环境看运行拓扑，点交付步骤查看该提交的配置与脚本。'
          : mobile && ctx.state.level === 3
            ? '点选业务组件或关系，查看它的职责、成立条件和源码依据。'
            : layer.subtitle,
      );
      const tier = tiers(ctx.state.level);
      const style = ['flat', 'iso']
        .map((id, i) =>
          ctx.button(
            'style',
            id,
            ['平面', '等距'][i],
            '',
            `aria-pressed="${ctx.state.style === id}"`,
          ),
        )
        .join('');
      const activeEdge =
        ctx.scenario && ctx.state.step === ctx.sceneEdgeStep ? ctx.sceneEdge : ctx.state.edge;
      const cards = Object.entries(positions)
        .map(([id, [x, y]]) => {
          const n = ctx.nodes[id];
          return ctx.button(
            'node',
            id,
            `<small><span class="shape-icon" aria-hidden="true">${icons[id] || '◇'}</span>${ctx.escape(n.tag)}</small><b>${ctx.escape(n.name)}</b>`,
            `node ${ctx.state.node === id ? 'active' : ''}`,
            `style="left:${x}%;top:${y}%" data-tone="${ctx.escape(n.tone)}" aria-pressed="${id === ctx.state.node}"`,
          );
        })
        .join('');
      const names = layer.edges
        .map((id) => {
          const e = ctx.edges[id],
            [ax, ay] = positions[e.from],
            [bx, by] = positions[e.to];
          return ctx.button(
            'edge',
            id,
            ctx.escape(e.verb),
            `edge-label ${id === activeEdge ? 'active' : ''}`,
            `style="left:${(ax + bx) / 2}%;top:${(ay + by) / 2}%" aria-label="${ctx.escape(ctx.nodes[e.from].name + ' → ' + ctx.nodes[e.to].name + '，' + e.verb)}"`,
          );
        })
        .join('');
      const walk =
        ctx.state.level === 3 && !ctx.scenario && layer.edges.length
          ? `<section class="questions"><div class="section-head"><h2>${ctx.escape(layer.walkthrough?.title || '组件怎样协作')}</h2></div><div class="ar-flow-list">${(
              layer.walkthrough?.edges || layer.edges
            )
              .map((id) => {
                const e = ctx.edges[id];
                return ctx.button(
                  'edge',
                  id,
                  `<b>${ctx.escape(ctx.nodes[e.from].name)} → ${ctx.escape(ctx.nodes[e.to].name)}</b><span>${ctx.escape(e.description)}</span>`,
                  'flow-step',
                  `aria-pressed="${ctx.state.edge === id}"`,
                );
              })
              .join('')}</div></section>`
          : '';
      const exercises = !ctx.scenario
        ? ''
        : ctx.state.step >= 0
          ? `<div class="questions"><div class="section-head"><h2>${ctx.escape(ctx.scenario.steps[ctx.sceneLast]?.title || '不同条件下的结果')}</h2></div><div class="outcome-pair">${Object.entries(
              ctx.scenario.branches,
            )
              .map(([id, b]) =>
                ctx.button(
                  'branch',
                  id,
                  `<strong>${ctx.escape(b.label)}</strong><span>${ctx.escape(b.result)}</span><small>查看依据 →</small>`,
                  'outcome',
                  `aria-pressed="${ctx.state.step === ctx.sceneLast && ctx.state.branch === id}"`,
                ),
              )
              .join('')}</div></div>`
          : `<div class="questions"><div class="section-head"><h2>沿问题阅读</h2></div>${ctx.button('scenario', '', `${ctx.escape(ctx.scenario.question)}<span>场景 →</span>`, 'question')}${ctx.button('package', ctx.scenePkg, '谁导入这个包，它又导入谁？<span>依赖 →</span>', 'question')}${ctx.button('city-root', '', '整仓的有效代码行集中在哪里？<span>规模 →</span>', 'question')}</div>`;
      ctx.$('#work').innerHTML =
        (ctx.state.step >= 0 ? ctx.sceneStrip() : '') +
        `<div class="panel"><div class="toolbar">${tier}<div class="seg" aria-label="图的样式">${style}</div></div>${ctx.state.level === 2 && ctx.hasDeploy ? ctx.environmentPicker() : ''}<div class="board-scroll"><div class="board ${ctx.state.style === 'iso' ? 'iso' : ''}" aria-label="${ctx.escape(layer.label)}架构图"><canvas aria-hidden="true"></canvas><div class="board-meta">架构下钻 <span>/</span> ${ctx.escape(layer.label)}</div>${(layer.zones || []).map((z, i) => `<div class="zone z${i + 1}">${ctx.escape(z)}</div>`).join('')}${cards}${names}</div></div><div class="panel-foot"><span><i class="key" style="background:#76aa94"></i>${ctx.state.level === 2 ? '运行拓扑 · 箭头指向请求目标' : '业务关系 · 箭头旁标出动作'}</span><span>${Object.keys(layer.nodes).length} 个对象 · ${layer.edges.length} 条关系</span></div></div>` +
        (ctx.state.level === 3 && ctx.state.step < 0 && !ctx.state.edge && ctx.focused()?.pkg
          ? `<div class="c4-bridge"><span><strong>${ctx.escape(ctx.focused().name)}</strong>　${ctx.code(ctx.state.pkg)}</span>${ctx.button('level', 4, '继续查看包与文件 →', 'outline')}</div>`
          : '') +
        (ctx.state.level === 2
          ? ctx.hasDeploy
            ? ctx.deliveryFlow()
            : ctx.deploymentNotes()
          : walk + exercises);
      ctx.$('#inspector').innerHTML =
        ctx.state.level === 2 && ctx.state.stage
          ? ctx.stageInspector()
          : ctx.state.step >= 0
            ? ctx.sceneInspector()
            : ctx.state.edge
              ? edgeInspector()
              : nodeInspector();
      ctx.mount = mountConnectors(
        ctx.$('.board'),
        () =>
          layer.edges.map((id) => {
            const edge = ctx.edges[id];
            return {
              from: ctx.$(`.node[data-value="${edge.from}"]`),
              to: ctx.$(`.node[data-value="${edge.to}"]`),
              selected: id === activeEdge,
              action: () => ctx.dispatch('edge', id),
            };
          }),
        false,
      );
    }
    function mountConnectors(board, getEdges, curved) {
      const canvas = board.querySelector('canvas'),
        ink = canvas.getContext('2d');
      let paths = [];
      function paint() {
        const w = board.clientWidth,
          h = board.clientHeight;
        if (!w || !h) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ink.setTransform(dpr, 0, 0, dpr, 0, 0);
        paths = [];
        const base = board.getBoundingClientRect();
        function rect(el) {
          const b = el.getBoundingClientRect();
          return {
            x: b.x - base.x + b.width / 2,
            y: b.y - base.y + b.height / 2,
            w: b.width,
            h: b.height,
          };
        }
        if (board.classList.contains('iso')) {
          for (const el of board.querySelectorAll('.node')) {
            const r = rect(el),
              cx = r.x,
              cy = r.y + r.h * 0.34,
              sx = r.w * 0.61,
              sy = r.h * 0.38;
            const vertices = [
              [cx - sx, cy],
              [cx, cy - sy],
              [cx + sx, cy],
              [cx, cy + sy],
            ];
            const paintPlate = (corners, color) => {
              ink.beginPath();
              corners.forEach(([x, y], i) =>
                i ? ink.lineTo(x, y) : ink.moveTo(x, y),
              );
              ink.closePath();
              ink.fillStyle = color;
              ink.fill();
            };
            paintPlate(
              [
                vertices[0],
                vertices[3],
                vertices[2],
                [cx + sx, cy + 6],
                [cx, cy + sy + 6],
                [cx - sx, cy + 6],
              ],
              '#adc3b6',
            );
            paintPlate(
              vertices,
              el.classList.contains('active') ? '#c3e4d3' : '#dce7de',
            );
          }
        }
        for (const edge of getEdges().sort(
          (a, b) => Number(a.selected) - Number(b.selected),
        )) {
          if (!edge.from || !edge.to) continue;
          const a = rect(edge.from),
            b = rect(edge.to),
            dx = b.x - a.x,
            dy = b.y - a.y,
            dir = Math.sign(dx) || 1;
          const inset = (r) =>
            Math.min(
              r.w / 2 / Math.max(0.01, Math.abs(dx)),
              r.h / 2 / Math.max(0.01, Math.abs(dy)),
            );
          const x1 = curved ? a.x + (dir * a.w) / 2 : a.x + dx * inset(a),
            y1 = curved ? a.y : a.y + dy * inset(a);
          const x2 = curved
              ? b.x - dir * (b.w / 2 + 2)
              : b.x - dx * inset(b) - dir * 2,
            y2 = curved ? b.y : b.y - dy * inset(b);
          const path = new Path2D();
          path.moveTo(x1, y1);
          if (curved) {
            const mid = (x1 + x2) / 2;
            path.bezierCurveTo(mid, y1, mid, y2, x2, y2);
          } else path.lineTo(x2, y2);
          const color = edge.selected
            ? '#087866'
            : curved
              ? '#9eb6ab'
              : '#688d80';
          ink.lineWidth = edge.selected ? 2.6 : 1.5;
          ink.strokeStyle = color;
          ink.stroke(path);
          const angle = curved
            ? dir > 0
              ? 0
              : Math.PI
            : Math.atan2(y2 - y1, x2 - x1);
          ink.beginPath();
          ink.moveTo(x2, y2);
          for (const offset of [-0.48, 0.48])
            ink.lineTo(
              x2 - 7.5 * Math.cos(angle + offset),
              y2 - 7.5 * Math.sin(angle + offset),
            );
          ink.closePath();
          ink.fillStyle = color;
          ink.fill();
          paths.push({ path, action: edge.action });
        }
      }
      board.onclick = (event) => {
        if (event.target.closest('button')) return;
        const b = board.getBoundingClientRect(),
          x = event.clientX - b.left,
          y = event.clientY - b.top;
        ink.save();
        ink.setTransform(1, 0, 0, 1, 0, 0);
        ink.lineWidth = 11;
        const found = paths
          .slice()
          .reverse()
          .find(({ path }) => ink.isPointInStroke(path, x, y));
        ink.restore();
        found?.action();
      };
      const ob = new ResizeObserver(paint);
      ob.observe(board);
      paint();
      return { destroy: () => ob.disconnect() };
    }

  return { draw: drawMap, tiers };
}
