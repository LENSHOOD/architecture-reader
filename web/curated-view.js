'use strict';
// Walkthrough and deployment views that exist only in a hand-maintained baseline (scenario, deployment).
function createCuratedView(ctx) {
    function sceneStrip() {
      return `<div class="scene-strip"><div class="section-head"><h2>${ctx.escape(ctx.scenario.question)}</h2>${ctx.button('end-scene', '', '退出场景', 'small-link')}</div><div class="step-nav" aria-label="场景步骤">${ctx.scenario.steps.map((x, i) => ctx.button('step', i, `${i + 1} ${ctx.escape(x.label)}`, ctx.state.step === i ? 'active' : '', `aria-pressed="${ctx.state.step === i}"`)).join('<span aria-hidden="true">›</span>')}</div></div>`;
    }
    function sceneInspector() {
      const step = ctx.scenario.steps[ctx.state.step];
      const branch =
        ctx.scenario.branches[ctx.state.branch] || Object.values(ctx.scenario.branches)[0] || {};
      const options = Object.entries(ctx.scenario.branches)
        .map(([id, b]) =>
          ctx.button(
            'branch',
            id,
            ctx.escape(b.label),
            id === ctx.state.branch ? 'active' : '',
            `aria-pressed="${id === ctx.state.branch}"`,
          ),
        )
        .join('');
      return ctx.panel(
        'Agent 场景解读',
        ctx.tag(`步骤 ${ctx.state.step + 1} / ${ctx.scenario.steps.length}`) +
          `<h2>${ctx.escape(step.title)}</h2>` +
          (ctx.state.step === ctx.sceneLast
            ? `<div class="pair">${options}</div><p class="scenario-note">${ctx.escape(branch.result)}</p>`
            : `<p>${ctx.escape(step.description)}</p>`) +
          ctx.proofSection(ctx.state.step === ctx.sceneLast ? branch.refs || [] : step.refs) +
          (ctx.state.step < ctx.sceneLast
            ? ctx.actions(ctx.button('step', ctx.state.step + 1, '下一步 →', 'primary'))
            : '') +
          ctx.section(ctx.scenario.contextTitle || '相关实现', ctx.code(ctx.state.pkg) + ctx.crossLinks()) +
          ctx.reviewNote(),
      );
    }
    function environmentPicker() {
      const env = ctx.environments[ctx.state.env];
      return `<div class="deployment-picker"><div class="env-row"><b>部署环境</b><div class="seg">${Object.values(
        ctx.environments,
      )
        .map((e) =>
          ctx.button(
            'environment',
            e.code,
            ctx.escape(e.name),
            '',
            `aria-pressed="${e.code === ctx.state.env}"`,
          ),
        )
        .join(
          '',
        )}</div></div><p><strong>${ctx.escape(env.shape)}</strong> · ${ctx.escape(env.summary)}</p></div>`;
    }
    function deliveryFlow() {
      const env = ctx.environments[ctx.state.env];
      return `<section class="questions"><div class="section-head"><h2>${ctx.escape(env.flow)}</h2><span class="scope-label">${ctx.state.env === 'local' ? '开发环境' : ctx.escape(env.owner || '部署环境')}</span></div><div class="flow-steps">${env.steps.map((s, i) => ctx.button('stage', s.id, `<b>${i + 1}　${ctx.escape(s.name)}</b><span>${ctx.escape(s.brief)}</span>`, 'flow-step', `aria-pressed="${ctx.state.stage === s.id}"`)).join('')}</div></section>`;
    }
    function stageInspector() {
      const env = ctx.environments[ctx.state.env],
        step = env.steps.find((s) => s.id === ctx.state.stage);
      return ctx.panel(
        'Agent 部署解读',
        ctx.tag(env.name + ' · ' + env.flow) +
          `<h2>${ctx.escape(step.name)}</h2><p>${ctx.escape(step.description)}</p>` +
          ctx.proofSection(step.refs) +
          ctx.reviewNote(),
      );
    }
    function deploymentNotes() {
      const steps = ctx.model.delivery || [];
      if (!steps.length) return '';
      return `<section class="questions"><div class="section-head"><h2>部署与交付</h2></div><div class="flow-steps">${steps.map((s) => ctx.button('proof', s.refs[0], `<b>${ctx.escape(s.name)} ↗</b><span>${ctx.escape(s.description)}</span>`, 'flow-step')).join('')}</div></section>`;
    }

  return { sceneStrip, sceneInspector, environmentPicker, deliveryFlow, stageInspector, deploymentNotes };
}
