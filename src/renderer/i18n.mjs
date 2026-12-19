const KS = 'mO,ar,gr,cp,dp,st,co,pa,hw,cn,wi,ca,sn,rs,rc,ct,fp,fh,cc,bo,ot,rt,re,dc,ch,cd,sv,cl,oa,ml,tl,gl,sa,se,dk,tl2,op,m0,m1,m2,m3,p0,p1,p2,p3,p4,p5,hd'.split(',');
const D = {
  zh: '已关闭|就绪|倒计时|压缩中…|发送中…|同步中…|已熔断|已暂停|已压缩{count}次|压缩|空闲时|取消|延后|恢复|重置|{usage} 压缩？|模板|<=500|压缩|直发|待发({count})|重试|恢复|丢弃|复制|已复制|保存|关闭|面板|模式|%/k|宽限|已保存|失败|保留草稿|>16KB|已存待发队列|空闲|发送前|确认|关闭|无|编程|调研|写作|交接|自定义|已达上限',
  en: 'Off|Armed|In|Compacting…|Sending…|Syncing…|Tripped|Paused|{count}x|Compact|Idle|Cancel|Snooze|Resume|Reset|{usage}?|Preset|<=500|Compact|Send|Outbox({count})|Retry|Restore|Discard|Copy|Copied|Save|Close|Panel|Mode|%/k|Grace|Saved|Failed|Kept|>16KB|In Outbox|Idle|PreSend|Confirm|Off|None|Coding|Research|Writing|Handoff|Custom|Capped',
};
const mkD = s => Object.fromEntries(s.split('|').map((v, i) => [KS[i], v]));
const L = { zh: mkD(D.zh), en: mkD(D.en) };
export const G = globalThis, isF = Number.isFinite, isA = Array.isArray, isO = x => !!(x && typeof x === 'object'), isS = x => typeof x === 'string', rd = Math.round, JP = s => JSON.parse(s), JS = v => JSON.stringify(v), sT = (f, m) => G.setTimeout(f, m), cT = id => G.clearTimeout(id), isBusy = f => /^(COMPACTING|DISPATCHING|SETTLING)$/.test(f), slp = ms => new Promise(r => sT(r, ms)), lx = e => e?.__lexicalEditor, CH = 'children', RE = 'readError', TC = 'textContent', HB = 'handoffBrief', CMI = 'clientMessageId', CI = 'cascadeId', FP = 'focusPreset', FM = 'focusPrompt';
export const qS = (e, s) => e?.querySelector?.(s), qA = (e, s) => [...(e?.querySelectorAll?.(s) || [])];
const dLoc = (o = '') => (String(o && o !== 'auto' ? o : (G.document?.documentElement?.lang || G.navigator?.language || 'en')).trim().toLowerCase().startsWith('zh') ? 'zh' : 'en');
const getS = (l = dLoc()) => (l === 'zh' ? L.zh : L.en);
export { dLoc, dLoc as detectLocale, getS as getStrings, fPill, fPill as formatPillText };
export function tr(loc, k, v) {
  let o = getS(loc)[k] ?? L.en[k] ?? k;
  if (v) for (const x in v) o = o.replaceAll('{' + x + '}', String(v[x] ?? ''));
  return o;
}
function fPill(u) {
  if (!isO(u)) return '--';
  const tk = u.usedTokens, mx = u.maxTokens, ht = isF(tk) && tk >= 0, hm = isF(mx) && mx > 0, pct = isF(u.usedPercent) ? +u.usedPercent : (ht && hm ? (tk / mx) * 100 : null), p = [];
  if (pct !== null && isF(pct)) p.push(`${rd(pct * 10) / 10}%`);
  if (ht && hm) p.push(`${rd(tk / 1000)}k/${rd(mx / 1000)}k`);
  else if (ht) p.push(`${rd(tk / 1000)}k`);
  return p.length ? p.join(' \u00B7 ') : '--';
}
