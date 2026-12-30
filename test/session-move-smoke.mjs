// Client smoke check for @kcck/dsh-session-move (client.js).
//
// Self-built tiny React hooks runtime (Fragment / createElement / useReducer /
// useState / useRef / useEffect — recording the hook-type sequence of every
// render so the unconditional-hooks regression can be asserted) and a fake DOM
// with capture/bubble dispatch, stopImmediatePropagation semantics, a simple
// attribute `closest` matcher and fake timers.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const CLIENT = join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js')
const code = readFileSync(CLIENT, 'utf8')

/* ------------------------------------------------------------------ */
/* Fake timers                                                         */
/* ------------------------------------------------------------------ */

let timerSeq = 0
let timerNow = 0
const timers = new Map()
function fakeSetTimeout(fn, ms) {
  const id = (timerSeq += 1)
  timers.set(id, { fn, at: timerNow + (Number(ms) || 0), delay: Number(ms) || 0 })
  return id
}
function fakeClearTimeout(id) {
  timers.delete(id)
}
function advanceTimers(ms) {
  const target = timerNow + ms
  for (;;) {
    let nextId = null
    let nextAt = Infinity
    for (const [id, entry] of timers) {
      if (entry.at <= target && entry.at < nextAt) {
        nextAt = entry.at
        nextId = id
      }
    }
    if (nextId === null) break
    const entry = timers.get(nextId)
    timers.delete(nextId)
    timerNow = entry.at
    try { entry.fn() } catch (error) { /* surface via later asserts */ }
  }
  timerNow = target
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
async function flushAsync() {
  for (let i = 0; i < 6; i += 1) await tick()
}

/* ------------------------------------------------------------------ */
/* Fake DOM                                                            */
/* ------------------------------------------------------------------ */

function matchSelector(el, selector) {
  const trimmed = String(selector).trim()
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(trimmed)) return el.tagName === trimmed.toUpperCase()
  const match = /^\[([A-Za-z0-9_-]+)(?:(\^=|=)"([^"]*)")?\]$/.exec(trimmed)
  if (!match) throw new Error('fake DOM: unsupported selector ' + trimmed)
  const actual = el.getAttribute(match[1])
  if (actual === null || actual === undefined) return false
  if (!match[2]) return true
  if (match[2] === '=') return String(actual) === match[3]
  return String(actual).startsWith(match[3])
}

function makeTextNode(text) {
  return { nodeType: 3, textContent: String(text), children: [], parentNode: null }
}

function makeElement(tag) {
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id: '',
    textContent: '',
    className: '',
    disabled: false,
    type: '',
    attributes: new Map(),
    children: [],
    parentNode: null,
    style: { cssText: '' },
    _listeners: new Map(),
    _rect: null,
    offsetWidth: 220,
    offsetHeight: 120,
    setAttribute(name, value) {
      const key = String(name)
      this.attributes.set(key, String(value))
      if (key === 'id') this.id = String(value)
      if (key === 'class') this.className = String(value)
    },
    getAttribute(name) {
      const key = String(name)
      return this.attributes.has(key) ? this.attributes.get(key) : null
    },
    hasAttribute(name) { return this.attributes.has(name) },
    addEventListener(type, fn, capture) { addListener(this, type, fn, capture) },
    removeEventListener(type, fn, capture) { removeListener(this, type, fn, capture) },
    appendChild(child) {
      if (!child) return child
      if (child.parentNode && typeof child.parentNode.removeChild === 'function') child.parentNode.removeChild(child)
      child.parentNode = this
      this.children.push(child)
      return child
    },
    removeChild(child) {
      const index = this.children.indexOf(child)
      if (index >= 0) this.children.splice(index, 1)
      if (child) child.parentNode = null
      return child
    },
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === 'function') this.parentNode.removeChild(this)
    },
    get firstChild() { return this.children.length > 0 ? this.children[0] : null },
    contains(node) {
      let cur = node
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    },
    matches(selector) { return matchSelector(this, selector) },
    closest(selector) {
      let cur = this
      while (cur && cur.nodeType === 1) {
        if (matchSelector(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    },
    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.nodeType !== 1) continue
          if (matchSelector(child, selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    },
    querySelector(selector) {
      const all = this.querySelectorAll(selector)
      return all.length > 0 ? all[0] : null
    },
    getBoundingClientRect() {
      return this._rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    },
    focus() { doc.activeElement = this },
  }
  return el
}

const listenersByTarget = new Map()
function addListener(target, type, fn, capture) {
  if (!listenersByTarget.has(target)) listenersByTarget.set(target, new Map())
  const map = listenersByTarget.get(target)
  if (!map.has(type)) map.set(type, [])
  map.get(type).push({ fn, capture: capture === true })
}
function removeListener(target, type, fn, capture) {
  const map = listenersByTarget.get(target)
  if (!map) return
  const list = map.get(type)
  if (!list) return
  const index = list.findIndex((entry) => entry.fn === fn && entry.capture === (capture === true))
  if (index >= 0) list.splice(index, 1)
}
function listenersOf(target, type, capture) {
  const map = listenersByTarget.get(target)
  if (!map) return []
  return (map.get(type) || []).filter((entry) => entry.capture === capture)
}

const win = {
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener(type, fn, capture) { addListener(win, type, fn, capture) },
  removeEventListener(type, fn, capture) { removeListener(win, type, fn, capture) },
  getSelection() { return null },
  __ModuleLoader__: null,
}
const doc = {
  head: null,
  body: null,
  activeElement: null,
  hidden: false,
  createElement(tag) { return makeElement(tag) },
  addEventListener(type, fn, capture) { addListener(doc, type, fn, capture) },
  removeEventListener(type, fn, capture) { removeListener(doc, type, fn, capture) },
  querySelectorAll(selector) { return doc.body.querySelectorAll(selector) },
  querySelector(selector) { return doc.body.querySelector(selector) },
  getElementById(id) {
    const find = (node) => {
      if (!node || node.nodeType !== 1) return null
      if (node.id === id) return node
      for (const child of node.children || []) {
        const found = find(child)
        if (found) return found
      }
      return null
    }
    return find(doc.head) || find(doc.body)
  },
  contains(node) { return node === doc || doc.body.contains(node) || doc.head.contains(node) },
  elementsFromPoint() { return [] },
}
doc.head = makeElement('head')
doc.body = makeElement('body')
doc.head.parentNode = doc
doc.body.parentNode = doc
doc.activeElement = doc.body
win.document = doc
win.getSelection = () => null

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (node.nodeType === 3) return node.textContent
  let out = node.textContent || ''
  for (const child of node.children || []) out += textOf(child)
  return out
}

