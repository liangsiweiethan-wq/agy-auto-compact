import { CI, CMI, cT, dLoc, FM, FP, G, HB, isA, isBusy, isF, isO, isS, JS, lx, RE, slp, sT, tr } from './i18n.mjs';
import { cCA, fail, hC, M_BM, M_SC } from './composer-adapter.mjs';
import { mkUi } from './pill-ui.mjs';

const MAX_B = 16384, te = typeof TextEncoder === 'function' ? new TextEncoder() : null, uLen = s => (te ? te.encode(s).length : s.length), busy = isBusy, PS = 'preSendSubmit', CC = 'confirmCompact', GH = 'generateHandoff', SC = 'saveConfig', isSub = t => t === PS || t === CC, SIP = 'shouldInterceptPreSend';
function fitP(o) {
  let r = JS(o); if (uLen(r) <= MAX_B) return { raw: r };
  const p = o.type === 'action' && o.payload, s = p ? p.snapshot : (o.type === PS ? o.snapshot : null);
  if (s && !s.hasUnsupportedRichNodes) {
    const sl = { ...s, lexicalJSON: null }; r = JS(p ? { ...o, payload: { ...p, snapshot: sl } } : { ...o, snapshot: sl });
    if (uLen(r) <= MAX_B) return { raw: r };
  }
  return { tooLarge: 1 };
}

