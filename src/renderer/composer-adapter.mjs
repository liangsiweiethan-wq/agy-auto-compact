import { CH, CI, CMI, G, isA, isF, JP, JS, lx, qA, qS, RE, slp, TC } from './i18n.mjs';

const SSEL = '[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="发送消息"],button[aria-label="傳送訊息"],button[type="submit"]',
  SL_RE = /^(?:\[[^\]]+\]\(slashCommand;[^)]+\)|\/[a-zA-Z][\w-]*(?:\s|$))/, SH_RE = /^(?:(?:ok|okay|yes|y|yep|yeah|sure|go|go ahead|continue|proceed|done|lgtm|confirm|thx|thanks)[!.。！~～]*|[\u4e00-\u9fff]{1,4}[!.。！~～]*)$/i,
  CP = '[/compact](slashCommand;compact)', ESEL = '[data-lexical-editor="true"],[contenteditable="true"]', ACR = '[data-agy-ac-root="1"]', SKIP = /voice|cancel|context|model|permissions/,
  GT = 'ghost-text', PG = 'paragraph', CM = 'compact', CS = '/compact', A_BV = 'data-lexical-beautiful-mention-value', A_BM = 'data-beautiful-mention', PSC = 'pre-submit-changed', CMM = 'conversation-mismatch',
  SM = 'setMediaAttachments', B_UR = 'hasUnsupportedRichNodes', HM = 'hasMentions', SK = 'slashCommand',
  ROM = [[1000,'m'],[900,'cm'],[500,'d'],[400,'cd'],[100,'c'],[90,'xc'],[50,'l'],[40,'xl'],[10,'x'],[9,'ix'],[5,'v'],[4,'iv'],[1,'i']],
  RE_C = /^#?\/?c\/([a-zA-Z0-9_-]+)(?:\/|$)/, BUB = { bubbles: !0, cancelable: !0 };
export const M_SC = 'contextScopeItemMention', M_BM = 'beautifulMention', fail = reason => ({ ok: !1, reason });
const SUP = new Set(['root', PG, 'text', 'linebreak', 'tab', GT, M_SC, M_BM]),
  CM_AT = [[A_BV, CM], [A_BM, CS], ['data-lexical-mention', CS], ['data-slash-command', CM]], CM_SEL = CM_AT.map(([k, v]) => `[${k}="${v}"]`).join(','),
  ga = (e, k) => e?.getAttribute?.(k) || '', tid = e => ga(e, 'data-testid'), rmZ = s => String(s || '').replace(/\u200B/g, ''),
  lxS = e => lx(e)?.getEditorState?.(), toJ = e => lxS(e)?.toJSON?.(), nm = le => le?._pendingEditorState?._nodeMap || le?.getEditorState?.()?._nodeMap, cls = (le, k) => le?._nodes?.get?.(k)?.klass,
  evT = (el, ps, on, cp = !0) => { for (const [k, f] of ps) el?.[on ? 'addEventListener' : 'removeEventListener']?.(k, f, cp); },
  asJ = x => (typeof x === 'string' ? JP(x) : x), mkM = (s, i = [], e = !1) => ({ supported: s, items: i, [RE]: e }),
  rC = (l = G.location) => (RE_C.exec(l?.pathname || '') || RE_C.exec(l?.hash || ''))?.[1] || '',
  sF = (r, m = 500) => (typeof r === 'string' ? r.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, m) : ''),
  isSl = r => SL_RE.test(rmZ(r).trim()), isSh = (r, { hasMediaOrMentions: m = 0 } = {}) => { const s = rmZ(r).trim(); return !m && !!s && !s.startsWith('/') && SH_RE.test(s); };
let mq = 0;