function findLabelEl(dom) {
  let found = null
  const walk = (node) => {
    for (const child of node.children || []) {
      if (child.nodeType === 1 && textOf(child) === '移动到项目' && !found) found = child
      walk(child)
    }
  }
  if (dom) walk(dom)
  return found
}

function fire(target, type, init = {}) {
  const evt = {
    type,
    target,
    currentTarget: null,
    clientX: init.clientX,
    clientY: init.clientY,
    relatedTarget: init.relatedTarget === undefined ? null : init.relatedTarget,
    key: init.key,
    dataTransfer: init.dataTransfer || (String(type).startsWith('drag') ? { dropEffect: 'none' } : undefined),
    defaultPrevented: false,
    _stopped: false,
    _immediateStopped: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this._stopped = true },
    stopImmediatePropagation() { this._immediateStopped = true; this._stopped = true },
  }
  const path = []
  let cur = target
  while (cur) {
    path.push(cur)
    cur = cur.parentNode
  }
  if (path[path.length - 1] === doc) path.push(win)
  else if (path[path.length - 1] !== win) path.push(win)
  const captureOrder = path.slice().reverse()
  const forNode = (node, capture) => {
    const list = listenersOf(node, type, capture)
    for (const entry of list.slice()) {
      if (evt._immediateStopped) return false
      evt.currentTarget = node
      entry.fn(evt)
    }
    return !evt._stopped
  }
  for (const node of captureOrder) {
    if (!forNode(node, true)) return evt
  }
  for (const node of path) {
    if (!forNode(node, false)) return evt
  }
  // Simulated React-root delegated click listener: fires for clicks that
  // reached the bubble end without being stopped.
  if (type === 'click' && evt._stopped !== true && hostDelegated.click) hostDelegated.click(evt)
  return evt
}
const hostDelegated = { click: null }

/* ------------------------------------------------------------------ */
/* React hooks runtime                                                 */
/* ------------------------------------------------------------------ */

let currentInstance = null
const React = {
  Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useReducer(reducer, initial) {
    const inst = currentInstance
    const idx = inst.index++
    inst.hookTypes.push('useReducer')
    if (!(idx in inst.hooks)) inst.hooks[idx] = { state: initial }
    const hook = inst.hooks[idx]
    return [hook.state, (action) => { hook.state = typeof action === 'function' ? action(hook.state) : action }]
  },
  useState(initial) {
    const inst = currentInstance
    const idx = inst.index++
    inst.hookTypes.push('useState')
    if (!(idx in inst.hooks)) inst.hooks[idx] = { value: typeof initial === 'function' ? initial() : initial }
    const hook = inst.hooks[idx]
    return [hook.value, (next) => { hook.value = typeof next === 'function' ? next(hook.value) : next }]
  },
  useRef(initial) {
    const inst = currentInstance
    const idx = inst.index++
    inst.hookTypes.push('useRef')
    if (!(idx in inst.hooks)) inst.hooks[idx] = { current: initial }
    return inst.hooks[idx]
  },
  useEffect(fn, deps) {
    const inst = currentInstance
    const idx = inst.index++
    inst.hookTypes.push('useEffect')
    let hook = inst.hooks[idx]
    if (!hook) { hook = { deps: undefined, cleanup: undefined }; inst.hooks[idx] = hook }
    const prev = hook.deps
    const changed = prev === undefined || !deps || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]))
    if (changed) inst.pendingEffects.push({ hook, fn, deps })
  },
}

function createInstance() {
  return { hooks: [], index: 0, hookTypes: [], pendingEffects: [], mounted: true }
}

function renderComponent(inst, Component, props) {
  currentInstance = inst
  inst.index = 0
  inst.hookTypes = []
  const vnode = Component(props)
  currentInstance = null
  return vnode
}

function flushEffects(inst) {
  const pending = inst.pendingEffects.splice(0)
  for (const entry of pending) {
    if (typeof entry.hook.cleanup === 'function') {
      try { entry.hook.cleanup() } catch (error) {}
    }
    entry.hook.cleanup = entry.fn()
    entry.hook.deps = entry.deps
  }
}

function unmountInstance(inst) {
  if (!inst || !inst.mounted) return
  inst.mounted = false
  for (const hook of inst.hooks) {
    if (hook && typeof hook.cleanup === 'function') {
      try { hook.cleanup() } catch (error) {}
      hook.cleanup = undefined
    }
  }
}

/** Turn a vnode tree (strings, our React.createElement output) into fake DOM. */
function renderVNode(vnode) {
  if (vnode === null || vnode === undefined || vnode === false || vnode === true) return null
  if (typeof vnode === 'string' || typeof vnode === 'number') return makeTextNode(vnode)
  if (Array.isArray(vnode)) return vnode.map(renderVNode).filter(Boolean)
  if (vnode.type === React.Fragment) {
    return (vnode.children || []).flat(Infinity).map(renderVNode).filter(Boolean)
  }
  if (typeof vnode.type === 'function') {
    const props = { ...(vnode.props || {}) }
    props.children = (vnode.children || []).flat(Infinity)
    return renderVNode(vnode.type(props))
  }
  if (typeof vnode.type === 'string') {
    const el = doc.createElement(vnode.type)
    const props = vnode.props || {}
    for (const key of Object.keys(props)) {
      const value = props[key]
      if (key === 'children' || key === 'ref' || key === 'style' || key === 'className') continue
      if (typeof value === 'function' || value === undefined || value === null || typeof value === 'boolean') continue
      if (key.startsWith('on')) continue
      el.setAttribute(key, String(value))
    }
    if (props.className) el.setAttribute('class', String(props.className))
    if (props.style && typeof props.style === 'object') {
      const css = Object.keys(props.style).map((key) => `${key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}:${props.style[key]}`).join(';')
      el.style.cssText = css
    }
    for (const kid of (vnode.children || []).flat(Infinity)) {
      const rendered = renderVNode(kid)
      if (rendered === null) continue
      if (Array.isArray(rendered)) {
        for (const one of rendered) if (one) el.appendChild(one)
      } else {
        el.appendChild(rendered)
      }
    }
    if (typeof props.ref === 'function') el._refFn = props.ref
    if (el._refFn) el._refFn(el)
    return el
  }
  return null
}

