'use strict';

// Sub-views for the native AGY React workspace: ClonesDrawer, SettingsView, and TasksBridgeView.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { cleanError } = ui;

  function createNativeWorkspaceViews({ R, h, B, Icon, isReactComponent }) {
    const { Uy, HC, IC, JC, kT, lT, mT, nT, XP, TP, UP, VP, k0: NativeK0 } = B;
    const isComp = typeof isReactComponent === 'function'
      ? isReactComponent
      : c => typeof c === 'function' || Boolean(c && typeof c === 'object' && (c.$$typeof === Symbol.for('react.memo') || c.$$typeof === Symbol.for('react.forward_ref')));
    const hasNativeMenu = isComp(kT) && isComp(lT) && isComp(mT) && isComp(nT);
    const hasNativePopover = isComp(HC) && isComp(IC) && isComp(JC);

    function NativeMenuSelect({
      value = '', options = [], placeholder = '', ariaLabel = '', title = '',
      placement = 'bottom-start', disabled = false, testId = '', onChange = null,
    }) {
      const [open, setOpen] = R.useState(false);
      const active = options.find(opt => String(opt.value ?? '') === String(value ?? ''));
      const trigger = h('button', {
        type: 'button', className: 'agy-lab-menu-trigger', disabled,
        'aria-haspopup': 'listbox', 'aria-expanded': open,
        'aria-label': ariaLabel || title || undefined, title: title || undefined,
        'data-testid': testId || undefined,
        onClick: (hasNativeMenu || hasNativePopover) ? undefined : () => setOpen(v => !v),
      },
        h('span', { className: active ? 'agy-lab-menu-label' : 'agy-lab-menu-label agy-lab-menu-placeholder' },
          active ? active.label : placeholder),
        active?.meta ? h('span', { className: 'agy-lab-menu-meta' }, String(active.meta)) : null,
        Icon('keyboard_arrow_down', 14, { className: 'agy-lab-menu-chev' }));
      if (hasNativeMenu) {
        if (disabled) return trigger;
        return h(kT, null,
          h(lT, { asChild: true }, trigger),
          h(mT, {
            align: String(placement).endsWith('end') ? 'end' : 'start',
            className: 'min-w-44 max-h-80 overflow-y-auto',
          }, ...options.map(opt => h(nT, {
            key: String(opt.value ?? ''),
            selected: String(opt.value ?? '') === String(value ?? ''),
            disabled: Boolean(opt.disabled),
            description: [opt.sub, opt.meta].filter(Boolean).join(' · ') || undefined,
            onClick: () => { if (!opt.disabled) onChange?.(opt.value); },
          }, opt.label))));
      }
      const body = h('div', { className: 'agy-lab-menu-list', role: 'listbox', 'aria-label': ariaLabel || title || undefined },
        ...options.map(opt => {
          const selected = String(opt.value ?? '') === String(value ?? '');
          return h('button', {
            key: String(opt.value ?? ''), type: 'button', className: 'agy-lab-menu-item',
            role: 'option', 'aria-selected': selected, disabled: Boolean(opt.disabled),
            title: opt.title || opt.label || undefined,
            onClick: () => { if (opt.disabled) return; setOpen(false); onChange?.(opt.value); },
          },
            h('span', { className: 'agy-lab-menu-item-main' },
              h('span', { className: 'agy-lab-menu-item-label' }, opt.label),
              opt.sub ? h('span', { className: 'agy-lab-menu-item-sub' }, opt.sub) : null),
            opt.meta ? h('span', { className: 'agy-lab-menu-item-meta' }, String(opt.meta)) : null,
            selected ? h('span', { className: 'agy-lab-menu-check', 'aria-hidden': true }, Icon('check', 14)) : null);
        }));
      if (hasNativePopover) {
        return h(HC, { open, onOpenChange: next => setOpen(Boolean(next)), placement, disableMobileSheet: false },
          h(IC, { asChild: true }, trigger),
          h(JC, { className: 'pt-popover-card agy-lab-menu-popover', role: 'dialog' }, body));
      }
      return h('div', { className: 'agy-lab-menu-wrap' }, trigger,
        open ? h('div', { className: 'agy-lab-menu-popover agy-lab-menu-popover-fallback', 'data-placement': placement }, body) : null);
    }

    function ToolTraceBlock({ trace, api: labApi, txt }) {
      const count = trace.length;
      const rows = trace.map((t, idx) => {
        const detail = t.summary && (!t.ok || t.summary !== 'ok') ? String(t.summary) : '';
        const pending = t.ok === null;
        return h('div', { key: `${t.name}-${idx}`, className: 'agy-lab-tool-row', 'data-ok': pending ? 'pending' : String(Boolean(t.ok)) },
          h('div', { className: 'agy-lab-tool-row-main' },
            Icon(pending ? 'build' : (t.ok ? 'check_circle' : 'error'), 14, { className: 'agy-lab-tool-row-ico' }),
            h('span', { className: 'agy-lab-tool-row-name' }, t.name),
            t.argsSummary ? h('span', { className: 'agy-lab-tool-row-args', title: t.argsSummary }, t.argsSummary) : null,
            t.cloneId ? h('span', { className: 'agy-lab-tool-row-clone' }, t.cloneId) : null,
            t.cloneId && typeof labApi?.cloneFocus === 'function'
              ? h(Uy, { variant: 'ghost', size: 'sm', type: 'button', onClick: () => { void Promise.resolve(labApi.cloneFocus(t.cloneId)).catch(() => {}); } }, txt('打开', 'Open'))
              : null),
          detail ? h('div', { className: 'agy-lab-tool-row-summary', title: detail }, detail) : null);
      });
      if (isComp(NativeK0)) {
        return h('div', { className: 'agy-lab-tool-details-wrap' },
          h(NativeK0, {
            defaultExpanded: false,
            trigger: expanded => h('span', { className: 'pt-subws-k0-think', 'data-expanded': expanded ? 'true' : 'false' },
              Icon('build', 13), h('span', null, txt(`已执行 ${count} 个操作`, `${count} actions`))),
          }, h('div', { className: 'agy-lab-tool-list' }, ...rows)));
      }
      return h('details', { className: 'agy-lab-tool-details' },
        h('summary', { className: 'pt-subws-k0-think' }, Icon('build', 13),
          h('span', null, txt(`已执行 ${count} 个操作`, `${count} actions`))),
        h('div', { className: 'agy-lab-tool-list' }, ...rows));
    }

    function SessionPicker({ disabled = false, sessions = [], activeSessionId = '', api, txt, onRefresh, onSwitch = null, onDelete = null, onSearch = null }) {
      const [open, setOpen] = R.useState(false);
      const list = sessions.length ? sessions : [{ id: 'default', title: txt('新对话', 'New chat') }];
      const active = list.find(s => s.id === activeSessionId) || list[0];
      const triggerProps = {
        type: 'button',
        className: 'agy-lab-session-trigger', disabled,
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-label': txt('切换对话', 'Switch conversation'),
        title: active.title,
        'data-testid': 'agy-lab-bot-session-trigger',
      };
      const triggerContent = [
        h('span', { key: 'label', className: 'agy-lab-session-trigger-label' }, active.title || txt('新对话', 'New chat')),
        Icon('keyboard_arrow_down', 14, { key: 'chev', className: 'agy-lab-session-trigger-chev' }),
      ];
      const trigger = hasNativePopover
        ? h('button', triggerProps, ...triggerContent)
        : h('button', { ...triggerProps, onClick: () => setOpen(v => !v) }, ...triggerContent);
      const searchActions = onSearch
        ? h('div', { className: 'agy-lab-session-search-actions' },
            h('button', {
              type: 'button', className: 'agy-lab-session-search-action',
              'data-testid': 'agy-lab-bot-search-session',
              onClick: () => { setOpen(false); onSearch('session'); },
            }, txt('搜索本会话', 'Search this chat')),
            active?.projectId ? h('button', {
              type: 'button', className: 'agy-lab-session-search-action',
              'data-testid': 'agy-lab-bot-search-project',
              onClick: () => { setOpen(false); onSearch('project'); },
            }, txt('搜索本项目', 'Search this project')) : null)
        : null;
      const body = h('div', { className: 'agy-lab-session-popover-body' },
        searchActions,
        h('div', { className: 'agy-lab-session-list', role: 'listbox', 'aria-label': txt('对话列表', 'Conversations') },
        ...list.map(s => {
          const selected = s.id === activeSessionId;
          return h('div', {
            key: s.id,
            className: 'agy-lab-session-item',
            'data-selected': String(selected),
            'data-testid': `agy-lab-bot-session-${s.id}`,
          },
            h('button', {
              type: 'button',
              className: 'agy-lab-session-item-main',
              role: 'option',
              'aria-selected': selected,
              onClick: () => {
                setOpen(false);
                if (!selected) {
                  const action = onSwitch
                    ? Promise.resolve(onSwitch(s.id)).then(res => res?.state)
                    : Promise.resolve(api.botSwitchSession?.(s.id));
                  void action.then(next => onRefresh?.(next)).catch(() => {});
                }
              },
            },
              h('span', { className: 'agy-lab-session-item-title', title: s.title }, s.title || txt('新对话', 'New chat')),
              selected ? Icon('check', 14, { className: 'agy-lab-session-item-check' }) : null),
            (list.length > 1 || selected)
              ? h('button', {
                  type: 'button',
                  className: 'agy-lab-session-item-del',
                  'aria-label': txt('删除对话', 'Delete conversation'),
                  title: txt('删除对话', 'Delete conversation'),
                  'data-testid': `agy-lab-bot-session-del-${s.id}`,
                  onClick: e => {
                    e?.stopPropagation?.();
                    setOpen(false);
                    const action = onDelete
                      ? Promise.resolve(onDelete(s.id)).then(res => res?.state)
                      : Promise.resolve(api.botDeleteSession?.(s.id));
                    void action.then(next => onRefresh?.(next)).catch(() => {});
                  },
                }, Icon('close', 13))
              : null);
        })));
      if (hasNativePopover) {
        return h(HC, { open, onOpenChange: next => setOpen(Boolean(next)), placement: 'bottom-start', disableMobileSheet: false },
          h(IC, { asChild: true }, trigger),
          h(JC, { className: 'pt-popover-card agy-lab-session-popover', role: 'dialog' }, body));
      }
      return h('div', { className: 'agy-lab-session-wrap' },
        trigger,
        open ? h('div', { className: 'agy-lab-session-popover agy-lab-session-popover-fallback' }, body) : null);
    }

    function formatAlertMessage(ev, txt) {
      if (ev.type === 'quota_alert') {
        const pct = ev.remainingPercent == null ? '' : `${ev.remainingPercent}%`;
        const owner = ev.cloneLabel || ev.cloneId || ev.email || '';
        return txt(`额度预警：${owner} 剩余 ${pct}`, `Quota alert: ${owner} ${pct}`);
      }
      const who = ev.cloneName || ev.cloneId || '';
      const title = ev.title ? ` · ${ev.title}` : '';
      if (ev.type === 'task_failed') return txt(`任务失败：${who}${title}`, `Task failed: ${who}${title}`);
      if (ev.type === 'task_cancelled') return txt(`任务已取消：${who}${title}`, `Task cancelled: ${who}${title}`);
      if (ev.type === 'task_completed') return txt(`任务完成：${who}${title}`, `Task done: ${who}${title}`);
      return txt(`任务结束：${who}${title}`, `Task ended: ${who}${title}`);
    }

    function AlertStrip({ api, txt, events = [], onDismiss }) {
      const proactive = events.filter(ev => ev && (ev.type === 'quota_alert' || String(ev.type || '').startsWith('task_')));
      if (!proactive.length) return null;
      const latest = proactive[proactive.length - 1];
      const extra = proactive.length - 1;
      const message = formatAlertMessage(latest, txt);
      const tone = latest.type === 'quota_alert' ? 'warning' : (latest.type === 'task_failed' ? 'error' : 'info');
      return h('div', {
        className: 'agy-lab-bot-alerts',
        'data-tone': tone,
        'data-testid': 'agy-lab-bot-alerts',
        role: 'status',
      },
        Icon(tone === 'info' ? 'notifications' : 'warning', 14, { className: 'agy-lab-bot-alerts-ico' }),
        h('span', { className: 'agy-lab-bot-alerts-msg', title: message }, message),
        extra > 0 ? h('span', { className: 'agy-lab-bot-alerts-count' }, `+${extra}`) : null,
        latest.cloneId && typeof api.cloneFocus === 'function'
          ? h(Uy, {
              variant: 'ghost',
              size: 'sm',
              type: 'button',
              onClick: () => { void Promise.resolve(api.cloneFocus(latest.cloneId)).catch(() => {}); },
            }, txt('打开', 'Open'))
          : null,
        h(Uy, {
          variant: 'ghost',
          size: 'icon',
          type: 'button',
          tooltip: txt('忽略通知', 'Dismiss'),
          'aria-label': txt('忽略通知', 'Dismiss'),
          'data-testid': 'agy-lab-bot-alerts-dismiss',
          onClick: () => {
            void Promise.resolve(onDismiss?.()).catch(() => {});
          },
        }, Icon('close', 14)));
    }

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
            }, Icon('refresh', 15)),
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
                            h(Uy, { key: 'stop', variant: 'ghost', size: 'icon', type: 'button', tooltip: txt('停止', 'Stop'), 'aria-label': txt('停止', 'Stop'), onClick: () => void runAction(() => api.cloneStop(clone.id)) }, Icon('stop_circle', 15)),
                          ]
                        : [
                            h(Uy, { key: 'launch', variant: 'primary', size: 'sm', type: 'button', disabled: busy, onClick: () => void runAction(() => api.cloneLaunch(clone.id, email || undefined)) }, txt('启动', 'Launch')),
                            h(Uy, { key: 'del', variant: 'ghost', size: 'icon', type: 'button', tooltip: txt('删除', 'Delete'), 'aria-label': txt('删除', 'Delete'), disabled: busy, onClick: () => void runAction(() => api.cloneDelete(clone.id)) }, Icon('delete', 15)),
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
      const modeDef = fields.find(def => def.key === 'mode');
      const [mode, setMode] = R.useState(modeDef ? String(ch.mode || 'webhook') : '');
      R.useEffect(() => {
        if (modeDef && ch.mode) setMode(String(ch.mode));
      }, [ch.mode]);
      const visibleFields = fields.filter(def => !Array.isArray(def.modes) || !def.modes.length || !mode || def.modes.includes(mode));
      const toggle = isComp(XP)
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
        ...visibleFields.map(def => {
          const control = def.type === 'select'
            ? h('select', {
                key: def.key,
                className: 'agy-lab-input',
                value: draftRef.current[def.key] ?? (def.key === 'mode' ? mode : String(def.value ?? def.options?.[0]?.value ?? '')),
                onChange: e => {
                  const val = e.target?.value ?? '';
                  draftRef.current[def.key] = val;
                  if (def.key === 'mode') setMode(val);
                },
              }, ...(def.options || []).map(opt => h('option', { key: opt.value, value: opt.value }, opt.label)))
            : h('input', {
                key: def.key,
                type: def.secret ? 'password' : 'text',
                className: 'agy-lab-input',
                placeholder: def.secret
                  ? (ch[def.placeholderKey] ? txt('已保存', 'Saved') : def.placeholder)
                  : def.placeholder,
                onChange: e => { draftRef.current[def.key] = e.target?.value ?? ''; },
              });
          return h('label', { key: def.key, className: 'agy-lab-channel-field' },
            h('span', { className: 'agy-lab-channel-label' }, def.label),
            control);
        }),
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
                if (Array.isArray(def.modes) && def.modes.length > 0 && mode && !def.modes.includes(mode)) continue;
                const raw = String(draftRef.current[def.key] ?? '').trim();
                if (def.secret) { if (raw) patch[def.key] = raw; }
                else if (Array.isArray(ch[def.key])) patch[def.key] = raw ? raw.split(/[,\s]+/).filter(Boolean) : [];
                else if (raw) patch[def.key] = raw;
              }
              if (modeDef) patch.mode = mode;
              void api.botChannelSave(type, patch)
                .then(() => { onStatus(`${title} ✓`); return onRefresh(); })
                .catch(e => onStatus(cleanError(e)));
            },
          }, txt('保存', 'Save'))));
      const trigger = h('span', { className: 'agy-lab-channel-trigger' },
        h('span', { className: 'agy-lab-clone-dot', style: { background: ch.connected ? 'var(--lab-success)' : 'var(--lab-muted)' } }),
        h('span', { className: 'agy-lab-channel-name' }, title));
      const collapsible = isComp(NativeK0)
        ? h(NativeK0, { defaultExpanded: Boolean(ch.enabled), trigger: () => trigger }, form)
        : h('details', { className: 'agy-lab-tool-details' }, h('summary', null, trigger), form);
      const headerRow = isComp(UP)
        ? h(UP, {
            label: title,
            description: ch.connected ? txt('已连接', 'Connected') : (ch.lastError || txt('未连接', 'Not connected')),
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
      const memoryHostRef = R.useRef(null);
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
      R.useEffect(() => {
        const node = memoryHostRef.current;
        if (!node || typeof ui.mountBotMemoryPanel !== 'function') return undefined;
        const handle = ui.mountBotMemoryPanel(node, {
          api, txt,
          onSessionCreated: next => { onSaved?.(next); onBack?.(); },
          onChanged: () => { void refreshChannels(); },
        });
        return () => { try { handle?.destroy?.(); } catch { /* ignore */ } };
      }, [api]);

      async function saveConfig(patch) {
        try {
          const next = await api.botConfig(patch);
          onSaved?.(next);
          setStatus(txt('已保存', 'Saved'));
        } catch (error) { setStatus(cleanError(error)); }
      }

      const autoToggle = isComp(XP)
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
        isComp(UP)
          ? h(UP, {
              key: 'notify',
              label: txt('任务完成通知', 'Task completed alerts'),
              description: txt('分身完成任务时主动提醒', 'Notify when a clone finishes a task'),
              rightElement: autoToggle,
            })
          : h('div', { key: 'notify', className: 'agy-lab-setting-row' }, h('span', null, txt('任务完成通知', 'Task completed alerts')), autoToggle),
        isComp(UP)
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
        isComp(UP)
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
      const autoCardBody = isComp(TP)
        ? h(TP, null, ...automationRows)
        : h('div', { className: 'agy-lab-card' }, ...automationRows);
      const autoBlock = isComp(VP)
        ? h(VP, { title: txt('通知与执行', 'Automation'), defaultCollapsed: false }, autoCardBody)
        : autoCardBody;

      const tgFields = [
        { key: 'token', label: 'Bot Token', secret: true, placeholderKey: 'hasToken', placeholder: '123456:ABC…' },
        { key: 'allowedSenders', label: txt('允许的发送者 ID', 'Allowed sender IDs'), placeholder: '123456789' },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: '123456789' },
      ];
      const fsFields = [
        { key: 'mode', type: 'select', label: txt('接入模式', 'Mode'), options: [
          { value: 'ws', label: txt('长连接（WebSocket）', 'Long connection (WebSocket)') },
          { value: 'webhook', label: 'Webhook' },
          { value: 'open-app', label: txt('本地回调（HTTP）', 'Local HTTP callback') },
        ] },
        { key: 'webhookUrl', label: 'Webhook URL', placeholder: 'https://open.feishu.cn/...', modes: ['webhook'] },
        { key: 'secret', label: txt('签名密钥', 'Webhook secret'), secret: true, placeholderKey: 'hasSecret', placeholder: txt('可选', 'Optional'), modes: ['webhook'] },
        { key: 'appId', label: 'App ID', placeholder: 'cli_xxx', modes: ['ws', 'open-app'] },
        { key: 'appSecret', label: 'App Secret', secret: true, placeholderKey: 'hasAppSecret', placeholder: 'cli_xxx', modes: ['ws', 'open-app'] },
        { key: 'verificationToken', label: 'Verification Token', secret: true, placeholderKey: 'hasVerificationToken', placeholder: txt('事件校验', 'Verify'), modes: ['open-app'] },
        { key: 'listenPort', label: txt('本地端口（0 关闭）', 'Port (0 off)'), placeholder: '0', modes: ['open-app'] },
        { key: 'allowedSenders', label: txt('允许的 open_id', 'Allowed open_ids'), placeholder: 'ou_xxx', modes: ['ws', 'open-app'] },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: 'oc_xxx', modes: ['ws', 'open-app'] },
      ];
      const chMap = channels.channels || {};
      const channelCards = [
        h(ChannelEditor, { key: 'telegram', type: 'telegram', title: 'Telegram', fields: tgFields, ch: chMap.telegram || {}, api, txt, onStatus: setStatus, onRefresh: refreshChannels }),
        h(ChannelEditor, { key: 'feishu', type: 'feishu', title: txt('飞书 / Lark', 'Feishu / Lark'), fields: fsFields, ch: chMap.feishu || {}, api, txt, onStatus: setStatus, onRefresh: refreshChannels }),
      ];
      const channelsInner = isComp(TP)
        ? h(TP, null, ...channelCards)
        : h('div', { className: 'agy-lab-channels-card' }, ...channelCards);
      const channelsBlock = isComp(VP)
        ? h(VP, { title: txt('远程通道', 'Remote channels'), defaultCollapsed: false }, channelsInner)
        : channelsInner;
      return h('section', { className: 'agy-lab-main-view agy-lab-bot-scroll' },
        h('div', { className: 'agy-lab-view-head' },
          h('h2', { className: 'agy-lab-view-title' }, txt('Bot 设置', 'Bot settings')),
          h(Uy, { variant: 'ghost', size: 'sm', type: 'button', onClick: onBack }, Icon('arrow_back', 14), h('span', null, txt('返回对话', 'Back to chat')))),
        status ? h('div', { className: 'agy-lab-status', role: 'status' }, status) : null,
        h('div', { className: 'agy-lab-settings-stack' },
          h('div', { ref: memoryHostRef, 'data-testid': 'agy-lab-native-memory-host' }), autoBlock, channelsBlock));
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

    return { ClonesDrawer, SettingsView, TasksBridgeView, SessionPicker, AlertStrip, NativeMenuSelect, ToolTraceBlock };
  }

  Object.assign(ui, { createNativeWorkspaceViews });
})();
