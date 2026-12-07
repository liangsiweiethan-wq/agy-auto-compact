export function parseCompoundSelector(sel) {
  let rest = sel.trim();
  let tag = '';
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9_-]*/);
  if (tagMatch) {
    tag = tagMatch[0].toUpperCase();
    rest = rest.slice(tagMatch[0].length);
  }
  let id = '';
  const classes = [];
  const attrs = [];
  while (rest.length > 0) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m) break;
      id = m[1];
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) break;
      classes.push(m[1]);
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (!m) break;
      attrs.push({
        name: m[1],
        hasValue: m[2] !== undefined || m[3] !== undefined || m[4] !== undefined,
        value: m[2] ?? m[3] ?? m[4] ?? '',
      });
      rest = rest.slice(m[0].length);
    } else {
      break;
    }
  }
  return { tag, id, classes, attrs };
}

export function matchesSimple(el, parsed) {
  if (!el || el.nodeType !== 1) return false;
  if (parsed.tag && el.tagName !== parsed.tag) return false;
  if (parsed.id && el.id !== parsed.id) return false;
  for (const cls of parsed.classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const attr of parsed.attrs) {
    if (!el.hasAttribute(attr.name)) return false;
    if (attr.hasValue && el.getAttribute(attr.name) !== attr.value) return false;
  }
  return true;
}

export function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1 || !selector) return false;
  for (const grp of selector.split(',')) {
    const parts = grp.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    if (!matchesSimple(el, parseCompoundSelector(parts[parts.length - 1]))) continue;
    let cur = el.parentElement;
    let idx = parts.length - 2;
    while (idx >= 0 && cur) {
      if (matchesSimple(cur, parseCompoundSelector(parts[idx]))) idx -= 1;
      cur = cur.parentElement;
    }
    if (idx < 0) return true;
  }
  return false;
}

export class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
    this._stopPropagation = false;
    this._stopImmediatePropagation = false;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stopPropagation = true;
  }
  stopImmediatePropagation() {
    this._stopImmediatePropagation = true;
    this._stopPropagation = true;
  }
}

export class FakeKeyboardEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, { bubbles: true, cancelable: true, ...init });
    this.key = init.key || '';
    this.code = init.code || '';
    this.keyCode = init.keyCode ?? 0;
    this.which = init.which ?? this.keyCode;
    this.shiftKey = Boolean(init.shiftKey);
    this.altKey = Boolean(init.altKey);
    this.metaKey = Boolean(init.metaKey);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.isComposing = Boolean(init.isComposing);
  }
}

export class FakeDataTransfer {
  constructor() { this._data = new Map(); }
  setData(type, value) { this._data.set(String(type), String(value)); }
  getData(type) { return this._data.get(String(type)) || ''; }
  get types() { return [...this._data.keys()]; }
}

export class FakeClipboardEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, { bubbles: true, cancelable: true, ...init });
    this.clipboardData = init.clipboardData || new FakeDataTransfer();
  }
}

export class FakeMutationObserver {
  constructor(cb) {
    this._cb = cb;
    this._targets = new Set();
    this._doc = null;
  }
  observe(target, _opts = {}) {
    this._targets.add(target);
    this._doc = target?.ownerDocument || (target?.nodeType === 9 ? target : null);
    this._doc?._observers?.add(this);
  }
  disconnect() {
    this._doc?._observers?.delete(this);
    this._targets.clear();
  }
  _enqueue(target, { addedNodes = [], removedNodes = [] } = {}) {
    for (const observed of this._targets) {
      if (observed === target || observed.contains?.(target)) {
        this._cb([{ type: 'childList', target, addedNodes, removedNodes }], this);
        break;
      }
    }
  }
}

export class FakeLocalStorage {
  constructor() { this._map = new Map(); }
  get length() { return this._map.size; }
  key(i) { return [...this._map.keys()][i] ?? null; }
  getItem(k) { return this._map.has(String(k)) ? this._map.get(String(k)) : null; }
  setItem(k, v) { this._map.set(String(k), String(v)); }
  removeItem(k) { this._map.delete(String(k)); }
  clear() { this._map.clear(); }
}