function findInTree(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findInTree(child, predicate)
      if (found) return found
    }
    return null
  }
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  return node.children ? findInTree(node.children, predicate) : null
}

/* ------------------------------------------------------------------ */
/* Fetch mock                                                          */
/* ------------------------------------------------------------------ */

const fetchLog = []
let workspaceItems = [
  { workspaceId: 'wsA', title: '项目A', path: 'C:\\wsA', isCurrent: true, disabled: true, disabledReason: 'current' },
  { workspaceId: 'wsB', title: '项目B', path: 'C:\\wsB', isCurrent: false, disabled: false, disabledReason: null },
  { workspaceId: 'wsGone', title: '已删除项目', path: 'C:\\gone', isCurrent: false, disabled: true, disabledReason: 'missing-dir' },
]
let workspaceStatus = 200
let moveQueue = []
let moveDefault = { status: 200, data: { ok: true, moved: true, sessionId: 's1', toWorkspaceTitle: '项目B', fromWorkspaceId: 'wsA', toWorkspaceId: 'wsB' } }

globalThis.fetch = async (url, options = {}) => {
  const target = String(url)
  fetchLog.push({ url: target, options })
  if (target.startsWith('/dsh-session-move/workspaces')) {
    if (workspaceStatus === 404) return { ok: false, status: 404, json: async () => null }
    if (workspaceStatus !== 200) return { ok: false, status: workspaceStatus, json: async () => ({ ok: false, code: 'session-move/unavailable', message: '缺少必要的宿主服务：workspaceRegistry' }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, items: workspaceItems }) }
  }
  if (target === '/dsh-session-move/move') {
    const response = moveQueue.length > 0 ? moveQueue.shift() : moveDefault
    return { ok: response.status < 400, status: response.status, json: async () => response.data }
  }
  throw new Error('unexpected fetch ' + target)
}

// Install fake timers + document/window globally for the loaded client code.
globalThis.window = win
globalThis.document = doc
globalThis.setTimeout = fakeSetTimeout
globalThis.clearTimeout = fakeClearTimeout
const realDateNow = Date.now
Date.now = () => 1700000000000 + timerNow

/* ------------------------------------------------------------------ */
/* Load the client bundle (primitives stub has no MenuItemButton)      */
/* ------------------------------------------------------------------ */

let loaded = null
win.__ModuleLoader__ = { load(mod) { loaded = mod } }
const primitivesStub = { IconCheckCircleOutlineRegular: function IconCheckCircleOutlineRegular() { return null } }
const requireFn = (name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
  throw new Error('unexpected require ' + name)
}
new Function('window', 'require', code)(win, requireFn)
assert.ok(loaded, 'module loaded')
assert.equal(loaded.id, '@kcck/dsh-session-move')
const plugin = loaded.factory(requireFn)

const slots = []
const effectCleanups = []
const ctx = {
  slots: {
    inject(name, fn) { slots.push(name); return fn() },
    register(options, component) {
      slots.push({ name: options.name, options, component })
      return () => {}
    },
  },
  remote: { commands: { execute() {} } },
  inject(services, fn) {
    fn({
      contextMenus: {
        register() { return () => {} },
        open() {},
        notify() {},
      },
    })
  },
  effect(callback) {
    const cleanup = callback()
    if (typeof cleanup === 'function') effectCleanups.push(cleanup)
    return cleanup
  },
  get() { return undefined },
}
plugin.apply(ctx)
await flushAsync()

const menuSlot = slots.find((entry) => entry && entry.name === 'sidebar.workspaces.session.menu.item')
assert.ok(menuSlot, 'session move slot registered: sidebar.workspaces.session.menu.item')
assert.equal(menuSlot.options.id, 'dsh-session-move')
assert.equal(menuSlot.options.order, 350)
const SmMenuItem = menuSlot.component
assert.equal(typeof SmMenuItem, 'function')

/* ------------------------------------------------------------------ */
/* Helpers to mount / unmount the menu entry component                 */
/* ------------------------------------------------------------------ */

let activeMenu = null

function mountMenu({ sessionId = 's1', displayTitle = '对话一' } = {}) {
  if (activeMenu) unmountMenu()
  const inst = createInstance()
  inst.closeMenuCalls = []
  const props = {
    sessionId,
    displayTitle,
    useMenuOpenState: () => [true, (open) => {
      inst.closeMenuCalls.push(open)
      if (open === false) unmountMenu()
    }],
  }
  const api = {
    inst,
    props,
    dom: null,
    vnode: null,
    hookTypesOnRender: [],
    unmount() {
      if (!inst.mounted) return
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          try { hook.cleanup() } catch (error) {}
          hook.cleanup = undefined
        }
      }
      inst.mounted = false
      if (api.dom && api.dom._refFn) {
        try { api.dom._refFn(null) } catch (error) {}
      }
      if (api.dom && api.dom.parentNode) api.dom.parentNode.removeChild(api.dom)
      api.dom = null
    },
  }
  const render = () => {
    if (api.dom && api.dom.parentNode) api.dom.parentNode.removeChild(api.dom)
    api.vnode = renderComponent(inst, SmMenuItem, props)
    api.hookTypesOnRender = [...inst.hookTypes]
    const dom = renderVNode(api.vnode)
    if (dom) {
      api.dom = dom
      doc.body.appendChild(dom)
    } else {
      api.dom = null
    }
    flushEffects(inst)
    return dom
  }
  api.render = render
  activeMenu = api
  render()
  return api
}

function unmountMenu() {
  if (activeMenu) {
    const menu = activeMenu
    activeMenu = null
    menu.unmount()
  }
}

