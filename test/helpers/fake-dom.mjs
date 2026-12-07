import {
  FakeClipboardEvent,
  FakeDataTransfer,
  FakeEvent,
  FakeKeyboardEvent,
  FakeLocalStorage,
  FakeMutationObserver,
  matchesSelector,
} from './fake-dom-events.mjs';

export {
  FakeClipboardEvent,
  FakeDataTransfer,
  FakeEvent,
  FakeKeyboardEvent,
  FakeLocalStorage,
  FakeMutationObserver,
  matchesSelector,
};

export class FakeNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    this.ownerDocument?._notifyObservers?.(this, { addedNodes: [child] });
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    this.ownerDocument?._notifyObservers?.(this, { addedNodes: [child] });
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      this.ownerDocument?._notifyObservers?.(this, { removedNodes: [child] });
    }
    return child;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(this.ownerDocument.createTextNode(n));
      else if (n) this.appendChild(n);
    }
  }
  replaceChildren(...nodes) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type, fn, capture = false) {
    const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
    let list = this._listeners.get(type);
    if (!list) {
      list = [];
      this._listeners.set(type, list);
    }
    if (!list.some(e => e.fn === fn && e.capture === cap)) list.push({ fn, capture: cap });
  }
  removeEventListener(type, fn, capture = false) {
    const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.findIndex(e => e.fn === fn && e.capture === cap);
    if (idx !== -1) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    ev.target = this;
    const path = [];
    let cur = this;
    while (cur) {
      path.unshift(cur);
      cur = cur.parentNode;
    }
    for (const node of path) {
      ev.currentTarget = node;
      for (const entry of [...(node._listeners.get(ev.type) || [])]) {
        if (!entry.capture) continue;
        entry.fn.call(node, ev);
        if (ev._stopImmediatePropagation) return !ev.defaultPrevented;
      }
      if (ev._stopPropagation) return !ev.defaultPrevented;
    }
    ev.currentTarget = this;
    for (const entry of [...(this._listeners.get(ev.type) || [])]) {
      if (entry.capture) continue;
      entry.fn.call(this, ev);
      if (ev._stopImmediatePropagation) return !ev.defaultPrevented;
    }
    if (ev._stopPropagation || !ev.bubbles) return !ev.defaultPrevented;
    for (let i = path.length - 2; i >= 0; i -= 1) {
      const node = path[i];
      ev.currentTarget = node;
      for (const entry of [...(node._listeners.get(ev.type) || [])]) {
        if (entry.capture) continue;
        entry.fn.call(node, ev);
        if (ev._stopImmediatePropagation) return !ev.defaultPrevented;
      }
      if (ev._stopPropagation) return !ev.defaultPrevented;
    }
    return !ev.defaultPrevented;
  }
}

export class FakeTextNode extends FakeNode {
  constructor(value, ownerDocument) {
    super(3, ownerDocument);
    this.nodeValue = String(value ?? '');
  }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v ?? ''); }
}

export class FakeElement extends FakeNode {
  constructor(tagName, ownerDocument) {
    super(1, ownerDocument);
    this.tagName = String(tagName || 'div').toUpperCase();
    this._attrs = new Map();
    this.style = {};
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this._value = undefined;
    this._rect = { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32 };
    this.classList = {
      contains: cls => this.className.split(/\s+/).filter(Boolean).includes(cls),
      add: cls => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        set.add(cls);
        this.className = [...set].join(' ');
      },
      remove: cls => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        set.delete(cls);
        this.className = [...set].join(' ');
      },
    };
    this.dataset = new Proxy({}, {
      get: (_t, key) => {
        const attr = `data-${String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase())}`;
        return this.getAttribute(attr) ?? undefined;
      },
      set: (_t, key, val) => {
        const attr = `data-${String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase())}`;
        this.setAttribute(attr, val);
        return true;
      },
    });
  }
  get id() { return this._attrs.get('id') || ''; }
  set id(v) { this._attrs.set('id', String(v)); }
  get className() { return this._attrs.get('class') || ''; }
  set className(v) { this._attrs.set('class', String(v)); }
  get type() { return this._attrs.get('type') || ''; }
  set type(v) { this._attrs.set('type', String(v)); }
  get value() {
    if (this.tagName === 'SELECT') {
      if (this._value !== undefined) return this._value;
      const opt = this.children.find(c => c.tagName === 'OPTION' && c.selected) || this.children[0];
      return opt ? opt.value : '';
    }
    return this._value ?? '';
  }
  set value(v) {
    this._value = String(v ?? '');
    if (this.tagName === 'SELECT') {
      for (const c of this.children) {
        if (c.tagName === 'OPTION') c.selected = c.value === this._value;
      }
    }
  }
  get textContent() { return this.childNodes.map(c => c.textContent).join(''); }
  set textContent(v) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    const str = String(v ?? '');
    if (str) this.appendChild(this.ownerDocument.createTextNode(str));
  }
  setAttribute(k, v) { this._attrs.set(String(k), String(v)); }
  getAttribute(k) { return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null; }
  hasAttribute(k) { return this._attrs.has(String(k)); }
  removeAttribute(k) { this._attrs.delete(String(k)); }
  matches(sel) { return matchesSelector(this, sel); }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = node => {
      for (const c of node.childNodes) {
        if (c.nodeType === 1) {
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() { return { ...this._rect }; }
  focus() { this.ownerDocument.activeElement = this; }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
  }
}

export class FakeDocument extends FakeNode {
  constructor() {
    super(9, null);
    this.ownerDocument = this;
    this.activeElement = null;
    this._observers = new Set();
    this.documentElement = this.createElement('html');
    this.head = this.createElement('head');
    this.body = this.createElement('body');
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createTextNode(text) { return new FakeTextNode(text, this); }
  getElementById(id) {
    const walk = node => {
      for (const c of node.childNodes) {
        if (c.nodeType === 1) {
          if (c.id === id) return c;
          const found = walk(c);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(this.documentElement);
  }
  querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  querySelector(sel) { return this.documentElement.querySelector(sel); }
  _notifyObservers(target, detail) {
    for (const obs of this._observers) obs._enqueue(target, detail);
  }
}
