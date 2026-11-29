'use strict';
// The code city: buildings are files, grouped by package or by directory, with its own list state.
function createCityView(ctx) {
    let cityLimit = 35;
    // Package footprints and the dependency index share exact package keys. Other paths form directory districts.
    const cityGroups = new Map();
    function groupFor(f) {
      const dirs = f.path.split('/').slice(0, -1);
      const directory =
        dirs.slice(0, dirs[1] === 'src' ? 4 : 3).join('/') || '仓库根目录';
      return f.pkg || 'dir:' + directory;
    }
    for (const f of ctx.metrics) {
      const id = groupFor(f);
      const dirs = f.path.split('/');
      if (!cityGroups.has(id)) {
        const label = f.pkg || id.slice(4);
        const sector =
          dirs[0] === 'frontend' && dirs[1] === 'src'
            ? dirs.slice(0, 3).join('/')
            : dirs.slice(0, Math.min(2, dirs.length - 1)).join('/');
        cityGroups.set(id, {
          id,
          label,
          pkg: f.pkg,
          sector,
          path: f.path,
          rloc: 0,
          members: [],
        });
      }
      const group = cityGroups.get(id);
      group.members.push(f);
      group.rloc += f.rloc;
    }
    let cityFilter = '';
    function cityFocus() {
      const area = cityGroups.get(ctx.state.area);
      if (area)
        return { label: area.label, match: (f) => groupFor(f) === area.id };
      if (ctx.state.pkg)
        return { label: ctx.state.pkg, match: (f) => f.pkg === ctx.state.pkg };
      const n = ctx.focused();
      if (n?.prefix)
        return { label: n.name, match: (f) => f.path.startsWith(n.prefix) };
      return null;
    }
    function cityLevel() {
      return ctx.state.cityMode === 'auto'
        ? ctx.state.pkg || ctx.selectedFile()
          ? 'files'
          : 'packages'
        : ctx.state.cityMode;
    }
    function cityDeps(pkg) {
      return pkg ? ctx.button('package', pkg, '继续查看包与文件 →', 'primary') : '';
    }
    function groupInspector(group) {
      return ctx.panel(
        group.pkg ? '选中的包' : '选中的目录',
        ctx.tag(group.sector) +
          `<h2 class="long-id">${ctx.escape(group.label)}</h2><div class="metric-big">${ctx.number(group.rloc)} <small>${ctx.metric}</small></div><p>${ctx.number(group.members.length)} 个文件</p>` +
          ctx.actions(
            cityDeps(group.pkg),
            ctx.button(
              'city-drill',
              group.id,
              group.pkg ? '展开包内文件 →' : '展开目录内文件 →',
              'outline',
            ),
          ) +
          (group.pkg
            ? ctx.section(
                '静态依赖',
                `<p>${ctx.adjacency(group.pkg, 'to').length} 个包导入它，它导入 ${ctx.adjacency(group.pkg, 'from').length} 个包。</p>`,
              )
            : ctx.section(
                '指标覆盖',
                '<p>此目录提供文件规模和位置。包依赖索引涵盖 Python 与 TypeScript / JavaScript 源码中的静态导入。</p>',
              )) +
          (ctx.nodes[ctx.ownerOf(group.pkg)]
            ? ctx.section(
                '对应组件',
                `<p>${ctx.escape(ctx.nodes[ctx.ownerOf(group.pkg)].description)}</p>`,
              )
            : ''),
      );
    }
    function fileInspector(file) {
      const claims = Object.entries(ctx.evidence)
        .filter(([, e]) => e.path === file.path)
        .map(([id]) => id);
      const symbolList = file.symbols
        .map(([name, line], i) =>
          ctx.button('symbol', i, `${ctx.code(name)} <small>L${line}</small>`, 'symbol'),
        )
        .join('');
      return ctx.panel(
        '选中的文件',
        ctx.tag(file.pkg || '仓库文件') +
          `<h2 class="long-id">${ctx.escape(file.path.split('/').at(-1))}</h2><p class="filepath">${ctx.escape(file.path)}</p><div class="metric-big">${file.rloc === null ? '—' : ctx.number(file.rloc)} <small>${ctx.metric}</small></div>` +
          ctx.actions(
            cityDeps(file.pkg),
            ctx.button('clear-file', '', '返回规模概览', 'outline'),
          ) +
          (symbolList
            ? ctx.section(
                `类、方法与函数 · ${file.symbols.length}`,
                `<div class="symbol-list">${symbolList}</div>`,
              )
            : '') +
          ctx.proofSection(claims),
      );
    }
    function overviewInspector(rows, grouped, scopeName, pkg) {
      return ctx.panel(
        '规模与位置',
        ctx.tag(scopeName) +
          `<h2>${grouped ? '选择一个包' : '选择一个文件'}</h2><div class="metric-big">${ctx.number(ctx.total(rows))} <small>${ctx.metric}</small></div><p>${ctx.number(rows.length)} ${grouped ? '个包或目录' : '个有指标的文件'}</p>` +
          (pkg ? ctx.actions(cityDeps(pkg)) : '') +
          ctx.section(
            '选取方式',
            `<p>${grouped ? '点一栋楼或左侧列表选中包，再继续查看包与文件。' : '点建筑、名称标注或文件列表，查看精确行数和所属包。'}</p>`,
          ),
      );
    }
    let cityEntries = [],
      cityGrouped = false;
    function renderCityList() {
      const query = cityFilter.trim().toLowerCase();
      const list = cityEntries.filter((item) => {
        const text = cityGrouped
          ? `${item.label} ${item.sector} ${ctx.nodes[ctx.ownerOf(item.pkg)]?.name || ''}`
          : item.path;
        return text.toLowerCase().includes(query);
      });
      const current = cityGrouped ? ctx.state.area || ctx.state.pkg : ctx.state.file;
      ctx.$('#city-list-count').textContent =
        `${ctx.number(list.length)} ${cityGrouped ? '个分区' : '个文件'}`;
      const visible = list.slice(0, cityLimit);
      const locked = list.find((item) => item.id === current);
      if (locked && !visible.includes(locked)) visible.unshift(locked);
      const rows = visible
        .map((item) => {
          const title = cityGrouped ? item.label : item.path,
            short = cityGrouped ? title : item.path.split('/').at(-1);
          const detail = cityGrouped
            ? `${item.pkg ? '包' : '目录'} · ${ctx.number(item.members.length)} 个文件`
            : `${item.path.slice(0, item.path.lastIndexOf('/'))}`;
          return ctx.button(
            cityGrouped ? 'city-area' : 'file',
            item.id,
            `<span class="city-list-name">${ctx.escape(short)}</span><small>${ctx.escape(detail)}</small><em>${ctx.number(item.rloc)}</em>`,
            `city-list-item ${item.id === current ? 'active' : ''}`,
            `aria-pressed="${item.id === current}" title="${ctx.escape(title)} · ${ctx.number(item.rloc)} ${ctx.metric}"`,
          );
        })
        .join('');
      ctx.$('#city-entries').innerHTML =
        (rows || '<p class="empty">没有匹配项，可尝试缩短关键词。</p>') +
        (list.length > cityLimit
          ? ctx.button('more-files', '', '显示更多', 'more')
          : '');
    }
    function drawCity() {
      const grouped = cityLevel() === 'packages',
        envPrefix = ctx.focused()?.prefix || '';
      const scope = grouped
        ? envPrefix
          ? {
              label: ctx.focused().name || envPrefix.replace(/\/$/, ''),
              match: (f) => f.path.startsWith(envPrefix),
            }
          : null
        : cityFocus();
      const local = Boolean(scope && ctx.state.scope === 'focus');
      const rows = (grouped ? [...cityGroups.values()] : ctx.metrics)
        .filter((item) => !local || scope.match(item))
        .sort((a, b) => b.rloc - a.rloc || a.path.localeCompare(b.path));
      const scopeName = local ? scope.label : '整个 ' + ctx.repoName;
      const pickedGroup = cityGroups.get(ctx.state.area || ctx.state.pkg);
      const picked = grouped ? pickedGroup?.id : ctx.state.file;
      cityEntries = rows;
      cityGrouped = grouped;
      const selectedFiles =
        !grouped && scope && !local
          ? ctx.metrics.filter(scope.match).sort((a, b) => b.rloc - a.rloc)
          : rows;
      if (!grouped) cityEntries = selectedFiles;
      ctx.header(
        '代码城市',
        `${scopeName} · ${ctx.number(rows.length)} ${grouped ? '个包或目录' : '个文件'} · ${ctx.number(ctx.total(rows))} ${ctx.metric}`,
      );
      const modes = `<div class="seg" aria-label="城市粒度">${ctx.button('city-mode', 'packages', '按包选择', '', `aria-pressed="${grouped}"`)}${ctx.button('city-mode', 'files', '按文件选择', '', `aria-pressed="${!grouped}"`)}</div>`;
      const scopes = scope
        ? `<div class="seg" aria-label="城市范围">${ctx.button('scope', 'focus', grouped ? '当前容器' : '聚焦当前选择', '', `aria-pressed="${local}"`)}${ctx.button('scope', 'all', '整仓定位', '', `aria-pressed="${!local}"`)}</div>`
        : '';
      const controls = [
        ['out', '−', '缩小'],
        ['in', '+', '放大'],
        ['rotate', '↻', '旋转'],
        ['reset', '⌂', '复位'],
      ]
        .map(([id, sym, name]) =>
          ctx.button('camera', id, sym, '', `title="${name}" aria-label="${name}"`),
        )
        .join('');
      const legend =
        scope && !grouped
          ? '<span><i class="key" style="background:#318e74"></i>当前范围</span>'
          : '<span>按源码目录分区</span>';
      ctx.$('#work').innerHTML =
        `<div class="panel city-panel"><div class="toolbar">${modes}${scopes}</div><div class="city-explorer"><div class="city-browser"><label for="city-filter">${grouped ? '包与目录' : '文件'} <small id="city-list-count"></small></label><input id="city-filter" type="search" autocomplete="off" value="${ctx.escape(cityFilter)}" placeholder="${grouped ? '搜索包名或目录' : '搜索文件名或路径'}"><div id="city-entries" class="file-list"></div></div><div class="city-wrap"><canvas aria-label="代码规模图，亦可用旁边的搜索列表选择"></canvas><div class="city-caption">${grouped ? '每栋代表一个包或目录' : '每栋代表一个文件'} · ${grouped ? '楼高为包或目录的总行数' : '楼高为文件行数'}（${ctx.metric}）</div><div class="city-tooltip" hidden></div><div class="city-tools">${controls}</div></div></div><div class="panel-foot">${legend}<span>单击锁定 · 拖动平移 · ↻ 旋转</span></div></div>`;
      if (grouped && pickedGroup) {
        const strip = document.createElement('div');
        strip.className = 'city-mobile-choice';
        strip.innerHTML = `<strong>${ctx.escape(pickedGroup.label)}</strong>${cityDeps(pickedGroup.pkg)}${ctx.button('city-drill', pickedGroup.id, '展开文件 →', 'outline')}`;
        ctx.$('.city-explorer').before(strip);
      }
      renderCityList();
      ctx.$('#inspector').innerHTML =
        grouped && pickedGroup
          ? groupInspector(pickedGroup)
          : !grouped && ctx.selectedFile()
            ? fileInspector(ctx.selectedFile())
            : overviewInspector(
                rows,
                grouped,
                scopeName,
                (!grouped && (pickedGroup?.pkg || ctx.state.pkg)) || '',
              );
      ctx.mount = FileCity.mount(
        ctx.$('.city-wrap canvas'),
        rows.slice().sort((a, b) => a.path.localeCompare(b.path)),
        {
          grouped,
          metric: ctx.metric,
          local:
            !grouped && local && (ctx.state.area || ctx.state.pkg || rows.length < 80),
          mark: grouped ? null : scope?.match,
          file: picked,
          camera: ctx.camera,
          pick: (id) => ctx.dispatch(grouped ? 'city-area' : 'file', id),
        },
      );
    }

  function filter(text) {
    cityFilter = text;
    cityLimit = 35;
    renderCityList();
  }
return {
    draw: drawCity,
    filter,
    more() {
      cityLimit += 50;
      renderCityList();
    },
    clear() {
      cityFilter = '';
    },
    reset() {
      cityLimit = 35;
    },
    groupFor,
    cityFocus,
    cityLevel,
    groups: cityGroups,
  };
}
