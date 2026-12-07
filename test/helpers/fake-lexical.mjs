export function createFakeLexical({
  onSetEditorState = null,
  enableContextScopeMention = false,
  contextScopeText = '[/compact](slashCommand;compact)',
} = {}) {
  let keyCounter = 1;
  const nextKey = () => String(keyCounter++);

  class FakeLexicalTextNode {
    constructor(text = '') {
      this.__type = 'text';
      this.__key = nextKey();
      this.__text = String(text);
    }
    static importJSON(json) { return new FakeLexicalTextNode(json?.text || ''); }
    getType() { return 'text'; }
    getTextContent() { return this.__text; }
    clone() { return new FakeLexicalTextNode(this.__text); }
    toJSON() { return { type: 'text', text: this.__text }; }
  }

  class FakeBeautifulMentionNode {
    constructor(trigger = '/', value = '', data = null) {
      this.__type = 'beautifulMention';
      this.__key = nextKey();
      this.__trigger = trigger;
      this.__value = value;
      this.__data = data ? JSON.parse(JSON.stringify(data)) : null;
    }
    static importJSON(json) { return new FakeBeautifulMentionNode(json?.trigger, json?.value, json?.data); }
    getType() { return 'beautifulMention'; }
    getValue() { return this.__value; }
    getTrigger() { return this.__trigger; }
    getData() { return this.__data; }
    getTextContent() { return String(this.__trigger || '') + String(this.__value || ''); }
    clone() { return new FakeBeautifulMentionNode(this.__trigger, this.__value, this.__data); }
    toJSON() {
      return {
        type: 'beautifulMention',
        trigger: this.__trigger,
        value: this.__value,
        data: this.__data ? JSON.parse(JSON.stringify(this.__data)) : null,
      };
    }
  }

  class FakeContextScopeItemMentionNode {
    constructor(trigger = '@', value = 'contextScopeItemMention', data = null) {
      this.__type = 'contextScopeItemMention';
      this.__key = nextKey();
      this.__trigger = trigger;
      this.__value = value;
      this.__data = data ? JSON.parse(JSON.stringify(data)) : null;
    }
    static importJSON(json) { return new FakeContextScopeItemMentionNode(json?.trigger, json?.value, json?.data); }
    getType() { return 'contextScopeItemMention'; }
    getValue() { return this.__value; }
    getTrigger() { return this.__trigger; }
    getData() { return this.__data; }
    getTextContent() { return contextScopeText; }
    clone() { return new FakeContextScopeItemMentionNode(this.__trigger, this.__value, this.__data); }
    toJSON() {
      return {
        type: 'contextScopeItemMention',
        trigger: this.__trigger,
        value: this.__value,
        data: this.__data ? JSON.parse(JSON.stringify(this.__data)) : null,
      };
    }
  }

  class FakeParagraphNode {
    constructor() {
      this.__type = 'paragraph';
      this.__key = nextKey();
      this._children = [];
      this._onMutate = null;
    }
    static importJSON() { return new FakeParagraphNode(); }
    getType() { return 'paragraph'; }
    append(...nodes) {
      this._children.push(...nodes);
      this._onMutate?.();
      return this;
    }
    selectEnd() {}
    getTextContent() { return this._children.map(c => c.getTextContent()).join(''); }
    clone() {
      const p = new FakeParagraphNode();
      for (const c of this._children) p._children.push(c.clone());
      return p;
    }
    toJSON() { return { type: 'paragraph', children: this._children.map(c => c.toJSON()) }; }
  }

  class FakeRootNode {
    constructor() {
      this.__type = 'root';
      this.__key = 'root';
      this._children = [];
      this._onMutate = null;
    }
    getType() { return 'root'; }
    clear() {
      this._children = [];
      this._onMutate?.();
    }
    append(...nodes) {
      for (const n of nodes) {
        n._onMutate = this._onMutate;
        this._children.push(n);
      }
      this._onMutate?.();
      return this;
    }
    getTextContent() { return this._children.map(c => c.getTextContent()).join('\n'); }
    clone() {
      const r = new FakeRootNode();
      for (const c of this._children) r._children.push(c.clone());
      return r;
    }
    toJSON() { return { type: 'root', children: this._children.map(c => c.toJSON()) }; }
  }

  function makeEditorState(root) {
    const state = {
      _root: root,
      _nodeMap: new Map(),
      rebuild() {
        this._nodeMap.clear();
        this._nodeMap.set('root', this._root);
        const visit = n => {
          for (const child of n._children || []) {
            this._nodeMap.set(child.__key, child);
            if (child._children) visit(child);
          }
        };
        visit(this._root);
      },
      read(fn) { return fn(); },
      clone() { return makeEditorState(this._root.clone()); },
      toJSON() { return this._root.toJSON(); },
    };
    const bindMutate = () => state.rebuild();
    root._onMutate = bindMutate;
    for (const c of root._children) c._onMutate = bindMutate;
    state.rebuild();
    return state;
  }

  let currentState = makeEditorState(new FakeRootNode());
  const nodeEntries = [
    ['paragraph', { klass: FakeParagraphNode }],
    ['text', { klass: FakeLexicalTextNode }],
    ['beautifulMention', { klass: FakeBeautifulMentionNode }],
  ];
  if (enableContextScopeMention) {
    nodeEntries.push(['contextScopeItemMention', { klass: FakeContextScopeItemMentionNode }]);
  }

  const editor = {
    _nodes: new Map(nodeEntries),
    getEditorState() { return currentState; },
    setEditorState(nextState) {
      currentState = nextState.clone();
      onSetEditorState?.(currentState);
    },
    parseEditorState(json) {
      const root = new FakeRootNode();
      const children = Array.isArray(json?.root?.children) ? json.root.children : [];
      for (const pJson of children) {
        const p = new FakeParagraphNode();
        for (const c of pJson.children || []) {
          if (c.type === 'contextScopeItemMention') p.append(FakeContextScopeItemMentionNode.importJSON(c));
          else if (c.type === 'beautifulMention') p.append(FakeBeautifulMentionNode.importJSON(c));
          else p.append(FakeLexicalTextNode.importJSON(c));
        }
        root.append(p);
      }
      return makeEditorState(root);
    },
    update(fn) {
      const working = currentState.clone();
      currentState = working;
      fn();
      working.rebuild();
      onSetEditorState?.(currentState);
    },
    setText(text) {
      const root = new FakeRootNode();
      if (text) {
        for (const line of String(text).split('\n\n')) {
          const p = new FakeParagraphNode();
          p.append(new FakeLexicalTextNode(line));
          root.append(p);
        }
      }
      currentState = makeEditorState(root);
      onSetEditorState?.(currentState);
    },
    clear() { editor.setText(''); },
    getText() { return currentState._root.getTextContent(); },
  };
  return editor;
}
