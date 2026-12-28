'use strict';
// Just enough of a browser page to run the real renderer scripts (src/renderer/*.js) in a test: elements, events, simple selectors.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class FakeNode {
  constructor() { this.parentNode = null; }
  remove() { if (this.parentNode) { this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this); this.parentNode = null; } }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.nodeValue = text; }
  get textContent() { return this.nodeValue; }
  set textContent(t) { this.nodeValue = String(t); }
}
class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag.toUpperCase(), childNodes: [], attrs: {}, className: '', listeners: {}, disabled: false, checked: false, scrollTop: 0 });
    this.style = { setProperty(k, v) { this[k] = v; } };
    this.ownValue = '';
    const names = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (c) => names().includes(c),
      toggle: (c, on = !names().includes(c)) => { this.className = [...names().filter((x) => x !== c), ...(on ? [c] : [])].join(' '); },
      add: (c) => this.classList.toggle(c, true), remove: (c) => this.classList.toggle(c, false),
    };
  }
  get children() { return this.childNodes.filter((c) => c instanceof FakeElement); }
  contains(n) { for (let e = n; e; e = e.parentNode) if (e === this) return true; return false; }
  get lastChild() { return this.childNodes.at(-1) || null; }
  get lastElementChild() { return this.children.at(-1) || null; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(t) { this.replaceChildren(new FakeText(String(t))); }
  get hidden() { return 'hidden' in this.attrs; }
  set hidden(on) { if (on) this.attrs.hidden = ''; else delete this.attrs.hidden; }
  get value() { return this.ownValue; }
  set value(v) { this.ownValue = String(v); }
  append(...kids) { for (const k of kids) { const n = k instanceof FakeNode ? k : new FakeText(String(k)); n.remove(); n.parentNode = this; this.childNodes.push(n); } }
  prepend(...kids) { const old = this.childNodes; this.childNodes = []; this.append(...kids); this.childNodes.push(...old); }
  replaceChildren(...kids) { for (const c of [...this.childNodes]) c.remove(); this.append(...kids); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
  fire(type, extra = {}) { return Promise.all([...(this.listeners[type] || [])].map((f) => f({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...extra }))); }
  click() { if (!this.disabled) return this.fire('click'); return undefined; }
  get title() { return this.attrs.title || ''; }
  set title(t) { this.attrs.title = String(t); }
  focus() {}
  matches(sel) {
    return sel.split(',').some((one) => {
      // "a b": this matches b and has an ancestor that matches a.
      const parts = one.trim().split(/\s+/);
      if (parts.length > 1) {
        if (!this.matches(parts.at(-1))) return false;
        for (let e = this.parentNode; e instanceof FakeElement; e = e.parentNode) if (e.matches(parts.slice(0, -1).join(' '))) return true;
        return false;
      }
      const m = /^([\w-]*)((?:[.#][\w-]+)*)$/.exec(one.trim());
      if (!m) throw new Error(`fakedom: unsupported selector "${sel}"`);
      return (!m[1] || m[1].toUpperCase() === this.tagName) && (m[2].match(/[.#][\w-]+/g) || []).every((p) => (p[0] === '#' ? this.id === p.slice(1) : this.classList.contains(p.slice(1))));
    });
  }
  querySelectorAll(sel) { return this.children.flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

/** Whether an element (and everything around it) is shown. */
const shown = (el) => { for (let e = el; e; e = e.parentNode) if (e.hidden || e.style?.display === 'none') return false; return true; };

/**
 * Runs the given renderer scripts in one shared scope, like index.html does. `call(channel, ...args)` stands in for the main process.
 * Returns { document, run(code), emit(event, data), all(selector) visible elements, button(text), text() what the top window says, settle() }.
 */
function openPage(files, { call, globals = {} }) {
  const document = new FakeElement('document');
  document.createElement = (tag) => new FakeElement(tag);
  document.createTextNode = (t) => new FakeText(t);
  document.createElementNS = (_ns, tag) => new FakeElement(tag);
  for (const id of ['modal-root', 'toasts', 'view']) { const d = new FakeElement('div'); d.setAttribute('id', id); document.append(d); }
  document.body = document;
  let busy = 0;
  const tracked = async (...a) => { busy++; try { return await call(...a); } finally { busy--; } };
  // Short waits (typing pauses) are cut short; long ones (a toast going away) never hold the test up.
  const later = (f, ms = 0, ...a) => { const t = setTimeout(f, ms > 500 ? ms : 5, ...a); if (ms > 500) t.unref(); return t; };
  const heard = {}; // on('event') listeners; emit() sends one like the main process does
  const window = { junction: { call: tracked, on: (name, f) => { (heard[name] ||= []).push(f); return () => {}; } }, innerWidth: 1280, innerHeight: 800 };
  const context = vm.createContext({ document, window, Node: FakeNode, Element: FakeElement, DocumentFragment: class { replaceChildren() {} append() {} prepend() {} }, console, setTimeout: later, clearTimeout, queueMicrotask, ...globals });
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8'), context, { filename: f });
  const all = (sel) => document.querySelectorAll(sel).filter(shown);
  const visibleText = (el) => (el.hidden || el.style?.display === 'none' ? '' : el.childNodes ? el.childNodes.map(visibleText).join(' ') : el.nodeValue);
  return {
    document, all, emit: (name, data) => { for (const f of heard[name] || []) f(data); }, run: (code) => vm.runInContext(code, context),
    button: (text) => { const b = all('button').filter((x) => x.textContent.startsWith(text)).at(-1); if (!b) throw new Error(`No "${text}" button. The page says: ${visibleText(document)}`); return b; },
    text: () => visibleText(document.querySelector('#modal-root')).replace(/\s+/g, ' ').trim(),
    /** Waits until nothing has been asked of the main process for a moment. */
    settle: async () => { for (let calm = 0; calm < 3;) { await new Promise((r) => setTimeout(r, 12)); calm = busy ? 0 : calm + 1; } },
  };
}

module.exports = { openPage, shown };