const cJ = v => isA(v) ? `[${v.map(cJ).join(',')}]` : (v && typeof v === 'object' ? `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JS(k)}:${cJ(v[k])}`).join(',')}}` : JS(v));
const isRF = n => !!(n && ((typeof n.format === 'number' && n.format > 0) || (typeof n.format === 'string' && n.format && n.format !== 'left') || +n.indent > 0 || n.style || +n.textFormat > 0 || n.textStyle || n.direction === 'rtl'));
const sJ = r => {
  let p; try { p = asJ(r); } catch { return null; }
  const v = (n, d) => {
    if (d > 32 || !n || typeof n !== 'object') return n;
    if (isA(n)) return n.filter(x => x?.type !== GT).map(x => v(x, d + 1));
    if (n.type === GT) return;
    const o = {}; for (const k in n) { const c = v(n[k], d + 1); if (c !== undefined) o[k] = c; } return o;
  };
  return p ? v(p, 0) : null;
}, fl = Math.floor, fI = (n, m) => {
  let x = fl(+n || 0), o = '';
  if (m === 'lower-alpha' || m === 'upper-alpha') { for (; x > 0; x = fl((x - 1) / 26)) o = String.fromCharCode(97 + ((x - 1) % 26)) + o; return (m === 'upper-alpha' ? o.toUpperCase() : o) || '' + n; }
  if (m === 'lower-roman' && x > 0 && x < 4000) { for (const [v, s] of ROM) while (x >= v) { o += s; x -= v; } return o; }
  return '' + x;
}, xS = (lxr, sm = null, fb = '') => {
  const rt = lxr?.root || (lxr?.type === 'root' ? lxr : null);
  if (!rt || !isA(rt[CH])) { const t = rmZ(fb); return { text: t, items: t.trim() ? [{ text: t }] : [], [HM]: !1, [B_UR]: !1 }; }
  const it = [], bl = [], push = v => { const s = String(v ?? ''); if (!s) return; const p = it.at(-1); if (p?.text !== undefined) p.text += s; else it.push({ text: s }); },
    toS = o => (o?.scopeItem?.case ? { [o.scopeItem.case]: o.scopeItem.value } : null),
    ps = r => { if (!r) return null; if (sm) { const s = toS(sm instanceof Map ? sm.get(r) : sm[r]); if (s) return s; } if (typeof r === 'string' && r.trim()[0] === '{') try { const p = JP(r); return toS(p) || p; } catch {} return null; };
  let un = 0;
  const wi = ns => {
    let ts = ''; const em = c => { ts += c; push(c); };
    for (const n of ns || []) {
      if (!n || typeof n !== 'object' || n.type === GT) continue;
      const t = n.type, d = n.data, lb = t === 'linebreak';
      if (t && !SUP.has(t)) un = 1;
      if (t === 'autolink' || t === 'link') { ts += wi(n[CH]); continue; }
      if (lb || t === 'tab') { em(lb ? '\n' : '\t'); continue; }
      if (t === M_SC || t === M_BM) { const l = d?.mentionText ? '@' + d.mentionText : String((n.trigger || '') + (n.value || '')), p = ps(d?.data); ts += l; if (p && !p[SK]) it.push({ item: p }); else { if (d?.data && !p) un = 1; push(l); } continue; }
      if (isRF(n)) un = 1;
      em(typeof n.text === 'string' ? n.text : (isA(n[CH]) ? n[CH].map(c => c?.text || '').join('') : ''));
    }
    return ts;
  }, wl = (ln, d) => {
    const md = ln.format || ['num', 'lower-alpha', 'lower-roman'][d % 3];
    let ix = +ln.start > 0 ? +ln.start : 1, ind = '   '.repeat(d);
    for (const li of ln[CH] || []) {
      if (li?.type !== 'listitem') continue;
      const c = isF(+li.value) && li.value !== '' && li.value !== null ? +li.value : ix; ix = c + 1;
      const pfx = ln.listType === 'number' ? `${fI(c, md)}. ` : '- ', inl = [], sub = [];
      for (const ch of li[CH] || []) (ch?.type === 'list' ? sub : inl).push(ch);
      if (inl.length || !sub.length) { if (bl.length) push('\n'); push(ind + pfx); bl.push(ind + pfx + wi(inl)); }
      for (const s of sub) wl(s, d + 1);
    }
  };
  rt[CH].forEach((b, i) => { if (!b || typeof b !== 'object') return; const bt = b.type; if ((bt && !SUP.has(bt)) || isRF(b)) un = 1; if (bt === 'list') return wl(b, 0); if (i > 0) push('\n\n'); const k = isA(b[CH]) ? b[CH] : [b]; if (bt === PG && !b[CH]?.length && rt[CH].length > 1) un = 1; bl.push(wi(k)); });
  return { text: rmZ(bl.join('\n\n')), items: it, [HM]: it.some(x => !!x.item), [B_UR]: !!un };
}, fM = (doc = G.document, h = null) => {
  if (!doc?.querySelectorAll) return null;
  const pk = c => { if (!c?.isConnected || c.closest(`[data-agy-editor-slot],[data-testid="agy-inline-edit-host"],${ACR}`)) return null; const e = qS(c, ESEL); return e ? { card: c, editor: e } : null; },
    cs = qA(doc, '.surface-composer-card');
  for (const l of [h ? cs.filter(c => c.contains(h)) : [], cs]) for (const c of l) { const r = pk(c); if (r) return r; }
  return pk(qS(doc, '[data-testid="agent-input-box"]'));
}, cM = (ed, card, loc = G.location) => {
  const attr = k => ga(ed, k) || ga(card, k), ib = v => typeof v === 'boolean';
  let cid = '', box = null, swm = attr('data-send-with-mod-enter') === 'true';
  try { cid = String(G.__agyNativeAdapter?.composerCascadeId?.(ed) || '').trim(); } catch {}
  if (!cid) cid = attr('data-cascade-id').trim();
  if (ed) try {
    const fk = Object.keys(ed).find(k => k.startsWith('__reactFiber$'));
    for (let f = fk ? ed[fk] : null, d = 0; f && d < 8; d++, f = f.return) { const mp = f.memoizedProps; for (const o of [mp, mp?.value]) {
      if (!o || typeof o !== 'object') continue;
      if (!box && o.inputBoxRef?.current) box = o.inputBoxRef.current;
      if (!cid && typeof o[CI] === 'string') cid = o[CI].trim();
      if (ib(o.sendWithModEnter)) swm = o.sendWithModEnter; else if (ib(o.sendWithEnter)) swm = !o.sendWithEnter;
    } }
  } catch {}
  return { [CI]: cid || rC(loc), box, sendWithModEnter: swm };
}, iG = (el, stop) => {
  for (let c = el?.nodeType === 1 ? el : el?.parentElement; c && c !== stop; c = c.parentElement) {
    const cl = c.classList;
    if (ga(c, 'aria-hidden') === 'true' || c.hasAttribute?.('data-agy-ghost-phase') || ['agy-composer-ghost-text', 'composer-placeholder'].includes(tid(c)) || cl?.contains(GT) || cl?.contains('lexical-placeholder')) return 1;
  }
  return 0;
}, rT = ed => {
  if (!ed) return '';
  try { const r = toJ(ed); if (r) return xS(sJ(r)).text; } catch {}
  try { const w = el => (!el || iG(el, ed)) ? '' : el.nodeType === 3 ? (el.nodeValue || '') : [...(el.childNodes || [])].map(w).join(''), k = [...(ed[CH] || [])].filter(c => !iG(c, ed)); return rmZ(k.length ? k.map(w).join('\n\n') : w(ed)); } catch { return ''; }
}, cA = b => {
  if (!b?.getMediaAttachments) return mkM(!1);
  try { const r = b.getMediaAttachments(); return isA(r) ? mkM(!0, [...r]) : mkM(!1, [], !0); } catch { return mkM(!1, [], !0); }
}, gM = m => (isA(m) ? m : (m?.supported ? m.items : null)), mM = (exp, cur) => {
  const el = gM(exp);
  if (!el || !el.length) return !cur?.[RE] && !(cur?.items?.length);
  if (!cur?.supported || cur[RE] || !isA(cur.items) || cur.items.length !== el.length) return !1;
  return el.every((x, i) => cJ(x) === cJ(cur.items[i]));
}, iO = ed => { try { const raw = toJ(ed); if (raw) { const cl = sJ(raw); return { lj: JS(cl), r: xS(cl, null, rT(ed)) }; } } catch {} return { lj: null, r: xS(null, null, rT(ed)) }; },
  fltI = a => JS(a.filter(x => x.item)),
  sM = (ed, box, sn) => {
    if (!ed || !sn || rT(ed) !== String(sn.text || '') || !mM(sn.media, cA(box))) return !1;
    const { lj, r: cur } = iO(ed), lexRaw = sn.lexicalJSON ? sJ(asJ(sn.lexicalJSON)) : null, lexM = lexRaw ? xS(lexRaw) : null,
      snRich = !!(sn[HM] || (isA(sn.items) && sn.items.some(x => x?.item)) || sn[B_UR] || lexM?.[HM] || lexM?.[B_UR]);
    if (!snRich && cur[B_UR] && !sn.allowRich) return !1;
    if ((snRich || (lexRaw && cur[B_UR])) && (!lj || cJ(JP(lj)) !== cJ(lexRaw))) return !1;
    return isA(sn.items) ? fltI(sn.items) === fltI(cur.items) : (sn[HM] ? cur[HM] : !cur.items.some(x => x.item));
  }, hC = (ed, { expectedFocus: ef = '' } = {}) => {
  if (!ed) return !1;
  const cf = sF(ef), isC = n => {
    const j = n?.exportJSON?.() || n, t = j?.type || n?.getType?.() || n?.__type;
    if (t !== M_SC && t !== M_BM) return 0;
    const raw = j?.data?.data ?? n?.getData?.()?.data ?? n?.__data?.data;
    if (raw) try { if (asJ(raw)?.[SK]?.info?.name === CM) return 1; } catch {}
    return (j?.trigger ?? n?.__trigger) === '/' && (j?.value ?? n?.__value) === CM;
  }, scan = a => { for (const n of a || []) if (isC(n) || scan(n?.[CH])) return 1; };
  let has = 0;
  try { const st0 = lxS(ed); has = !!(scan(st0?.toJSON?.()?.root?.[CH]) || (st0?._nodeMap && [...st0._nodeMap.values()].some(isC))); } catch {}
  if (!has) has = qA(ed, CM_SEL).some(d => CM_AT.some(([k, v]) => ga(d, k) === v) || [CS, CP].includes(rmZ(d[TC]).trim()));
  if (!has) return !1;
  const cur = rT(ed).trim();
  return [CS, '@' + CM, CP].some(x => cur === x || (cf && cur.startsWith(x) && (!cur[x.length] || /\s/.test(cur[x.length])) && cur.endsWith(cf)));
}, uL = (le, fn) => le.update(() => {
  const rt = nm(le)?.get?.('root'), mk = (k, j, a) => { const K = cls(le, k); return K ? (K.importJSON ? K.importJSON(j) : new K(a)) : null; };
  if (rt && cls(le, PG)) { rt.clear?.(); fn(rt, () => mk(PG, { type: PG, version: 1, [CH]: [] }), s => mk('text', { type: 'text', version: 1, text: s }, s)); }
}, { discrete: !0 }), sL = (ed, txt) => {
  if (!ed) return !1;
  const w = String(txt ?? ''), le = lx(ed);
  if (le?.update) try { uL(le, (rt, mkP, mkT) => { let lp = null; for (const ln of (w ? w.split('\n\n') : [''])) { const p = mkP(), t = ln ? mkT(ln) : null; if (t) p.append(t); rt.append(p); lp = p; } lp?.selectEnd?.(); }); const rt = rT(ed); return rt === w || rt.trim() === w.trim(); } catch {}
  try { if (TC in ed) ed[TC] = w; return !0; } catch { return !1; }
}, rD = (ed, box, sn, { allowOverwrite: ao = 0 } = {}) => {
  if (!ed || !sn) return fail('no-snap');
  const m0 = cA(box), ct0 = rT(ed).trim();
  if (!ao && ((ct0 && !(hC(ed) && (ct0 === CS || ct0 === CP))) || m0[RE] || m0.items.length)) return fail('occupied');
  const med = gM(sn.media), lexRaw = sn.lexicalJSON ? sJ(asJ(sn.lexicalJSON)) : null, lexM = lexRaw ? xS(lexRaw) : null,
    needsLex = !!(sn[HM] || (isA(sn.items) && sn.items.some(x => x?.item)) || sn[B_UR] || lexM?.[HM] || lexM?.[B_UR]);
  if (isA(med) && med.length && !box?.[SM]) return fail('media-setter-missing');
  let ok = 0; const le = lx(ed);
  if (sn.lexicalJSON && le?.parseEditorState && le?.setEditorState) try {
    le.setEditorState(le.parseEditorState(asJ(sn.lexicalJSON)));
    le.update?.(() => nm(le)?.get?.('root')?.selectEnd?.(), { discrete: !0 });
    const cur = iO(ed);
    ok = rT(ed) === String(sn.text || '') && (!needsLex || (cJ(sJ(toJ(ed))) === cJ(lexRaw) && (!isA(sn.items) || fltI(sn.items) === fltI(cur.r.items))));
  } catch {}
  if (!ok) { if (needsLex) return fail('rich-restore-failed'); ok = sL(ed, sn.text || ''); }
  if (!ok) return fail('restore-failed');
  if (isA(med) && box?.[SM]) { try { box[SM]([...med]); } catch { return fail('media-failed'); } if (med.length && !mM(med, cA(box))) return fail('media-restore-mismatch'); }
  return sM(ed, box, sn) ? { ok: !0, restoredVerified: !0 } : fail('restore-mismatch');
};

export { sF as sanitizeFocusText, isSl as isSlashCommandText, isSh as isUltraShortConfirmation, sJ as stripTransientLexicalJson, xS as extractSnapshotItems, rC as getRouteCascadeId, fM as findMainComposer, cM as getComposerMeta, rT as readComposerText, cA as captureAttachments, mM as attachmentsMatch, hC as hasVerifiedCompactMention, sL as setComposerLines, rD as restoreDraft, hC };

function cCA({ document: doc = G.document, window: win = G.window, location: loc = G.location, shouldInterceptSubmit = () => !1, onSubmitIntercepted = () => {}, onTypingHeartbeat = () => {}, onEscape = () => {}, sleep = slp } = {}) {
  let att = 0, sE = 0, iC = '', nG = 0, lC = rC(loc), lR = lC;
  const wS = fn => { sE += 1; try { return fn(); } finally { sE = Math.max(0, sE - 1); } },
    clear = (ed, box, { clearMedia = !1 } = {}) => { const ok = wS(() => sL(ed, '')); if (clearMedia && box?.[SM]) try { box[SM]([]); } catch {} return ok; },
    fEd = h => fM(doc, h), mOf = (e, c) => { const m = cM(e, c, loc), rt = rC(loc); if ((m[CI] && m[CI] !== lC) || (rt && rt !== lR)) { lC = m[CI] || rt; lR = rt; nG += 1; } return m; },
    cQ = h => { const p = fEd(h); return p ? { ...p, ...mOf(p.editor, p.card) } : null; },
    rtOk = cid => { const rt = rC(loc); return !rt || rt === cid; },
    sC = (p, ed, bx, sg, cid) => p && p.editor === ed && p.box === bx && nG === sg && p[CI] === cid && rtOk(cid),
    badC = (x, cid) => (cid && x !== cid) || !rtOk(cid),
    oN = () => { nG += 1; lC = lR = rC(loc); }, vis = el => el?.isConnected && el.getBoundingClientRect?.().height > 0,
    hA = (c, ed) => !!(ga(ed, 'aria-controls') && vis(doc?.getElementById?.(ga(ed, 'aria-controls')))) || qA(c || doc, '[role="listbox"],[role="menu"]').some(p => vis(p) && !p.closest(ACR)),
    W = k => win?.[k] || G[k],
    tB = (c, ed, box, cid) => {
      iC = cid; const okS = m => ({ invoked: !0, method: m });
      try {
        if (box?.submit) { box.submit(); return okS('box-submit'); }
        const b = qA(c, SSEL).find(x => x.isConnected && !x.disabled && !x.closest(ACR) && !SKIP.test(tid(x)));
        if (b) { b.click(); return okS('send-button'); }
        const KE = W('KeyboardEvent');
        if (ed && KE) { ed.dispatchEvent(new KE('keydown', { key: 'Enter', code: 'Enter', ...BUB })); return okS('enter-keydown'); }
        return { invoked: !1, method: 'none' };
      } finally { iC = ''; }
    },
    cS = (ed, box) => { const { lj, r } = iO(ed); return { [CMI]: `ac-${Date.now()}-${++mq}`, text: r.text, lexicalJSON: lj, items: r.items, [HM]: r[HM], [B_UR]: !!r[B_UR], media: cA(box), savedAt: Date.now() }; },
    inj = async (c, ed, box, cid, focus = '', opts = {}) => {
      if (!ed) return fail('no-editor');
      if (badC(cM(ed, c, loc)[CI], cid)) return fail(CMM);
      const m0 = cA(box), rawT = rT(ed), curT = rawT.trim(), curI = iO(ed).r,
        cln = !m0[RE] && !m0.items.length && !curI[HM] && !curI[B_UR],
        we = !curT && cln, { allowOverwriteDraft: ao, expectedWalSnapshot: ews, expectedWalText: ewt, settleMs: ms = 30, submit: sbO } = opts;
      let wO = !1;
      if (!we && !isSl(rawT)) {
        if (ews && typeof ews === 'object') wO = sM(ed, box, ews) && (!m0.items.length || !!box?.[SM]);
        else if (typeof ewt === 'string' && ewt) wO = rawT === ewt && cln;
      }
      if (!ao && !we && !wO) return fail('composer-occupied');
      const cf = sF(focus), sms = isF(ms) ? ms : 30, okC = () => hC(ed, { expectedFocus: cf }), sg = nG, ow = we || wO;
      let edF = 0;
      const mk = ev => { if (sE === 0 && !(ev?.type === 'keydown' && /^(Shift|Control|Meta|Alt|Escape|Enter)$/.test(ev.key || ''))) edF = 1; },
        eK = on => evT(ed, [['input', mk], ['keydown', mk]], on),
        undo = () => { const t = rT(ed).trim(); if (ow && (!t || t === CS || t === '@' + CM || t.startsWith(CP))) clear(ed); };
      eK(1);
      try {
        let pas = 0;
        wS(() => { if (ow) clear(ed, box, { clearMedia: !!(wO && m0.items.length) }); ed.focus?.(); const CE = W('ClipboardEvent'), DT = W('DataTransfer'); if (CE && DT) { const dt = new DT(); dt.setData('text/plain', CP + (cf ? ' ' + cf : '')); ed.dispatchEvent(new CE('paste', { ...BUB, clipboardData: dt })); pas = 1; } });
        if (pas && sms > 0) await sleep(sms);
        if (edF) { undo(); return fail('user-edited'); }
        let mt = pas && okC() ? 'clipboard-paste' : '';
        const le = lx(ed);
        if (!mt && le?.update) {
          const sc = JS({ [SK]: { info: { name: CM, type: 'SLASH_COMMAND_TYPE_SYSTEM' }, argumentValues: {} } });
          for (const [nt, tr, val] of [[M_SC, '@', M_SC], [M_BM, '/', CM]]) {
            const K = cls(le, nt); if (!K?.importJSON) continue;
            try { wS(() => uL(le, (rt, mkP, mkT) => { const p = mkP(); p.append(K.importJSON({ type: nt, version: 1, trigger: tr, value: val, data: { mentionText: CM, data: sc } })); if (cf) { const t = mkT(' ' + cf); if (t) p.append(t); } rt.append(p); })); if (okC()) { mt = `lexical-${nt}`; break; } } catch {}
          }
        }
        if (!mt) { undo(); return fail('compact-mention-unverified'); }
        if (sbO === !1) return { ok: !0, method: mt, submitted: !1 };
        const p = cQ(), pm = cA(p?.box);
        if (!sC(p, ed, box, sg, cid) || pm[RE] || pm.items.length || !okC()) { undo(); return fail(PSC); }
        const sb = tB(p.card, p.editor, p.box, cid);
        return { ok: !!sb.invoked, method: mt, submitted: !!sb.invoked };
      } finally { eK(0); }
    },
    rst = async (cid, sn, { autoSubmit: aS = !1, debounceMs: dM = 180 } = {}) => {
      const p0 = cQ(); if (!p0) return fail('no-composer');
      const sg = nG, { editor, [CI]: curId, box } = p0;
      if (badC(curId, cid)) return fail(CMM);
      const rr = rD(editor, box, sn); if (!rr.ok || !aS) return rr.ok ? { ok: !0, submitted: !1, restoredVerified: !!rr.restoredVerified } : rr;
      if (dM > 0) await sleep(dM);
      const p = cQ();
      if (!sC(p, editor, box, sg, cid) || !sM(p.editor, p.box, sn)) return fail(PSC);
      const sb = tB(p.card, p.editor, p.box, cid);
      return { ok: !!sb.invoked, submitted: !!sb.invoked, method: sb.method };
    },
    oS = e => {
      if (e.key === 'Escape') return onEscape();
      const cp = cQ(e.target); if (!cp) return;
      const { card, editor, [CI]: cid, box, sendWithModEnter: swm } = cp;
      if (e.type === 'keydown') {
        if ((e.target !== editor && !editor.contains(e.target)) || e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing || e.keyCode === 229 || hA(card, editor)) return;
        if ((!!e.ctrlKey === !!e.metaKey) && (swm || e.ctrlKey || e.metaKey)) return;
      } else {
        const b = e.target?.closest?.(SSEL);
        if (!b || b.disabled || !card.contains(b) || b.closest(ACR) || SKIP.test(tid(b))) return;
      }
      if (!cid || iC === cid) return;
      const sn = cS(editor, box), rich = sn[HM] || sn.media.items.length > 0;
      if ((!sn.text.trim() && !rich && !sn.media[RE]) || isSl(sn.text)) return;
      if (!shouldInterceptSubmit({ [CI]: cid, snapshot: sn, isShortConfirm: isSh(sn.text, { hasMediaOrMentions: rich }) })) return;
      e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation();
      onSubmitIntercepted({ [CI]: cid, snapshot: sn, card, editor, box });
    },
    evs = [['keydown', oS], ['click', oS], ['input', e => { if (sE === 0) { const c = cQ(e.target); if (c?.[CI]) onTypingHeartbeat(c[CI]); } }]],
    tgN = on => { evT(win, [['popstate', oN], ['hashchange', oN]], on, !1); evT(win?.navigation, [['navigate', oN]], on, !1); };
  return {
    attach() { if (!att) { att = 1; evT(doc, evs, 1); tgN(1); } }, detach() { if (att) { att = 0; evT(doc, evs, 0); tgN(0); } },
    captureSnapshot: cS, snapshotMatches: sM, injectCompactViaCdp: inj, restoreAndMaybeSubmit: rst, triggerNativeSubmit: tB, clearComposer: clear,
    findMainComposer: fEd, getComposerMeta: mOf, getRouteCascadeId: () => rC(loc), getNavGen: () => nG,
  };
}
export { cCA as createComposerAdapter, cCA };
