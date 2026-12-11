(() => {
  const { api, busy, esc, projectUrl, setup } = ArchitectureAgent;
  const $ = (s) => document.querySelector(s);
  let projects = [],
    selected = new URLSearchParams(location.search).get('p'),
    editingId,
    intentTarget,
    poll,
    detail;
  const agent = setup(
    () =>
      detail && {
        project: detail.id,
        version: detail.published.id,
        label: detail.name + ' · 项目总览',
        selection: { view: 'project', label: detail.name + ' · 项目总览' },
      },
    refresh,
  );
  const repoUrl = (pid, rid, version, ref) =>
    `/architecture-reader/p/${encodeURIComponent(pid)}/${encodeURIComponent(rid)}/` +
    (ref
      ? `?v=${encodeURIComponent(version)}&proof=${encodeURIComponent(ref)}`
      : '');
  const statusName = (s) =>
    ({
      queued: '已排队',
      running: '进行中',
      failed: '失败',
      done: '已完成',
      idle: '待分析',
    })[s] || s;
  const stageName = {
    system: '系统架构解读',
    review: '系统架构复核',
    rooms: '目录职责解读',
    smells: '异味首批复核',
    release: '校验与发布',
  };
  const intentStageName = {
    facts: '确定性提取',
    classify: '全量功能归类',
    mechanisms: '单条机制追踪',
    concepts: '概念组件归纳',
    entities: '包与实体整理',
    rules_decisions: '横切规则与决策',
    reconcile: '确定性对账',
    roles: '角色判定',
    verify: '校验与发布',
  };
  function intentKeptText(row) {
    const done = row.totalMechanisms
      ? `已完成 ${row.completedMechanisms}/${row.totalMechanisms} 条机制`
      : '尚未进入机制追踪';
    const at = intentStageName[row.stage] || row.stage;
    return `${done} · 停在：${at}${row.currentMechanism ? `（${row.currentMechanism}）` : ''}${row.focus ? ` · 关注：${row.focus}` : ''}`;
  }
  const intentKeptNotice = (rows) =>
    `<div class="p-resume" role="status"><strong>设计意图分析未完成，已保存 ${rows.length} 个仓库的阶段与机制进度。</strong><ul>${rows
      .map(
        (r) =>
          `<li><b>${esc(r.name)}</b> · Git ${esc(r.commit.slice(0, 8))} · ${esc(intentKeptText(r))}</li>`,
      )
      .join('')}</ul><small>点击对应仓库的「继续设计意图」会跳过已完成的机制，只重跑中断处。</small></div>`;
  function keptText(row) {
    // A repository whose system architecture was still being interpreted, or
    // reviewed, has nothing finished yet; after that the count says what closed.
    const done = [
      !['system', 'review'].includes(row.stage) && '系统架构',
      row.rooms > 0 && `${row.rooms} 个目录的职责`,
      row.smells && '异味首批复核',
    ].filter(Boolean);
    const at =
      row.stage === 'rooms' && row.room != null
        ? `目录 ${row.room || '/'} 的职责解读`
        : stageName[row.stage];
    return `已完成：${done.length ? done.join('、') : '无'} · 停在：${at}${
      row.calls ? `（已调用模型 ${row.calls} 次）` : ''
    }`;
  }
  const keptRow = (r) =>
    `<li><b>${esc(r.name)}</b> · Git ${esc(r.commit.slice(0, 8))} · ${esc(keptText(r))}</li>`;
  const keptNotice = (rows) =>
    `<div class="p-resume" role="status"><strong>上次的分析没有完成，已保留 ${rows.length} 个仓库的进度。</strong><ul>${rows.map(keptRow).join('')}</ul><small>「继续分析」从中断处接着做，不重复已完成的步骤；「重新开始」会丢弃这些进度，从头解读。</small></div>`;
  function choose(id, push = true) {
    selected = id;
    if (push) history.pushState(null, '', projectUrl(id));
    draw();
  }
  function card(id, repo) {
    return `<a class="p-card" href="${repoUrl(id, repo.id)}"><span class="p-repo-icon" aria-hidden="true">◇</span><div><strong>${esc(repo.name)}</strong><small>Git ${esc(repo.commit.slice(0, 8))} · ${repo.files.toLocaleString()} 份源码</small></div><b>↗</b></a>`;
  }
  function projectMap(id, pub, records) {
    const heading = `<div class="p-section-title"><h2>项目架构</h2><small>${pub.time ? '发布于 ' + esc(new Date(pub.time).toLocaleString('zh-CN')) : '尚未发布'}</small></div>`;
    if (!records.length)
      return (
        heading +
        '<div class="p-blank"><strong>等待首次分析</strong><p>仓库就绪后点击「开始分析」，在这里查看项目架构。</p></div>'
      );
    const connected = new Set();
    const relations = pub.edges.map((edge) => {
      const from = pub.repos[edge.from],
        to = pub.repos[edge.to];
      connected.add(from.id);
      connected.add(to.id);
      const title = edge.label.split(/[：。]/u)[0].slice(0, 54);
      return `<div class="p-link"><div class="p-link-row">${card(id, from)}<div class="p-wire"><span>${esc(title)}</span><i aria-label="调用方向"></i></div>${card(id, to)}</div><details class="p-edge"><summary>关系依据</summary><p>${esc(edge.label)}</p><div><a href="${repoUrl(id, from.id, from.version, edge.fromRef)}">调用方源码 ↗</a> · <a href="${repoUrl(id, to.id, to.version, edge.toRef)}">接收方源码 ↗</a></div></details></div>`;
    });
    const other = records.filter((r) => !connected.has(r.id));
    return (
      heading +
      `<p class="p-summary">${esc(pub.summary)}</p>` +
      relations.join('') +
      (other.length
        ? `<div class="p-topology">${other.map((r) => card(id, r)).join('')}</div>`
        : '') +
      (!relations.length && records.length > 1
        ? '<p class="ar-help">当前源码证据尚未确认跨仓依赖。</p>'
        : '')
    );
  }
  function draw() {
    clearTimeout(poll);
    detail =
      projects.find((x) => x.id === selected) ||
      (!selected ? projects[0] : null);
    $('#p-list').innerHTML = projects
      .map(
        (x) =>
          `<a href="${esc(projectUrl(x.id))}" data-project="${esc(x.id)}" ${x.id === detail?.id ? 'aria-current="page"' : ''}>${esc(x.name)}<small>${x.repos.length} 个仓库${!busy(x.job) && (x.unfinished?.length || x.intentUnfinished?.length) ? ' · 待继续' : ''}</small></a>`,
      )
      .join('');
    $('#p-detail').hidden = !detail;
    $('#p-empty').hidden = Boolean(detail);
    if (!detail) {
      $('#p-empty').textContent = projects.length
        ? '选择左侧的项目。'
        : '新建项目，添加要分析的 Git 仓库。';
      $('#p-chat').disabled = true;
      return;
    }
    const { id, name, repos, job, published } = detail,
      records = Object.values(published.repos),
      running = busy(job);
    document.title = `${name} · 项目工作台`;
    $('#p-name').textContent = name;
    $('#p-chat').disabled = !published.id;
    // A job continues what an interrupted analysis finished; the buttons say so.
    const kept = running ? [] : detail.unfinished || [];
    const intentKept = running ? [] : detail.intentUnfinished || [];
    const intentKeptByRepo = new Map(intentKept.map((r) => [r.repo, r]));
    $('#p-edit').disabled = running;
    $('#p-start').disabled = running;
    $('#p-restart').hidden = !kept.length;
    $('#p-start').textContent = running
      ? job.kind === 'clone'
        ? '正在克隆…'
        : job.kind === 'intent'
          ? '正在生成意图…'
          : job.kind === 'mechanism'
            ? '正在重跑机制…'
            : '正在分析…'
      : kept.length
        ? '继续分析'
        : '开始分析';
    const jobLog = (job.events || [])
      .slice(-10)
      .map((e) => `<li>${esc(e.message)}</li>`)
      .join('');
    const jobBlock =
      job.state !== 'idle'
        ? `<div class="p-job ${job.state === 'failed' ? 'ar-error' : ''}"><span class="p-indicator"></span><strong>${esc(statusName(job.state))}</strong><span>${esc(job.message)}</span>${job.reviewProgress ? `<strong>${esc(ArchitectureAgent.reviewProgressText(job))}</strong>` : ''}${job.trace ? `<button type="button" class="ar-secondary" data-agent="trace" data-job="${esc(job.id)}">查看 Agent 执行记录</button>` : ''}${jobLog ? `<details ${running ? 'open' : ''}><summary>任务记录</summary><ol class="ar-log">${jobLog}</ol></details>` : ''}</div>`
        : '';
    $('#p-progress').innerHTML =
      (kept.length ? keptNotice(kept) : '') +
      (intentKept.length ? intentKeptNotice(intentKept) : '') +
      jobBlock;
    if (detail.recentJobs?.length) {
      const entries = detail.recentJobs
        .map(
          (j) =>
            `<button type="button" class="ar-secondary" data-agent="trace" data-job="${esc(j.id)}">${esc(new Date(j.started).toLocaleString('zh-CN'))} · ${esc(j.room || j.mechanism || { clone: '克隆', system: '仓库', rebuild: '重建架构', room: '目录', project: '项目', smells: '异味首批复核', 'smells-more': '异味下一批', 'smells-all': '整仓异味复核', intent: '设计意图', mechanism: '重跑机制' }[j.kind] || j.kind)} · ${esc(statusName(j.state))}</button>`,
        )
        .join(' ');
      $('#p-progress').insertAdjacentHTML(
        'beforeend',
        `<details><summary>往期执行记录</summary>${entries}</details>`,
      );
    }
    $('#p-map').innerHTML = projectMap(id, published, records);
    $('#p-repos').innerHTML = repos
      .map((r) => {
        const rec = published.repos[r.id];
        const draft = intentKeptByRepo.get(r.id);
        const intentLabel = draft
          ? '继续设计意图'
          : rec?.hasIntent
            ? '更新设计意图'
            : '生成设计意图';
        return `<article class="p-repo"><div><strong>${esc(r.name)}</strong><code>${esc(r.branch || '默认分支')}</code><p title="${esc(r.source)}">${esc(r.source)}</p><details><summary>本机目录</summary><p>${esc(r.directory)}</p></details></div><div class="p-repo-tools"><span class="p-chip">${r.cloned ? '已克隆' : '等待克隆'}</span><button type="button" class="ar-secondary" data-intent-repo="${esc(r.id)}" ${running ? 'disabled' : ''}>${intentLabel}</button>${rec ? `<a href="${repoUrl(id, r.id)}">打开架构 ↗</a>` : ''}</div></article>`;
      })
      .join('');
    agent.sync();
    if (projects.some((p) => busy(p.job))) poll = setTimeout(refresh, 1300);
  }
  async function refresh() {
    try {
      projects = await api('projects');
      draw();
    } catch (e) {
      $('#p-empty').hidden = false;
      $('#p-empty').textContent = e.message;
    }
  }
  $('#p-list').onclick = (e) => {
    const a = e.target.closest('a[data-project]');
    if (a && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      choose(a.dataset.project);
    }
  };
  window.addEventListener('popstate', () =>
    choose(new URLSearchParams(location.search).get('p'), false),
  );
  function row(r = {}) {
    const f = document.createElement('fieldset');
    f.innerHTML = `<legend>仓库</legend><label>Git 地址或本机路径<input name="source" required placeholder="https://git.example.com/team/service.git" value="${esc(r.source)}"></label><div class="p-two"><label>显示名称（可选）<input name="label" value="${esc(r.name)}"></label><label>分支（可选）<input name="branch" placeholder="默认分支" value="${esc(r.branch)}"></label></div><button type="button" class="p-remove">移除此仓库</button>`;
    f.querySelector('button').onclick = () => {
      if ($('#p-fields').children.length > 1) f.remove();
      else $('#p-form-message').textContent = '项目至少需要一个仓库。';
    };
    $('#p-fields').append(f);
  }
  function edit(p) {
    editingId = p?.id;
    $('#p-form').elements.name.value = p?.name || '';
    $('#p-fields').replaceChildren();
    (p?.repos || [{}]).forEach(row);
    $('#p-form-title').textContent = p ? '配置项目仓库' : '新建项目';
    $('#p-form-message').textContent = '';
    $('#p-form-dialog').showModal();
  }
  $('#p-create').onclick = () => edit(null);
  $('#p-edit').onclick = () => edit(detail);
  $('#p-add').onclick = () => row();
  $('#p-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.currentTarget,
      button = f.querySelector('[type=submit]');
    button.disabled = true;
    try {
      const repos = [...$('#p-fields').children].map((el) => ({
        source: el.querySelector('[name=source]').value.trim(),
        name: el.querySelector('[name=label]').value.trim(),
        branch: el.querySelector('[name=branch]').value.trim(),
      }));
      const p = await api('projects', {
        id: editingId,
        name: f.elements.name.value.trim(),
        repos,
      });
      selected = p.id;
      history.pushState(null, '', projectUrl(p.id));
      $('#p-form-dialog').close();
      await refresh();
    } catch (err) {
      $('#p-form-message').textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
  $('#p-start').onclick = async () => {
    const pid = detail.id;
    $('#p-start').disabled = true;
    try {
      // Without ``resume: false`` the service continues what an interrupted
      // analysis finished.
      await api(`projects/${pid}/jobs`, { kind: 'project' });
      await refresh();
    } catch (err) {
      $('#p-progress').textContent = err.message;
      $('#p-start').disabled = false;
    }
  };
  $('#p-restart').onclick = () => {
    $('#p-restart-list').innerHTML = (detail.unfinished || [])
      .map(keptRow)
      .join('');
    $('#p-restart-message').textContent = '';
    $('#p-restart-confirm').disabled = false;
    $('#p-restart-dialog').showModal();
  };
  $('#p-restart-cancel').onclick = () => $('#p-restart-dialog').close();
  $('#p-restart-form').onsubmit = async (e) => {
    e.preventDefault();
    const button = $('#p-restart-confirm');
    button.disabled = true;
    try {
      await api(`projects/${detail.id}/jobs`, {
        kind: 'project',
        resume: false,
      });
      $('#p-restart-dialog').close();
      await refresh();
    } catch (err) {
      $('#p-restart-message').textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
  function openIntentDialog(rid) {
    if (!detail) return;
    const repo = detail.repos.find((r) => r.id === rid);
    if (!repo) return;
    const rec = detail.published.repos[rid];
    const draft = (detail.intentUnfinished || []).find((x) => x.repo === rid);
    intentTarget = { pid: detail.id, rid, version: rec?.version || null };
    $('#p-intent-title').textContent = draft
      ? '继续生成设计意图'
      : rec?.hasIntent
        ? '更新设计意图'
        : '生成设计意图';
    $('#p-intent-repo').textContent = `仓库：${repo.name}${rec ? ` · Git ${rec.commit.slice(0, 8)}` : ''}`;
    const resumeBox = $('#p-intent-resume');
    resumeBox.hidden = !draft;
    if (draft)
      resumeBox.innerHTML = `<strong>保留了上次未完成的进度</strong><p>${esc(intentKeptText(draft))}</p>`;
    $('#p-intent-form').elements.focus.value = draft?.focus || '';
    $('#p-intent-restart').hidden = !draft;
    $('#p-intent-submit').textContent = draft ? '继续生成' : '开始生成';
    $('#p-intent-message').textContent = '';
    $('#p-intent-dialog').showModal();
  }
  async function launchIntent(resume) {
    if (!intentTarget) return;
    const submit = $('#p-intent-submit'),
      restart = $('#p-intent-restart');
    submit.disabled = true;
    restart.disabled = true;
    try {
      await api(`projects/${intentTarget.pid}/jobs`, {
        kind: 'intent',
        repo: intentTarget.rid,
        version: intentTarget.version || undefined,
        focus: $('#p-intent-form').elements.focus.value.trim() || undefined,
        resume,
      });
      $('#p-intent-dialog').close();
      await refresh();
    } catch (err) {
      $('#p-intent-message').textContent = err.message;
    } finally {
      submit.disabled = false;
      restart.disabled = false;
    }
  }
  $('#p-repos').onclick = (e) => {
    const btn = e.target.closest('button[data-intent-repo]');
    if (btn) openIntentDialog(btn.dataset.intentRepo);
  };
  $('#p-intent-cancel').onclick = () => $('#p-intent-dialog').close();
  $('#p-intent-restart').onclick = () => launchIntent(false);
  $('#p-intent-form').onsubmit = (e) => {
    e.preventDefault();
    launchIntent(true);
  };
  refresh().then(() => {
    const job = new URLSearchParams(location.search).get('job');
    if (detail && /^[a-f0-9]{32}$/.test(job || '')) agent.openTrace(job);
  });
})();
