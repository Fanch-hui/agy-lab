'use strict';

// Sub-views for the native AGY React workspace: ClonesDrawer, SettingsView, and TasksBridgeView.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { cleanError } = ui;

  function createNativeWorkspaceViews({ R, h, B, Icon, NativeMenuSelect }) {
    const { Uy, XP, TP, UP, k0: NativeK0 } = B;

    function ClonesDrawer({ api, txt, clones, accounts, quotaMap, subscriptions, supported, onRefresh }) {
      const [createOpen, setCreateOpen] = R.useState(false);
      const [busy, setBusy] = R.useState(false);
      const [status, setStatus] = R.useState('');
      const [name, setName] = R.useState('');
      const [createGoogle, setCreateGoogle] = R.useState('');
      const [createChatgpt, setCreateChatgpt] = R.useState('');

      async function runAction(fn) {
        if (busy) return;
        setBusy(true);
        setStatus('');
        try {
          await fn();
          await onRefresh?.();
        } catch (error) {
          await onRefresh?.();
          setStatus(cleanError(error));
        } finally {
          setBusy(false);
        }
      }

      const googleOptions = (selected, runningCloneId) => accounts.map(acct => {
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

      const subscriptionOptions = selected => {
        const active = subscriptions.find(a => a.active);
        const label = a => a.account?.email || a.account?.name || a.id.slice(0, 8);
        const list = [{
          value: '',
          label: txt('跟随主体', 'Follow master') + (active ? ' · ' + label(active) : ''),
        }];
        for (const a of subscriptions) {
          const ready = a.status === 'connected' && a.sharing;
          list.push({
            value: a.id,
            label: label(a),
            meta: ready ? '' : txt('未授权', 'Auth needed'),
            disabled: !ready,
          });
        }
        if (selected && !subscriptions.some(a => a.id === selected)) {
          list.push({ value: selected, label: txt('不可用，请重选', 'Unavailable'), disabled: true });
        }
        return list;
      };

      async function handleCreate() {
        const trimmed = name.trim();
        if (!trimmed) return;
        await runAction(async () => {
          await api.cloneCreate({
            name: trimmed,
            preferredGoogleEmail: createGoogle || undefined,
            preferredChatgptAccountId: createChatgpt || null,
          });
          setName('');
          setCreateGoogle('');
          setCreateChatgpt('');
          setCreateOpen(false);
        });
      }

      return h('aside', { className: 'agy-lab-rail', 'data-testid': 'agy-lab-clones-section' },
        h('div', { className: 'agy-lab-rail-head' },
          h('span', { className: 'agy-lab-rail-title' }, txt('分身', 'Clones')),
          h('div', { className: 'agy-lab-rail-actions' },
            h(Uy, {
              variant: 'ghost',
              size: 'icon',
              type: 'button',
              tooltip: txt('同步历史与配置', 'Sync history & config'),
              'aria-label': txt('同步', 'Sync'),
              onClick: () => void runAction(async () => {
                const res = await api.cloneSyncHistory?.();
                if (res) setStatus(txt(`同步 +${res.updated?.length || 0}`, `Synced +${res.updated?.length || 0}`));
              }),
            }, Icon('sync', 15)),
            h(Uy, {
              variant: 'ghost',
              size: 'icon',
              type: 'button',
              tooltip: txt('新建分身', 'New clone'),
              'aria-label': txt('新建分身', 'New clone'),
              'aria-expanded': createOpen,
              'data-testid': 'agy-lab-clone-add-toggle',
              disabled: supported === false,
              onClick: () => setCreateOpen(v => !v),
            }, Icon(createOpen ? 'close' : 'add', 15)))),
        status ? h('div', { className: 'agy-lab-status', role: 'status' }, status) : null,
        createOpen ? h('div', { className: 'agy-lab-rail-create' },
          h('input', {
            type: 'text',
            className: 'agy-lab-input',
            placeholder: txt('分身名称', 'Clone name'),
            maxLength: 32,
            value: name,
            onChange: e => setName(e.target?.value ?? ''),
          }),
          h(NativeMenuSelect, {
            value: createGoogle,
            options: googleOptions(createGoogle, null),
            placeholder: txt('选择 Google 账号', 'Google account'),
            placement: 'bottom-start',
            onChange: val => setCreateGoogle(val),
          }),
          subscriptions.length > 1 ? h(NativeMenuSelect, {
            value: createChatgpt,
            options: subscriptionOptions(createChatgpt),
            placeholder: txt('ChatGPT 账号', 'ChatGPT account'),
            placement: 'bottom-start',
            onChange: val => setCreateChatgpt(val),
          }) : null,
          h('div', { className: 'agy-lab-rail-create-actions' },
            h(Uy, { variant: 'primary', size: 'sm', type: 'button', disabled: busy || !name.trim(), onClick: () => void handleCreate() }, txt('创建', 'Create')),
            h(Uy, { variant: 'ghost', size: 'sm', type: 'button', onClick: () => setCreateOpen(false) }, txt('取消', 'Cancel')))) : null,
        !clones.length
          ? h('div', { className: 'agy-lab-rail-empty' }, txt('暂无分身，点右上角 + 新建。', 'No clones yet. Click + to create one.'))
          : h('div', { className: 'agy-lab-rail-list' },
              ...clones.map(clone => {
                const email = clone.running ? clone.leasedEmail : clone.preferredGoogleEmail;
                const showChatgpt = subscriptions.length > 1 || Boolean(clone.preferredChatgptAccountId);
                return h('div', { key: clone.id, className: 'agy-lab-clone-card', 'data-clone-id': clone.id },
                  h('div', { className: 'agy-lab-clone-head' },
                    h('div', { className: 'agy-lab-clone-id' },
                      h('span', { className: 'agy-lab-clone-dot', style: { background: clone.color || '#3b82f6' } }),
                      h('span', { className: 'agy-lab-clone-name', title: clone.name }, clone.name),
                      h('span', { className: 'agy-lab-clone-status-dot', 'data-running': String(Boolean(clone.running)) })),
                    h('div', { className: 'agy-lab-clone-acts' },
                      clone.running
                        ? [
                            typeof api.cloneFocus === 'function'
                              ? h(Uy, { key: 'open', variant: 'ghost', size: 'sm', type: 'button', onClick: () => void runAction(() => api.cloneFocus(clone.id)) }, txt('打开', 'Open'))
                              : null,
                            h(Uy, { key: 'stop', variant: 'ghost', size: 'icon', type: 'button', tooltip: txt('停止', 'Stop'), 'aria-label': txt('停止', 'Stop'), onClick: () => void runAction(() => api.cloneStop(clone.id)) }, Icon('stop', 15)),
                          ]
                        : [
                            h(Uy, { key: 'launch', variant: 'primary', size: 'sm', type: 'button', disabled: busy, onClick: () => void runAction(() => api.cloneLaunch(clone.id, email || undefined)) }, txt('启动', 'Launch')),
                            h(Uy, { key: 'del', variant: 'ghost', size: 'icon', type: 'button', tooltip: txt('删除', 'Delete'), 'aria-label': txt('删除', 'Delete'), disabled: busy, onClick: () => void runAction(() => api.cloneDelete(clone.id)) }, Icon('delete_outline', 15)),
                          ])),
                  h(NativeMenuSelect, {
                    value: email || '',
                    options: googleOptions(email || '', clone.id),
                    placeholder: txt('选择 Google 账号', 'Google account'),
                    placement: 'bottom-start',
                    onChange: nextEmail => {
                      if (!nextEmail) return;
                      void runAction(async () => {
                        if (clone.running) await api.cloneSwitchAccount(clone.id, nextEmail);
                        else await api.cloneUpdate(clone.id, { preferredGoogleEmail: nextEmail });
                      });
                    },
                  }),
                  showChatgpt ? h(NativeMenuSelect, {
                    value: clone.preferredChatgptAccountId || '',
                    options: subscriptionOptions(clone.preferredChatgptAccountId || ''),
                    placeholder: txt('跟随主体', 'Follow master'),
                    placement: 'bottom-start',
                    onChange: val => void runAction(() => api.cloneUpdate(clone.id, { preferredChatgptAccountId: val || null })),
                  }) : null);
              })));
    }

    function ChannelEditor({ type, title, fields, ch, api, txt, onStatus, onRefresh }) {
      const draftRef = R.useRef({});
      const toggle = typeof XP === 'function'
        ? h(XP, {
            checked: Boolean(ch.enabled),
            'aria-label': title,
            onCheckedChange: val => {
              void api.botChannelToggle(type, val).then(() => onRefresh()).catch(e => onStatus(cleanError(e)));
            },
          })
        : h('input', {
            type: 'checkbox',
            checked: Boolean(ch.enabled),
            'aria-label': title,
            onChange: e => {
              void api.botChannelToggle(type, e.target?.checked).then(() => onRefresh()).catch(err => onStatus(cleanError(err)));
            },
          });
      const form = h('div', { className: 'agy-lab-channel-form' },
        ...fields.map(def => h('label', { key: def.key, className: 'agy-lab-channel-field' },
          h('span', { className: 'agy-lab-channel-label' }, def.label),
          h('input', {
            type: def.secret ? 'password' : 'text',
            className: 'agy-lab-input',
            placeholder: def.secret
              ? (ch[def.placeholderKey] ? txt('已保存', 'Saved') : def.placeholder)
              : def.placeholder,
            onChange: e => { draftRef.current[def.key] = e.target?.value ?? ''; },
          }))),
        h('div', { className: 'agy-lab-channel-actions' },
          h(Uy, {
            variant: 'ghost',
            size: 'sm',
            type: 'button',
            onClick: () => {
              onStatus(txt(`测试 ${title}…`, `Testing ${title}…`));
              void api.botChannelTest(type)
                .then(res => onStatus(`${title} ✓${res?.botUsername ? ` (@${res.botUsername})` : ''}`))
                .catch(e => onStatus(cleanError(e)));
            },
          }, txt('测试', 'Test')),
          h(Uy, {
            variant: 'secondary',
            size: 'sm',
            type: 'button',
            onClick: () => {
              const patch = {};
              for (const def of fields) {
                const raw = String(draftRef.current[def.key] ?? '').trim();
                if (def.secret) { if (raw) patch[def.key] = raw; }
                else if (Array.isArray(ch[def.key])) patch[def.key] = raw ? raw.split(/[,\s]+/).filter(Boolean) : [];
                else if (raw) patch[def.key] = raw;
              }
              void api.botChannelSave(type, patch)
                .then(() => { onStatus(`${title} ✓`); return onRefresh(); })
                .catch(e => onStatus(cleanError(e)));
            },
          }, txt('保存', 'Save'))));
      const trigger = h('span', { className: 'agy-lab-channel-trigger' },
        h('span', { className: 'agy-lab-clone-dot', style: { background: ch.connected ? 'var(--lab-success)' : 'var(--lab-muted)' } }),
        h('span', { className: 'agy-lab-channel-name' }, title));
      const collapsible = typeof NativeK0 === 'function'
        ? h(NativeK0, { defaultExpanded: Boolean(ch.enabled), trigger: () => trigger }, form)
        : h('details', { className: 'agy-lab-tool-details' }, h('summary', null, trigger), form);
      const headerRow = typeof UP === 'function'
        ? h(UP, {
            label: title,
            description: ch.connected ? txt('已连接', 'Connected') : txt('未连接', 'Not connected'),
            rightElement: toggle,
          })
        : h('div', { className: 'agy-lab-channel-head' },
            h('span', null, title),
            toggle);
      return h('div', { key: type, className: 'agy-lab-channel-card' }, headerRow, collapsible);
    }

    function SettingsView({ api, txt, botState, onBack, onSaved }) {
      const [channels, setChannels] = R.useState({ channels: { telegram: {}, feishu: {} }, audit: [] });
      const [status, setStatus] = R.useState('');
      const cfg = botState?.config || {};
      const autoNotify = cfg.autoNotifyEvents !== false;
      const threshold = String(cfg.quotaAlertThreshold ?? 0.1);
      const maxRounds = String(cfg.maxToolRounds ?? 6);

      async function refreshChannels() {
        try {
          const next = await api.botChannelsState?.();
          if (next) setChannels(next);
        } catch (error) { setStatus(cleanError(error)); }
      }
      R.useEffect(() => { void refreshChannels(); }, [api]);

      async function saveConfig(patch) {
        try {
          const next = await api.botConfig(patch);
          onSaved?.(next);
          setStatus(txt('已保存', 'Saved'));
        } catch (error) { setStatus(cleanError(error)); }
      }

      const autoToggle = typeof XP === 'function'
        ? h(XP, {
            checked: autoNotify,
            'aria-label': txt('任务完成通知', 'Task completed alerts'),
            onCheckedChange: val => void saveConfig({ autoNotifyEvents: val }),
          })
        : h('input', {
            type: 'checkbox',
            checked: autoNotify,
            'aria-label': txt('任务完成通知', 'Task completed alerts'),
            onChange: e => void saveConfig({ autoNotifyEvents: e.target?.checked }),
          });

      const automationRows = [
        typeof UP === 'function'
          ? h(UP, {
              key: 'notify',
              label: txt('任务完成通知', 'Task completed alerts'),
              description: txt('分身完成任务时主动提醒', 'Notify when a clone finishes a task'),
              rightElement: autoToggle,
            })
          : h('div', { key: 'notify', className: 'agy-lab-setting-row' }, h('span', null, txt('任务完成通知', 'Task completed alerts')), autoToggle),
        typeof UP === 'function'
          ? h(UP, {
              key: 'threshold',
              label: txt('低额度预警阈值', 'Low quota alert'),
              rightElement: h(NativeMenuSelect, {
                value: threshold,
                options: [{ value: '0.1', label: '10%' }, { value: '0.2', label: '20%' }, { value: '0.3', label: '30%' }],
                onChange: val => void saveConfig({ quotaAlertThreshold: Number(val) }),
              }),
            })
          : h('div', { key: 'threshold', className: 'agy-lab-setting-row' },
              h('span', null, txt('低额度预警阈值', 'Low quota alert')),
              h(NativeMenuSelect, {
                value: threshold,
                options: [{ value: '0.1', label: '10%' }, { value: '0.2', label: '20%' }, { value: '0.3', label: '30%' }],
                onChange: val => void saveConfig({ quotaAlertThreshold: Number(val) }),
              })),
        typeof UP === 'function'
          ? h(UP, {
              key: 'rounds',
              label: txt('最大工具轮次', 'Max tool rounds'),
              rightElement: h(NativeMenuSelect, {
                value: maxRounds,
                options: ['4', '6', '8', '12'].map(n => ({ value: n, label: n })),
                onChange: val => void saveConfig({ maxToolRounds: Number(val) }),
              }),
            })
          : h('div', { key: 'rounds', className: 'agy-lab-setting-row' },
              h('span', null, txt('最大工具轮次', 'Max tool rounds')),
              h(NativeMenuSelect, {
                value: maxRounds,
                options: ['4', '6', '8', '12'].map(n => ({ value: n, label: n })),
                onChange: val => void saveConfig({ maxToolRounds: Number(val) }),
              })),
      ];
      const autoBlock = typeof TP === 'function'
        ? h(TP, null, ...automationRows)
        : h('div', { className: 'agy-lab-card' }, ...automationRows);

      const tgFields = [
        { key: 'token', label: 'Bot Token', secret: true, placeholderKey: 'hasToken', placeholder: '123456:ABC…' },
        { key: 'allowedSenders', label: txt('允许的发送者 ID', 'Allowed sender IDs'), placeholder: '123456789' },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: '123456789' },
      ];
      const fsFields = [
        { key: 'mode', label: txt('模式（webhook / open-app）', 'Mode'), placeholder: 'webhook' },
        { key: 'webhookUrl', label: 'Webhook URL', placeholder: 'https://open.feishu.cn/...' },
        { key: 'secret', label: txt('签名密钥', 'Webhook secret'), secret: true, placeholderKey: 'hasSecret', placeholder: txt('可选', 'Optional') },
        { key: 'appId', label: 'App ID', placeholder: 'open-app' },
        { key: 'appSecret', label: 'App Secret', secret: true, placeholderKey: 'hasAppSecret', placeholder: 'open-app' },
        { key: 'verificationToken', label: 'Verification Token', secret: true, placeholderKey: 'hasVerificationToken', placeholder: txt('事件校验', 'Verify') },
        { key: 'listenPort', label: txt('本地端口（0 关闭）', 'Port (0 off)'), placeholder: '0' },
        { key: 'allowedSenders', label: txt('允许的 open_id', 'Allowed open_ids'), placeholder: 'ou_xxx' },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: 'oc_xxx' },
      ];
      const chMap = channels.channels || {};
      return h('section', { className: 'agy-lab-main-view agy-lab-bot-scroll' },
        h('div', { className: 'agy-lab-view-head' },
          h('h2', { className: 'agy-lab-view-title' }, txt('Bot 设置', 'Bot settings')),
          h(Uy, { variant: 'ghost', size: 'sm', type: 'button', onClick: onBack }, Icon('arrow_back', 14), h('span', null, txt('返回对话', 'Back to chat')))),
        status ? h('div', { className: 'agy-lab-status', role: 'status' }, status) : null,
        h('div', { className: 'agy-lab-settings-stack' },
          autoBlock,
          h('div', { className: 'agy-lab-channels-card' },
            h(ChannelEditor, { type: 'telegram', title: 'Telegram', fields: tgFields, ch: chMap.telegram || {}, api, txt, onStatus: setStatus, onRefresh: refreshChannels }),
            h(ChannelEditor, { type: 'feishu', title: txt('飞书 / Lark', 'Feishu / Lark'), fields: fsFields, ch: chMap.feishu || {}, api, txt, onStatus: setStatus, onRefresh: refreshChannels }))));
    }

    function TasksBridgeView({ api, lang, clones, onBack, txt }) {
      const hostRef = R.useRef(null);
      R.useEffect(() => {
        const node = hostRef.current;
        if (!node || typeof ui.mountBotTasksView !== 'function') return;
        const handle = ui.mountBotTasksView(node, { api, lang, getClones: () => clones });
        return () => { try { handle?.destroy?.(); } catch { /* ignore */ } };
      }, [api, lang]);
      return h('section', { className: 'agy-lab-main-view agy-lab-bot-scroll' },
        h('div', { className: 'agy-lab-view-head' },
          h('h2', { className: 'agy-lab-view-title' }, txt('任务', 'Tasks')),
          h(Uy, { variant: 'ghost', size: 'sm', type: 'button', onClick: onBack }, Icon('arrow_back', 14), h('span', null, txt('返回对话', 'Back to chat')))),
        h('div', { ref: hostRef, className: 'agy-lab-tasks-host' }));
    }

    return { ClonesDrawer, SettingsView, TasksBridgeView };
  }

  Object.assign(ui, { createNativeWorkspaceViews });
})();
