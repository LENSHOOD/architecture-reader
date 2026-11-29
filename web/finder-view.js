'use strict';
// The search over names, packages, files and symbols, with the suggestions shown for an empty query.
function createFinderView(ctx) {
    const records = [
      ...Object.entries(ctx.nodes).map(([id, n]) => ({
        act: 'find-node',
        value: id,
        type: n.kind,
        name: n.name,
        detail: n.pkg || n.tag,
        extra: n.aliases || '',
        rank: 0,
      })),
      ...(ctx.scenario
        ? [
            {
              act: 'scenario',
              value: '',
              type: '场景',
              name: ctx.scenario.question,
              detail: [ctx.scenario.title, ...ctx.scenario.steps.map((step) => step.label)]
                .filter(Boolean)
                .join(' · '),
              extra: '',
              rank: 1,
            },
          ]
        : []),
      ...ctx.packages.map((pkg) => ({
        act: 'package',
        value: pkg,
        type: '包',
        name: pkg,
        detail: ctx.snapshot.locations[pkg] || '仓库根目录',
        extra: '',
        rank: 2,
      })),
      ...ctx.files.map((f) => ({
        act: 'find-file',
        value: f.id,
        type: '文件',
        name: f.path.split('/').at(-1),
        detail: f.path,
        extra: '',
        rank: 3,
      })),
      ...ctx.files.flatMap((f) =>
        f.symbols.map(([name, line], i) => ({
          act: 'find-symbol',
          value: f.id + ':' + i,
          type: '符号',
          name,
          detail: f.path + ' · L' + line,
          extra: '',
          rank: 4,
        })),
      ),
    ];
    for (const r of records)
      r.search = `${r.name} ${r.detail} ${r.extra}`.toLowerCase();
    function matches(query) {
      const q = query.trim().toLowerCase();
      if (!q && !ctx.scenario) return records.slice(0, 6);
      if (!q) {
        // Offer the way in: the system, the scenario and where the scenario starts in the code.
        const entry = ctx.nodes[ctx.sceneEntry];
        const lead = (entry?.refs || []).map((ref) => ctx.evidence[ref]?.path).find(Boolean);
        return [
          records.find((r) => r.value === 'system'),
          records.find((r) => r.act === 'find-node' && r.value === ctx.sceneEntry),
          records.find((r) => r.act === 'scenario'),
          records.find((r) => r.act === 'package' && r.value === entry?.pkg),
          records.find((r) => r.act === 'find-file' && r.detail === lead),
        ].filter(Boolean);
      }
      const parts = q.split(/\s+/);
      return records
        .filter((r) => parts.every((p) => r.search.includes(p)))
        .sort((a, b) => {
          const score = (r) =>
            r.name.toLowerCase() === q
              ? -10
              : r.extra.toLowerCase().includes(q) && r.rank === 0
                ? -6
                : r.rank;
          return score(a) - score(b);
        })
        .slice(0, 40);
    }
    function findResults() {
      const rows = matches(ctx.$('#query').value);
      ctx.$('#results').innerHTML = rows.length
        ? rows
            .map((r) =>
              ctx.button(
                r.act,
                r.value,
                `<span class="rtype">${ctx.escape(r.type)}</span><span><b>${ctx.escape(r.name)}</b><small>${ctx.escape(r.detail)}</small></span>`,
                '',
              ),
            )
            .join('')
        : '<p class="empty">没有匹配结果。可以试试包名的一部分或文件名。</p>';
    }
    function openFinder() {
      if (ctx.source.open || ctx.finder.open) return;
      ctx.$('#query').value = '';
      findResults();
      ctx.finder.showModal();
      ctx.$('#query').focus();
    }

  return { update: findResults, open: openFinder };
}