function panelNodes() { return doc.body.querySelectorAll('[data-dsh-sm-panel]') }
function itemNodes() {
  const panel = panelNodes()[0]
  return panel ? panel.querySelectorAll('[data-dsh-sm-item]') : []
}
function toastNodes() { return doc.body.querySelectorAll('[data-dsh-sm-toast]') }
function moveFetches() { return fetchLog.filter((entry) => entry.url === '/dsh-session-move/move') }
function workspaceFetches() { return fetchLog.filter((entry) => entry.url.startsWith('/dsh-session-move/workspaces')) }

const hostTouch = { pointerdown: 0, rootClick: 0 }
doc.addEventListener('pointerdown', () => {
  hostTouch.pointerdown += 1
  unmountMenu() // simulates the host closing the menu on outside pointerdown
})
hostDelegated.click = () => {
  hostTouch.rootClick += 1
  unmountMenu() // simulates the React root click listener closing the menu
}

function resetHostCounters() {
  hostTouch.pointerdown = 0
  hostTouch.rootClick = 0
}

function press(target) {
  fire(target, 'pointerdown')
  fire(target, 'mousedown')
  return fire(target, 'click')
}

function clickItemByWs(wsId) {
  const row = itemNodes().find((node) => node.getAttribute('data-dsh-sm-ws') === wsId)
  assert.ok(row, 'panel item present for ' + wsId)
  return row
}

let rowContainer = null
function setSidebarRows(rows) {
  if (rowContainer && rowContainer.parentNode) rowContainer.parentNode.removeChild(rowContainer)
  rowContainer = doc.createElement('div')
  rowContainer.setAttribute('id', 'sidebar-rows')
  for (const spec of rows) {
    const el = doc.createElement('div')
    el.setAttribute('data-row-key', spec.key)
    if (spec.rect) el._rect = spec.rect
    if (spec.parent) spec.parent.appendChild(el)
    else if (spec.into) spec.into.appendChild(el)
    else rowContainer.appendChild(el)
    spec.el = el
  }
  doc.body.appendChild(rowContainer)
  return rows
}

function cleanupUi() {
  unmountMenu()
  advanceTimers(30000)
  for (const toast of toastNodes()) {
    if (toast.parentNode) toast.parentNode.removeChild(toast)
  }
  if (rowContainer && rowContainer.parentNode) rowContainer.parentNode.removeChild(rowContainer)
  rowContainer = null
  fetchLog.length = 0
  win.getSelection = () => null
  moveQueue = []
  moveDefault = { status: 200, data: { ok: true, moved: true, sessionId: 's1', toWorkspaceTitle: '项目B', fromWorkspaceId: 'wsA', toWorkspaceId: 'wsB' } }
  workspaceStatus = 200
  workspaceItems = [
    { workspaceId: 'wsA', title: '项目A', path: 'C:\\wsA', isCurrent: true, disabled: true, disabledReason: 'current' },
    { workspaceId: 'wsB', title: '项目B', path: 'C:\\wsB', isCurrent: false, disabled: false, disabledReason: null },
    { workspaceId: 'wsGone', title: '已删除项目', path: 'C:\\gone', isCurrent: false, disabled: true, disabledReason: 'missing-dir' },
  ]
}

/* ------------------------------------------------------------------ */
/* 1. menu entry renders when the plugin is active                     */
/* ------------------------------------------------------------------ */

{
  const menu = mountMenu()
  assert.ok(menu.dom, 'menu trigger rendered')
  const wrapper = menu.dom
  assert.equal(wrapper.getAttribute('data-dsh-sm-trigger'), '1')
  const triggerText = textOf(wrapper)
  assert.ok(triggerText.includes('移动到项目'), 'trigger text contains 移动到项目: ' + triggerText)
  // The primitives stub has no MenuItemButton -> fallback <button>.
  const fallbackButton = wrapper.querySelector('button')
  assert.ok(fallbackButton, 'fallback <button> rendered when MenuItemButton is missing')
  assert.ok(fallbackButton.className.includes('dsh-sm-menu-item'))
  assert.equal(fallbackButton.getAttribute('role'), 'menuitem')
  assert.deepEqual(menu.hookTypesOnRender, ['useRef', 'useRef', 'useEffect'])
  unmountMenu()
  cleanupUi()
}

/* ------------------------------------------------------------------ */
/* 3. B1 host interference guard + B8 regressions                      */
/* ------------------------------------------------------------------ */

// Pressing the trigger (via a child node) opens the panel and never reaches
// the host's outside-pointerdown / root-click listeners.
{
  const menu = mountMenu()
  resetHostCounters()
  const labelEl = findLabelEl(menu.dom)
  assert.ok(labelEl, 'label child element exists')
  const pressTrigger = () => {
    const down = fire(labelEl, 'pointerdown')
    const mdown = fire(labelEl, 'mousedown')
    assert.equal(down.defaultPrevented, false, 'trigger pointerdown is not prevented')
    assert.equal(mdown.defaultPrevented, false, 'trigger mousedown is not prevented')
    return fire(labelEl, 'click')
  }
  pressTrigger()
  await flushAsync()
  assert.equal(hostTouch.pointerdown, 0, 'host pointerdown listener never fired on trigger press')
  assert.equal(hostTouch.rootClick, 0, 'host root click listener never fired on trigger press')
  assert.equal(panelNodes().length, 1, 'panel opened by clicking the trigger')
  assert.equal(workspaceFetches().length, 1, 'one GET /workspaces on first open')
  assert.equal(itemNodes().length, 3, 'all three projects rendered')

  // Panel item press: pointerdown -> mousedown -> click must not reach host listeners,
  // must POST the move with the custom header and close the menu via closeMenu(false).
  resetHostCounters()
  const rowB = clickItemByWs('wsB')
  const titleEl = rowB.querySelector('[data-dsh-sm-title]') || rowB
  const movesBefore = moveFetches().length
  const panelDown = fire(titleEl, 'pointerdown')
  const panelMouseDown = fire(titleEl, 'mousedown')
  const panelClick = fire(titleEl, 'click')
  // N7: pointerdown/mousedown inside the panel are preventDefault'ed so focus
  // does not move (a focusout could bubble to the host root and dismiss the
  // menu); click is never prevented so dispatch still runs.
  assert.equal(panelDown.defaultPrevented, true, 'panel pointerdown prevents default (keeps focus, anti-focusout)')
  assert.equal(panelMouseDown.defaultPrevented, true, 'panel mousedown prevents default (anti-focusout)')
  assert.equal(panelClick.defaultPrevented, false, 'panel click is not prevented')
  assert.equal(hostTouch.pointerdown, 0, 'host pointerdown listener 0 fires when pressing a panel item')
  assert.equal(hostTouch.rootClick, 0, 'host root click listener 0 fires when pressing a panel item')
  assert.equal(menu.inst.closeMenuCalls.includes(false), true, 'closeMenu(false) was called')
  await flushAsync()
  assert.equal(moveFetches().length, movesBefore + 1, 'exactly one move POST sent')
  const post = moveFetches().at(-1)
  assert.equal(post.options.method, 'POST')
  assert.equal(post.options.headers['x-dsh-session-move'], '1')
  assert.equal(post.options.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(post.options.body), { sessionId: 's1', workspaceId: 'wsB' })
  assert.equal(activeMenu, null, 'menu unmounted after closeMenu(false)')
  await flushAsync()
  cleanupUi()
}

