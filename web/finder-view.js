'use strict';
// The search over names, packages, files and symbols, with the suggestions shown for an empty query.
function createFinderView(ctx) {
    // The design intent, when the interpretation carries one: its concepts, mechanisms, rules, decisions and
    // tables are found before the files and symbols that make them up.
    const intent = ctx.snapshot.intent;
    const intentName = (id) => (intent.concepts || []).find((c) => c.id === id)?.name || id;
    const intentRecords = intent
      ? [
          {
            act: 'view',
            value: 'intent',
            type: '设计意图',
            name: intent.intro?.title || '设计意图',
            detail: '从「它是什么」到「校准」的阅读顺序',
            extra: '',
            rank: -5,
          },
          ...(intent.concepts || []).map((c) => ({
            act: 'find-intent',
            value: `concept:${c.id}`,
            type: '概念',
            name: c.name,
            detail: c.job,
            extra: (c.alias || []).join(' '),
            rank: -4,
          })),
          ...(intent.mechanisms || []).map((m) => ({
            act: 'find-intent',
            value: `mechanism:${m.id}`,
            type: '机制',
            name: m.title,
            detail: m.question,
            extra: m.shortTitle || '',
            rank: -3,
          })),
          ...((intent.crosscut && intent.crosscut.topics) || []).map((t) => ({
            act: 'find-intent',
            value: `topic:${t.id}`,
            type: '规则',
            name: t.title,
            detail: t.question || '',
            extra: '',
            rank: -3,
          })),
          ...((intent.decisions && intent.decisions.list) || []).map((d) => ({
            act: 'find-intent',
            value: `decision:${d.id}`,
            type: '决策',
            name: d.t,
            detail: d.alt,
            extra: '',
            rank: -3,
          })),
          ...((intent.graph && intent.graph.tables) || []).map((t) => ({
            act: 'find-intent',
            value: `table:${t.name}`,
            type: '表',
            name: t.name,
            detail: `${intentName(t.owner)} 持有的表`,
            extra: '',
            rank: 1,
          })),
        ]
      : [];
    const records = [
      ...intentRecords,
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
          records.find((r) => r.act === 'view' && r.value === 'intent'),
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
