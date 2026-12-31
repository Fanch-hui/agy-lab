'use strict';

// Right-drawer clone manager (Standalone / fallback):
// Minimal clone cards with inline popover Google account picker (showing % quota),
// optional ChatGPT picker, and compact launch/open/stop/delete actions. Zero <select>.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText, svgIcon, menuSelect } = ui;
  const PLUS_ICON = ['M12 5v14', 'M5 12h14'];
  const SYNC_ICON = ['M21 12a9 9 0 0 1-15 6.7L3 16', 'M3 12a9 9 0 0 1 15-6.7L21 8', 'M3 21v-5h5', 'M21 3v5h-5'];
  const TRASH_ICON = ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6'];

  function icon(paths, size = 14) {
    if (typeof svgIcon === 'function') return svgIcon(paths, size);
    return el('span', { 'aria-hidden': 'true' });
  }

  function mountClonesPanel(container, { api = ui.createLabApi(), lang = 'zh-CN' } = {}) {
    if (!api || typeof api.cloneState !== 'function') {
      return { destroy() {}, refresh() {} };
    }
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let createOpen = false;
    let state = { supported: false, clones: [], accounts: [] };
    let quotaMap = new Map();
    let subscriptions = [];
    let subscriptionsLoaded = false;
    let subscriptionRead = 0;
    let activeMenus = [];

    const root = el('div', { className: 'agy-lab-ui agy-lab-rail', dataset: { testid: 'agy-lab-clones-section' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });
    const unsupportedEl = el('div', { className: 'agy-lab-status', role: 'status', hidden: true }, txt(
      '当前版本的语言服务尚未启用分身凭据隔离，请使用新版构建产物。',
      'This language service build lacks clone credential isolation.'));

    const createHost = el('div', { hidden: true });
    const listHost = el('div', { className: 'agy-lab-rail-list' });
    const addToggleBtn = btn(icon(PLUS_ICON, 14), () => {
      createOpen = !createOpen;
      renderCreateForm();
      if (createOpen) createNameInput?.focus?.();
    }, 'ghost icon', { title: txt('新建应用分身', 'New app clone'), 'aria-label': txt('新建应用分身', 'New app clone'), dataset: { testid: 'agy-lab-clone-add-toggle' } });
    const syncBtn = btn(icon(SYNC_ICON, 14), () => {
      void runAction(async () => {
        const res = await api.cloneSyncHistory?.();
        if (res) statusEl.textContent = txt(`同步 +${res.updated?.length || 0}`, `Synced +${res.updated?.length || 0}`);
      });
    }, 'ghost icon', { title: txt('同步历史与配置', 'Sync history & config'), 'aria-label': txt('同步', 'Sync') });

    const header = el('div', { className: 'agy-lab-rail-head' },
      el('span', { className: 'agy-lab-rail-title' }, txt('应用分身', 'App clones')),
      el('div', { className: 'agy-lab-rail-actions' }, syncBtn, addToggleBtn));

    root.append(header, unsupportedEl, statusEl, createHost, listHost);
    container.replaceChildren(root);

    let createNameInput = null;
    let createGoogleMenu = null;
    let createChatgptMenu = null;

    function destroyMenus() {
      for (const m of activeMenus) { try { m.destroy?.(); } catch { /* ignore */ } }
      activeMenus = [];
    }

    function googleOptions(selected, runningCloneId) {
      return (state.accounts || []).map(acct => {
        const q = quotaMap.get(String(acct.email || '').toLowerCase());
        const pct = q && typeof q.remainingPercent === 'number' ? `${q.remainingPercent}%` : '';
        const leasedOther = acct.leasedBy && acct.leasedBy.cloneId !== runningCloneId;
        const owner = leasedOther ? acct.leasedBy.label : (acct.current ? txt('主体', 'Master') : '');
        return {
          value: acct.email,
          label: acct.email,
          meta: pct,
          sub: owner,
          disabled: Boolean(acct.current || leasedOther),
          title: owner ? `${acct.email} (${owner})` : acct.email,
        };
      });
    }

    function subscriptionOptions(selected) {
      const active = subscriptions.find(a => a.active);
      const label = a => a.account?.email || a.account?.name || a.id.slice(0, 8);
      const list = [{
        value: '',
        label: txt('跟随主体', 'Follow master') + (active ? ' · ' + label(active) : ''),
      }];
      for (const a of subscriptions) {
        const ready = a.status === 'connected' && a.sharing;
        list.push({ value: a.id, label: label(a), meta: ready ? '' : txt('未授权', 'Auth needed'), disabled: !ready });
      }
      if (selected && !subscriptions.some(a => a.id === selected)) {
        list.push({ value: selected, label: txt('不可用，请重选', 'Unavailable'), disabled: true });
      }
      return list;
    }

    async function runAction(action) {
      if (busy || destroyed) return;
      busy = true;
      statusEl.textContent = '';
      try {
        await action();
        await refresh();
      } catch (error) {
        await refresh();
        statusEl.textContent = cleanError(error);
      } finally {
        busy = false;
      }
    }

    function renderCreateForm() {
      listHost.hidden = !state.clones.length && (createOpen || state.supported === false);
      createHost.hidden = !createOpen || state.supported === false;
      addToggleBtn.setAttribute('aria-expanded', String(createOpen));
      if (!createOpen) return;
      createNameInput = el('input', {
        type: 'text',
        className: 'agy-lab-input',
        placeholder: txt('分身名称', 'Clone name'),
        maxlength: '32',
      });
      createGoogleMenu = menuSelect({
        value: '',
        options: googleOptions('', null),
        placeholder: txt('选择 Google 账号', 'Google account'),
        placement: 'bottom',
      });
      createChatgptMenu = menuSelect({
        value: '',
        options: subscriptionOptions(''),
        placeholder: txt('ChatGPT 账号', 'ChatGPT account'),
        placement: 'bottom',
      });
      activeMenus.push(createGoogleMenu, createChatgptMenu);
      const createBtn = btn(txt('创建', 'Create'), () => {
        const name = createNameInput.value.trim();
        if (!name) return;
        void runAction(async () => {
          await api.cloneCreate({
            name,
            preferredGoogleEmail: createGoogleMenu.getValue() || undefined,
            preferredChatgptAccountId: createChatgptMenu.getValue() || null,
          });
          createOpen = false;
          renderCreateForm();
        });
      }, 'primary');
      const cancelBtn = btn(txt('取消', 'Cancel'), () => { createOpen = false; renderCreateForm(); }, 'ghost');
      createHost.replaceChildren(el('div', { className: 'agy-lab-rail-create' },
        createNameInput,
        createGoogleMenu.element,
        subscriptions.length > 1 ? createChatgptMenu.element : null,
        el('div', { className: 'agy-lab-rail-create-actions' }, createBtn, cancelBtn)));
    }

    function renderCloneCard(clone) {
      const dot = el('span', { className: 'agy-lab-clone-dot', style: { background: clone.color || '#3b82f6' } }, Array.from(clone.name || '?')[0]);
      const email = clone.running ? clone.leasedEmail : clone.preferredGoogleEmail;
      const googleMenu = menuSelect({
        value: email || '',
        options: googleOptions(email || '', clone.id),
        placeholder: txt('选择 Google 账号', 'Google account'),
        placement: 'bottom',
        onChange: nextEmail => {
          if (!nextEmail) return;
          void runAction(async () => {
            if (clone.running) await api.cloneSwitchAccount(clone.id, nextEmail);
            else await api.cloneUpdate(clone.id, { preferredGoogleEmail: nextEmail });
          });
        },
      });
      activeMenus.push(googleMenu);

      const showChatgpt = subscriptions.length > 1 || Boolean(clone.preferredChatgptAccountId);
      let chatgptMenu = null;
      if (showChatgpt) {
        chatgptMenu = menuSelect({
          value: clone.preferredChatgptAccountId || '',
          options: subscriptionOptions(clone.preferredChatgptAccountId || ''),
          placeholder: txt('跟随主体', 'Follow master'),
          placement: 'bottom',
          onChange: val => void runAction(() => api.cloneUpdate(clone.id, { preferredChatgptAccountId: val || null })),
        });
        activeMenus.push(chatgptMenu);
      }

      const actions = [];
      if (clone.running) {
        if (typeof api.cloneFocus === 'function') {
          actions.push(btn(txt('打开', 'Open'), () => void runAction(() => api.cloneFocus(clone.id)), 'ghost'));
        }
        actions.push(btn(txt('停止', 'Stop'), () => void runAction(() => api.cloneStop(clone.id)), 'ghost'));
      } else {
        actions.push(btn(txt('启动', 'Launch'), () => void runAction(() =>
          api.cloneLaunch(clone.id, email || undefined)), 'primary'));
        actions.push(btn(icon(TRASH_ICON, 14), () => void runAction(() => api.cloneDelete(clone.id)), 'ghost icon', {
          title: txt('删除', 'Delete'), 'aria-label': txt('删除', 'Delete'),
        }));
      }

      return el('div', { className: 'agy-lab-clone-card', dataset: { cloneId: clone.id } },
        el('div', { className: 'agy-lab-clone-head' },
          el('div', { className: 'agy-lab-clone-id' },
            dot,
            el('span', { className: 'agy-lab-clone-name', title: clone.name }, clone.name),
            el('span', { className: 'agy-lab-clone-status-dot', dataset: { running: String(Boolean(clone.running)) } })),
          el('div', { className: 'agy-lab-clone-acts' }, actions)),
        googleMenu.element,
        chatgptMenu ? chatgptMenu.element : null);
    }

    function render() {
      destroyMenus();
      unsupportedEl.hidden = state.supported !== false;
      renderCreateForm();
      if (!state.clones.length) {
        listHost.replaceChildren(el('div', { className: 'agy-lab-rail-empty' },
          el('span', { className: 'agy-lab-clone-windows', 'aria-hidden': 'true' }),
          el('strong', null, txt('同时处理多个任务', 'Work on tasks in parallel')),
          el('p', null, txt('在独立窗口中使用另一个账号，随时切回当前对话。', 'Use another account in a separate window and return to this chat anytime.')),
          btn(txt('新建应用分身', 'New app clone'), () => addToggleBtn.click(), 'secondary')));
        return;
      }
      listHost.replaceChildren(...state.clones.map(renderCloneCard));
    }

    async function refreshSubscriptions() {
      if (!api.siwcAccounts) return;
      const request = ++subscriptionRead;
      try {
        const next = await api.siwcAccounts();
        if (destroyed || request !== subscriptionRead) return;
        const changed = JSON.stringify(next) !== JSON.stringify(subscriptions);
        subscriptions = next || [];
        if (changed || !subscriptionsLoaded) {
          subscriptionsLoaded = true;
          render();
        }
      } catch { /* ignore */ }
    }

    async function refresh() {
      if (destroyed) return;
      try {
        const [nextState, nextQuota] = await Promise.all([
          api.cloneState(),
          Promise.resolve(api.cloneQuotaOverview?.()).catch(() => null),
        ]);
        state = nextState;
        quotaMap = new Map((nextQuota?.google || []).map(g => [String(g.email || '').toLowerCase(), g]));
        render();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      }
    }

    const offSubscriptions = api.onSiwcQuotaChange?.(() => void refreshSubscriptions());
    void refreshSubscriptions();
    const offChange = api.onClonesChange?.(() => void refresh()) || null;
    const offHistory = api.onCloneHistoryChange?.(() => void refresh()) || null;
    void refresh();

    return {
      destroy() {
        destroyed = true;
        destroyMenus();
        offSubscriptions?.();
        try { offChange?.(); } catch { /* ignore */ }
        try { offHistory?.(); } catch { /* ignore */ }
        root.remove();
      },
      refresh,
    };
  }

  Object.assign(ui, { mountClonesPanel });
})();
