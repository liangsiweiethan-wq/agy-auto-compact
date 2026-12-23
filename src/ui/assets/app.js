(() => {
  'use strict';

  const STR = {
    en: {
      title: 'Auto Compact', refresh: 'Refresh', doctor: 'Doctor', langBtn: '中文',
      lsOk: 'LS: Connected', lsOff: 'LS: Disconnected', cdpOk: 'CDP: Connected', cdpOff: 'CDP: Fallback Off',
      sessionsTitle: 'Live Sessions', noSessions: 'No tracked sessions yet.', colId: 'Session', colUsage: 'Context',
      colState: 'State', colCount: 'Compactions', colActions: 'Actions', compact: 'Compact', whenIdle: 'When Idle',
      cancelGrace: 'Cancel', pause: 'Pause', resume: 'Resume', graceLeft: 'In {s}s',
      outboxTitle: 'Zero-Loss Outbox', noOutbox: 'Outbox is clean.', retry: 'Retry', copy: 'Copy', discard: 'Discard',
      settingsTitle: 'Settings (Auto-Save)', saving: 'Saving…', saved: 'Saved', saveErr: 'Save failed',
      mode: 'Mode', mode_idle: 'Idle Auto', mode_pre: 'Pre-Send Auto', mode_confirm: 'Confirm Before Send', mode_off: 'Off',
      pctThreshold: 'Percent Threshold (%)', tokThreshold: 'Token Threshold', focusPreset: 'Focus Preset',
      focusPrompt: 'Custom Focus Prompt', pre_none: 'None', pre_coding: 'Coding', pre_research: 'Research',
      pre_writing: 'Writing', pre_handoff: 'Handoff', pre_custom: 'Custom',
      notifyAuto: 'Notifications enabled', notifyRehydrate: 'Notify on rehydrate', notifyMulti: 'Warn on multi-compaction',
      notifyWatermark: 'Rehydrate watermark', advanced: 'Advanced Settings', idleGraceMs: 'Idle Grace (ms)',
      maxAuto: 'Max Auto Compactions (0 = unlimited)', capped: 'Capped', autoResend: 'Auto resend buffered prompt',
      transportMode: 'Transport Mode', persistWal: 'Persist Outbox WAL',
      handoffTitle: 'Handoff Brief & Telemetry', genHandoff: 'Generate Handoff Brief', noBrief: 'Click Generate or compact >=2 times to prepare a brief.',
      outcomesTitle: 'Recent Outcomes', noOutcomes: 'No recent events.', doctorTitle: 'Live Doctor Check',
      tokenTitle: 'Sidecar Auth Token Required', tokenBtn: 'Unlock', copied: 'Copied',
    },
    zh: {
      title: 'Auto Compact 自动压缩', refresh: '刷新', doctor: '诊断', langBtn: 'EN',
      lsOk: 'LS: 已连接', lsOff: 'LS: 未连接', cdpOk: 'CDP: 已连接', cdpOff: 'CDP: 回退未连接',
      sessionsTitle: '实时会话', noSessions: '暂无已追踪会话。', colId: '会话', colUsage: '上下文',
      colState: '状态', colCount: '压缩次数', colActions: '操作', compact: '立即压缩', whenIdle: '空闲压缩',
      cancelGrace: '取消', pause: '暂停', resume: '恢复', graceLeft: '{s}秒后',
      outboxTitle: '零丢失待发队列', noOutbox: '待发队列为空。', retry: '重试', copy: '复制', discard: '丢弃',
      settingsTitle: '设置（自动保存）', saving: '保存中…', saved: '已保存', saveErr: '保存失败',
      mode: '运行模式', mode_idle: '空闲自动', mode_pre: '发送前自动', mode_confirm: '发送前确认', mode_off: '关闭',
      pctThreshold: '百分比阈值 (%)', tokThreshold: 'Token 阈值', focusPreset: 'Focus 模板',
      focusPrompt: '自定义 Focus 提示', pre_none: '无', pre_coding: '编程', pre_research: '调研',
      pre_writing: '写作', pre_handoff: '交接', pre_custom: '自定义',
      notifyAuto: '启用通知', notifyRehydrate: '恢复上下文时通知', notifyMulti: '多次压缩交接提醒',
      notifyWatermark: '显示恢复水印', advanced: '高级设置', idleGraceMs: '空闲宽限 (ms)',
      maxAuto: '最大自动压缩次数（0=不限）', capped: '已达上限', autoResend: '压缩后自动重发草稿',
      transportMode: '传输策略', persistWal: '持久化待发 WAL',
      handoffTitle: '交接摘要与遥测', genHandoff: '生成交接摘要', noBrief: '点击生成或在压缩 >=2 次后自动准备交接摘要。',
      outcomesTitle: '近期结果日志', noOutcomes: '暂无记录。', doctorTitle: '实时自检',
      tokenTitle: '需要 Sidecar 访问令牌', tokenBtn: '解锁', copied: '已复制',
    },
  };

  const PRESETS = ['none', 'coding', 'research', 'writing', 'handoff', 'custom'];
  const MODES = [['idle-auto', 'mode_idle'], ['pre-send-auto', 'mode_pre'], ['confirm', 'mode_confirm'], ['off', 'mode_off']];
  const TRANSPORTS = ['auto', 'rpc', 'cdp'];
  const rootEl = document.getElementById('agy-ac-app');
  if (!rootEl) return;

  let state = { config: {}, sessions: [], outbox: [], recentOutcomes: [] };
  let confirmedCfg = {}, failedKeys = new Set();
  let doctorReport = null, handoffText = '', langOverride = '', manualToken = '', needsAuth = false, saveNote = '', saveTimer = null, pendingPatch = null, inFlightPatch = null, saveInFlight = false, cfgMutationSeq = 0, lastLang = '', cfgInit = false;
  const hdrEl = document.createElement('div'), authEl = document.createElement('div'), sessEl = document.createElement('div');
  const obEl = document.createElement('div'), cfgEl = document.createElement('div'), telEl = document.createElement('div');
  rootEl.replaceChildren(hdrEl, authEl, sessEl, obEl, cfgEl, telEl);
  try { manualToken = new URLSearchParams(location.search).get('token') || sessionStorage.getItem('agy_ac_tok') || ''; } catch {}

  const locale = () => (String(langOverride || state.config?.language || document.documentElement.lang || navigator.language || 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en');
  const t = (k, vars) => {
    let s = (STR[locale()] && STR[locale()][k]) || STR.en[k] || k;
    if (vars) for (const [x, y] of Object.entries(vars)) s = s.replaceAll('{' + x + '}', String(y ?? ''));
    return s;
  };
  const el = (tag, cls, txt, attrs) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null && txt !== '') n.textContent = String(txt);
    if (attrs) for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v));
    return n;
  };
  const btn = (lbl, cls, fn, primary, tid) => {
    const b = el('button', cls || 'agy-ac-btn', lbl, { type: 'button', ...(primary ? { 'data-primary': 'true' } : {}), ...(tid ? { 'data-testid': 'agy-ac-' + tid } : {}) });
    b.addEventListener('click', () => fn(b));
    return b;
  };
  const fmtUsage = u => {
    if (!u || typeof u !== 'object') return '--';
    const hasT = Number.isFinite(u.usedTokens) && u.usedTokens >= 0, hasM = Number.isFinite(u.maxTokens) && u.maxTokens > 0;
    const pct = Number.isFinite(u.usedPercent) ? u.usedPercent : (hasT && hasM ? (u.usedTokens / u.maxTokens) * 100 : null), p = [];
    if (pct !== null && Number.isFinite(pct)) p.push(`${Math.round(pct * 10) / 10}%`);
    if (hasT && hasM) p.push(`${Math.round(u.usedTokens / 1000)}k/${Math.round(u.maxTokens / 1000)}k`);
    else if (hasT) p.push(`${Math.round(u.usedTokens / 1000)}k`);
    return p.length ? p.join(' \u00B7 ') : '--';
  };
  const asArr = raw => (Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.entries(raw).map(([cascadeId, v]) => ({ cascadeId, ...(v || {}) })) : []));
  const graceSec = s => (Number.isFinite(s.graceExpiresAt) ? Math.max(0, Math.ceil((s.graceExpiresAt - Date.now()) / 1000)) : (s.graceRemainingMs > 0 ? Math.ceil(s.graceRemainingMs / 1000) : 0));

  async function apiFetch(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (manualToken) headers['X-Sidecar-Token'] = manualToken;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const init = { method: opts.method || 'GET', headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}), ...(ac ? { signal: ac.signal } : {}) };
    const rawP = typeof window.sidecar?.fetch === 'function' ? window.sidecar.fetch(path, init) : fetch(path, init);
    const reqP = Promise.resolve(rawP).then(async res => {
      const status = typeof res?.status === 'number' ? res.status : (res?.ok === false ? 500 : 200);
      const httpOk = res?.ok !== undefined ? Boolean(res.ok) : (status >= 200 && status < 300);
      let data = {};
      if (typeof res?.json === 'function') data = await res.json().catch(() => ({}));
      else if (typeof res?.text === 'function') { try { data = JSON.parse(await res.text()); } catch {} }
      else if (res && typeof res.body === 'object') data = res.body;
      return { status, httpOk, data };
    });
    const { status, httpOk, data } = await new Promise((resolve, reject) => {
      const toId = setTimeout(() => { try { ac?.abort(); } catch {} reject(new Error('timeout')); }, opts.timeoutMs || 10000);
      reqP.then(v => { clearTimeout(toId); resolve(v); }, e => { clearTimeout(toId); reject(e); });
    });
    if (status === 401) { needsAuth = true; render(); throw new Error('unauthorized'); }
    needsAuth = false;
    if (!httpOk || status >= 400) throw new Error(data?.error || 'http-' + status);
    return data;
  }

  const mergeCfg = (base, patch) => {
    const b = base || {}, p = patch || {};
    return { ...b, ...p, ...(p.notifications ? { notifications: { ...(b.notifications || {}), ...p.notifications } } : {}) };
  };
  const setSaveNote = (msg) => {
    saveNote = msg;
    const elS = rootEl.querySelector('[data-testid="agy-ac-save-status"]');
    if (elS) elS.textContent = saveNote;
  };

  const patchKeys = p => Object.entries(p || {}).flatMap(([k, v]) => (k === 'notifications' && v && typeof v === 'object' ? Object.keys(v).map(n => `notifications.${n}`) : [k]));
  async function refreshState() {
    const seq = cfgMutationSeq;
    try {
      const next = await apiFetch('/api/state');
      if (next && typeof next === 'object') {
        if (next.config) confirmedCfg = { ...next.config };
        if (cfgMutationSeq !== seq) next.config = state.config;
        else {
          if (inFlightPatch) next.config = mergeCfg(next.config, inFlightPatch);
          if (pendingPatch) next.config = mergeCfg(next.config, pendingPatch);
        }
        state = next;
      }
      const hot = asArr(state.sessions).find(s => s.handoffBrief);
      if (hot?.handoffBrief && !handoffText) handoffText = hot.handoffBrief;
      render();
    } catch {}
  }

  async function runAction(action, payload = {}) {
    try {
      const res = await apiFetch('/api/action', { method: 'POST', body: { action, ...payload } });
      if (action === 'generateHandoff' && (res.brief || res.handoffBrief)) handoffText = res.brief || res.handoffBrief;
      await refreshState();
      return res;
    } catch { return { ok: false }; }
  }

  function cancelPendingKey(key) {
    if (!pendingPatch || !Object.hasOwn(pendingPatch, key)) return;
    delete pendingPatch[key];
    if (!Object.keys(pendingPatch).length) {
      pendingPatch = null;
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      if (!saveInFlight) setSaveNote('');
    }
  }

  async function flushSaves() {
    if (saveInFlight) return;
    saveInFlight = true;
    let hadFail = false;
    try {
      while (!saveTimer && pendingPatch && Object.keys(pendingPatch).length) {
        const body = pendingPatch;
        pendingPatch = null;
        inFlightPatch = body;
        const seq = cfgMutationSeq;
        try {
          const res = await apiFetch('/api/config', { method: 'POST', body });
          if (!res || res.ok === false) throw new Error(res?.error || 'save-failed');
          inFlightPatch = null;
          for (const k of patchKeys(body)) failedKeys.delete(k);
          confirmedCfg = res.config ? { ...res.config } : mergeCfg(confirmedCfg, body);
          state.config = pendingPatch ? mergeCfg(confirmedCfg, pendingPatch) : { ...confirmedCfg };
          if (!pendingPatch && !saveTimer && cfgMutationSeq === seq) setSaveNote(failedKeys.size ? t('saveErr') : t('saved'));
        } catch {
          inFlightPatch = null;
          hadFail = true;
          for (const k of patchKeys(body)) failedKeys.add(k);
          state.config = pendingPatch ? mergeCfg(confirmedCfg, pendingPatch) : { ...confirmedCfg };
          setSaveNote(t('saveErr'));
          if (!pendingPatch || saveTimer) break;
        }
      }
    } finally {
      saveInFlight = false;
      if (pendingPatch && !saveTimer) void flushSaves();
      else if (!pendingPatch && !saveTimer && (hadFail || !cfgEl.contains(document.activeElement))) render(hadFail);
    }
  }

  function scheduleSave(patch) {
    cfgMutationSeq += 1;
    pendingPatch = mergeCfg(pendingPatch, patch);
    state.config = mergeCfg(state.config, patch);
    setSaveNote(t('saving'));
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = null; void flushSaves(); }, 350);
  }

  function renderHeader() {
    const row = el('div', 'agy-ac-header'), title = el('h1', 'agy-ac-title', t('title'));
    title.append(
      el('span', 'agy-ac-badge', state.lsConnected ? t('lsOk') : t('lsOff'), { 'data-tone': state.lsConnected ? 'ok' : 'warn' }),
      el('span', 'agy-ac-badge', state.cdpConnected ? t('cdpOk') : t('cdpOff'), { 'data-tone': state.cdpConnected ? 'ok' : 'warn' }),
    );
    const acts = el('div', 'agy-ac-acts');
    acts.append(
      btn(t('langBtn'), 'agy-ac-btn', () => { langOverride = locale() === 'zh' ? 'en' : 'zh'; scheduleSave({ language: langOverride }); render(); }, false, 'lang-toggle'),
      btn(t('doctor'), 'agy-ac-btn', async () => { try { doctorReport = await apiFetch('/api/doctor'); render(); } catch {} }, false, 'doctor-btn'),
      btn(t('refresh'), 'agy-ac-btn', () => refreshState(), false, 'refresh-btn'),
    );
    row.append(title, acts);
    return row;
  }

  function renderAuthCard() {
    const card = el('section', 'agy-ac-card'), row = el('div', 'agy-ac-acts');
    card.append(el('h2', '', t('tokenTitle')));
    const inp = el('input', 'agy-ac-in', '', { type: 'password', placeholder: 'ANTIGRAVITY_SIDECAR_UI_TOKEN', 'data-testid': 'agy-ac-token-input' });
    inp.style.maxWidth = '320px'; inp.value = manualToken;
    row.append(inp, btn(t('tokenBtn'), 'agy-ac-btn', async () => {
      manualToken = inp.value.trim();
      try { sessionStorage.setItem('agy_ac_tok', manualToken); } catch {}
      await refreshState();
    }, true, 'token-submit'));
    card.append(row);
    return card;
  }

  function renderSessionsCard() {
    const card = el('section', 'agy-ac-card', '', { 'data-testid': 'agy-ac-sessions-card' });
    card.append(el('h2', '', t('sessionsTitle')));
    const list = asArr(state.sessions);
    if (!list.length) { card.append(el('div', 'agy-ac-muted', t('noSessions'))); return card; }
    const tbl = el('table', 'agy-ac-table'), thead = el('thead'), hr = el('tr'), tbody = el('tbody');
    for (const h of [t('colId'), t('colUsage'), t('colState'), t('colCount'), t('colActions')]) hr.append(el('th', '', h));
    thead.append(hr);
    for (const s of list) {
      const tr = el('tr'), cid = String(s.cascadeId || ''), tdId = el('td'), tdSt = el('td'), tdAct = el('td'), acts = el('div', 'agy-ac-acts');
      tdId.append(btn(s.title ? `${s.title} (${cid.slice(0, 8)})` : cid, 'agy-ac-linkbtn', () => window.sidecar?.ui?.toggleConversation?.(cid), false, 'session-jump'));
      const mA = Number(state.config?.maxAutoCompactions ?? 2), capped = mA > 0 && (Number(s.compactionCount || 0) >= mA || Boolean(s.handoffRecommended));
      const fsmSt = s.fsmState || 'IDLE', gSec = graceSec(s), stLbl = fsmSt === 'GRACE_WAIT' && gSec > 0 ? `${fsmSt} · ${t('graceLeft', { s: gSec })}` : (fsmSt === 'IDLE' && capped ? t('capped') : fsmSt);
      tdSt.append(el('span', 'agy-ac-badge', stLbl, { 'data-tone': s.circuitOpen ? 'err' : (fsmSt === 'GRACE_WAIT' || fsmSt === 'ARMED' || (fsmSt === 'IDLE' && capped) ? 'warn' : 'ok'), 'data-grace-cid': cid }));
      acts.append(btn(t('compact'), 'agy-ac-btn', () => runAction('compactNow', { cascadeId: cid }), true));
      acts.append(fsmSt === 'GRACE_WAIT' || fsmSt === 'ARMED' ? btn(t('cancelGrace'), 'agy-ac-btn', () => runAction('cancelGrace', { cascadeId: cid })) : btn(t('whenIdle'), 'agy-ac-btn', () => runAction('armWhenIdle', { cascadeId: cid })));
      acts.append(btn(s.paused ? t('resume') : t('pause'), 'agy-ac-btn', () => runAction(s.paused ? 'resumeSession' : 'pauseSession', { cascadeId: cid })));
      if (capped) acts.append(btn(t('genHandoff'), 'agy-ac-btn', () => runAction('generateHandoff', { cascadeId: cid })));
      tdAct.append(acts);
      tr.append(tdId, el('td', '', fmtUsage(s)), tdSt, el('td', '', String(s.compactionCount || 0)), tdAct);
      tbody.append(tr);
    }
    tbl.append(thead, tbody); card.append(tbl);
    return card;
  }

  function renderOutboxCard() {
    const card = el('section', 'agy-ac-card', '', { 'data-testid': 'agy-ac-outbox-card' });
    card.append(el('h2', '', t('outboxTitle')));
    const items = Array.isArray(state.outbox) ? state.outbox.filter(x => x.status !== 'sent') : [];
    if (!items.length) { card.append(el('div', 'agy-ac-muted', t('noOutbox'))); return card; }
    for (const it of items) {
      const itemId = it.id || it.clientMessageId || '', row = el('div', 'agy-ac-row'), left = el('div'), acts = el('div', 'agy-ac-acts');
      const status = String(it.status || 'queued'), tone = (status === 'failed' || status === 'expired' || status === 'needs-manual') ? 'err' : 'warn';
      const meta = el('div', 'agy-ac-acts');
      meta.append(el('span', 'agy-ac-badge', status, { 'data-tone': tone, 'data-testid': 'agy-ac-outbox-status' }), el('span', 'agy-ac-muted', `${it.originCascadeId || it.cascadeId || ''}${it.lastError ? ' · ' + it.lastError : ''}`));
      left.append(el('div', '', String(it.textPreview || it.text || '').slice(0, 100)), meta);
      acts.append(
        btn(t('retry'), 'agy-ac-btn', () => runAction('retryOutbox', { itemId }), true),
        btn(t('copy'), 'agy-ac-btn', async b => { try { await navigator.clipboard?.writeText?.(String(it.text || it.textPreview || '')); b.textContent = t('copied'); } catch {} }),
        btn(t('discard'), 'agy-ac-btn', () => runAction('discardOutbox', { itemId })),
      );
      row.append(left, acts); card.append(row);
    }
    return card;
  }

  function renderSettingsCard() {
    const cfg = state.config || {}, card = el('section', 'agy-ac-card', '', { 'data-testid': 'agy-ac-settings-card' }), head = el('div', 'agy-ac-row');
    head.append(el('h2', '', t('settingsTitle')), el('span', 'agy-ac-toast', saveNote, { 'data-testid': 'agy-ac-save-status' }));
    card.append(head);
    const grid = el('div', 'agy-ac-grid'), mkField = (l, n) => { const f = el('label', 'agy-ac-field'); f.append(el('span', 'agy-ac-muted', l), n); return f; };
    const mkSel = (opts, val, tid, fn, fnL = x => x) => { const s = el('select', 'agy-ac-in', '', { 'data-testid': 'agy-ac-cfg-' + tid }); for (const o of opts) { const [v, lbl] = Array.isArray(o) ? [o[0], t(o[1])] : [o, fnL(o)], op = el('option', '', lbl, { value: v }); op.selected = val === v; s.append(op); } s.addEventListener('change', () => fn(s.value)); return s; };
    const mkNum = (val, at, tid, key, min, max) => {
      const i = el('input', 'agy-ac-in', '', { type: 'number', ...at, ...(tid ? { 'data-testid': 'agy-ac-cfg-' + tid } : {}) });
      i.value = String(val);
      i.addEventListener('input', () => {
        const raw = i.value.trim(), v = raw === '' ? NaN : Number(raw);
        if (raw !== '' && Number.isInteger(v) && v >= min && v <= max) scheduleSave({ [key]: v });
        else cancelPendingKey(key);
      });
      return i;
    };
    const mkChk = (lbl, val, fn) => { const l = el('label', 'agy-ac-check'), c = el('input', '', '', { type: 'checkbox' }); c.checked = Boolean(val); c.addEventListener('change', () => fn(c.checked)); l.append(c, el('span', '', lbl)); return l; };

    grid.append(
      mkField(t('mode'), mkSel(MODES, cfg.mode || 'idle-auto', 'mode', v => scheduleSave({ mode: v }))),
      mkField(t('pctThreshold'), mkNum(cfg.percentThreshold ?? 60, { min: '10', max: '95' }, 'pct', 'percentThreshold', 10, 95)),
      mkField(t('tokThreshold'), mkNum(cfg.tokenThreshold ?? 240000, { min: '10000', max: '2000000', step: '1000' }, 'tok', 'tokenThreshold', 10000, 2000000)),
      mkField(t('focusPreset'), mkSel(PRESETS, cfg.focusPreset || 'none', 'preset', v => scheduleSave({ focusPreset: v }), k => t('pre_' + k))),
    );
    card.append(grid);
    const fpIn = el('input', 'agy-ac-in', '', { type: 'text', maxlength: '500', 'data-testid': 'agy-ac-cfg-focus-prompt' });
    fpIn.value = cfg.focusPrompt || ''; fpIn.addEventListener('input', () => scheduleSave({ focusPrompt: fpIn.value }));
    card.append(mkField(t('focusPrompt'), fpIn));

    const notifs = cfg.notifications || {}, saveN = (k, v) => scheduleSave({ notifications: { [k]: v } });
    const notifRow = el('div', 'agy-ac-acts');
    notifRow.append(
      mkChk(t('notifyAuto'), notifs.enabled ?? true, v => saveN('enabled', v)),
      mkChk(t('notifyRehydrate'), notifs.onRehydrate ?? true, v => saveN('onRehydrate', v)),
      mkChk(t('notifyMulti'), notifs.onMultiCompaction ?? true, v => saveN('onMultiCompaction', v)),
      mkChk(t('notifyWatermark'), notifs.onWatermark ?? false, v => saveN('onWatermark', v)),
    );
    card.append(notifRow);

    const det = el('details', 'agy-ac-adv'), advGrid = el('div', 'agy-ac-grid'), advChks = el('div', 'agy-ac-acts');
    det.append(el('summary', '', t('advanced')));
    advGrid.style.marginTop = '8px'; advChks.style.marginTop = '8px';
    advGrid.append(
      mkField(t('idleGraceMs'), mkNum(cfg.idleGraceMs ?? 15000, { min: '1000', max: '120000', step: '1000' }, 'grace', 'idleGraceMs', 1000, 120000)),
      mkField(t('maxAuto'), mkNum(cfg.maxAutoCompactions ?? 2, { min: '0', max: '10' }, 'max-auto', 'maxAutoCompactions', 0, 10)),
      mkField(t('transportMode'), mkSel(TRANSPORTS, cfg.transportMode || 'auto', 'transport', v => scheduleSave({ transportMode: v }))),
    );
    advChks.append(mkChk(t('autoResend'), cfg.autoResend ?? false, v => scheduleSave({ autoResend: v })), mkChk(t('persistWal'), cfg.persistOutboxWal ?? true, v => scheduleSave({ persistOutboxWal: v })));
    det.append(advGrid, advChks); card.append(det);
    return card;
  }

  function renderTelemetryCard() {
    const card = el('section', 'agy-ac-card'), row = el('div', 'agy-ac-row'), acts = el('div', 'agy-ac-acts');
    const mA = Number(state.config?.maxAutoCompactions ?? 2), sessions = asArr(state.sessions), targetCid = ((mA > 0 && sessions.find(s => Number(s.compactionCount || 0) >= mA)) || sessions[0])?.cascadeId || '';
    acts.append(
      btn(t('genHandoff'), 'agy-ac-btn', () => runAction('generateHandoff', { cascadeId: targetCid }), true, 'gen-handoff'),
      btn(t('copy'), 'agy-ac-btn', async b => { if (!handoffText) return; try { await navigator.clipboard?.writeText?.(handoffText); b.textContent = t('copied'); } catch {} }, false, 'copy-handoff'),
    );
    row.append(el('h2', '', t('handoffTitle')), acts);
    const ta = el('textarea', 'agy-ac-area', '', { readonly: 'readonly', placeholder: t('noBrief'), 'data-testid': 'agy-ac-handoff-text' });
    ta.value = handoffText || '';
    card.append(row, ta, el('h2', '', t('outcomesTitle')));
    const outcomes = Array.isArray(state.recentOutcomes) ? state.recentOutcomes.slice(0, 30) : [];
    card.append(outcomes.length ? el('pre', 'agy-ac-pre', outcomes.map(o => `${o.at || o.ts || ''} [${o.cascadeId || '-'}] ${o.outcome || o.status || ''} ${o.method || ''} ${o.detail || o.reason || ''}`).join('\n')) : el('div', 'agy-ac-muted', t('noOutcomes')));
    if (doctorReport) card.append(el('h2', '', t('doctorTitle')), el('pre', 'agy-ac-pre', JSON.stringify(doctorReport, null, 2), { 'data-testid': 'agy-ac-doctor-out' }));
    return card;
  }

  function render(forceCfg = false) {
    const curLang = locale();
    hdrEl.replaceChildren(renderHeader());
    if (needsAuth) authEl.replaceChildren(renderAuthCard()); else authEl.replaceChildren();
    sessEl.replaceChildren(renderSessionsCard());
    obEl.replaceChildren(renderOutboxCard());
    if (forceCfg || !cfgInit || lastLang !== curLang || (!cfgEl.contains(document.activeElement) && !saveTimer && !saveInFlight && !pendingPatch)) {
      const wasOpen = Boolean(cfgEl.querySelector('details.agy-ac-adv')?.open);
      cfgEl.replaceChildren(renderSettingsCard());
      const det = cfgEl.querySelector('details.agy-ac-adv'); if (det && wasOpen) det.open = true;
      cfgInit = true; lastLang = curLang;
    }
    telEl.replaceChildren(renderTelemetryCard());
  }

  setInterval(() => {
    const map = new Map();
    for (const s of asArr(state.sessions)) if (s.fsmState === 'GRACE_WAIT') {
      if (!Number.isFinite(s.graceExpiresAt) && s.graceRemainingMs > 0) s.graceRemainingMs = Math.max(0, s.graceRemainingMs - 1000);
      const sec = graceSec(s); if (sec > 0 || s.graceRemainingMs === 0) map.set(String(s.cascadeId || ''), sec);
    }
    if (map.size) for (const b of rootEl.querySelectorAll('[data-grace-cid]')) { const sec = map.get(b.getAttribute('data-grace-cid') || ''); if (sec !== undefined) b.textContent = `GRACE_WAIT · ${t('graceLeft', { s: sec })}`; }
  }, 1000);

  setInterval(() => { if (!document.hidden && !needsAuth) void refreshState(); }, 4000);
  render();
  void refreshState();
})();
