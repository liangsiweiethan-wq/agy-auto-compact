export function isValidContextScopeItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.$typeName && item.$typeName !== 'exa.codeium_common_pb.ContextScopeItem') return false;
  const sc = item.scopeItem;
  if (sc && typeof sc === 'object') {
    return typeof sc.case === 'string' && Boolean(sc.case) && sc.value !== undefined && sc.value !== null;
  }
  const keys = Object.keys(item).filter(k => k !== '$typeName');
  return keys.length === 1 && item[keys[0]] && typeof item[keys[0]] === 'object';
}

export function toWireContextScopeItem(item) {
  if (!isValidContextScopeItem(item)) return null;
  if (item.scopeItem && typeof item.scopeItem === 'object') {
    const k = item.scopeItem.case;
    if (k === 'slashCommand') return { blocked: 'mention-slash-command' };
    if (k === 'recipe' && String(item.scopeItem.value?.title || '').toLowerCase() === 'btw') {
      return { blocked: 'mention-btw-command' };
    }
    return { wire: { item: { [k]: item.scopeItem.value } } };
  }
  if (item.slashCommand) return { blocked: 'mention-slash-command' };
  if (item.recipe && String(item.recipe?.title || '').toLowerCase() === 'btw') {
    return { blocked: 'mention-btw-command' };
  }
  return { wire: { item } };
}

function formatAlphaIndex(num) {
  let n = Math.floor(Number(num) || 0);
  if (n <= 0) return String(n);
  let out = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) {
    out = String.fromCharCode(97 + ((n - 1) % 26)) + out;
  }
  return out;
}

function formatRomanIndex(num) {
  let n = Math.floor(Number(num) || 0);
  if (n < 1 || n > 3999) return String(n);
  const vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
  const syms = ['m', 'cm', 'd', 'cd', 'c', 'xc', 'l', 'xl', 'x', 'ix', 'v', 'iv', 'i'];
  let out = '';
  for (let i = 0; i < vals.length; i += 1) {
    while (n >= vals[i]) {
      out += syms[i];
      n -= vals[i];
    }
  }
  return out;
}

function appendTextOrItem(out, entry) {
  if (!entry) return;
  if (typeof entry.text === 'string') {
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (prev && typeof prev.text === 'string') prev.text += entry.text;
    else out.push({ text: entry.text });
    return;
  }
  if (entry.item) out.push({ item: entry.item });
}

function normalizePrebuiltItems(rawItems) {
  const out = [];
  let mentionCount = 0;
  for (const it of rawItems) {
    if (!it || typeof it !== 'object') continue;
    if (typeof it.text === 'string') {
      appendTextOrItem(out, { text: it.text });
    } else if (it.item && typeof it.item === 'object') {
      const converted = it.item.scopeItem ? toWireContextScopeItem(it.item) : { wire: { item: it.item } };
      if (converted?.blocked) return { ok: false, reason: converted.blocked };
      if (converted?.wire) {
        appendTextOrItem(out, converted.wire);
        mentionCount += 1;
      }
    } else if (it.chunk?.case === 'text') {
      appendTextOrItem(out, { text: String(it.chunk.value ?? '') });
    } else if (it.chunk?.case === 'item') {
      const converted = toWireContextScopeItem(it.chunk.value);
      if (converted?.blocked) return { ok: false, reason: converted.blocked };
      if (converted?.wire) {
        appendTextOrItem(out, converted.wire);
        mentionCount += 1;
      }
    }
  }
  return { ok: true, items: out, mentionCount };
}

function resolveScopeItem(rawData, scopeItemsByRawData) {
  if (scopeItemsByRawData instanceof Map && scopeItemsByRawData.has(rawData)) {
    return scopeItemsByRawData.get(rawData);
  }
  if (scopeItemsByRawData && typeof scopeItemsByRawData === 'object' && Object.hasOwn(scopeItemsByRawData, rawData)) {
    return scopeItemsByRawData[rawData];
  }
  try {
    const parsed = JSON.parse(rawData);
    if (isValidContextScopeItem(parsed)) return parsed;
  } catch {}
  return null;
}

function flattenInline(children = []) {
  const out = [];
  for (const child of children) {
    if (child && typeof child === 'object' && child.type === 'autolink' && Array.isArray(child.children)) {
      for (const sub of child.children) out.push(sub);
    } else {
      out.push(child);
    }
  }
  return out;
}

export function buildTextOrScopeItemsFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { ok: true, items: [], mentionCount: 0 };
  }
  if (!snapshot.lexicalJSON && Array.isArray(snapshot.items) && snapshot.items.length > 0) {
    return normalizePrebuiltItems(snapshot.items);
  }
  if (!snapshot.lexicalJSON) {
    const fb = String(snapshot.text || '');
    return fb.trim()
      ? { ok: true, items: [{ text: fb }], mentionCount: 0 }
      : { ok: true, items: [], mentionCount: 0 };
  }

  let parsed = snapshot.lexicalJSON;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { ok: false, reason: 'invalid-lexical-json' };
    }
  }
  const root = (parsed?.root && typeof parsed.root === 'object')
    ? parsed.root
    : (parsed && typeof parsed === 'object' && parsed.type === 'root' && Array.isArray(parsed.children) ? parsed : null);
  if (!root || !Array.isArray(root.children)) {
    return { ok: false, reason: 'invalid-lexical-root' };
  }

  let mentionCount = 0;
  const convertInline = node => {
    if (!node || typeof node !== 'object') return { ok: false, reason: 'unsupported-lexical-node:invalid' };
    const t = String(node.type || '');
    if (t === 'text') return { ok: true, entry: { text: String(node.text ?? '') } };
    if (t === 'linebreak') return { ok: true, entry: { text: '\n' } };
    if (t === 'tab') return { ok: true, entry: { text: '\t' } };
    if (t === 'ghost-text') return { ok: true, entry: null };
    if (t === 'artificial') return { ok: true, entry: typeof node.text === 'string' && node.text ? { text: node.text } : null };
    if (t === 'autolink') {
      const joined = (Array.isArray(node.children) ? node.children : [])
        .map(c => (typeof c?.text === 'string' ? c.text : ''))
        .join('');
      return { ok: true, entry: { text: joined } };
    }
    if (t === 'contextScopeItemMention' || t === 'beautifulMention') {
      if (String(node.data?.resolving ?? '') === 'true') return { ok: false, reason: 'mention-resolving' };
      const rawData = typeof node.data?.data === 'string' ? node.data.data : '';
      if (!rawData) return { ok: false, reason: 'mention-missing-data' };
      const resolved = resolveScopeItem(rawData, snapshot.scopeItems);
      const wireRes = toWireContextScopeItem(resolved);
      if (!wireRes) return { ok: false, reason: 'mention-scope-item-unverified' };
      if (wireRes.blocked) return { ok: false, reason: wireRes.blocked };
      mentionCount += 1;
      return { ok: true, entry: wireRes.wire };
    }
    return { ok: false, reason: `unsupported-lexical-node:${t || 'unknown'}` };
  };

  const isListNode = n => Boolean(n && typeof n === 'object' && n.type === 'list' && Array.isArray(n.children));
  const walkList = (listNode, depth, rows) => {
    if (depth > 16) return { ok: false, reason: 'list-depth-exceeded' };
    let idx = typeof listNode.start === 'number' ? listNode.start : 1;
    const indent = '   '.repeat(depth);
    const fmt = listNode.format === 'upper-alpha'
      ? n => formatAlphaIndex(n).toUpperCase()
      : listNode.format === 'lower-alpha'
        ? formatAlphaIndex
        : listNode.format === 'upper-roman'
          ? n => formatRomanIndex(n).toUpperCase()
          : listNode.format === 'lower-roman'
            ? formatRomanIndex
            : [String, formatAlphaIndex, formatRomanIndex][depth % 3];
    for (const li of listNode.children) {
      if (!li || typeof li !== 'object' || li.type !== 'listitem' || !Array.isArray(li.children)) continue;
      const nestedLists = li.children.filter(isListNode);
      const inlineRaw = li.children.filter(n => !isListNode(n));
      if (inlineRaw.length > 0 || nestedLists.length === 0) {
        const curNum = typeof li.value === 'number' ? li.value : idx;
        idx = curNum + 1;
        const prefix = listNode.listType === 'number' ? `${fmt(curNum)}. ` : '- ';
        const lineBreakPad = '\n' + ' '.repeat(indent.length + prefix.length);
        const converted = [];
        for (const node of flattenInline(inlineRaw)) {
          const res = convertInline(node);
          if (!res.ok) return res;
          if (!res.entry) continue;
          if (typeof res.entry.text === 'string' && res.entry.text.includes('\n')) {
            converted.push({ text: res.entry.text.replaceAll('\n', lineBreakPad) });
          } else {
            converted.push(res.entry);
          }
        }
        const isEmpty = converted.every(c => typeof c.text === 'string' && !/\S/.test(c.text));
        const head = { text: indent + (isEmpty ? prefix.trim() : prefix) };
        rows.push({ isEmpty, chunks: isEmpty ? [head] : [head, ...converted] });
      }
      for (const nested of nestedLists) {
        const sub = walkList(nested, depth + 1, rows);
        if (!sub.ok) return sub;
      }
    }
    return { ok: true };
  };

  const blocks = [];
  for (const child of root.children) {
    if (isListNode(child)) {
      const rows = [];
      const res = walkList(child, 0, rows);
      if (!res.ok) return res;
      while (rows.length > 0 && rows[rows.length - 1].isEmpty) rows.pop();
      for (const row of rows) blocks.push(row.chunks);
      continue;
    }
    if (!child || typeof child !== 'object') {
      return { ok: false, reason: 'unsupported-lexical-node:invalid-block' };
    }
    const rawKids = Array.isArray(child.children) ? child.children : [child];
    const blockChunks = [];
    for (const node of flattenInline(rawKids)) {
      const res = convertInline(node);
      if (!res.ok) return res;
      if (res.entry) blockChunks.push(res.entry);
    }
    if (Array.isArray(child.children) || blockChunks.length > 0) {
      blocks.push(blockChunks);
    }
  }

  const items = [];
  for (let i = 0; i < blocks.length; i += 1) {
    if (i > 0) appendTextOrItem(items, { text: '\n' });
    for (const ch of blocks[i]) appendTextOrItem(items, ch);
  }
  const plainJoined = items.filter(c => typeof c.text === 'string').map(c => c.text).join('');
  if (/(?:^|\s)\/(?:btw|help)(?=\s|$)/i.test(plainJoined)) {
    return { ok: false, reason: 'special-slash-command' };
  }
  return { ok: true, items, mentionCount };
}
