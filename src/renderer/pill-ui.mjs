import { CI, cT, dLoc, FM, FP, fPill, G, HB, isA, isBusy, isF, qA, qS, rd, sT, TC, tr } from './i18n.mjs';

const PX = 'agy-ac-', TID = 'data-testid', ROOT = 'data-agy-ac-root', RSEL = `[${ROOT}="1"]`, DR = 'data-role', GR = 'graceRemainingMs', GW = 'GRACE_WAIT',
  CMAP = { $: PX, '@': `.${PX}dot[data-state=`, '~': 'background:', '!': 'border-color:', '^': 'padding:', '&': 'cursor:pointer', '?': 'var(--', '%': 'border-radius:', '*': 'color:inherit', '<': '#0000' },
  CSS = '.$pill,.$box,.$btn,.$in{border:1px solid ?border,#8884);%6px;font-size:11px}.$pill,.$row,.$acts,.$box{display:flex;gap:5px}.$pill,.$row,.$acts{align-items:center;flex-wrap:wrap}.$pill,.$box{margin:2px}.$pill{display:inline-flex;^3px 8px;%99px;~?card,<)}.$dot{width:7px;height:7px;%50%;~#888}@GRACE_WAIT],@ARMED],@CAPPED]{~#f90}@COMPACTING],@DISPATCHING],@SETTLING]{~#26e}@CIRCUIT_OPEN]{~#e44}@IDLE]{~#1a7}.$box{flex-direction:column;^7px;~?card,#8881)}.$box[data-tone=warn]{!#f90}.$row{justify-content:space-between}.$btn,.$link{~0;*; &}.$btn{^2px 7px}.$btn[data-primary=true]{~?primary,#26e);color:#fff;border:0}.$link{border:0;font:inherit;^0 3px;text-decoration:underline}.$link[disabled]{opacity:.45;cursor:default}.$in{~?background,<);*;^2px 6px;min-width:52px}.$wide{flex:1 1 130px}'.replace(/[$@~!^&?%*<]/g, m => CMAP[m]),
  PRES = 'none,coding,research,writing,handoff,custom'.split(','), MODES = 'idle-auto,pre-send-auto,confirm,off'.split(','), ST = { COMPACTING: 'cp', DISPATCHING: 'dp', SETTLING: 'st', ARMED: 'ar' }, ci = id => G.clearInterval(id), cl = Math.ceil, oid = x => x?.id || x?.clientMessageId, isOwn = n => !!(n && (n.getAttribute?.(ROOT) === '1' || n.closest?.(RSEL) || n.parentElement?.closest?.(RSEL)));

