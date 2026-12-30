'use strict';

// Left-rail clone manager: compact clone cards with live quota, quick account pool, and vault footer.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;
  const PLUS_ICON = ['M12 5v14', 'M5 12h14'];

  function quotaTone(pct) {
    if (pct == null) return 'muted';
    if (pct <= 15) return 'critical';
    if (pct <= 30) return 'warning';
    return 'active';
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
    let historyState = null;
    let quotaMap = new Map();
    let subscriptions = [];
    let subscriptionRead = 0;

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack agy-lab-rail', dataset: { testid: 'agy-lab-clones-section' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });
    const unsupportedEl = el('div', { className: 'agy-lab-status', role: 'status', hidden: true }, txt(
      '当前版本的语言服务尚未启用分身凭据隔离，请使用新版构建产物。',
      'This language service build lacks clone credential isolation.'));

    const nameInput = el('input', {
      type: 'text',
      className: 'agy-lab-input',
      placeholder: txt('分身名称', 'Clone name'),
      maxlength: '32',
    });
    const accountSelect = el('select', { className: 'agy-lab-select' });
    const subscriptionSelect = el('select', { className: 'agy-lab-select agy-lab-clone-account', 'aria-label': 'ChatGPT' });
    const createBtn = btn(txt('创建', 'Create'), () => void handleCreate(), 'primary');
    const cancelBtn = btn(txt('取消', 'Cancel'), () => { createOpen = false; renderCreateRow(); }, 'ghost');
    const createRow = el('div', { className: 'agy-lab-stack agy-lab-rail-create', hidden: true },
      nameInput, accountSelect, subscriptionRow(subscriptionSelect), el('div', { className: 'agy-lab-toolbar' }, createBtn, cancelBtn));

    const addToggleBtn = btn(svgPlus(), () => {
      createOpen = !createOpen;
      renderCreateRow();
      if (createOpen) nameInput.focus();
    }, 'ghost icon', { title: txt('新建分身', 'New clone'), 'aria-label': txt('新建分身', 'New clone') });
    const syncBtn = btn(txt('同步', 'Sync'), () => void runAction(async () => {
      const res = await api.cloneSyncHistory?.();
      statusEl.textContent = txt(
        `同步：+${res?.updated?.length || 0}`,
        `Synced: +${res?.updated?.length || 0}`,
      );
    }), 'ghost', { title: txt('同步全部历史', 'Sync all history') });
    const header = el('div', { className: 'agy-lab-section-head' },
      el('h2', { className: 'agy-lab-section-title' }, txt('分身', 'Clones')),
      el('div', { className: 'agy-lab-toolbar' }, syncBtn, addToggleBtn));

    const listHost = el('div', { className: 'agy-lab-stack' });
    const quotaHost = el('div', { className: 'agy-lab-stack agy-lab-rail-quotas', dataset: { testid: 'agy-lab-quota-pool' } });
    const historyBar = el('div', { className: 'agy-lab-rail-footer', dataset: { testid: 'agy-lab-history-summary' } });

    root.append(header, unsupportedEl, createRow, listHost, quotaHost, historyBar, statusEl);
    container.replaceChildren(root);

    function svgPlus() {
      if (typeof ui.svgIcon === 'function') return ui.svgIcon(PLUS_ICON, 14);
      return '+';
    }

    function renderCreateRow() {
      createRow.hidden = !createOpen || state.supported === false;
      addToggleBtn.setAttribute('aria-expanded', String(createOpen));
    }

    function subscriptionRow(select) {
      return el('label', { className: 'agy-lab-clone-card-body' },
        el('span', { className: 'agy-lab-rail-subhead' }, 'ChatGPT'), select);
    }

    function subscriptionOptions(selected) {
      const active = subscriptions.find(a => a.active);
      const label = a => a.account?.email || a.account?.name || a.id.slice(0, 8);
      const follow = txt('跟随主体', 'Follow master') + (active ? ' · ' + label(active) : '');
      const options = [el('option', { value: '', selected: !selected }, follow)];
      for (const a of subscriptions) {
        const ready = a.status === 'connected' && a.sharing;
        options.push(el('option', { value: a.id, selected: selected === a.id, disabled: !ready },
          label(a) + (ready ? '' : txt('（需授权）', ' (authorize)'))));
      }
      if (selected && !subscriptions.some(a => a.id === selected)) {
        options.push(el('option', { value: selected, selected: true, disabled: true },
          txt('指定账号不可用，请重新选择', 'Unavailable — choose another account')));
      }
      return options;
    }

    async function refreshSubscriptions() {
      if (!api.siwcAccounts) return;
      const request = ++subscriptionRead;
      try {
        const next = await api.siwcAccounts();
        if (destroyed || request !== subscriptionRead || JSON.stringify(next) === JSON.stringify(subscriptions)) return;
        subscriptions = next;
        render();
      } catch (error) {
        if (!destroyed && request === subscriptionRead) statusEl.textContent = cleanError(error);
      }
    }

    function accountOptions(selected, runningCloneId) {
      const options = [el('option', { value: '' }, txt('选择 Google 账号', 'Google account'))];
      for (const acct of (state.accounts || [])) {
        const owner = acct.leasedBy && acct.leasedBy.cloneId !== runningCloneId
          ? txt(` (${acct.leasedBy.label})`, ` (${acct.leasedBy.label})`)
          : (acct.current ? txt(' (主体)', ' (Master)') : '');
        options.push(el('option', {
          value: acct.email,
          selected: selected && acct.email.toLowerCase() === selected.toLowerCase(),
          disabled: Boolean(acct.current || (acct.leasedBy && acct.leasedBy.cloneId !== runningCloneId)),
        }, `${acct.email}${owner}`));
      }
      return options;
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

    function handleCreate() {
      const name = nameInput.value.trim();
      if (!name) return;
      const preferredGoogleEmail = accountSelect.value || undefined;
      void runAction(async () => {
        await api.cloneCreate({ name, preferredGoogleEmail, preferredChatgptAccountId: subscriptionSelect.value || null });
        subscriptionSelect.value = '';
        nameInput.value = '';
        createOpen = false;
        renderCreateRow();
      });
    }

    function renderCloneCard(clone) {
      const dot = el('span', { className: 'agy-lab-clone-dot', style: { background: clone.color || '#3b82f6' } });
      const email = clone.running ? clone.leasedEmail : clone.preferredGoogleEmail;
      const q = email ? quotaMap.get(email.toLowerCase()) : null;
      const pct = q && typeof q.remainingPercent === 'number' ? q.remainingPercent : null;

      const select = el('select', {
        className: 'agy-lab-select agy-lab-clone-account',
        onChange: () => {
          const nextEmail = select.value;
          if (!nextEmail) return;
          void runAction(async () => {
            if (clone.running) await api.cloneSwitchAccount(clone.id, nextEmail);
            else await api.cloneUpdate(clone.id, { preferredGoogleEmail: nextEmail });
          });
        },
      }, ...accountOptions(email, clone.id));

      const subscription = el('select', {
        className: 'agy-lab-select agy-lab-clone-account',
        title: txt('下次订阅请求生效，不影响第三方 API', 'Applies to the next subscription request only'),
        'aria-label': clone.name + ' · ChatGPT',
        onChange: () => {
          const preferredChatgptAccountId = subscription.value || null;
          if (busy) { subscription.value = clone.preferredChatgptAccountId || ''; return; }
          void runAction(() => api.cloneUpdate(clone.id, { preferredChatgptAccountId }));
        },
      }, ...subscriptionOptions(clone.preferredChatgptAccountId));
      const actions = [];
      if (clone.running) {
        if (typeof api.cloneFocus === 'function') {
          actions.push(btn(txt('聚焦', 'Focus'), () => void runAction(() => api.cloneFocus(clone.id)), 'ghost'));
        }
        if (typeof api.cloneSyncHistory === 'function') {
          actions.push(btn(txt('同步', 'Sync'), () => void runAction(async () => {
            const res = await api.cloneSyncHistory(clone.id);
            statusEl.textContent = txt(`同步 +${res?.updated?.length || 0}`, `Synced +${res?.updated?.length || 0}`);
          }), 'ghost'));
        }
        actions.push(btn(txt('停止', 'Stop'), () => void runAction(() => api.cloneStop(clone.id)), 'ghost'));
      } else {
        actions.push(btn(txt('启动', 'Launch'), () => void runAction(() =>
          api.cloneLaunch(clone.id, select.value || clone.preferredGoogleEmail || undefined)), 'primary'));
        actions.push(btn(txt('删除', 'Delete'), () => void runAction(() => api.cloneDelete(clone.id)), 'ghost danger'));
      }

      const statusPill = el('span', {
        className: 'agy-lab-pill',
        dataset: { tone: clone.running ? 'active' : 'muted' },
      }, clone.running ? txt('运行', 'On') : txt('停', 'Off'));

      return el('div', { className: 'agy-lab-clone-card', dataset: { cloneId: clone.id } },
        el('div', { className: 'agy-lab-clone-card-head' },
          el('div', { className: 'agy-lab-clone-identity' }, dot, el('span', { className: 'agy-lab-clone-name' }, clone.name), statusPill),
          el('div', { className: 'agy-lab-toolbar' }, actions)),
        el('div', { className: 'agy-lab-clone-card-body' },
          el('span', { className: 'agy-lab-rail-subhead' }, 'Google'), select,
          pct != null ? el('span', { className: 'agy-lab-pill agy-lab-quota-pct', dataset: { tone: quotaTone(pct) } }, `${pct}%`) : null),
        subscriptionRow(subscription));
    }

    function renderQuotaPool() {
      const accounts = state.accounts || [];
      if (!accounts.length) {
        quotaHost.replaceChildren();
        return;
      }
      quotaHost.replaceChildren(
        el('div', { className: 'agy-lab-rail-subhead' }, txt('账号额度', 'Quota')),
        ...accounts.map(acct => {
          const q = quotaMap.get(acct.email.toLowerCase());
          const pct = q && typeof q.remainingPercent === 'number' ? q.remainingPercent : null;
          const owner = acct.leasedBy && acct.leasedBy.cloneId !== 'master'
            ? acct.leasedBy.label
            : (acct.current ? txt('主体', 'Master') : '');
          return el('div', { className: 'agy-lab-quota-mini' },
            el('span', { className: 'agy-lab-quota-mini-email', title: acct.email }, acct.email),
            pct != null ? el('span', { className: 'agy-lab-quota-mini-bar' },
              el('span', { className: 'agy-lab-quota-mini-fill', style: { width: `${Math.max(0, Math.min(100, pct))}%` } })) : null,
            el('span', { className: 'agy-lab-quota-mini-pct' }, pct != null ? `${pct}%` : '—'),
            owner ? el('span', { className: 'agy-lab-quota-mini-owner' }, owner) : null);
        }),
      );
    }

    function render() {
      unsupportedEl.hidden = state.supported !== false;
      renderCreateRow();
      historyBar.textContent = historyState
        ? txt(
            `历史库 ${historyState.vaultCount || 0} · 待同步 ${historyState.pendingUpdates || 0}`,
            `Vault ${historyState.vaultCount || 0} · Pending ${historyState.pendingUpdates || 0}`,
          )
        : '';
      subscriptionSelect.replaceChildren(...subscriptionOptions(subscriptionSelect.value));
      accountSelect.replaceChildren(...accountOptions(accountSelect.value, null));
      renderQuotaPool();
      if (!state.clones.length) {
        listHost.replaceChildren(el('div', { className: 'agy-lab-empty' }, txt(
          '暂无分身，点击 + 新建并绑定账号。',
          'No clones yet. Click + to create one.')));
        return;
      }
      listHost.replaceChildren(...state.clones.map(renderCloneCard));
    }

    async function refresh() {
      if (destroyed) return;
      try {
        const [nextState, nextHistory, nextQuota] = await Promise.all([
          api.cloneState(),
          Promise.resolve(api.cloneHistoryStatus?.()).catch(() => null),
          Promise.resolve(api.cloneQuotaOverview?.()).catch(() => null),
        ]);
        state = nextState;
        if (nextHistory) historyState = nextHistory;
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