// B8 regression 1: hover auto-opens the panel after 150ms, then clicking the
// trigger keeps it open: still one panel node, GET /workspaces count stays 1.
{
  const menu = mountMenu()
  const enter = menu.vnode.props.onMouseEnter
  assert.equal(typeof enter, 'function')
  enter()
  advanceTimers(150)
  await flushAsync()
  assert.equal(panelNodes().length, 1, 'hover 150ms opens the panel')
  assert.equal(workspaceFetches().length, 1, 'one GET after hover open')
  resetHostCounters()
  const textChild = findLabelEl(menu.dom)
  fire(textChild, 'pointerdown')
  fire(textChild, 'mousedown')
  fire(textChild, 'click')
  await flushAsync()
  assert.equal(panelNodes().length, 1, 'panel still open after trigger click (open only, no toggle)')
  assert.equal(itemNodes().length, 3)
  assert.equal(workspaceFetches().length, 1, 'GET /workspaces still only sent once')
  assert.equal(hostTouch.pointerdown, 0)
  assert.equal(hostTouch.rootClick, 0)
  assert.equal(menu.inst.closeMenuCalls.length, 0)
  cleanupUi()
}

// B8 regression 2: fast double-click on the trigger -> panel stays open,
// single panel node, single GET.
{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  fire(labelEl, 'click')
  await flushAsync()
  assert.equal(panelNodes().length, 1, 'double click keeps exactly one panel node')
  assert.equal(workspaceFetches().length, 1, 'double click sends only one GET /workspaces')
  cleanupUi()
}

// Clicking the trigger once (without hover) also opens immediately.
{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  assert.equal(panelNodes().length, 1, 'plain click opens the panel')
  // Escape closes only the submenu, not the menu.
  const esc = fire(labelEl, 'keydown', { key: 'Escape' })
  assert.equal(esc.defaultPrevented, true, 'Escape is consumed while the panel is open')
  assert.equal(panelNodes().length, 0, 'Escape closed the submenu')
  assert.equal(menu.inst.closeMenuCalls.length, 0, 'menu itself was not asked to close')
  assert.equal(menu.inst.mounted, true, 'menu still mounted after Escape')
  // Escape with no panel open passes through untouched.
  const esc2 = fire(labelEl, 'keydown', { key: 'Escape' })
  assert.equal(esc2.defaultPrevented, false, 'Escape passes through when no panel is open')
  cleanupUi()
}

/* ------------------------------------------------------------------ */
/* 4. R2 hover + safe triangle                                         */
/* ------------------------------------------------------------------ */

{
  const menu = mountMenu()
  menu.dom._rect = { left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30 }
  menu.vnode.props.onMouseEnter()
  advanceTimers(150)
  await flushAsync()
  assert.equal(panelNodes().length, 1, 'hover opens the panel after 150ms')
  const panel = panelNodes()[0]
  panel._rect = { left: 260, top: 100, right: 480, bottom: 300, width: 220, height: 200 }
  assert.ok(textOf(panel).includes('只移动这条对话，分支不会跟随'), 'panel footer mentions the branch caveat')

  // Leave the trigger and move the pointer slowly inside the safe triangle.
  menu.vnode.props.onMouseLeave()
  fire(doc.body, 'mousemove', { clientX: 230, clientY: 108 })
  advanceTimers(450)
  assert.equal(panelNodes().length, 1, 'safe triangle keeps the panel alive after 450ms')
  // Now move far outside the triangle: next expiry closes it.
  fire(doc.body, 'mousemove', { clientX: 600, clientY: 500 })
  advanceTimers(450)
  assert.equal(panelNodes().length, 0, 'panel closes once the pointer leaves the safe triangle')
  cleanupUi()
}

// Panel error states: 404 -> restart hint; other failures -> host message.
{
  workspaceStatus = 404
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  assert.ok(textOf(panelNodes()[0]).includes('Host 路由未加载，请重启 DSH 后使用'), '404 shows restart hint')
  cleanupUi()
  workspaceStatus = 503
  const menu2 = mountMenu()
  const labelEl2 = findLabelEl(menu2.dom)
  fire(labelEl2, 'click')
  await flushAsync()
  assert.ok(textOf(panelNodes()[0]).includes('缺少必要的宿主服务'), 'non-404 failure shows host message: [' + textOf(panelNodes()[0]) + '] panels=' + panelNodes().length)
  cleanupUi()
}

/* ------------------------------------------------------------------ */
/* 5. Q4 full list + disabled states                                   */
/* ------------------------------------------------------------------ */

