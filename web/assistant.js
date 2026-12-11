'use strict';
const ArchitectureAgent = (() => {
  const apiRoot = '/architecture-reader/api/';
  const $ = (s) => document.querySelector(s);
  const esc = (s) =>
    String(s ?? '').replace(
      /[&<>"']/g,
      (c) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[c],
    );
  const busy = (job) => ['running', 'queued'].includes(job?.state);
  function reviewProgressText(job) {
    const p = job.reviewProgress;
    return p
      ? `整仓已复核 ${p.reviewed.toLocaleString('zh-CN')} / ${p.total.toLocaleString('zh-CN')} 组 · 剩余 ${p.remaining.toLocaleString('zh-CN')} 组`
      : '';
  }
  const projectUrl = (id) =>
    `/architecture-reader/projects/?p=${encodeURIComponent(id)}`;
  async function api(path, body) {
    if (location.protocol === 'file:')
      throw new Error('请从本机项目工作台打开页面，再使用 Agent。');
    const response = await fetch(
      apiRoot + path,
      body === undefined
        ? { cache: 'no-store' }
        : {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Architecture-Reader': '1',
            },
            body: JSON.stringify(body),
          },
    );
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('无法连接阅读器服务，请运行 reader serve 后重试。');
    }
    if (!response.ok)
      throw new Error(data.error || `请求失败 (${response.status})`);
    return data;
  }
  function setup(
    getContext,
    onPublish = () => {
      const url = new URL(location.href);
      if (!url.searchParams.has('v') && !url.searchParams.has('proof'))
        return location.reload();
      url.searchParams.delete('v');
      url.searchParams.delete('proof');
      location.replace(url.href);
    },
    onJob = () => {},
  ) {
    const cfg = $('#ar-config'),
      settings = $('#ar-settings'),
      update = $('#ar-update'),
      uform = $('#ar-update-form');
    const chat = $('#ar-chat'),
      thread = $('#ar-thread'),
      composer = $('#ar-chat-form'),
      question = $('#ar-question');
    let history = [],
      activeChat,
      opener,
      config,
      editing,
      jobTimer,
      jobWatch = 0,
      reviewContext,
      chatContext = '',
      unfinished = [],
      intentUnfinished = [];
    const readContext = () => getContext() || {};
    const getPath = () => {
      const { project } = readContext();
      if (!project) throw new Error('请先从本机项目工作台打开一个项目或仓库。');
      return `projects/${encodeURIComponent(project)}`;
    };
    const message = (node, value, error = false) => {
      node.textContent = value;
      node.classList.toggle('ar-error', error);
    };
    document
      .querySelectorAll('.ar-close')
      .forEach((b) =>
        b.addEventListener('click', () => b.closest('dialog').close()),
      );
    function configMode() {
      const custom = cfg.elements.mode.value === 'custom';
      cfg.elements.baseUrl.readOnly = !custom;
      cfg.elements.baseUrl.required = custom;
      cfg.elements.model.required = custom;
      $('#ar-auth-fields').hidden = !custom;
      $('#ar-config-help').textContent =
        (custom
          ? '密钥仅保存在本机服务端。'
          : '继承本机中转站和密钥。可单独指定阅读器的模型。') +
        ' 分析时会向所选中转站发送相关源码片段。' +
        (cfg.elements.baseUrl.value.startsWith('http:')
          ? ' 当前中转站使用明文 HTTP。'
          : '');
    }
    function fill(c) {
      config = c;
      for (const k of ['mode', 'baseUrl', 'auth', 'model'])
        cfg.elements[k].value = c[k];
      cfg.elements.secret.value = '';
      cfg.elements.secret.placeholder =
        c.hasSecret && c.mode === 'custom'
          ? '已配置，留空沿用'
          : '输入中转站密钥';
      configMode();
    }
    cfg.elements.mode.onchange = () => {
      if (cfg.elements.mode.value === 'custom' && config?.mode === 'local') {
        cfg.elements.baseUrl.value = '';
        cfg.elements.secret.placeholder = '输入此中转站的密钥';
      }
      if (cfg.elements.mode.value === 'local') {
        cfg.elements.baseUrl.value =
          config?.mode === 'local' ? config.baseUrl : '';
        cfg.elements.model.value = '';
      }
      configMode();
    };
    cfg.elements.baseUrl.oninput = configMode;
    settings.addEventListener('close', () => {
      cfg.elements.secret.value = '';
    });
    async function openSettings() {
      settings.showModal();
      message($('#ar-config-message'), '读取本机配置…');
      try {
        fill(await api('settings'));
        message(
          $('#ar-config-message'),
          config.hasSecret ? '已配置凭证' : '尚未配置凭证',
        );
      } catch (e) {
        message($('#ar-config-message'), e.message, true);
      }
    }
    cfg.onsubmit = async (e) => {
      e.preventDefault();
      const button = cfg.querySelector('[type=submit]');
      button.disabled = true;
      try {
        fill(await api('settings', Object.fromEntries(new FormData(cfg))));
        message(
          $('#ar-config-message'),
          '已保存。下次分析和问答将使用此模型。',
        );
      } catch (err) {
        message($('#ar-config-message'), err.message, true);
      } finally {
        button.disabled = false;
      }
    };
    $('#ar-test').onclick = async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      message(
        $('#ar-config-message'),
        '正在通过 Claude Agent SDK 测试已保存的模型…',
      );
      try {
        const result = await api('test', {});
        message($('#ar-config-message'), `连接成功 · ${result.model}`);
      } catch (err) {
        message($('#ar-config-message'), err.message, true);
      } finally {
        button.disabled = false;
      }
    };
    const traceDialog = $('#ar-trace'),
      traceList = $('#ar-trace-list');
    let traceRun = 0,
      traceTimer,
      pendingPublish = false;
    traceDialog.addEventListener('close', () => {
      traceRun++;
      clearTimeout(traceTimer);
      if (pendingPublish) {
        pendingPublish = false;
        onPublish();
      }
    });
    async function openTrace(id) {
      const path = getPath() + '/jobs/' + encodeURIComponent(id) + '/trace';
      const run = ++traceRun;
      let cursor = 0;
      traceList.replaceChildren();
      $('#ar-trace-status').textContent = '读取任务记录…';
      $('#ar-trace-follow').checked = true;
      traceDialog.showModal();
      async function read() {
        try {
          const data = await api(path + '?cursor=' + cursor);
          if (run !== traceRun) return;
          const labels = {
            stage: '任务',
            model: '模型公开输出',
            query: '源码查询',
            validation: '校验',
            retry: '校验重试',
            error: '错误',
            review: '源码复核',
          };
          const batch = document.createDocumentFragment();
          for (const row of data.entries) {
            const entry = document.createElement('article');
            entry.className = 'ar-trace-row';
            entry.dataset.kind = row.kind;
            const head = document.createElement('small');
            head.textContent = `${new Date(row.time).toLocaleTimeString('zh-CN')} · ${labels[row.kind] || row.kind}`;
            if (row.kind === 'model' && row.context)
              head.textContent += ' · ' + row.context;
            const body = document.createElement(
              row.kind === 'model' ? 'pre' : 'p',
            );
            body.textContent = row.message;
            entry.append(head, body);
            batch.append(entry);
          }
          traceList.append(batch);
          if (data.entries.length && $('#ar-trace-follow').checked)
            traceList.scrollTop = traceList.scrollHeight;
          cursor = data.cursor;
          $('#ar-trace-status').textContent = data.running
            ? '分析中 · 自动更新'
            : cursor
              ? '任务已结束 · 可回看'
              : '此任务没有保存公开输出';
          if (data.more || data.running)
            traceTimer = setTimeout(read, data.more ? 0 : 850);
        } catch (err) {
          if (run === traceRun)
            message($('#ar-trace-status'), err.message, true);
        }
      }
      await read();
    }
    function showJob(job) {
      if (job.id) onJob(job);
      const traceButton = $('#ar-update-trace');
      traceButton.hidden = !job.trace;
      traceButton.dataset.job = job.id || '';
      message(
        $('#ar-update-message'),
        job.message || '',
        job.state === 'failed',
      );
      $('#ar-update-log').innerHTML = (job.events || [])
        .slice(-8)
        .map((e) => `<li>${esc(e.message)}</li>`)
        .join('');
      $('#ar-review-progress').textContent = reviewProgressText(job);
      uform.elements.scope.disabled = busy(job);
      uform.querySelector('[type=submit]').disabled = busy(job);
    }
    async function watchJob(path, id, run = ++jobWatch) {
      clearTimeout(jobTimer);
      try {
        const job = await api(path + '/job');
        if (run !== jobWatch) return;
        if (id !== job.id) return;
        showJob(job);
        if (busy(job))
          jobTimer = setTimeout(() => watchJob(path, id, run), 1300);
        else if (job.state === 'done') {
          if (traceDialog.open) pendingPublish = true;
          else onPublish();
        }
      } catch (err) {
        if (run !== jobWatch) return;
        message($('#ar-update-message'), err.message, true);
        jobTimer = setTimeout(() => watchJob(path, id, run), 3000);
      }
    }
    function hint() {
      const scope = uform.elements.scope.value;
      const all = scope === 'smells-all';
      const focusWrap = $('#ar-focus-wrap');
      if (focusWrap) focusWrap.hidden = scope !== 'intent';
      $('#ar-update-title').textContent = all
        ? '整仓异味复核'
        : scope === 'intent'
          ? '生成 / 更新设计意图'
          : scope === 'mechanism'
            ? '重跑单条机制'
            : '更新架构';
      uform.querySelector('[type=submit]').textContent = all
        ? '启动全量复核'
        : scope === 'intent'
          ? '启动设计意图生成'
          : scope === 'mechanism'
            ? '重跑此机制'
            : '启动 Agent 分析';
      if (all) {
        $('#ar-update-hint').textContent =
          '复核当前提交的整仓候选。每批校验后保存进度，中断后可继续。';
        return;
      }
      if (scope === 'intent') {
        const draft = intentUnfinished.find((r) => r.repo === readContext().repo);
        $('#ar-update-hint').textContent = draft
          ? `已保存未完成进度（已完成 ${draft.completedMechanisms}/${draft.totalMechanisms} 条机制，停在 ${draft.stage}），将从中断处继续。要从头生成请在项目工作台操作。`
          : '先确定性提取清单、入口与 SQL 迁移，再按单条机制有界追踪并自动对账。每完成一条即保存进度。';
        return;
      }
      if (scope === 'mechanism') {
        $('#ar-update-hint').textContent =
          '固定在当前提交，仅重新追踪这一条机制并刷新确定性对账，其余机制与组件保持不变。';
        return;
      }
      if (scope.startsWith('smells')) {
        $('#ar-update-hint').textContent =
          scope === 'smells-more'
            ? '同一套扫描规则下保留已复核结果，按信号强度继续。'
            : '按当前提交汇集多语言扫描证据，重新复核每类最强的 3 组候选。';
        return;
      }
      // A job goes on with what an interrupted analysis finished.
      const left = unfinished.filter(
        (r) => scope === 'project' || (scope === 'system' && r.repo === readContext().repo),
      );
      if (left.length) {
        $('#ar-update-hint').textContent =
          (scope === 'project'
            ? `有 ${left.length} 个仓库留有未完成的分析`
            : '该仓库留有未完成的分析') +
          '，会从中断处继续。要从头开始，请在项目工作台选择「重新开始」。';
        return;
      }
      $('#ar-update-hint').textContent =
        scope === 'room'
          ? '重新解读当前快照中该目录的直接成员、职责与分层。'
          : scope === 'rebuild'
            ? '固定在当前已发布提交，重新归纳系统、运行形态和业务组件之间的协作关系。'
            : '获取配置分支的提交，构建 AST 并复核架构。校验通过后发布。';
    }
    async function openUpdate(scope, startAll = false) {
      if (update.open) return;
      const run = ++jobWatch;
      clearTimeout(jobTimer);
      update.showModal();
      const c = readContext();
      editing = c;
      uform.elements.scope.innerHTML =
        (c.repo
          ? `<option value="system">当前仓库 · 系统架构</option><option value="intent">当前仓库 · 生成 / 更新设计意图</option>${c.selection?.view === 'intent' && c.selection?.mechanism ? `<option value="mechanism">当前机制 · 重新追踪（${esc(c.selection.mechanism)}）</option>` : ''}<option value="rebuild">当前提交 · 重建架构拓扑</option><option value="smells">当前提交 · 代码异味首批复核</option><option value="smells-more">当前提交 · 继续复核下一批异味</option><option value="smells-all" ${c.reviewRemaining === 0 ? 'disabled' : ''}>当前提交 · 复核全部剩余异味候选</option>${c.selection?.room != null ? `<option value="room">当前目录 · ${esc(c.selection.room || '/')}</option>` : ''}`
          : '') + '<option value="project">整个项目 · 全部仓库</option>';
      if (scope) uform.elements.scope.value = scope;
      else if (c.selection?.view === 'intent')
        uform.elements.scope.value = 'intent';
      else if (c.selection?.view === 'smells')
        uform.elements.scope.value = 'smells-more';
      else if (c.selection?.view === 'deps')
        uform.elements.scope.value = 'room';
      if (uform.elements.focus) uform.elements.focus.value = '';
      hint();
      showJob({ state: 'queued', message: '正在读取项目任务…' });
      try {
        const path = getPath();
        // The project, with its job and the analyses that can be continued.
        const data = await api(path);
        const job = data.job;
        if (run !== jobWatch) return;
        unfinished = data.unfinished || [];
        intentUnfinished = data.intentUnfinished || [];
        if (unfinished.length || intentUnfinished.length) hint();
        showJob(job);
        if (busy(job)) {
          if (startAll && (job.kind !== 'smells-all' || job.repo !== c.repo))
            $('#ar-update-hint').textContent =
              '项目有其他任务正在运行。任务结束后可启动整仓复核。';
          watchJob(path, job.id);
        } else if (startAll) {
          await startUpdate();
        }
      } catch (err) {
        message($('#ar-update-message'), err.message, true);
        uform.querySelector('[type=submit]').disabled = true;
      }
    }
    uform.elements.scope.onchange = hint;
    async function startUpdate() {
      showJob({ state: 'queued', message: '正在创建分析任务…' });
      try {
        const path = getPath();
        const kind = uform.elements.scope.value;
        const job = await api(path + '/jobs', {
          kind,
          repo: editing.repo,
          room: kind === 'room' ? editing.selection?.room : undefined,
          focus:
            kind === 'intent' && uform.elements.focus
              ? uform.elements.focus.value.trim() || undefined
              : undefined,
          mechanism:
            kind === 'mechanism' ? editing.selection?.mechanism : undefined,
          version: editing.version,
        });
        showJob(job);
        watchJob(path, job.id);
      } catch (err) {
        showJob({ state: 'failed', message: err.message });
      }
    }
    uform.onsubmit = (e) => {
      e.preventDefault();
      startUpdate();
    };
    function addTurn(role, body) {
      const block = document.createElement('article');
      block.className = `ar-turn ${role === '你' ? 'ar-user' : 'ar-answer'}`;
      const label = document.createElement('small');
      label.textContent = role;
      const content = document.createElement('p');
      content.textContent = body;
      block.append(label, content);
      thread.append(block);
      block.scrollIntoView({ block: 'nearest' });
      return block;
    }
    function resetChat() {
      activeChat?.abort();
      activeChat = null;
      composer.querySelector('button').disabled = false;
      question.value = '';
      history = [];
      thread.replaceChildren();
      const starter = document.createElement('div');
      starter.className = 'ar-starter';
      starter.innerHTML =
        '<strong>想了解哪部分架构？</strong><p>可以从当前选择的职责、调用方向或部署边界问起。</p><button type="button" class="ar-secondary">当前选择有哪些上下游依赖？</button>';
      starter.querySelector('button').onclick = () => {
        question.value = '当前选择有哪些上下游依赖？请给出源码依据。';
        question.focus();
      };
      thread.append(starter);
    }
    function sync() {
      const c = readContext(),
        key = `${c.project || ''}/${c.repo || ''}/${c.version || ''}`;
      if (chatContext !== key) {
        chatContext = key;
        resetChat();
      }
      if (
        c.repo &&
        c.selection?.view === 'smells' &&
        key !== reviewContext &&
        location.protocol !== 'file:'
      ) {
        reviewContext = key;
        const run = jobWatch;
        const path = getPath();
        api(path + '/job')
          .then((job) => {
            if (run !== jobWatch) return;
            onJob(job);
            if (
              busy(job) &&
              job.kind === 'smells-all' &&
              job.repo === c.repo &&
              job.version === c.version
            )
              watchJob(path, job.id);
          })
          .catch(() => {
            reviewContext = undefined;
          });
      }
      $('#ar-context').textContent =
        c.selection?.label || c.label || '项目总览';
      const link = $('#ar-project-link');
      if (link && c.project) link.href = projectUrl(c.project);
    }
    function closeChat() {
      chat.hidden = true;
      opener?.setAttribute('aria-expanded', 'false');
      opener?.focus();
    }
    $('#ar-chat-close').onclick = closeChat;
    $('#ar-chat-clear').onclick = () => {
      resetChat();
      question.focus();
    };
    chat.onkeydown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeChat();
      }
    };
    question.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        composer.requestSubmit();
      }
    };
    function activityPanel(block) {
      const details = document.createElement('details');
      details.className = 'ar-activity';
      const summary = document.createElement('summary');
      const list = document.createElement('ol');
      summary.textContent = '查看查证过程与工具调用';
      details.append(summary, list);
      block.querySelector('p').after(details);
      return {
        add(row) {
          const item = document.createElement('li');
          item.dataset.kind = row.kind;
          const title = document.createElement('strong');
          title.textContent = row.title;
          const info = document.createElement('span');
          info.textContent = row.detail;
          item.append(title, info);
          list.append(item);
          summary.textContent = `查证过程与工具调用 · ${list.childElementCount}`;
        },
      };
    }
    function cite(block, sources) {
      for (const [i, s] of sources.entries()) {
        const b = document.createElement('button');
        b.className = 'ar-cite';
        b.textContent = `[${i + 1}] ${s.path} · L${s.first}`;
        b.onclick = () => {
          $('#ar-proof-body').innerHTML =
            `<p>${esc(s.repo)} · Git <code>${esc(s.commit.slice(0, 8))}</code> · blob <code>${esc(s.blob.slice(0, 8))}</code></p><strong>${esc(s.path)}</strong><pre>${s.lines.map((l, j) => `${s.first + j}  ${esc(l)}`).join('\n')}</pre>`;
          $('#ar-proof').showModal();
        };
        block.append(b);
      }
    }
    composer.onsubmit = async (e) => {
      e.preventDefault();
      const q = question.value.trim();
      if (activeChat || !q) return;
      const c = readContext();
      thread.querySelector('.ar-starter')?.remove();
      addTurn('你', q);
      const block = addTurn('架构 Agent', '正在连接问答服务…');
      const status = block.querySelector('p');
      const activity = activityPanel(block);
      const controller = new AbortController();
      activeChat = controller;
      composer.querySelector('button').disabled = true;
      question.value = '';
      try {
        if (location.protocol === 'file:')
          throw new Error('请从本机项目工作台打开页面，再使用架构问答。');
        const path = getPath() + '/chat';
        const response = await fetch(apiRoot + path, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/x-ndjson',
            'X-Architecture-Reader': '1',
          },
          body: JSON.stringify({
            question: q,
            repo: c.repo,
            version: c.version,
            selection: c.selection,
            history: history.slice(-6),
          }),
        });
        const result = await readArchitectureChat(response, (row) => {
          if (activeChat !== controller) return;
          activity.add(row);
          status.textContent =
            row.kind === 'check' ? row.detail : row.title + '…';
        });
        if (activeChat !== controller) return;
        status.textContent = result.answer;
        cite(block, result.sources);
        history.push({
          question: q,
          answer: result.answer,
          selection: c.selection?.label,
        });
      } catch (err) {
        if (activeChat !== controller) return;
        message(status, err.message, true);
        if (!question.value) question.value = q;
      } finally {
        if (activeChat === controller) {
          activeChat = null;
          composer.querySelector('button').disabled = false;
        }
      }
    };
    document.addEventListener('click', (e) => {
      const button = e.target.closest('[data-agent]');
      if (!button) return;
      if (button.dataset.agent === 'trace') openTrace(button.dataset.job);
      if (button.dataset.agent === 'settings') openSettings();
      if (button.dataset.agent === 'update') openUpdate(button.dataset.scope);
      if (button.dataset.agent === 'review-all') openUpdate('smells-all', true);
      if (button.dataset.agent === 'chat') {
        if (!chat.hidden) {
          closeChat();
          return;
        }
        opener = button;
        sync();
        chat.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        question.focus();
      }
    });
    return { sync, openTrace };
  }
  return { api, busy, esc, projectUrl, reviewProgressText, setup };
})();