function mkUi({ document: doc = G.document, window: win = G.window, navigator: nav = G.navigator, MutationObserverCtor: MO = G.MutationObserver, composer, onAction = () => {}, onSaveConfig = () => {}, onOpenAuxPane = () => {}, getSnapshotState = () => ({}) } = {}) {
  let sO = 0, cf = null, ts = '', tT = null, tG = null, tM = null, obs = null, dead = 0, lSig = '';
  const { findMainComposer: fC, getComposerMeta: gM } = composer,
    sa = (n, k, v) => n.setAttribute(k, String(v)), on = (n, e, f) => n.addEventListener(e, f), rc = (n, ...a) => n.replaceChildren(...a), stG = () => { if (tG) { ci(tG); tG = null; } }, r1 = () => rn(1), cfId = s => 'confirm-' + s,
    mk = (tag, cls, txt, id, at) => { const n = doc.createElement(tag); if (cls) n.className = cls.replace(/\S+/g, PX + '$&'); if (txt != null && txt !== '') n[TC] = String(txt); if (id) sa(n, TID, PX + id); if (at) for (const k in at) if (at[k] != null) sa(n, k, at[k]); return n; },
    btn = (l, id, fn, pri, c = 'btn', dis) => { const b = mk('button', c, l, id, { type: 'button' }); if (pri) sa(b, 'data-primary', 'true'); if (dis) { b.disabled = !0; sa(b, 'disabled', ''); } on(b, 'click', e => { e.preventDefault(); e.stopPropagation(); if (!b.disabled) fn(b); }); return b; },
    sel = (o, v, loc, id, p = '') => { const s = mk('select', 'in', '', id); o.forEach((val, i) => { const op = mk('option', '', tr(loc, p + i), '', { value: val }); op.selected = v === val; s.appendChild(op); }); return s; },
    inp = (id, cls, at, v) => { const i = mk('input', cls, '', id, at); if (v != null) i.value = String(v); return i; },
    qs = (p, id) => qS(p, `[${TID}="${PX}${id}"]`), drop = (p, id) => qs(p, id)?.remove(),
    row = (l, ...k) => { const r = mk('div', 'row'); r.append(mk('span', '', l), ...k); return r; }, acts = (...k) => { const a = mk('div', 'acts'); a.append(...k); return a; },
    rn = (force = 0) => {
      if (dead) return;
      const cp = fC(); if (!cp?.card?.parentNode) return;
      const head = doc?.head || doc?.documentElement;
      if (head && !doc.getElementById?.(PX + 'style')) head.appendChild(mk('style', '', CSS, '', { id: PX + 'style', [ROOT]: '1' }));
      const { card, editor } = cp, par = card.parentNode, cid = gM(editor, card)[CI],
        { config: c = {}, sessions = {}, outbox = [] } = getSnapshotState(), loc = dLoc(c.language), s = (cid && sessions[cid]) || {}, t = (k, v) => tr(loc, k, v), ac = (a, p) => onAction(a, { [CI]: cid, ...p }),
        ar = String(qS(card || doc, `[${TID}="context-usage-indicator"]`)?.getAttribute?.('aria-label') || '').match(/(\d+(?:\.\d+)?)\s*%/),
        uTxt = fPill((isF(s.usedTokens) || isF(s.usedPercent)) ? s : (ar ? { usedPercent: +ar[1] } : null)),
        fsm = s.fsmState || 'IDLE', busy = isBusy(fsm),
        gS = () => isF(s.graceExpiresAt) ? Math.max(0, cl((s.graceExpiresAt - Date.now()) / 1000)) : (s[GR] > 0 ? cl(s[GR] / 1000) : 0),
        gSec = gS(), ob = outbox.filter(x => (!cid || x.originCascadeId === cid || x[CI] === cid) && x.status !== 'sent'), o0 = ob[0], cc = +(s.compactionCount || 0), mA = +(c.maxAutoCompactions ?? 2), capped = mA > 0 && (cc >= mA || !!s.handoffRecommended),
        sig = [cid, uTxt, fsm, gSec, s.circuitOpen, s.paused, ob.length, oid(o0), o0?.status, cc, s.handoffRecommended, c.mode, c.language, mA, sO, cf?.[CI], ts].join('|');
      if (!force && sig === lSig && qs(par, 'pill')) return;
      lSig = sig; stG();
      const gs = n => `${t('gr')} ${n}s`;
      if (fsm === GW && gSec > 0) tG = setInterval(() => {
        if (dead) return stG();
        if (!isF(s.graceExpiresAt)) s[GR] = Math.max(0, (s[GR] || 0) - 1000);
        const sec = gS(), e = qS(qs(par, 'pill'), `[${DR}="status"]`); if (e) e[TC] = gs(sec);
        if (sec <= 0) stG();
      }, 1000);
      const pS = (id, v) => sel(PRES, v || 'none', loc, id, 'p'), pI = (id, v) => inp(id, 'in wide', { type: 'text', maxlength: '500', placeholder: t('fh') }, v || ''),
        show = (id, ok, fn, w, cls = 'box') => {
          if (!ok) return drop(par, id);
          let b = qs(par, id); if (!b) { b = mk('div', cls, '', id, { [ROOT]: '1', ...(w && { 'data-tone': 'warn' }) }); par.insertBefore(b, card); }
          if (!b.contains?.(doc.activeElement)) fn(b);
        };
      show('outbox-banner', ob.length, b => {
        rc(b, mk('div', '', `${t('ot', { count: ob.length })} · ${String(o0.textPreview || o0.text || '').slice(0, 50)}`), acts(...[['rt', 'retry'], ['re', 'restore'], ['dc', 'discard']].map(([k, n]) => btn(t(k), 'outbox-' + n, () => ac(n + 'Outbox', { itemId: oid(o0), item: o0 })))));
      }, 1);
      show('handoff-banner', capped, b => {
        rc(b, row(t('hw', { count: cc || mA }), btn(t('ch'), 'copy-handoff', e => { if (s[HB]) nav?.clipboard?.writeText?.(s[HB])?.then?.(() => { e[TC] = t('cd'); }, () => {}); else ac('generateHandoff', { copy: 1 }); })));
      }, 1);
      show('confirm', cf?.[CI] === cid, b => {
        const ps = pS(cfId('preset'), cf[FP] ?? c[FP]), ip = pI(cfId('prompt'), cf[FM] ?? c[FM]);
        on(ps, 'change', () => { cf[FP] = ps.value; }); on(ip, 'input', () => { cf[FM] = ip.value; });
        rc(b, mk('div', '', t('ct', { usage: uTxt })), row(t('fp'), ps, ip), acts(btn(t('cc'), cfId('submit'), () => ac('confirmCompact', { snapshot: cf.snapshot, [FP]: ps.value, [FM]: ip.value }), 1), btn(t('bo'), cfId('bypass'), () => { const sn = cf.snapshot; cf = null; ac('bypassOnce', { snapshot: sn }); r1(); }), btn(t('ca'), cfId('cancel'), () => { cf = null; ac('cancelConfirm'); r1(); })));
      });
      show('settings', sO, b => {
        const d = {}, tk = (e, k, ev = 'input', f = v => v) => (on(e, ev, () => { const v = f(e.value); v === void 0 ? delete d[k] : (d[k] = v); }), e),
          iv = (a, z, m = 1) => s => { s = String(s).trim(); const n = +s; return s && !(n % 1) && n >= a && n <= z ? n * m : void 0; },
          num = (id, a, z, k, fb, m = 1) => tk(inp(id + '-input', 'in', { type: 'number', min: a, max: z }, rd((c[k] ?? fb) / m)), k, 'input', iv(a, z, m)),
          mS = tk(sel(MODES, c.mode || 'idle-auto', loc, 'mode-select', 'm'), 'mode', 'change'), pN = num('percent', 10, 95, 'percentThreshold', 60), tN = num('token', 10, 2e3, 'tokenThreshold', 24e4, 1e3), gN = num('grace', 1, 120, 'idleGraceMs', 15e3, 1e3),
          fS = tk(pS('focus-preset', c[FP]), FP, 'change'), fI = tk(pI('focus-prompt', c[FM]), FM);
        rc(b, row(t('ml'), mS), row(t('tl'), acts(pN, '%/', tN, 'k')), row(t('gl'), gN), row(t('fp'), fS, fI), acts(btn(t('sv'), 'save-btn', () => { for (const _ in d) return onSaveConfig({ ...d }); }, 1), btn(t('oa'), 'open-aux', () => onOpenAuxPane()), btn(t('cl'), 'close-settings', () => { sO = 0; r1(); })));
      });
      show('pill', 1, pill => {
        const dot = c.mode === 'off' ? 'OFF' : s.circuitOpen ? 'CIRCUIT_OPEN' : (!s.paused && capped && fsm === 'IDLE' ? 'CAPPED' : fsm),
          stTxt = c.mode === 'off' ? t('mO') : s.circuitOpen ? t('co') : s.paused ? t('pa') : fsm === GW ? gs(gSec) : (ST[fsm] ? t(ST[fsm]) : (capped ? t('hd') : '')),
          kids = [mk('span', 'dot', '', '', { [DR]: 'dot', 'data-state': dot }), mk('span', '', uTxt, 'usage')];
        if (stTxt) kids.push(mk('span', '', stTxt, '', { [DR]: 'status' }));
        const add = (k, id, a, dis) => kids.push(btn(t(k), id + '-btn', () => ac(a), 0, 'link', dis));
        if (c.mode !== 'off') {
          if (fsm === GW) { add('sn', 'snooze', 'cancelGrace'); add('ca', 'cancel-grace', 'cancelGrace'); }
          else if (s.circuitOpen || s.paused) add(...(s.circuitOpen ? ['rc', 'reset'] : ['rs', 'resume']), 'resumeSession');
          add('cn', 'compact-now', 'compactNow', busy);
          if (fsm !== GW && fsm !== 'ARMED' && !busy) add('wi', 'arm-idle', 'armWhenIdle');
        }
        kids.push(btn('⚙', 'gear', () => { sO = !sO; r1(); }, 0, 'link'));
        rc(pill, ...kids);
      }, 0, 'pill');
      show('toast', ts, b => { b[TC] = ts; });
    },
    sc = () => { if (!dead && !tM) tM = sT(() => { tM = null; rn(); }, 40); }, wl = k => ['popstate', 'hashchange'].forEach(e => win?.[k]?.(e, sc));
  return {
    mount() { dead = 0; r1(); const el = doc?.body || doc?.documentElement; if (MO && el && !obs) { obs = new MO(rs => { if (isA(rs) && rs.length && rs.every(r => isOwn(r.target))) return; sc(); }); obs.observe(el, { childList: !0, subtree: !0 }); } wl('addEventListener'); },
    render: () => rn(0), getConfirm: () => (cf ? { [FP]: cf[FP] || 'none', [FM]: cf[FM] || '' } : null),
    showConfirm(ctx) { cf = ctx; r1(); }, clearConfirm(cid = '') { if (!cid || cf?.[CI] === cid) { cf = null; r1(); } },
    showToast(m, ms = 3000) { ts = String(m || ''); if (tT) cT(tT); r1(); if (ts && ms > 0) tT = sT(() => { ts = ''; r1(); }, ms); },
    toggleSettings(f) { sO = f === undefined ? !sO : !!f; r1(); },
    dispose() { dead = 1; stG(); if (tT) cT(tT); if (tM) cT(tM); obs?.disconnect?.(); obs = null; wl('removeEventListener'); for (const el of qA(doc, RSEL)) el.remove(); },
  };
}
export { mkUi as createPillUi, mkUi };