{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  const items = itemNodes()
  assert.equal(items.length, 3, 'all three projects listed')
  assert.equal(items[0].getAttribute('data-dsh-sm-disabled'), '1')
  assert.ok(textOf(items[0]).includes('✓'), 'current project shows ✓')
  assert.equal(items[1].getAttribute('data-dsh-sm-disabled'), '0')
  assert.equal(items[2].getAttribute('data-dsh-sm-disabled'), '1')
  assert.ok(textOf(items[2]).includes('目录不存在'), 'missing project shows reason 目录不存在')

  resetHostCounters()
  const before = moveFetches().length
  press(textOf(items[0]) && items[0])
  fire(items[0], 'click')
  await flushAsync()
  assert.equal(moveFetches().length, before, 'clicking the current project sends no POST')
  assert.equal(menu.inst.closeMenuCalls.length, 0, 'clicking the current project does not close the menu')
  assert.equal(panelNodes().length, 1, 'panel stays open after clicking a disabled row')

  fire(items[2], 'click')
  await flushAsync()
  assert.equal(moveFetches().length, before, 'clicking a disabled project sends no POST')
  assert.equal(panelNodes().length, 1)

  fire(items[1], 'click')
  await flushAsync()
  assert.equal(moveFetches().length, before + 1, 'clicking the enabled project sends one POST')
  assert.equal(JSON.parse(moveFetches().at(-1).options.body).workspaceId, 'wsB')
  cleanupUi()
}

/* ------------------------------------------------------------------ */
/* 6. R5 toast + undo + error copy                                     */
/* ------------------------------------------------------------------ */

{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  fire(clickItemByWs('wsB'), 'click')
  await flushAsync()
  assert.equal(toastNodes().length, 1, 'success toast shown')
  const toast = toastNodes()[0]
  assert.ok(textOf(toast).includes('已移动到「项目B」'), 'toast says 已移动到: ' + textOf(toast))
  const undoBtn = toast.querySelector('[data-dsh-sm-undo]')
  assert.ok(undoBtn, 'undo button present')
  assert.equal(undoBtn.textContent, '撤销')
  assert.equal(undoBtn.disabled, false)

  // Undo fails with session/active -> red error toast without any undo button.
  moveQueue.push({ status: 409, data: { ok: false, code: 'session/active', message: 'the conversation is still working' } })
  const postsBeforeUndo = moveFetches().length
  fire(undoBtn, 'click')
  await flushAsync()
  const undoPost = moveFetches().at(-1)
  assert.equal(moveFetches().length, postsBeforeUndo + 1, 'undo sends one POST')
  assert.equal(JSON.parse(undoPost.options.body).workspaceId, 'wsA', 'undo posts back to the previous project')
  assert.equal(JSON.parse(undoPost.options.body).sessionId, 's1')
  const afterUndo = toastNodes()
  assert.equal(afterUndo.length, 1, 'only the error toast remains')
  assert.ok(textOf(afterUndo[0]).includes('运行或等待'), 'undo busy error mentions 运行或等待: ' + textOf(afterUndo[0]))
  assert.equal(afterUndo[0].getAttribute('data-dsh-sm-toast-kind'), 'error')
  assert.equal(doc.body.querySelectorAll('[data-dsh-sm-undo]').length, 0, 'no undo button on the error toast')
  cleanupUi()
}

// Non-undo failure mapping + disabled undo when fromWorkspaceId is null.
{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  moveQueue.push({ status: 409, data: { ok: false, code: 'session/active', message: 'busy' } })
  fire(clickItemByWs('wsB'), 'click')
  await flushAsync()
  assert.ok(textOf(toastNodes()[0]).includes('运行或等待'), 'move busy error copy: ' + textOf(toastNodes()[0]))
  assert.equal(doc.body.querySelectorAll('[data-dsh-sm-undo]').length, 0, 'error toast has no undo button')
  cleanupUi()

  const menu2 = mountMenu()
  const labelEl2 = findLabelEl(menu2.dom)
  fire(labelEl2, 'click')
  await flushAsync()
  moveDefault = { status: 200, data: { ok: true, moved: true, sessionId: 's1', toWorkspaceTitle: '项目B', fromWorkspaceId: null } }
  fire(clickItemByWs('wsB'), 'click')
  await flushAsync()
  const undo = toastNodes()[0].querySelector('[data-dsh-sm-undo]')
  assert.ok(undo)
  assert.equal(undo.disabled, true, 'undo disabled when fromWorkspaceId is null')
  cleanupUi()
}

// N2: a 404 that carries a JSON business code is a real Host answer, not
// "routes not mounted"; only a bare 404 (no JSON code) keeps the restart hint.
{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  moveQueue.push({ status: 404, data: { ok: false, code: 'workspace/not-found', message: "找不到目标项目 'wsGone'" } })
  fire(clickItemByWs('wsB'), 'click')
  await flushAsync()
  const toast = toastNodes()[0]
  assert.ok(toast, 'error toast shown for 404 business error')
  assert.ok(textOf(toast).includes('找不到目标项目'), '404 + JSON code shows the business message: ' + textOf(toast))
  assert.equal(textOf(toast).includes('重启 DSH'), false, '404 with a business code must not say 重启 DSH')
  assert.equal(toast.getAttribute('data-dsh-sm-toast-kind'), 'error')
  assert.equal(doc.body.querySelectorAll('[data-dsh-sm-undo]').length, 0)
  cleanupUi()
}
{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  moveQueue.push({ status: 404, data: null })
  fire(clickItemByWs('wsB'), 'click')
  await flushAsync()
  assert.ok(textOf(toastNodes()[0]).includes('功能后台未加载，请重启 DSH 后重试'), 'bare 404 keeps the restart hint: ' + textOf(toastNodes()[0]))
  cleanupUi()
}
{
  const menu = mountMenu()
  const labelEl = findLabelEl(menu.dom)
  fire(labelEl, 'click')
  await flushAsync()
  moveQueue.push({ status: 404, data: { ok: false, code: 'session/not-found', message: "no stored conversation 's1'" } })
  fire(clickItemByWs('wsB'), 'click')
  await flushAsync()
  assert.ok(textOf(toastNodes()[0]).includes('找不到该对话记录'), 'session/not-found copy: ' + textOf(toastNodes()[0]))
  assert.equal(textOf(toastNodes()[0]).includes('重启 DSH'), false)
  cleanupUi()

  // N3: a rollback warning (partial rollback) is rendered as a small second line.
  const menu2 = mountMenu()
  const labelEl2 = findLabelEl(menu2.dom)
  fire(labelEl2, 'click')
  await flushAsync()
  moveQueue.push({
    status: 500,
    data: { ok: false, code: 'move/file-failed', message: '磁盘写入失败：EIO', rolledBack: false, warning: '回滚恢复源项目归属失败：re-attach exploded' },
  })
  fire(clickItemByWs('wsB'), 'click')
  await flushAsync()
  const warnToast = toastNodes()[0]
  assert.ok(textOf(warnToast).includes('磁盘写入失败'), 'error text still shown: ' + textOf(warnToast))
  const warnEl = warnToast.querySelector('[data-dsh-sm-toast-warning]')
  assert.ok(warnEl, 'rollback warning rendered as a small second line')
  assert.ok(textOf(warnEl).includes('回滚恢复源项目归属失败'), 'warning text shown: ' + textOf(warnEl))
  cleanupUi()
}

