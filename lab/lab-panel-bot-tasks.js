'use strict';

// Live task board view for the Command Center: filter running/idle conversations,
// inspect progress transcripts, and perform 1-click handoff across clones.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  function mountBotTasksView(container, { api = ui.createLabApi(), lang = 'zh-CN', getClones = () => [] } = {}) {
    if (!api || typeof api.cloneTasks !== 'function') {
      return { destroy() {}, refresh() {} };
    }
    const txt = makeText(lang);
    let destroyed = false;
    let filter = 'all';
    let targets = [];
    let jobs = [];
    let busy = false;
    const drafts = new Map();
    let expandedKey = '';
    let progressCache = {};
    let handoffTarget = '';
    let handoffNote = '';
    let statusMessage = '';

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-bot-tasks-view' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });
    const filterBar = el('div', { className: 'agy-lab-toolbar' });
    const listEl = el('div', { className: 'agy-lab-stack' });

    root.append(filterBar, statusEl, listEl);
    container.replaceChildren(root);

    function renderFilters() {
      const items = [
        ['all', txt('全部', 'All')],
        ['running', txt('运行中', 'Running')],
        ['idle', txt('空闲', 'Idle')],
      ];
      filterBar.replaceChildren(
        ...items.map(([id, label]) => btn(label, () => {
          filter = id;
          statusMessage = '';
          render();
        }, filter === id ? 'primary' : 'ghost')),
        el('span', { className: 'agy-lab-grow' }),
        btn(txt('刷新', 'Refresh'), () => void refresh(), 'ghost'),
      );
    }

    function isRunning(conv) {
      return conv.runState === 'RUN_STATE_RUNNING' || conv.runState === 'RUN_STATE_CANCELLING';
    }

    async function openDetails(cloneId, conversationId, key) {
      if (expandedKey === key) {
        expandedKey = '';
        render();
        return;
      }
      expandedKey = key;
      progressCache = {};
      handoffNote = '';
      const clones = getClones();
      const firstOther = clones.find(c => c.id !== cloneId && c.running);
      handoffTarget = firstOther?.id || '';
      render();
      try {
        const res = await api.cloneTaskProgress({ cloneId, conversationId });
        if (destroyed) return;
        progressCache[key] = res;
        render();
      } catch (error) {
        if (destroyed) return;
        progressCache[key] = { ok: false, error: cleanError(error) };
        render();
      }
    }

    async function runHandoff(cloneId, conversationId) {
      if (!handoffTarget) return;
      statusMessage = txt('正在接力…', 'Handing off…');
      render();
      try {
        const res = await api.cloneHandoffTask({
          fromCloneId: cloneId,
          conversationId,
          toCloneId: handoffTarget,
          note: handoffNote.trim(),
        });
        if (res?.ok === false) {
          statusMessage = res.error || txt('接力失败', 'Handoff failed');
        } else {
          expandedKey = '';
          statusMessage = res.queued ? res.reason : txt(`已接力到 ${res.toCloneId}`, `Handed off to ${res.toCloneId}`);
          await refresh();
          return;
        }
      } catch (error) {
        statusMessage = cleanError(error);
      }
      render();
    }

    function renderDetail(cloneId, conversationId, key, title) {
      const prog = progressCache[key];
      const blocks = [];
      if (!prog) {
        blocks.push(el('div', { className: 'agy-lab-sub' }, txt('加载进展…', 'Loading progress…')));
      } else if (prog.ok === false) {
        blocks.push(el('div', { className: 'agy-lab-status' }, prog.error || txt('无法读取', 'Unavailable')));
      } else {
        if (prog.summary) blocks.push(el('div', { className: 'agy-lab-sub' }, prog.summary));
        const tail = (prog.transcriptTail || []).slice(-6);
        if (tail.length) {
          blocks.push(el('div', { className: 'agy-lab-task-transcript' },
            ...tail.map(entry => el('div', { className: 'agy-lab-task-line' },
              el('strong', null, `${entry.role || 'msg'}: `), entry.text || ''))));
        }
      }
      const clones = getClones().filter(c => c.id !== cloneId && c.running);
      const targetSelect = el('select', {
        className: 'agy-lab-select',
        onChange: () => { handoffTarget = targetSelect.value; handoffBtn.disabled = !handoffTarget; },
      },
      el('option', { value: '' }, txt('接力到…', 'Handoff to…')),
      ...clones.map(c => el('option', { value: c.id, selected: handoffTarget === c.id }, c.name)));
      const noteInput = el('input', {
        type: 'text',
        className: 'agy-lab-input',
        placeholder: txt('备注（可选）', 'Note (optional)'),
        value: handoffNote,
        onInput: () => { handoffNote = noteInput.value; },
      });
      const handoffBtn = btn(txt('接力', 'Handoff'), () => void runHandoff(cloneId, conversationId), 'primary', {
        disabled: !handoffTarget,
      });
      blocks.push(el('div', { className: 'agy-lab-task-handoff' }, targetSelect, noteInput, handoffBtn));
      return el('div', { className: 'agy-lab-task-detail', dataset: { title } }, ...blocks);
    }

    const labels = {
      queued: txt('排队中', 'Queued'), starting: txt('派发中', 'Starting'), running: txt('运行中', 'Running'),
      waiting: txt('等待处理', 'Waiting'), stalled: txt('暂无进展', 'Stalled'), stopping: txt('正在停止', 'Stopping'),
      paused: txt('已暂停', 'Paused'), cancelled: txt('已取消', 'Cancelled'), completed: txt('验收通过', 'Accepted'),
      failed: txt('失败', 'Failed'), review: txt('待验收', 'Review'), uncertain: txt('待核对', 'Check status'),
    };

    async function updateJob(j, action) {
      if (busy) return;
      busy = true;
      statusEl.textContent = txt('正在处理…', 'Working…');
      try {
        const res = await api.cloneJobAction({ jobId: j.id, action, text: drafts.get(j.id) || '' });
        if (!res.ok) throw new Error(res.error);
        drafts.delete(j.id);
        statusMessage = res.reason || labels[res.status];
      } catch (error) { statusMessage = cleanError(error); }
      finally { busy = false; await refresh(); }
    }

    function renderJob(j) {
      const active = ['running', 'waiting', 'stalled'].includes(j.status);
      const items = [];
      function control(action, label, variant = 'ghost') {
        items.push(btn(label, () => void updateJob(j, action), variant));
      }
      if (active || j.status === 'queued') control('pause', txt('暂停', 'Pause'));
      if (j.status === 'paused') control('resume', txt('继续', 'Resume'), 'primary');
      if (['failed', 'cancelled'].includes(j.status)) control('retry', txt('重试', 'Retry'));
      if (j.status === 'review') control('accept', txt('确认通过', 'Accept'), 'primary');
      if (j.status === 'uncertain' && !j.conversationId) control('resolve', txt('已核实未运行', 'Confirmed stopped'));
      else if (!['completed', 'cancelled'].includes(j.status)) control('cancel', txt('取消', 'Cancel'), 'ghost danger');
      if (active || ['paused', 'failed', 'review'].includes(j.status)) {
        const input = el('input', { className: 'agy-lab-input', placeholder: txt('补充指令', 'Instructions'),
          value: drafts.get(j.id) || '', onInput: () => drafts.set(j.id, input.value) });
        items.push(input);
        control('append', txt('追加并继续', 'Send & continue'));
      }
      const deps = j.dependsOn.map(id => jobs.find(d => d.id === id)?.title || id);
      const detail = [j.reason, j.branch, j.workspacePath, j.selectedModel,
        deps.length && txt('依赖 ', 'Depends on ') + deps.join(', '),
        j.check && [j.check, j.exitCode].join(' · '), j.result].filter(Boolean).join('\n');
      return el('div', { className: 'agy-lab-task-row', dataset: { jobId: j.id } },
        el('div', { className: 'agy-lab-task-main' },
          el('strong', { className: 'agy-lab-task-title', title: j.id }, j.title),
          el('span', { className: 'agy-lab-pill' }, labels[j.status], j.cloneName && ' · ' + j.cloneName)),
        detail && el('div', { className: 'agy-lab-sub', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, detail),
        el('div', { className: 'agy-lab-toolbar', style: { flexWrap: 'wrap' } }, items));
    }

    function render() {
      renderFilters();
      statusEl.textContent = statusMessage;
      const rows = [];
      const visible = jobs.filter(j => filter === 'all' || (filter === 'running') ===
        ['running', 'waiting', 'stalled', 'starting', 'stopping'].includes(j.status));
      if (visible.length) {
        rows.push(el('strong', null, txt('调度任务', 'Bot jobs') + ' · ' + visible.length));
        rows.push(...visible.reverse().map(renderJob));
        rows.push(el('strong', null, txt('原生会话与接力', 'Conversations & handoff')));
      }
      for (const target of targets) {
        if (target.error) rows.push(el('div', { className: 'agy-lab-sub' }, target.name + ' · ' + target.error));
        for (const conv of (target.conversations || [])) {
          const running = isRunning(conv);
          if (filter === 'running' && !running) continue;
          if (filter === 'idle' && running) continue;
          const key = `${target.cloneId}:${conv.id}`;
          const isOpen = expandedKey === key;
          const actions = [];
          if (target.cloneId !== 'master' && typeof api.cloneFocus === 'function') {
            actions.push(btn(txt('聚焦', 'Focus'), () => {
              void api.cloneFocus(target.cloneId).catch(error => { statusMessage = cleanError(error); render(); });
            }, 'ghost'));
          }
          actions.push(btn(isOpen ? txt('收起', 'Hide') : txt('详情', 'Details'), () => void openDetails(target.cloneId, conv.id, key), 'ghost'));
          rows.push(el('div', { className: 'agy-lab-task-row', dataset: { cloneId: target.cloneId, running: String(running) } },
            el('div', { className: 'agy-lab-task-main' },
              el('span', { className: 'agy-lab-task-dot', dataset: { tone: running ? 'running' : 'idle' } }),
              el('span', { className: 'agy-lab-task-title' }, conv.title || conv.id),
              el('span', { className: 'agy-lab-pill', dataset: { tone: running ? 'active' : 'muted' } }, target.name || target.cloneId)),
            el('div', { className: 'agy-lab-toolbar' }, actions),
            isOpen ? renderDetail(target.cloneId, conv.id, key, conv.title || conv.id) : null));
        }
      }
      if (!rows.length) {
        rows.push(el('div', { className: 'agy-lab-empty' }, txt('暂无会话任务', 'No conversations')));
      }
      listEl.replaceChildren(...rows);
    }

    async function refresh() {
      if (destroyed) return;
      try {
        const res = await api.cloneTasks({});
        if (destroyed) return;
        jobs = res?.jobs || [];
        targets = res?.targets || [];
        render();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      }
    }

    let timer = null;
    function startPolling() {
      stopPolling();
      timer = setInterval(() => { if (!document.hidden && !busy && !root.contains(document.activeElement)) void refresh(); }, 10_000);
    }
    function stopPolling() {
      if (timer) clearInterval(timer);
      timer = null;
    }

    startPolling();
    void refresh();
    return {
      refresh,
      destroy() {
        destroyed = true;
        stopPolling();
        root.remove();
      },
    };
  }

  Object.assign(ui, { mountBotTasksView });
})();