export function initRendererRuntime({ config = {}, meta = {}, bridgeNonce = '', initialState = {}, bridgeBindingName: bbn = '__agyAutoCompactBridge', document: doc = G.document, window: win = G.window, navigator: nav = G.navigator, location: loc = G.location, MutationObserverCtor: MO = G.MutationObserver, sleep = slp } = {}) {
  try {
    if (win?.top && win !== win.top) return null;
    const h = String(loc?.hostname || '').toLowerCase(), p = String(loc?.protocol || '').toLowerCase();
    if (h && (!/^https?:$/.test(p) || !/^(?:127\.0\.0\.1|localhost|\[?::1\]?)$/.test(h))) return null;
  } catch { return null; }
  const prev = G.__agyAutoCompact;
  if (prev) {
    if (meta.buildHash && prev.buildHash === meta.buildHash && prev.applyState) return prev.applyState({ config, bridgeNonce, ...initialState }), prev;
    prev.dispose?.();
  }
  let cfg = { mode: 'idle-auto', percentThreshold: 60, tokenThreshold: 240000, idleGraceMs: 15000, maxAutoCompactions: 2, ...config }, cn = bridgeNonce, seq = 0, ht = null, lh = 0, dead = 0, lNg = 0;
  const st = { sessions: {}, outbox: [], ...initialState }, ak = new Map(), pd = new Map(), ss = c => c && st.sessions?.[c],
    sy = k => tr(dLoc(cfg.language), k), tt = (k, ms = 2500) => pl.showToast(sy(k), ms), se = () => tt('se', 2e3), mc = p => (cfg = { ...cfg, ...p }), nid = n => `ac-${n}-${Date.now()}`, clip = t => { void nav?.clipboard?.writeText?.(t); },
    dS = (cid, sn) => JS([cid || '', String(sn?.text || ''), sn?.items?.filter?.(x => x?.item) || [], sn?.media?.items || []]),
    nG = () => ca.getNavGen(), sPd = () => { const g = nG(); if (g !== lNg) { lNg = g; pd.clear(); } },
    cPd = (cid, sg) => { const p = cid && pd.get(cid); if (p && (!sg || p.sig === sg)) pd.delete(cid); },
    bSn = (cid, sn) => { sPd(); const sg = dS(cid, sn), p = cid && pd.get(cid); if (p?.sig === sg) return { sn: { ...sn, [CMI]: p.id }, sg }; if (cid && sn?.[CMI]) pd.set(cid, { sig: sg, id: sn[CMI] }); return { sn, sg }; },
    tx = (type, pl = {}) => {
      const fn = G[bbn]; if (typeof fn !== 'function') return fail('bridge-missing');
      const id = nid(++seq), f = fitP({ nonce: cn, type, requestId: id, ...pl });
      if (f.tooLarge) return fail('payload-too-large');
      try { fn(f.raw); return { ok: !0, requestId: id }; } catch { return fail('bridge-threw'); }
    },
    ack = (r, m) => {
      if (!r.ok) return;
      const id = r.requestId, sub = isSub(m.type), soft = sub ? sT(() => ak.has(id) && tt('dk'), 3e3) : null, hard = sT(() => { ak.delete(id); soft && cT(soft); sub ? tt('dk') : m.type === SC && se(); }, 15e3);
      ak.set(id, { ...m, sentAt: Date.now(), soft, hard });
    },
    tA = (type, o, cid, card, ed, bx, sn, sg) => { const r = tx(type, o); if (!r.ok) tt('dk'); else ack(r, { type: o.action || type, [CI]: cid, card, editor: ed, box: bx, snapshot: sn, sig: sg, navGen: nG() }); },
    cFit = (cid, sn) => !sn?.media?.[RE] && !fitP({ nonce: cn, type: PS, requestId: nid(seq + 1), [CI]: cid, snapshot: sn, mode: cfg.mode }).tooLarge,
    ca = cCA({
      document: doc, window: win, location: loc, sleep,
      shouldInterceptSubmit({ [CI]: cid, snapshot: sn, isShortConfirm }) {
        if (cfg.mode === 'off') return !1;
        const s = ss(cid), pct = +s?.usedPercent, tok = +s?.usedTokens, max = +s?.maxTokens, ip = s?.[SIP], over = (p, t) => (isF(pct) && pct >= p) || (isF(tok) && tok >= t);
        if (!cFit(cid, sn)) { if (busy(s?.fsmState) || cfg.mode !== 'idle-auto' || ip) tt('tl2'); return !1; }
        if (busy(s?.fsmState)) return !0;
        if (isShortConfirm && !over(85, max > 0 ? max * .85 : 1e18)) return !1;
        return typeof ip === 'boolean' ? ip : (['confirm', 'pre-send-auto'].includes(cfg.mode) && over(cfg.percentThreshold, cfg.tokenThreshold));
      },
      onSubmitIntercepted({ [CI]: cid, snapshot: rawSn, card, editor: ed, box }) {
        const { sn, sg } = bSn(cid, rawSn);
        if ([...ak.values()].some(v => v.type === PS && v.sig === sg)) return;
        if (busy(ss(cid)?.fsmState)) return tt('cp', 2e3);
        if (cfg.mode === 'confirm') return pl.showConfirm({ [CI]: cid, snapshot: sn, [FP]: cfg[FP], [FM]: cfg[FM] });
        tA(PS, { [CI]: cid, snapshot: sn, mode: cfg.mode }, cid, card, ed, box, sn, sg);
      },
      onTypingHeartbeat(cid) {
        pd.delete(cid);
        const now = Date.now(), fire = () => { lh = Date.now(); tx('typingHeartbeat', { [CI]: cid, atMs: lh }); };
        if (now - lh >= 500) return fire();
        if (!ht) ht = sT(() => { ht = null; if (!dead) fire(); }, 500);
      },
      onEscape() { pl.clearConfirm(); pl.toggleSettings(!1); },
    });
  lNg = nG();
  const ax = () => { const c = ca.findMainComposer(); return c ? { ...c, ...ca.getComposerMeta(c.editor, c.card) } : null; },
    rtId = () => ca.getRouteCascadeId(), cc = () => ax()?.[CI] || rtId(), nat = (a, c) => ca.triggerNativeSubmit(a.card, a.editor, a.box, c),
    pl = mkUi({
      document: doc, window: win, navigator: nav, MutationObserverCtor: MO, composer: ca,
      getSnapshotState: () => { const cid = cc(); return { config: cfg, sessions: st.sessions, session: ss(cid) || {}, outbox: st.outbox || [] }; },
      onAction(action, body = {}) {
        const a = ax(), cid = body[CI] || rtId(), cpH = action === GH && body.copy, b0 = ss(cid)?.[HB];
        if (action === 'bypassOnce' && a && (!cid || a[CI] === cid)) { pd.delete(cid); nat(a, cid); }
        else if (action === 'cancelConfirm') pd.delete(cid);
        else if (cpH && b0) clip(b0);
        if (action === CC) { const { sn, sg } = body.snapshot ? bSn(cid, body.snapshot) : { sn: body.snapshot, sg: '' }; return tA('action', { [CI]: cid, action, payload: { ...body, snapshot: sn } }, cid, a?.card, a?.editor, a?.box, sn, sg); }
        const r = tx('action', { [CI]: cid, action, payload: body });
        if (cpH) ack(r, { type: action, copy: 1 });
      },
      onSaveConfig(p) { const r = tx(SC, { config: p }); r.ok ? ack(r, { type: SC, patch: p }) : se(); },
      onOpenAuxPane() { const u = win?.sidecar?.ui; u?.toggleAuxPane ? u.toggleAuxPane({ open: !0 }) : tx('action', { [CI]: cc(), action: 'openAuxPane' }); },
    });
  ca.attach(); pl.mount();
  const cOk = e => { const a = ax(), rt = rtId(); return a && a[CI] === e[CI] && (!rt || rt === e[CI]) && nG() === e.navGen && a.editor === e.editor && a.box === e.box && ca.snapshotMatches(a.editor, a.box, e.snapshot) ? a : null; },
    cm = e => { const a = cOk(e); return a ? (ca.clearComposer(a.editor, a.box, { clearMedia: !0 }), !0) : !1; },
    mo = { version: meta.version || '2.0.1', buildHash: meta.buildHash || '', pluginId: meta.pluginId || 'agy-auto-compact' },
    api = {
      ...mo, get config() { return { ...cfg }; },
      getActiveCascadeId: cc, getTabOverrides: cid => (!cid || cc() === cid) ? pl.getConfirm() : null,
      applyState(p = {}) {
        if (dead || !isO(p)) return { ...cfg };
        if (isS(p.bridgeNonce) && p.bridgeNonce) cn = p.bridgeNonce;
        if (p.config) mc(p.config);
        if (p.sessions) st.sessions = p.sessions;
        if (isA(p.outbox)) st.outbox = p.outbox;
        pl.render(); return { ...cfg };
      },
      async execFallback(cmd = {}) {
        const a = ax(); if (!a) return fail('missing-composer');
        const { type, [CI]: cid, focusPrompt: fp, snapshot: sn, autoSubmit, debounceMs, clearMedia } = cmd;
        if (cid && a[CI] !== cid) return fail('conversation-mismatch');
        if (type === 'compact') return ca.injectCompactViaCdp(a.card, a.editor, a.box, a[CI], fp || '', cmd);
        if (type === 'restoreAndSubmit') return ca.restoreAndMaybeSubmit(cid, sn, { autoSubmit: autoSubmit !== !1, debounceMs });
        if (type === 'clearComposer') { pd.delete(a[CI]); return { ok: ca.clearComposer(a.editor, a.box, { clearMedia: !!clearMedia }) }; }
        return fail('unknown-command');
      },
      onBridgeAck(rid, res = {}) {
        const e = ak.get(rid); if (!e) return !1;
        e.soft && cT(e.soft); cT(e.hard); ak.delete(rid);
        if (Date.now() - e.sentAt > 14500) return !1;
        const t = e.type, cid = e[CI], wal = !!res?.[CMI], ok = res?.ok !== !1;
        if (t === SC) return res?.ok === !0 ? (mc(isO(res?.config) ? res.config : e.patch), pl.render(), tt('sa', 2e3)) : se(), !0;
        if (t === GH) return e.copy && res[HB] && (clip(res[HB]), tt('cd', 2e3)), !0;
        if (!isSub(t)) return !1;
        if (t === PS && res?.intercepted === !1) {
          if (res?.failOpen === !0) {
            const a = !dead && !busy(ss(cid)?.fsmState) && cOk(e);
            return a ? (cPd(cid, e.sig), nat(a, cid), !0) : (tt('dk'), !1);
          }
          if (res?.sessionState && cid) { st.sessions = { ...st.sessions, [cid]: res.sessionState }; if (res.mode) cfg.mode = res.mode; pl.render(); }
          return tt(res?.[CMI] ? 'op' : 'dk'), !1;
        }
        if (wal && (t === PS ? res?.intercepted === !0 : ok)) {
          if (t === CC) pl.clearConfirm(cid);
          if (!cm(e)) return tt('dk'), !1;
          cPd(cid, e.sig); if (!ok) tt('op', 3e3);
          return !0;
        }
        return tt(res?.intercepted && !ok && wal ? 'op' : 'dk'), !1;
      },
      getState() {
        const a = ax(), le = lx(a?.editor), cid = a?.[CI] || rtId(), hasN = k => !!le?._nodes?.get?.(k)?.klass;
        return {
          ...mo, config: { ...cfg }, pathname: loc?.pathname || '', [CI]: cid,
          health: { hasCard: !!a?.card, hasEditor: !!a?.editor, hasLexical: !!le, hasBeautifulMention: hasN(M_BM), hasContextScopeMention: hasN(M_SC), hasCompactMention: !!(a?.editor && hC(a.editor)) },
          session: ss(cid) || null, outboxCount: (st.outbox || []).length,
        };
      },
      dispose() {
        if (dead) return { ok: !0, alreadyDisposed: !0 };
        dead = 1; ht && cT(ht); for (const p of ak.values()) { p.soft && cT(p.soft); cT(p.hard); }
        ak.clear(); pd.clear(); ca.detach(); pl.dispose();
        try { delete G.__agyAutoCompact; } catch { G.__agyAutoCompact = undefined; }
        return { ok: !0 };
      },
    };
  G.__agyAutoCompact = api;
  return api;
}
