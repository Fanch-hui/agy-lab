'use strict';

// Shared Bot memory manager used by both the native workspace settings and the fallback panel.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError } = ui;

  function mountBotMemoryPanel(container, { api = ui.createLabApi(), txt = ui.makeText?.('zh-CN') || (zh => zh), onSessionCreated = null, onChanged = null } = {}) {
    if (!api) return { destroy() {}, refresh() {} };
    let destroyed = false;
    let busy = false;
    let loadSeq = 0;
    let state = null;
    let projects = [];
    let memories = [];
    let preview = null;
    let status = '';
    let filter = 'all';
    let form = { scopeKind: 'personal', projectId: '', topicKey: '', content: '', expiresAt: '' };
    let formTouched = false;
    let adding = false;
    let editing = null;
    let pending = null;
    let conflict = null;
    let forgetConfirm = null;
    let newSessionProject = '';
    let newSessionMode = 'project';
    let backupConfirm = false;

    const root = el('section', { className: 'agy-lab-ui agy-lab-memory', 'data-testid': 'agy-lab-bot-memory' });
    container.replaceChildren(root);

    function activeSession() {
      const sessions = state?.sessions || [];
      return sessions.find(item => item.id === (state?.activeSessionId || '')) || sessions[0] || null;
    }

    function projectLabel(id) {
      const name = projects.find(p => p.id === id)?.name;
      if (!name) return id || '';
      return projects.some(p => p.id !== id && p.name === name) ? `${name} · ${id.slice(0, 6)}` : name;
    }

    function scopeLabel(memory) {
      return memory.scopeKind === 'personal'
        ? txt('个人偏好', 'Personal')
        : `${txt('项目', 'Project')} · ${projectLabel(memory.scopeId)}`;
    }

    function setStatus(message) { status = String(message || ''); }

    async function load() {
      if (destroyed) return;
      const seq = ++loadSeq;
      try {
        const [nextState, projectRes] = await Promise.all([
          api.botState?.(),
          api.cloneProjects?.().catch(() => ({ projects: [] })),
        ]);
        if (destroyed || seq !== loadSeq) return;
        if (nextState) state = nextState;
        if (Array.isArray(projectRes?.projects)) projects = projectRes.projects;
        const session = activeSession();
        if (!formTouched && !editing && !pending) {
          if (session?.projectId) {
            form.scopeKind = 'project';
            form.projectId = session.projectId;
          } else {
            form.scopeKind = 'personal';
            form.projectId = '';
          }
        }
        if (!newSessionProject && projects.length) newSessionProject = session?.projectId || projects[0].id;
        const storage = state?.storage || {};
        if (storage.kind === 'sqlite') {
          const list = await api.botMemoryList?.({ projectId: session?.projectId || null });
          if (destroyed || seq !== loadSeq) return;
          if (list && list.ok === false) throw new Error(list.error || '无法读取长期记忆。');
          memories = Array.isArray(list?.memories) ? list.memories : [];
        } else {
          memories = [];
        }
        try {
          preview = await api.botContextPreview?.({ sessionId: session?.id || state?.activeSessionId || undefined, draft: form.content || '', connectionId: state?.config?.connectionId || null });
          if (destroyed || seq !== loadSeq) return;
        } catch { preview = null; }
        render();
      } catch (error) {
        if (destroyed || seq !== loadSeq) return;
        setStatus(cleanError(error));
        render();
      }
    }

    async function run(action) {
      if (busy || destroyed) return;
      busy = true;
      render();
      try { await action(); }
      catch (error) { setStatus(cleanError(error)); }
      finally {
        busy = false;
        if (!destroyed) render();
      }
    }

    async function upgradeStorage() {
      const result = await api.botHistoryUpgrade?.();
      if (!result?.ok) throw new Error(result?.error || '本地记忆库升级失败。');
      if (result.state) state = result.state;
      setStatus(txt('升级完成，原聊天记录已备份。', 'Old history was backed up and migrated to local storage.'));
      formTouched = false;
      await load();
      onChanged?.();
    }

    async function clearBackup() {
      backupConfirm = false;
      if (typeof api.botHistoryClearBackup !== 'function') throw new Error(txt('当前无法清理迁移备份。', 'Migration backup cleanup is unavailable.'));
      const result = await api.botHistoryClearBackup();
      if (result?.state) state = result.state;
      if (!result?.ok) throw new Error(result?.error || txt('清理迁移备份失败。', 'Failed to clear migration backup.'));
      setStatus(txt('已清理迁移备份。', 'Migration backup cleared.'));
      await load();
      onChanged?.();
    }

    async function createScopedSession() {
      if (!newSessionProject) throw new Error(txt('请先选择项目。', 'Select a project first.'));
      const next = await api.botNewSession?.({ mode: newSessionMode, projectId: newSessionProject });
      if (next) state = next;
      editing = null; pending = null; conflict = null; formTouched = false; adding = false;
      form = { ...form, content: '', topicKey: '', expiresAt: '', scopeKind: 'project', projectId: newSessionProject };
      setStatus(txt('已新建项目对话，后续消息绑定此项目。', 'Created a project conversation bound to this project.'));
      await load();
      onSessionCreated?.(next);
      onChanged?.();
    }

    function buildPayload(extra = {}) {
      const base = {
        scopeKind: form.scopeKind,
        ...(form.scopeKind === 'project' ? { projectId: form.projectId } : {}),
        topicKey: form.topicKey.trim() || Array.from(form.content.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).slice(0, 24).join(''),
        content: form.content,
        expiresAt: form.expiresAt || null,
        ...(editing ? { id: editing.id, action: 'update', expectedVersion: editing.version } : {}),
        ...extra,
      };
      return base;
    }

    async function prepareSave(extra = {}) {
      return run(async () => {
        conflict = null;
        const result = await api.botMemoryPrepare?.(buildPayload(extra));
        if (!result?.ok) {
          if (result?.code === 'MEMORY_CONFLICT' && result.current) {
            conflict = { payload: buildPayload(extra), current: result.current };
          }
          throw new Error(result?.error || '无法准备记忆变更。');
        }
        if (result.status === 'unchanged') {
          setStatus(txt('这个范围内已有相同记忆，无需重复保存。', 'This memory is already saved for this scope.'));
          return;
        }
        pending = result;
        conflict = null;
        setStatus(txt('请核对范围、来源和内容后确认保存。', 'Review scope, source and content before confirming.'));
      });
    }

    async function commitDraft() {
      if (!pending) return;
      return run(async () => {
        const result = await api.botMemoryCommit?.({ draftId: pending.draftId, operationId: `ui-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
        if (!result?.ok) throw new Error(result?.error || '保存记忆失败。');
        pending = null; editing = null; conflict = null; formTouched = false; adding = false;
        form = { ...form, topicKey: '', content: '', expiresAt: '' };
        setStatus(txt('记忆已保存，下一轮请求生效。', 'Memory saved; it takes effect on the next request.'));
        await load();
        onChanged?.();
      });
    }

    async function directAction(memory, action, extra = {}) {
      return run(async () => {
        const operationId = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        let result;
        if (action === 'forget') {
          result = await api.botMemoryForget?.({ id: memory.id, expectedVersion: memory.version, operationId, ...extra });
        } else {
          const prepared = await api.botMemoryPrepare?.({ id: memory.id, action, expectedVersion: memory.version, ...extra });
          if (!prepared?.ok) throw new Error(prepared?.error || '无法准备记忆变更。');
          result = await api.botMemoryCommit?.({ draftId: prepared.draftId, operationId });
        }
        if (!result?.ok) throw new Error(result?.error || '更新记忆失败。');
        forgetConfirm = null;
        setStatus(action === 'forget' ? txt('记忆已忘记，相关来源不会再自动带入。', 'Memory forgotten and its source will no longer be recalled automatically.')
          : txt('记忆状态已更新。', 'Memory updated.'));
        await load();
        onChanged?.();
      });
    }

    function beginEdit(memory) {
      adding = true;
      editing = { id: memory.id, version: memory.version };
      pending = null; conflict = null; formTouched = true;
      form = {
        scopeKind: memory.scopeKind, projectId: memory.scopeKind === 'project' ? memory.scopeId : '',
        topicKey: memory.topicKey, content: memory.content,
        expiresAt: memory.expiresAt ? String(memory.expiresAt).slice(0, 10) : '',
      };
      render();
    }

    function formatStorageBytes(bytes) {
      const value = Math.max(0, Number(bytes) || 0);
      const mib = value / (1024 * 1024);
      if (mib >= 1024) return `${(mib / 1024).toFixed(1)} GiB`;
      return `${mib >= 100 ? Math.round(mib) : Math.round(mib * 10) / 10} MiB`;
    }

    function storageBanner(storage) {
      if (storage?.kind === 'sqlite') {
        const notices = [];
        const threshold = formatStorageBytes(storage.sizeWarning?.thresholdBytes || storage.databaseWarnThreshold || 256 * 1024 * 1024);
        if (storage.sizeWarning) {
          notices.push(el('div', { className: 'agy-lab-memory-banner', role: 'alert', 'data-testid': 'agy-lab-memory-size-warning' },
            txt(`本地记忆库占用约 ${formatStorageBytes(storage.sizeWarning.bytes || storage.databaseBytes)}（数据库与 WAL），已达到 ${threshold} 提醒阈值。不会自动删除聊天记录。`,
              `Local memory storage uses about ${formatStorageBytes(storage.sizeWarning.bytes || storage.databaseBytes)} (database and WAL), reaching the ${threshold} advisory threshold. Chat history is never deleted automatically.`)));
        }
        if (backupConfirm) {
          notices.push(el('div', { className: 'agy-lab-memory-banner', role: 'alert', 'data-testid': 'agy-lab-memory-backup-confirm' },
            el('span', null, txt('确认清理升级前的迁移备份？清理后无法再据此恢复旧历史。', 'Clear the pre-migration backup? Old history cannot be restored from it afterwards.')),
            el('div', { className: 'agy-lab-memory-line' },
              btn(txt('确认清理', 'Clear backup'), () => void run(clearBackup), 'primary', {
                disabled: busy, 'data-testid': 'agy-lab-memory-backup-confirm-clear',
              }),
              btn(txt('取消', 'Cancel'), () => { backupConfirm = false; render(); }, 'ghost', {
                disabled: busy, 'data-testid': 'agy-lab-memory-backup-cancel',
              }))));
        } else if (storage.backupWarning) {
          notices.push(el('div', { className: 'agy-lab-memory-banner', role: 'alert', 'data-testid': 'agy-lab-memory-backup-warning' },
            el('span', null, storage.backupWarning),
            btn(txt('重试清理', 'Retry cleanup'), () => { backupConfirm = true; render(); }, 'ghost', {
              disabled: busy, 'data-testid': 'agy-lab-memory-backup-clear',
            })));
        } else if (storage.backupPath) {
          notices.push(el('div', { className: 'agy-lab-memory-banner', role: 'status', 'data-testid': 'agy-lab-memory-backup' },
            el('span', null, txt('旧版聊天记录已备份。清理备份不会删除当前对话。', 'Clearing the old backup keeps your current chats intact.')),
            btn(txt('清理迁移备份', 'Clear backup'), () => { backupConfirm = true; render(); }, 'ghost', {
              disabled: busy, 'data-testid': 'agy-lab-memory-backup-clear',
            })));
        }
        return notices.length ? el('div', { className: 'agy-lab-memory-storage-notices' }, ...notices) : null;
      }
      if (storage?.kind === 'legacy') {
        return el('div', { className: 'agy-lab-memory-banner', role: 'status' },
          el('span', null, txt('检测到旧版聊天记录。确认后先备份，再升级到本地记忆库；未升级前长期记忆不可用。', 'Legacy chat history detected. Back up and upgrade explicitly; long-term memory is unavailable until then.')),
          btn(txt('备份并升级', 'Back up & upgrade'), () => void run(upgradeStorage), 'primary', {
            'data-testid': 'agy-lab-memory-upgrade', disabled: busy,
          }));
      }
      if (storage?.kind === 'unavailable') {
        return el('div', { className: 'agy-lab-memory-banner', role: 'alert' },
          txt('本地记忆库暂不可用，未覆盖原记录。', 'Local memory storage is unavailable; existing records were not overwritten.'));
      }
      return null;
    }

    function renderSessionArea() {
      const session = activeSession();
      const modeLabel = session?.projectId
        ? `${session.mode === 'projectOnly' ? txt('项目专属', 'Project only') : txt('项目对话', 'Project')} · ${projectLabel(session.projectId)}`
        : txt('全局对话', 'Global chat');
      const projectOptions = projects.map(project => el('option', { value: project.id, selected: project.id === newSessionProject }, projectLabel(project.id)));
      const modeSelect = el('select', { className: 'agy-lab-select', 'aria-label': txt('对话范围', 'Conversation scope'), disabled: busy, onChange: event => { newSessionMode = event.target?.value || 'project'; } },
        el('option', { value: 'project', selected: newSessionMode === 'project' }, txt('包含个人偏好', 'Include personal preferences')),
        el('option', { value: 'projectOnly', selected: newSessionMode === 'projectOnly' }, txt('项目专属（不读个人记忆）', 'Project only (no personal memory)')));
      const projectSelect = el('select', { className: 'agy-lab-select', 'aria-label': txt('新对话项目', 'Project for new chat'), disabled: busy || !projects.length, onChange: event => { newSessionProject = event.target?.value || ''; } }, ...projectOptions);
      return el('details', { className: 'agy-lab-memory-session' },
        el('summary', null, txt('项目对话与上下文', 'Project chats and context')),
        el('div', { className: 'agy-lab-memory-line' },
          el('span', { className: 'agy-lab-memory-current', 'data-testid': 'agy-lab-memory-session-scope' }, `${txt('当前对话', 'Current chat')}：${session?.title || txt('新对话', 'New chat')} · ${modeLabel}`)),
        preview ? el('div', { className: 'agy-lab-memory-preview', 'data-testid': 'agy-lab-bot-context-preview' },
          `${txt('预计输入', 'Estimated input')} ${preview.totalEstimate ?? 0} / ${preview.availableInput ?? 0} · ${txt('记忆', 'Memory')} ${preview.memory ?? 0} · ${txt('历史', 'History')} ${preview.history ?? 0}${preview.estimated ? ` · ${txt('估算', 'estimate')}` : ''}`) : null,
        el('div', { className: 'agy-lab-memory-line agy-lab-memory-session-create' },
          projectSelect, modeSelect,
          btn(txt('新建项目对话', 'New project chat'), () => void run(createScopedSession), '', {
            disabled: busy || !projects.length, 'data-testid': 'agy-lab-memory-new-session',
          })));
    }

    function renderForm(storage) {
      if (storage?.kind !== 'sqlite') return null;
      const scopeOptions = [
        { value: 'personal', label: txt('个人偏好', 'Personal preferences') },
        ...projects.map(project => ({ value: `project:${project.id}`, label: `${txt('项目', 'Project')} · ${projectLabel(project.id)}` })),
      ];
      const currentScope = form.scopeKind === 'project' ? `project:${form.projectId}` : 'personal';
      const scopeSelect = el('select', {
        className: 'agy-lab-select', 'data-testid': 'agy-lab-memory-scope', disabled: busy,
        'aria-label': txt('记忆适用范围', 'Memory scope'),
        onChange: event => {
          const value = event.target?.value || 'personal';
          formTouched = true;
          if (value.startsWith('project:')) { form.scopeKind = 'project'; form.projectId = value.slice(8); }
          else { form.scopeKind = 'personal'; form.projectId = ''; }
        },
      }, ...scopeOptions.map(option => el('option', { value: option.value, selected: option.value === currentScope }, option.label)));
      const topicInput = el('input', {
        type: 'text', className: 'agy-lab-input', 'data-testid': 'agy-lab-memory-topic', maxLength: 80,
        placeholder: txt('例如，回复风格', 'e.g. Writing style'), value: form.topicKey, disabled: busy,
        onInput: event => { formTouched = true; form.topicKey = event.target?.value || ''; },
      });
      const contentInput = el('textarea', {
        className: 'agy-lab-input agy-lab-memory-content', 'data-testid': 'agy-lab-memory-content',
        rows: 3, maxLength: 512, placeholder: txt('例如，先用中文给出结论，再列出具体步骤。', 'For example, start with the answer, then list the steps.'),
        disabled: busy, onInput: event => { formTouched = true; form.content = event.target?.value || ''; },
      });
      contentInput.value = form.content;
      const expiryInput = el('input', {
        type: 'date', className: 'agy-lab-input', 'data-testid': 'agy-lab-memory-expiry', disabled: busy,
        onInput: event => { formTouched = true; form.expiresAt = event.target?.value || ''; },
      });
      expiryInput.value = form.expiresAt;
      const actions = [
        btn(editing ? txt('核对修改', 'Review changes') : txt('下一步', 'Review'), () => void prepareSave(), 'primary', {
          disabled: busy, 'data-testid': 'agy-lab-memory-save',
        }),
      ];
      actions.unshift(btn(txt('取消', 'Cancel'), () => {
        editing = null; adding = false; formTouched = false;
        form = { ...form, topicKey: '', content: '', expiresAt: '' };
        setStatus('');
        render();
      }, 'ghost', { disabled: busy, 'data-testid': 'agy-lab-memory-edit-cancel' }));
      return el('div', { className: 'agy-lab-memory-form', 'data-testid': 'agy-lab-memory-form', hidden: !adding },
        el('label', { className: 'agy-lab-memory-field' }, el('span', null, txt('希望 Bot 记住什么？', 'What should Bot remember?')), contentInput),
        el('div', { className: 'agy-lab-memory-grid' },
          el('label', { className: 'agy-lab-memory-field' }, el('span', null, txt('适用范围', 'Scope')), scopeSelect),
          el('label', { className: 'agy-lab-memory-field' }, el('span', null, txt('标题（可选）', 'Title (optional)')), topicInput)),
        el('div', { className: 'agy-lab-memory-line agy-lab-memory-footer' },
          el('label', { className: 'agy-lab-memory-field' }, el('span', null, txt('到期日（可选）', 'Expires (optional)')), expiryInput),
          el('div', { className: 'agy-lab-memory-line' }, ...actions)));
    }

    function renderPending() {
      if (!pending) return null;
      return el('div', { className: 'agy-lab-card agy-lab-memory-confirm', role: 'region', 'data-testid': 'agy-lab-memory-confirm' },
        el('strong', null, txt('确认保存到长期记忆', 'Confirm long-term memory')),
        el('div', { className: 'agy-lab-memory-confirm-body' },
          el('span', null, `${txt('范围', 'Scope')}：${pending.scopeKind === 'personal' ? txt('个人偏好', 'Personal') : projectLabel(pending.projectId)}`),
          el('span', null, `${txt('主题', 'Topic')}：${pending.topicKey}`),
          el('span', null, `${txt('内容', 'Content')}：${pending.content}`),
          pending.expiresAt ? el('span', null, txt('到期日', 'Expires') + ' · ' + String(pending.expiresAt).slice(0, 10)) : null,
          pending.sourceMessageId ? el('span', null, `${txt('来源', 'Source')}：${pending.sourceMessageId}`) : null),
        el('div', { className: 'agy-lab-memory-line' },
          btn(txt('确认保存', 'Confirm save'), () => void commitDraft(), 'primary', { disabled: busy, 'data-testid': 'agy-lab-memory-confirm-save' }),
          btn(txt('取消', 'Cancel'), () => { pending = null; conflict = null; setStatus(''); render(); }, 'ghost', { disabled: busy })));
    }

    function renderConflict() {
      if (!conflict) return null;
      return el('div', { className: 'agy-lab-card agy-lab-memory-confirm', role: 'alert', 'data-testid': 'agy-lab-memory-conflict' },
        el('strong', null, txt('同范围同主题已有不同记忆', 'A different memory already exists for this topic')),
        el('span', null, `${txt('现有', 'Existing')}：${conflict.current.content}`),
        el('span', null, `${txt('新内容', 'New')}：${conflict.payload.content}`),
        el('div', { className: 'agy-lab-memory-line' },
          btn(txt('确认替换', 'Replace'), () => void prepareSave({
            confirmReplace: true, expectedVersion: conflict.current.version,
            ...(conflict.payload.id ? { id: conflict.payload.id, action: 'update' } : {}),
          }), 'primary', { disabled: busy, 'data-testid': 'agy-lab-memory-confirm-replace' }),
          btn(txt('取消', 'Cancel'), () => { conflict = null; render(); }, 'ghost', { disabled: busy })));
    }

    function visibleMemories() {
      if (filter === 'all') return memories;
      const session = activeSession();
      return memories.filter(memory => filter === 'personal'
        ? memory.scopeKind === 'personal'
        : memory.scopeKind === 'project' && memory.scopeId === (session?.projectId || ''));
    }

    function renderMemory(memory) {
      const forgetting = forgetConfirm?.id === memory.id;
      const actionButtons = [btn(txt('编辑', 'Edit'), () => beginEdit(memory), 'ghost', {
        disabled: busy, 'data-testid': `agy-lab-memory-edit-${memory.id}`,
      })];
      if (memory.state === 'disabled') {
        actionButtons.push(btn(txt('启用', 'Enable'), () => void directAction(memory, 'enable'), 'ghost', { disabled: busy }));
      } else if (memory.state === 'active') {
        actionButtons.push(btn(txt('停用', 'Disable'), () => void directAction(memory, 'disable'), 'ghost', { disabled: busy }));
      }
      if (forgetting) {
        let removeSource = false;
        const checkbox = el('input', { type: 'checkbox', disabled: busy, onChange: event => { removeSource = Boolean(event.target?.checked); } });
        actionButtons.push(el('label', { className: 'agy-lab-memory-check' }, checkbox, txt('同时删除来源消息', 'Also delete source messages')),
          btn(txt('确认忘记', 'Confirm forget'), () => void directAction(memory, 'forget', { removeSource }), 'primary', {
            disabled: busy, 'data-testid': `agy-lab-memory-forget-confirm-${memory.id}`,
          }),
          btn(txt('取消', 'Cancel'), () => { forgetConfirm = null; render(); }, 'ghost', { disabled: busy }));
      } else {
        actionButtons.push(btn(txt('忘记', 'Forget'), () => { forgetConfirm = { id: memory.id }; render(); }, 'ghost', {
          disabled: busy, 'data-testid': `agy-lab-memory-forget-${memory.id}`,
        }));
      }
      return el('li', { className: 'agy-lab-memory-item', 'data-testid': `agy-lab-memory-item-${memory.id}`, 'data-state': memory.state },
        el('div', { className: 'agy-lab-memory-item-head' },
          el('strong', null, memory.topicKey),
          el('span', { className: 'agy-lab-memory-scope' }, scopeLabel(memory)),
          el('span', { className: 'agy-lab-memory-state' }, memory.state === 'active' ? txt('生效中', 'Active') : memory.state === 'expired' ? txt('已到期', 'Expired') : txt('已停用', 'Disabled'))),
        el('div', { className: 'agy-lab-memory-item-content' }, memory.content),
        memory.expiresAt ? el('div', { className: 'agy-lab-memory-item-meta' }, txt('到期日', 'Expires') + ' · ' + String(memory.expiresAt).slice(0, 10)) : null,
        el('div', { className: 'agy-lab-memory-line' }, ...actionButtons));
    }

    function render() {
      if (destroyed) return;
      const storage = state?.storage || null;
      const children = [
        el('div', { className: 'agy-lab-memory-head' },
          el('h3', { className: 'agy-lab-memory-title' }, txt('长期记忆', 'Long-term memory')),
          storage?.kind === 'sqlite' && !adding && btn(txt('添加记忆', 'Add memory'), () => {
            adding = true;
            setStatus('');
            render();
            root.querySelector?.('textarea')?.focus();
          }, 'secondary', { disabled: busy, 'data-testid': 'agy-lab-memory-add' })),
        el('p', { className: 'agy-lab-memory-subtitle' }, txt(
          '让 Bot 在以后的对话里沿用你的偏好，例如“先说结论”。项目记忆只在对应项目中使用。确认保存后，下次提问生效。',
          'Remember preferences such as “Lead with the answer” across chats. Project memories apply only in that project. Confirm to use a memory from your next question.')),
        el('div', { className: 'agy-lab-status', role: 'status', hidden: !status, 'data-testid': 'agy-lab-memory-status' }, status),
      ];
      if (storage?.kind === 'sqlite') {
        children.push(renderPending() || renderConflict() || renderForm(storage));
        const filterSelect = el('select', { className: 'agy-lab-select', 'aria-label': txt('筛选记忆', 'Filter memory'), disabled: busy, onChange: event => { filter = event.target?.value || 'all'; render(); } },
          el('option', { value: 'all', selected: filter === 'all' }, txt('全部', 'All')),
          el('option', { value: 'personal', selected: filter === 'personal' }, txt('个人', 'Personal')),
          el('option', { value: 'project', selected: filter === 'project' }, txt('当前项目', 'Current project')));
        const items = visibleMemories();
        if (memories.length) children.push(el('div', { className: 'agy-lab-memory-list-head' }, el('span', null, `${txt('已保存的记忆', 'Saved memories')} · ${items.length}`), filterSelect));
        if (memories.length) children.push(items.length
          ? el('ul', { className: 'agy-lab-memory-list', 'data-testid': 'agy-lab-memory-list' }, ...items.map(renderMemory))
          : el('div', { className: 'agy-lab-empty', 'data-testid': 'agy-lab-memory-empty' }, txt('暂无匹配的记忆', 'No matching memories')));
      }
      const banner = storageBanner(storage);
      if (storage?.kind === 'sqlite') children.push(renderSessionArea());
      if (banner && storage?.kind === 'sqlite' && !backupConfirm && !storage.backupWarning && !storage.sizeWarning) {
        children.push(el('details', { className: 'agy-lab-memory-session' },
          el('summary', null, txt('旧版聊天备份', 'Previous chat backup')), banner));
      } else if (banner) children.push(banner);
      root.replaceChildren(...children.filter(Boolean));
    }

    render();
    void load();
    return {
      refresh: load,
      destroy() {
        destroyed = true;
        loadSeq += 1;
        root.remove?.();
      },
    };
  }

  Object.assign(ui, { mountBotMemoryPanel });
})();