/* ------------------------------------------------------------------ */
/* 7. B7 drag & drop matrix (flat + nested DOM)                        */
/* ------------------------------------------------------------------ */

// Flat siblings: cross-project drag moves; same-project drag stays native.
{
  const rows = setSidebarRows([
    { key: 'workspace:wsA' },
    { key: 'session:s1' },
    { key: 'session:s2' },
    { key: 'workspace:wsB' },
  ])
  const s1 = rows[1].el
  const s2 = rows[2].el
  const wsA = rows[0].el
  const wsB = rows[3].el

  // cross-project
  let moveCount = moveFetches().length
  fire(s1, 'dragstart')
  const over = fire(wsB, 'dragover')
  assert.equal(over.defaultPrevented, true, 'cross-project dragover prevents default')
  assert.ok(wsB.className.includes('dsh-sm-drop-target'), 'target workspace row highlighted')
  const drop = fire(wsB, 'drop')
  assert.equal(drop.defaultPrevented, true, 'cross-project drop prevents default')
  assert.equal(wsB.className.includes('dsh-sm-drop-target'), false, 'highlight cleared after drop')
  await flushAsync()
  assert.equal(moveFetches().length, moveCount + 1, 'cross-project drop sends one move POST')
  assert.equal(JSON.parse(moveFetches().at(-1).options.body).workspaceId, 'wsB')
  assert.equal(JSON.parse(moveFetches().at(-1).options.body).sessionId, 's1')

  // same-project drag: no preventDefault on dragover/drop and no move request
  moveCount = moveFetches().length
  fire(s2, 'dragstart')
  const sameOver = fire(wsA, 'dragover')
  assert.equal(sameOver.defaultPrevented, false, 'same-project dragover left to the native sorter')
  assert.equal(wsA.className.includes('dsh-sm-drop-target'), false, 'no highlight on the same workspace')
  const sameDrop = fire(wsA, 'drop')
  assert.equal(sameDrop.defaultPrevented, false, 'same-project drop left to the native sorter')
  await flushAsync()
  assert.equal(moveFetches().length, moveCount, 'same-project drop sends no move POST')
  fire(s2, 'dragend')
  cleanupUi()
}

// Nested containers: owner resolution walks document order before the row.
{
  const container = doc.createElement('div')
  const groupA = doc.createElement('div')
  groupA.setAttribute('data-row-key', 'workspace:wsA')
  const innerA = doc.createElement('div')
  groupA.appendChild(innerA)
  const s1 = doc.createElement('div')
  s1.setAttribute('data-row-key', 'session:s1')
  innerA.appendChild(s1)
  const groupB = doc.createElement('div')
  groupB.setAttribute('data-row-key', 'workspace:wsB')
  container.appendChild(groupA)
  container.appendChild(groupB)
  if (rowContainer && rowContainer.parentNode) rowContainer.parentNode.removeChild(rowContainer)
  rowContainer = container
  doc.body.appendChild(container)

  const moveCount = moveFetches().length
  fire(s1, 'dragstart')
  const over = fire(groupB, 'dragover')
  assert.equal(over.defaultPrevented, true, 'nested layout: cross-project dragover accepted')
  const drop = fire(groupB, 'drop')
  assert.equal(drop.defaultPrevented, true, 'nested layout: cross-project drop accepted')
  await flushAsync()
  assert.equal(moveFetches().length, moveCount + 1, 'nested layout sends the move POST')
  assert.equal(JSON.parse(moveFetches().at(-1).options.body).workspaceId, 'wsB')
  cleanupUi()
}

// N8: the document-order guess is wrong (the row sits under the wrong
// workspace header); after GET /workspaces answers with isCurrent the corrected
// source workspace is used for dragover/drop.
{
  const rows = setSidebarRows([
    { key: 'workspace:wsB' },
    { key: 'session:s1' },
    { key: 'workspace:wsA' },
  ])
  const wsBRow = rows[0].el
  const sessionRow = rows[1].el
  const moveCount = moveFetches().length

  fire(sessionRow, 'dragstart')
  // Before the GET resolves the DOM-derived source is wsB, so dragging over
  // wsB looks like a same-project drag and is left to the native sorter.
  const beforeOver = fire(wsBRow, 'dragover')
  assert.equal(beforeOver.defaultPrevented, false, 'before isCurrent correction: DOM guess wsB looks same-project -> not taken over')
  await flushAsync() // GET /workspaces resolves -> isCurrent (wsA) corrects sourceWsId
  const afterOver = fire(wsBRow, 'dragover')
  assert.equal(afterOver.defaultPrevented, true, 'after isCurrent correction: wsA -> wsB is cross-project -> taken over')
  assert.ok(wsBRow.className.includes('dsh-sm-drop-target'), 'corrected drag highlights the target row')
  const afterDrop = fire(wsBRow, 'drop')
  assert.equal(afterDrop.defaultPrevented, true, 'corrected source: drop taken over')
  await flushAsync()
  assert.equal(moveFetches().length, moveCount + 1, 'corrected source sends the move POST')
  assert.equal(JSON.parse(moveFetches().at(-1).options.body).sessionId, 's1')
  assert.equal(JSON.parse(moveFetches().at(-1).options.body).workspaceId, 'wsB')
  cleanupUi()
}

