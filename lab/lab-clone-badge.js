'use strict';

// Minimal floating identity badge for Clone windows (no AGY Lab management UI on clones).
(() => {
  if (typeof window === 'undefined' || window !== window.top) return;
  const ui = globalThis.__agyLabUi;
  if (!ui || typeof ui.createLabApi !== 'function') return;
  const { el } = ui;
  const api = ui.createLabApi();

  function mountCloneBadge() {
    if (!api || typeof api.cloneSelf !== 'function') return { destroy() {} };
    let badgeEl = null;
    let syncBtn = null;
    let destroyed = false;
    void Promise.resolve(api.cloneSelf()).then(badge => {
      if (destroyed || !badge?.isClone || badgeEl) return;
      const nodes = [
        el('span', { className: 'agy-lab-clone-dot', style: { background: badge.color || '#3b82f6' } }),
        el('span', { className: 'agy-lab-clone-badge-text' }, `${badge.name} · ${badge.email}`),
      ];
      if (typeof api.cloneSyncHistory === 'function') {
        syncBtn = el('button', {
          type: 'button',
          className: 'agy-lab-clone-badge-sync',
          title: '同步历史会话（空闲时刷新）',
          onClick: () => {
            if (!syncBtn || syncBtn.disabled) return;
            syncBtn.disabled = true;
            syncBtn.textContent = '同步中…';
            void api.cloneSyncHistory().then(res => {
              syncBtn.textContent = '已同步';
              syncBtn.title = `已同步 ${res?.updated?.length || 0} 条`;
            }).catch(error => {
              syncBtn.textContent = '同步失败';
              syncBtn.title = error?.message || '同步失败';
            }).finally(() => {
              setTimeout(() => {
                if (syncBtn) { syncBtn.disabled = false; syncBtn.textContent = '同步'; }
              }, 2500);
            });
          },
        }, '同步');
        nodes.push(syncBtn);
      }
      badgeEl = el('div', {
        className: 'agy-lab-clone-badge',
        dataset: { testid: 'agy-lab-clone-badge' },
        title: badge.prefix || '',
      }, ...nodes);
      document.body.appendChild(badgeEl);
    }).catch(() => {});
    return {
      destroy() {
        destroyed = true;
        badgeEl?.remove();
      },
    };
  }

  Object.assign(ui, { mountCloneBadge });
  if (api?.cloneSelf && typeof globalThis.__agyLabCloneBadgeMounted === 'undefined') {
    globalThis.__agyLabCloneBadgeMounted = true;
    mountCloneBadge();
  }
})();