// dragleave clears the highlight; unknown owner never takes over.
{
  const rows = setSidebarRows([
    { key: 'workspace:wsA' },
    { key: 'session:s1' },
    { key: 'workspace:wsB' },
  ])
  fire(rows[1].el, 'dragstart')
  const over = fire(rows[2].el, 'dragover')
  assert.equal(over.defaultPrevented, true)
  assert.ok(rows[2].el.className.includes('dsh-sm-drop-target'))
  fire(rows[2].el, 'dragleave', { relatedTarget: null })
  assert.equal(rows[2].el.className.includes('dsh-sm-drop-target'), false, 'dragleave clears highlight')
  fire(rows[1].el, 'dragend')
  cleanupUi()

  // Unknown owner: no preceding workspace row and geometric fallback cannot pick one.
  const rows2 = setSidebarRows([
    { key: 'session:sx', rect: { left: 0, top: 100, right: 100, bottom: 130, width: 100, height: 30 } },
    { key: 'workspace:wsB', rect: { left: 0, top: 200, right: 100, bottom: 230, width: 100, height: 30 } },
  ])
  const moveCount = moveFetches().length
  fire(rows2[0].el, 'dragstart')
  const unknownOver = fire(rows2[1].el, 'dragover')
  assert.equal(unknownOver.defaultPrevented, false, 'unknown owner: dragover not taken over')
  assert.equal(rows2[1].el.className.includes('dsh-sm-drop-target'), false)
  const unknownDrop = fire(rows2[1].el, 'drop')
  assert.equal(unknownDrop.defaultPrevented, false, 'unknown owner: drop not taken over')
  await flushAsync()
  assert.equal(moveFetches().length, moveCount, 'unknown owner sends no move POST')
  cleanupUi()
}

// Non-empty text selection at dragstart -> the drag is never taken over.
{
  const rows = setSidebarRows([
    { key: 'workspace:wsA' },
    { key: 'session:s1' },
    { key: 'workspace:wsB' },
  ])
  win.getSelection = () => ({ toString: () => 'selected text', isCollapsed: false })
  const moveCount = moveFetches().length
  fire(rows[1].el, 'dragstart')
  const over = fire(rows[2].el, 'dragover')
  assert.equal(over.defaultPrevented, false, 'non-empty selection: dragstart ignored, dragover not taken over')
  const drop = fire(rows[2].el, 'drop')
  assert.equal(drop.defaultPrevented, false, 'non-empty selection: drop not taken over')
  await flushAsync()
  assert.equal(moveFetches().length, moveCount, 'non-empty selection sends no move POST')
  win.getSelection = () => null
  cleanupUi()
}

// A throw inside a drag handler is swallowed and never propagates.
{
  for (const type of ['dragstart', 'dragover', 'dragleave', 'drop', 'dragend']) {
    const handlers = listenersOf(doc, type, true)
    assert.ok(handlers.length >= 1, 'document capture listener installed for ' + type)
    const hostileTarget = { closest() { throw new Error('boom from fake DOM') } }
    for (const entry of handlers) {
      let threw = false
      try {
        entry.fn({ type, target: hostileTarget, preventDefault() { throw new Error('should not reach preventDefault') } })
      } catch (error) {
        threw = true
      }
      assert.equal(threw, false, 'drag handler swallowed the exception: ' + type)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 2b. primitives MenuItemButton path (separate loader)                */
/* ------------------------------------------------------------------ */

{
  const savedDoc = globalThis.document
  const env2 = (() => {
    const w2 = {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      getSelection() { return null },
      __ModuleLoader__: null,
    }
    const d2 = {
      head: makeElement('head'),
      body: makeElement('body'),
      activeElement: null,
      hidden: false,
      createElement(tag) { return makeElement(tag) },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll(selector) { return d2.body.querySelectorAll(selector) },
      querySelector(selector) { return d2.body.querySelector(selector) },
      getElementById() { return null },
      contains() { return true },
      elementsFromPoint() { return [] },
    }
    d2.head.parentNode = d2
    d2.body.parentNode = d2
    w2.document = d2
    return { window: w2, document: d2 }
  })()
  let loaded2 = null
  env2.window.__ModuleLoader__ = { load(mod) { loaded2 = mod } }
  const require2 = (name) => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        MenuItemButton(props) {
          const kids = props.children || []
          return React.createElement('div', { role: 'menuitem', class: 'prim-menu-item-stub' }, ...kids)
        },
      }
    }
    throw new Error('unexpected require ' + name)
  }
  globalThis.document = env2.document
  try {
    new Function('window', 'require', code)(env2.window, require2)
    const slots2 = []
    const ctx2 = {
      slots: {
        inject(name, fn) { fn() },
        register(options, component) { slots2.push({ name: options.name, options, component }); return () => {} },
      },
      remote: { commands: { execute() {} } },
      inject(services, fn) {
        fn({
          contextMenus: {
            register() { return () => {} },
            open() {},
            notify() {},
          },
        })
      },
      effect(callback) { const cleanup = callback(); return cleanup },
      get() { return undefined },
    }
    loaded2.factory(require2).apply(ctx2)
    const slot2 = slots2.find((entry) => entry && entry.name === 'sidebar.workspaces.session.menu.item')
    assert.ok(slot2, 'primitives sandbox: session move slot registered')
    const inst2 = createInstance()
    const props2 = { sessionId: 's1', useMenuOpenState: () => [true, () => {}] }
    const vnode2 = renderComponent(inst2, slot2.component, props2)
    const dom2 = renderVNode(vnode2)
    assert.ok(dom2, 'primitives sandbox: menu rendered')
    assert.ok(dom2.className.includes('prim-menu-item-stub') || dom2.querySelector('[role="menuitem"]'), 'MenuItemButton used when primitives resolve')
    assert.ok(textOf(dom2).includes('移动到项目'))
  } finally {
    globalThis.document = savedDoc
  }
}

/* ------------------------------------------------------------------ */
/* Done                                                                */
/* ------------------------------------------------------------------ */

Date.now = realDateNow
console.log('SESSION_MOVE_SMOKE_PASS')