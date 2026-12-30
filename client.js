/**
 * dsh-session-move — client half.
 *
 * Standalone extraction of the sessionMove feature from ui-tweaks: a
 * 「移动到项目」 entry in the sidebar session ⋯ menu (with a project submenu)
 * and left-button drag & drop onto a workspace row. All real work is done by
 * the Host routes in session-move-host.js.
 */
window.__ModuleLoader__.load({
  id: '@kcck/dsh-session-move',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /* ---------------------------------------------------------------- */
    /* Feature: sessionMove (menu submenu + drag & drop)                 */
    /* ---------------------------------------------------------------- */

    // The `⋯` menu on a sidebar conversation gets a
    // 「移动到项目 ▸」entry whose hover/click opens a pure-DOM submenu of every
    // project; dragging a conversation row onto another project's workspace
    // header row moves it there too. All real work is done by the Host routes
    // in session-move-host.js; this half renders the UI and calls them.
    //
    // Why the window-capture guard exists: the sidebar menu closes itself on
    // any outside pointerdown / click at the document or React root level. The
    // submenu is a DOM node outside the menu's tree, so without stopping those
    // events in the window capture phase every click on a submenu item would
    // unmount the menu before the click could be dispatched. The guard is
    // attached once (not per menu) and only ever stops events whose target is
    // inside our own trigger or panel.

    const SESSION_MOVE_WORKSPACES_PATH = '/dsh-session-move/workspaces';
    const SESSION_MOVE_MOVE_PATH = '/dsh-session-move/move';
    const SESSION_MOVE_HEADER = 'x-dsh-session-move';
    const SM_PANEL_CSS = 'position:fixed;z-index:2147483000;min-width:220px;max-width:320px;max-height:min(380px, calc(100vh - 24px));overflow-y:auto;padding:4px;border-radius:8px;border:1px solid var(--dsw-alias-border-primary,rgba(255,255,255,.14));background:var(--dsw-alias-bg-elevated,#252526);color:var(--dsw-alias-label-primary,#e5e7eb);box-shadow:0 8px 24px rgba(0,0,0,.32);font:13px/20px sans-serif;box-sizing:border-box;';
    const SM_FOOTER_CSS = 'padding:6px 8px 4px;font-size:11px;opacity:.6;border-top:1px solid rgba(128,128,128,.2);margin-top:4px;';
    const SM_DROP_CLASS = 'dsh-sm-drop-target';
    const SM_STYLE_ID = 'dsh-session-move-style';
    const SM_GUARD_EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown'];
    const SM_DRAG_EVENTS = ['dragstart', 'dragover', 'dragleave', 'drop', 'dragend'];
    const SM_MENU_FALLBACK_CSS = '.dsh-sm-menu-item{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:6px 8px;box-sizing:border-box;border:0;border-radius:var(--dsw-radius-md,6px);background:transparent;color:var(--dsw-alias-label-primary,#e5e7eb);font-size:13px;line-height:20px;text-align:left;cursor:pointer;font-family:inherit}'
      + '.dsh-sm-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}'
      + '.dsh-sm-drop-target{background:var(--dsw-alias-interactive-bg-hover,rgba(63,140,255,.18)) !important;outline:1px solid var(--dsw-alias-brand-primary,rgba(63,140,255,.65));outline-offset:-1px;border-radius:6px}';

    // MenuItemButton from the official primitives bundle renders exactly like a
    // built-in menu row; when it cannot be resolved we fall back to a plain
    // styled <button> so the entry never disappears.
    let SmMenuItemButton = null;
    try {
      const smPrimitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (smPrimitives && smPrimitives.MenuItemButton) SmMenuItemButton = smPrimitives.MenuItemButton;
    } catch (error) {
      SmMenuItemButton = null;
    }

    const smControllerByEl = new WeakMap(); // trigger wrapper element -> controller
    const smControllers = new Set();
    const smMoving = new Set(); // session ids with an in-flight move
    const smToasts = new Set();
    let smPanel = null; // the one open submenu record
    let smDrag = null; // { sessionId, sourceWsId } while a row is being dragged
    let smHighlightRow = null;
    let smPointer = { x: -1, y: -1 };
    let smPointerAt = 0;
    let smToastSeq = 0;

    function isSmEnabled() {
      return true;
    }

    function smMakeEl(tag, attrs, cssText) {
      const el = document.createElement(tag);
      if (attrs) {
        for (const key of Object.keys(attrs)) {
          try { el.setAttribute(key, attrs[key]); } catch (error) {}
        }
      }
      if (cssText) {
        try { el.style.cssText = cssText; } catch (error) {}
      }
      return el;
    }

    function smRemoveEl(el) {
      try {
        if (!el) return;
        if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el);
        else if (typeof el.remove === 'function') el.remove();
      } catch (error) {}
    }

    function smAddClass(el, cls) {
      try {
        if (!el) return;
        if (el.classList && typeof el.classList.add === 'function') { el.classList.add(cls); return; }
        const cur = String(el.className || '');
        if (cur.split(/\s+/).indexOf(cls) < 0) el.className = cur ? cur + ' ' + cls : cls;
      } catch (error) {}
    }

    function smRemoveClass(el, cls) {
      try {
        if (!el) return;
        if (el.classList && typeof el.classList.remove === 'function') { el.classList.remove(cls); return; }
        const cur = String(el.className || '');
        el.className = cur.split(/\s+/).filter((part) => part && part !== cls).join(' ');
      } catch (error) {}
    }

    function smEnsureStyles() {
      try {
        if (typeof document === 'undefined' || !document.head) return;
        if (typeof document.getElementById === 'function' && document.getElementById(SM_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = SM_STYLE_ID;
        style.textContent = SM_MENU_FALLBACK_CSS;
        document.head.appendChild(style);
      } catch (error) {}
    }

    function smClearHighlight() {
      try {
        if (smHighlightRow) smRemoveClass(smHighlightRow, SM_DROP_CLASS);
      } catch (error) {}
      smHighlightRow = null;
    }

    function smSetHighlight(row) {
      try {
        if (smHighlightRow === row) return;
        smClearHighlight();
        if (row) {
          smHighlightRow = row;
          smAddClass(row, SM_DROP_CLASS);
        }
      } catch (error) {}
    }

    /* ---------------- controller / panel lifecycle ---------------- */

    function smCreateController() {
      const ctrl = {
        sessionId: '',
        displayTitle: '',
        closeMenu: () => {},
        triggerEl: null,
        panel: null,
        openTimer: null,
        closeTimer: null,
        firstLeaveAt: 0,
        items: null,
        fetchedAt: 0,
        clearOpenTimer() {
          if (ctrl.openTimer) {
            try { clearTimeout(ctrl.openTimer); } catch (error) {}
            ctrl.openTimer = null;
          }
        },
        clearCloseTimer() {
          if (ctrl.closeTimer) {
            try { clearTimeout(ctrl.closeTimer); } catch (error) {}
            ctrl.closeTimer = null;
          }
          ctrl.firstLeaveAt = 0;
        },
      };
      smControllers.add(ctrl);
      return ctrl;
    }

    function smDisposeController(ctrl) {
      try {
        if (!ctrl) return;
        ctrl.clearOpenTimer();
        ctrl.clearCloseTimer();
        if (ctrl.panel) smClosePanel(ctrl.panel, { keepMenuOpen: true });
        smControllers.delete(ctrl);
      } catch (error) {}
    }

    function smClosePanel(rec, opts) {
      try {
        if (!rec) return;
        if (smPanel === rec) smPanel = null;
        const ctrl = rec.controller;
        if (ctrl && ctrl.panel === rec) ctrl.panel = null;
        if (ctrl) {
          ctrl.clearOpenTimer();
          ctrl.clearCloseTimer();
        }
        const node = rec.node;
        if (node) {
          try {
            node.removeEventListener('mouseenter', rec.onEnter);
            node.removeEventListener('mouseleave', rec.onLeave);
            node.removeEventListener('mousemove', rec.onMouseMove);
          } catch (error) {}
          smRemoveEl(node);
        }
        smRemovePanelWindowListeners(rec);
      } catch (error) {}
    }

    function smDisposeAll() {
      try { if (smPanel) smClosePanel(smPanel, { keepMenuOpen: true }); } catch (error) {}
      try {
        for (const ctrl of Array.from(smControllers)) {
          try {
            ctrl.clearOpenTimer();
            ctrl.clearCloseTimer();
          } catch (error) {}
          if (ctrl.panel) {
            try { smClosePanel(ctrl.panel, { keepMenuOpen: true }); } catch (error) {}
          }
        }
      } catch (error) {}
      try { smClearHighlight(); } catch (error) {}
      smDrag = null;
      try {
        for (const toast of Array.from(smToasts)) smDismissToast(toast);
      } catch (error) {}
      smMoving.clear();
    }

    /* ---------------- submenu positioning & safe triangle ---------------- */

    function smRememberPointer(ev) {
      try {
        if (!ev) return;
        const x = typeof ev.clientX === 'number' ? ev.clientX : null;
        const y = typeof ev.clientY === 'number' ? ev.clientY : null;
        if (x === null || y === null) return;
        const now = Date.now();
        // Throttle only identical positions inside 50ms; any real movement is
        // always recorded so the safe triangle sees the latest pointer.
        if (smPointer.x === x && smPointer.y === y && now - smPointerAt < 50) return;
        smPointerAt = now;
        smPointer = { x, y };
      } catch (error) {}
    }

    function smPointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
      const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
      const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
      const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
      const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
      const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
      return !(hasNeg && hasPos);
    }

    function smPointInSafeTriangle(triggerRect, panelRect, x, y) {
      try {
        if (!triggerRect || !panelRect) return false;
        if (!(x >= 0) || !(y >= 0)) return false;
        if (typeof triggerRect.right !== 'number' || typeof triggerRect.top !== 'number' || typeof triggerRect.bottom !== 'number') return false;
        if (typeof panelRect.left !== 'number') return false;
        const ax = triggerRect.right;
        const ay = triggerRect.top;
        const bx = triggerRect.right;
        const by = triggerRect.bottom;
        const midY = (triggerRect.top + triggerRect.bottom) / 2;
        const cx = panelRect.left;
        const cy = (typeof panelRect.top === 'number' && typeof panelRect.bottom === 'number')
          ? (y < midY ? panelRect.top : panelRect.bottom)
          : (y < midY ? triggerRect.top : triggerRect.bottom);
        const area = Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay));
        if (area < 1) return false;
        return smPointInTriangle(x, y, ax, ay, bx, by, cx, cy);
      } catch (error) {
        return false;
      }
    }

    function smPositionPanel(rec) {
      try {
        const ctrl = rec.controller;
        const triggerEl = ctrl && ctrl.triggerEl;
        const panelNode = rec.node;
        if (!panelNode) return;
        if (!triggerEl || typeof triggerEl.getBoundingClientRect !== 'function') return;
        const rect = triggerEl.getBoundingClientRect() || {};
        const vw = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 0;
        const vh = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 0;
        const panelWidth = panelNode.offsetWidth || 220;
        const panelHeight = panelNode.offsetHeight || 0;
        const right = typeof rect.right === 'number' ? rect.right : (typeof rect.left === 'number' ? rect.left : 0);
        const leftEdge = typeof rect.left === 'number' ? rect.left : 0;
        let left = right + 4;
        if (vw > 0 && left + 220 > vw) left = Math.max(8, leftEdge - panelWidth - 4);
        let top = typeof rect.top === 'number' ? rect.top - 4 : 8;
        if (vh > 0) top = Math.max(8, Math.min(top, vh - panelHeight - 8));
        else top = Math.max(8, top);
        panelNode.style.left = left + 'px';
        panelNode.style.top = top + 'px';
      } catch (error) {}
    }

    function smRememberEvListener(ev) {
      smRememberPointer(ev);
    }

    function smRepositionListener() {
      try {
        if (smPanel) smPositionPanel(smPanel);
      } catch (error) {}
    }

    function smInstallPanelWindowListeners(rec) {
      try {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
        window.addEventListener('mousemove', smRememberEvListener, true);
        window.addEventListener('resize', smRepositionListener, true);
        window.addEventListener('scroll', smRepositionListener, true);
        rec.windowListeners = true;
      } catch (error) {}
    }

    function smRemovePanelWindowListeners(rec) {
      try {
        if (!rec || rec.windowListeners !== true) return;
        rec.windowListeners = false;
        if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
        window.removeEventListener('mousemove', smRememberEvListener, true);
        window.removeEventListener('resize', smRepositionListener, true);
        window.removeEventListener('scroll', smRepositionListener, true);
      } catch (error) {}
    }

    /* ---------------- submenu data + rendering ---------------- */

    async function smFetchWorkspacesRaw(sessionId) {
      const url = SESSION_MOVE_WORKSPACES_PATH + '?sessionId=' + encodeURIComponent(sessionId || '');
      const response = await fetch(url, { headers: { accept: 'application/json' } });
      let data = null;
      try { data = await response.json(); } catch (error) { data = null; }
      return { status: response.status, ok: response.ok === true, data };
    }

    function smReasonText(item) {
      if (!item || item.isCurrent === true) return '';
      if (item.disabledReason === 'missing-dir') return '目录不存在';
      if (item.disabledReason === 'worktree') return 'Git worktree 不支持';
      if (item.disabledReason === 'submodule') return 'Git 子模块不支持';
      return item.disabled === true ? '不可用' : '';
    }

    function smRenderPanelItems(rec) {
      try {
        const list = rec.listNode;
        if (!list) return;
        while (list.firstChild) list.removeChild(list.firstChild);
        if (rec.loading) {
          const row = smMakeEl('div', { 'data-dsh-sm-status': 'loading' }, 'padding:8px 10px;opacity:.7;font-size:12px;');
          row.textContent = '加载中…';
          list.appendChild(row);
          return;
        }
        if (rec.errorText) {
          const row = smMakeEl('div', { 'data-dsh-sm-status': 'error', 'data-dsh-sm-retry': '1' }, 'padding:8px 10px;font-size:12px;opacity:.85;cursor:pointer;');
          row.textContent = rec.errorText;
          list.appendChild(row);
          return;
        }
        const items = Array.isArray(rec.items) ? rec.items : [];
        if (items.length === 0) {
          const row = smMakeEl('div', { 'data-dsh-sm-status': 'empty' }, 'padding:8px 10px;opacity:.7;font-size:12px;');
          row.textContent = '没有可移动到的其它项目';
          list.appendChild(row);
          return;
        }
        for (const item of items) {
          if (!item) continue;
          const disabled = item.disabled === true || item.isCurrent === true;
          const row = smMakeEl('div', {
            'data-dsh-sm-item': '1',
            'data-dsh-sm-disabled': disabled ? '1' : '0',
            'data-dsh-sm-ws': String(item.workspaceId || ''),
            'tabindex': '-1',
          }, 'display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:6px;min-height:30px;box-sizing:border-box;font-size:13px;line-height:20px;'
            + (disabled ? 'opacity:.55;cursor:default;' : 'cursor:pointer;'));
          const check = smMakeEl('span', { 'aria-hidden': 'true', 'data-dsh-sm-check': '1' }, 'display:inline-flex;width:14px;flex:0 0 auto;justify-content:center;font-size:12px;');
          check.textContent = item.isCurrent === true ? '✓' : '';
          const title = smMakeEl('span', { 'data-dsh-sm-title': '1' }, 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;');
          title.textContent = String(item.title || item.workspaceId || '');
          row.appendChild(check);
          row.appendChild(title);
          const reason = smReasonText(item);
          if (reason) {
            const reasonEl = smMakeEl('span', { 'data-dsh-sm-reason': '1' }, 'flex:0 0 auto;margin-left:8px;font-size:11px;opacity:.75;');
            reasonEl.textContent = reason;
            row.appendChild(reasonEl);
          }
          if (!disabled) {
            row.addEventListener('mouseenter', () => {
              try { row.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08))'; } catch (error) {}
            });
            row.addEventListener('mouseleave', () => {
              try { row.style.background = 'transparent'; } catch (error) {}
            });
          }
          list.appendChild(row);
        }
      } catch (error) {}
    }

    async function smLoadPanelItems(rec, force) {
      try {
        if (!rec || smPanel !== rec) return;
        const ctrl = rec.controller;
        const now = Date.now();
        if (!force && Array.isArray(ctrl.items) && now - ctrl.fetchedAt < 5000) {
          rec.items = ctrl.items;
          rec.loading = false;
          rec.errorText = '';
          smRenderPanelItems(rec);
          return;
        }
        rec.loading = true;
        rec.errorText = '';
        rec.items = null;
        smRenderPanelItems(rec);
        let result;
        try {
          result = await smFetchWorkspacesRaw(ctrl.sessionId);
        } catch (error) {
          result = { status: 0, ok: false, data: null };
        }
        if (smPanel !== rec) return;
        if (result.status === 404) {
          rec.loading = false;
          rec.errorText = 'Host 路由未加载，请重启 DSH 后使用';
          smRenderPanelItems(rec);
          return;
        }
        if (!result.ok || !result.data || result.data.ok !== true) {
          rec.loading = false;
          rec.errorText = (result.data && typeof result.data.message === 'string' && result.data.message)
            ? result.data.message
            : '项目列表加载失败，点击重试';
          smRenderPanelItems(rec);
          return;
        }
        ctrl.items = Array.isArray(result.data.items) ? result.data.items : [];
        ctrl.fetchedAt = Date.now();
        rec.items = ctrl.items;
        rec.loading = false;
        rec.errorText = '';
        smRenderPanelItems(rec);
        smPositionPanel(rec);
      } catch (error) {}
    }

    /* ---------------- open / close / hover state machine ---------------- */

    function smOpenPanel(ctrl) {
      try {
        if (!ctrl || !isSmEnabled()) return;
        ctrl.clearOpenTimer();
        if (ctrl.panel && ctrl.panel.node && ctrl.panel.node.parentNode) return; // idempotent
        if (smPanel) {
          if (smPanel.controller === ctrl) return;
          smClosePanel(smPanel, { keepMenuOpen: true });
        }
        const panelNode = smMakeEl('div', { 'data-dsh-sm-panel': '1' }, SM_PANEL_CSS);
        const listNode = smMakeEl('div', { 'data-dsh-sm-list': '1' }, 'display:flex;flex-direction:column;gap:2px;');
        const footer = smMakeEl('div', { 'data-dsh-sm-footer': '1' }, SM_FOOTER_CSS);
        footer.textContent = '只移动这条对话，分支不会跟随';
        panelNode.appendChild(listNode);
        panelNode.appendChild(footer);
        const rec = {
          controller: ctrl,
          node: panelNode,
          listNode,
          items: null,
          loading: true,
          errorText: '',
          windowListeners: false,
          onEnter: () => {
            try { ctrl.clearCloseTimer(); } catch (error) {}
          },
          onLeave: () => smScheduleClose(ctrl),
          onMouseMove: (ev) => smRememberPointer(ev),
        };
        ctrl.panel = rec;
        smPanel = rec;
        try {
          panelNode.addEventListener('mouseenter', rec.onEnter);
          panelNode.addEventListener('mouseleave', rec.onLeave);
          panelNode.addEventListener('mousemove', rec.onMouseMove);
        } catch (error) {}
        document.body.appendChild(panelNode);
        smPositionPanel(rec);
        smInstallPanelWindowListeners(rec);
        smRenderPanelItems(rec);
        smLoadPanelItems(rec, false);
      } catch (error) {}
    }

    function smRetryPanel() {
      try {
        if (smPanel) smLoadPanelItems(smPanel, true);
      } catch (error) {}
    }

    function smScheduleClose(ctrl) {
      try {
        if (!ctrl) return;
        const rec = smPanel && smPanel.controller === ctrl ? smPanel : null;
        if (!rec) return;
        if (ctrl.closeTimer) {
          try { clearTimeout(ctrl.closeTimer); } catch (error) {}
          ctrl.closeTimer = null;
        }
        if (!ctrl.firstLeaveAt) ctrl.firstLeaveAt = Date.now();
        const tick = () => {
          ctrl.closeTimer = null;
          const current = smPanel && smPanel.controller === ctrl ? smPanel : null;
          if (!current) return;
          try {
            const triggerEl = ctrl.triggerEl;
            const rect = triggerEl && typeof triggerEl.getBoundingClientRect === 'function'
              ? triggerEl.getBoundingClientRect()
              : null;
            const panelRect = current.node && typeof current.node.getBoundingClientRect === 'function'
              ? current.node.getBoundingClientRect()
              : null;
            const inside = smPointInSafeTriangle(rect, panelRect, smPointer.x, smPointer.y);
            if (inside && Date.now() - ctrl.firstLeaveAt <= 1200) {
              ctrl.closeTimer = setTimeout(tick, 150);
              return;
            }
          } catch (error) {}
          smClosePanel(current, { keepMenuOpen: true });
        };
        ctrl.closeTimer = setTimeout(tick, 450);
      } catch (error) {}
    }

    function smTriggerEnter(ctrl) {
      try {
        if (!ctrl || !isSmEnabled()) return;
        ctrl.clearCloseTimer();
        if (ctrl.panel) return;
        ctrl.clearOpenTimer();
        ctrl.openTimer = setTimeout(() => {
          ctrl.openTimer = null;
          if (!isSmEnabled() || ctrl.panel) return;
          smOpenPanel(ctrl);
        }, 150);
      } catch (error) {}
    }

    function smTriggerLeave(ctrl) {
      try {
        if (!ctrl || !isSmEnabled()) return;
        ctrl.clearOpenTimer();
        if (ctrl.panel) smScheduleClose(ctrl);
      } catch (error) {}
    }

    /* ---------------- window capture guard + action dispatch ---------------- */

    function smDispatchTriggerClick(triggerEl) {
      try {
        if (!isSmEnabled() || !triggerEl) return;
        const ctrl = smControllerByEl.get(triggerEl);
        if (!ctrl) return;
        if (ctrl.sessionId && smMoving.has(ctrl.sessionId)) return;
        if (ctrl.panel) return; // B8: click only opens; an open panel stays open (idempotent)
        smOpenPanel(ctrl);
      } catch (error) {}
    }

    function smDispatchPanelItemClick(itemEl) {
      try {
        if (!isSmEnabled() || !itemEl) return;
        if (itemEl.getAttribute('data-dsh-sm-disabled') === '1') return;
        const wsId = itemEl.getAttribute('data-dsh-sm-ws');
        if (!wsId) return;
        const rec = smPanel;
        if (!rec) return;
        const ctrl = rec.controller;
        const sessionId = ctrl.sessionId;
        const closeMenu = ctrl.closeMenu;
        smClosePanel(rec, { keepMenuOpen: true });
        try {
          if (typeof closeMenu === 'function') closeMenu(false);
        } catch (error) {}
        smPerformMove(sessionId, wsId, {});
      } catch (error) {}
    }

    function smWindowGuard(event) {
      try {
        if (!isSmEnabled()) return;
        const type = event && event.type;
        if (type === 'keydown') {
          const key = event.key;
          if (key === 'Escape' || key === 'Esc') {
            if (!smPanel) return;
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
            smClosePanel(smPanel, { keepMenuOpen: true });
            return;
          }
          if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return;
          const keyTarget = event.target;
          if (!keyTarget || typeof keyTarget.closest !== 'function') return;
          const keyTrigger = keyTarget.closest('[data-dsh-sm-trigger]');
          const keyItem = keyTrigger ? null : keyTarget.closest('[data-dsh-sm-item]');
          if (!keyTrigger && !keyItem) return;
          if (typeof event.preventDefault === 'function') event.preventDefault();
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
          if (keyTrigger) smDispatchTriggerClick(keyTrigger);
          else smDispatchPanelItemClick(keyItem);
          return;
        }
        const t = event && event.target;
        if (!t || typeof t.closest !== 'function') return;
        const hitPanelItem = type === 'click' ? t.closest('[data-dsh-sm-item]') : null;
        const inPanel = t.closest('[data-dsh-sm-panel]');
        const inTrigger = t.closest('[data-dsh-sm-trigger]');
        if (!inPanel && !inTrigger) return; // not ours: never interfere with host menus
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
        // N7: pressing inside the submenu must not move focus — a focusout could
        // bubble to the host's React root and dismiss the menu before the click
        // lands. Only pointerdown/mousedown inside the panel: click is never
        // cancelled (keeps dispatch intact) and the trigger keeps its native
        // button behaviour.
        if ((type === 'pointerdown' || type === 'mousedown') && inPanel && !inTrigger) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
        }
        if (type === 'click') {
          if (inTrigger) smDispatchTriggerClick(inTrigger);
          else if (hitPanelItem) smDispatchPanelItemClick(hitPanelItem);
          else if (inPanel) {
            const retry = t.closest('[data-dsh-sm-retry]');
            if (retry) smRetryPanel();
          }
        }
      } catch (error) {}
    }

    /* ---------------- move + toast + undo (R5) ---------------- */

    function smMapMoveError(code, message) {
      switch (code) {
        case 'session/not-found':
          return '找不到该对话记录';
        case 'session/log-not-found':
          return '找不到该对话的会话日志';
        case 'workspace/not-found':
          return '找不到目标项目';
        case 'session/no-cwd':
          return '该对话没有记录工作目录，无法移动到项目';
        case 'session/active':
        case 'session/activity-unknown':
          return '对话正在运行或等待审批/回答，请等本轮结束再移动';
        case 'session/worktree':
          return '该对话位于 Git worktree 目录，不支持跨项目移动';
        case 'session/submodule':
          return '该对话位于 Git 子模块目录，不支持跨项目移动';
        case 'session/writer-unavailable':
          return '对话日志句柄不可用，暂时无法安全移动';
        case 'session/target-exists':
          return '目标位置已存在同名会话目录，未做任何改动';
        case 'workspace/missing-dir':
          return '目标项目目录已不存在';
        case 'session/move-in-progress':
          return '该对话正在移动中，请稍候';
        case 'session-move/unavailable':
        case 'runtime/incompatible':
          return '当前 DSH 环境不支持或缺少服务：' + (message || '');
        default:
          return '移动失败：' + (message || code || '未知错误');
      }
    }

    function smDismissToast(record) {
      try {
        if (!record) return;
        smToasts.delete(record);
        if (record.timer) {
          try { clearTimeout(record.timer); } catch (error) {}
          record.timer = null;
        }
        smRemoveEl(record.node);
      } catch (error) {}
    }

    function smShowToast(spec) {
      try {
        if (typeof document === 'undefined' || !document.body) return null;
        const kind = spec && spec.kind ? spec.kind : 'info';
        const duration = spec && typeof spec.duration === 'number' ? spec.duration : 3000;
        const isError = kind === 'error';
        const node = smMakeEl('div', {
          'data-dsh-sm-toast': '1',
          'data-dsh-sm-toast-kind': String(kind),
        }, 'position:fixed;left:50%;transform:translateX(-50%);bottom:24px;z-index:2147483001;display:flex;align-items:center;gap:10px;max-width:min(520px, calc(100vw - 32px));padding:10px 14px;border-radius:10px;border:1px solid '
          + (isError ? 'rgba(255,77,79,.55)' : 'var(--dsw-alias-border-primary,rgba(255,255,255,.16))')
          + ';background:var(--dsw-alias-bg-elevated,#252526);color:'
          + (isError ? '#ff7875' : 'var(--dsw-alias-label-primary,#e5e7eb)')
          + ';box-shadow:0 8px 24px rgba(0,0,0,.32);font:13px/20px sans-serif;box-sizing:border-box;');
        const body = smMakeEl('div', { 'data-dsh-sm-toast-body': '1' }, 'display:flex;flex-direction:column;gap:2px;min-width:0;');
        const textEl = smMakeEl('span', { 'data-dsh-sm-toast-text': '1' }, 'word-break:break-word;');
        textEl.textContent = String((spec && spec.text) || '');
        body.appendChild(textEl);
        if (spec && spec.warning) {
          const warnEl = smMakeEl('span', { 'data-dsh-sm-toast-warning': '1' }, 'font-size:11px;line-height:1.4;opacity:.7;');
          warnEl.textContent = String(spec.warning);
          body.appendChild(warnEl);
        }
        node.appendChild(body);
        const record = { node, timer: null, id: ++smToastSeq };
        if (spec && spec.undo) {
          const undoBtn = smMakeEl('button', {
            type: 'button',
            'data-dsh-sm-undo': '1',
          }, 'flex:0 0 auto;height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-primary,rgba(255,255,255,.2));background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;');
          undoBtn.textContent = '撤销';
          if (spec.undo.disabled) {
            undoBtn.disabled = true;
            undoBtn.style.opacity = '0.5';
            undoBtn.style.cursor = 'default';
          } else {
            undoBtn.addEventListener('click', () => {
              try { spec.undo.onClick(record, undoBtn); } catch (error) {}
            });
          }
          node.appendChild(undoBtn);
        }
        if (!spec || spec.closable !== false) {
          const closeBtn = smMakeEl('button', {
            type: 'button',
            'data-dsh-sm-toast-close': '1',
            'aria-label': '关闭',
          }, 'flex:0 0 auto;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;font-size:14px;line-height:1;cursor:pointer;opacity:.75;');
          closeBtn.textContent = '×';
          closeBtn.addEventListener('click', () => smDismissToast(record));
          node.appendChild(closeBtn);
        }
        document.body.appendChild(node);
        smToasts.add(record);
        if (duration > 0) record.timer = setTimeout(() => smDismissToast(record), duration);
        return record;
      } catch (error) {
        return null;
      }
    }

    function smShowMoveToast(sessionId, data) {
      const fromId = data && typeof data.fromWorkspaceId === 'string' && data.fromWorkspaceId.length > 0
        ? data.fromWorkspaceId
        : null;
      const title = data && data.toWorkspaceTitle ? String(data.toWorkspaceTitle) : '';
      return smShowToast({
        kind: 'success',
        text: '已移动到「' + title + '」',
        warning: data && data.warning ? String(data.warning) : '',
        duration: 8000,
        undo: {
          disabled: !fromId,
          onClick: async (toastRecord, btn) => {
            if (!fromId) return null;
            try {
              btn.disabled = true;
              btn.textContent = '撤销中…';
            } catch (error) {}
            let result = null;
            try {
              result = await smPerformMove(sessionId, fromId, { isUndo: true });
            } catch (error) {
              result = null;
            }
            smDismissToast(toastRecord);
            return result;
          },
        },
      });
    }

    async function smPerformMove(sessionId, targetWsId, opts) {
      const options = opts || {};
      const isUndo = options.isUndo === true;
      if (!isSmEnabled()) return { ok: false, code: 'feature-off' };
      if (!sessionId || !targetWsId) return { ok: false, code: 'request/missing-session' };
      if (smMoving.has(sessionId)) {
        smShowToast({ kind: 'error', text: '该对话正在移动中，请稍候', duration: 10000 });
        return { ok: false, code: 'session/move-in-progress' };
      }
      smMoving.add(sessionId);
      try {
        let response = null;
        try {
          response = await fetch(SESSION_MOVE_MOVE_PATH, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              [SESSION_MOVE_HEADER]: '1',
            },
            body: JSON.stringify({ sessionId, workspaceId: targetWsId }),
          });
        } catch (error) {
          smShowToast({ kind: 'error', text: '移动失败：网络错误 ' + String((error && error.message) || error), duration: 10000 });
          return { ok: false, code: 'network' };
        }
        let data = null;
        try { data = await response.json(); } catch (error) { data = null; }
        // N2: a 404 that carries a JSON business code (session/not-found,
        // workspace/not-found, session/log-not-found …) is a real answer from
        // the mounted Host; only a bare 404 without any JSON code means the
        // routes are not loaded yet.
        const businessCode = data && typeof data.code === 'string' && data.code.length > 0 ? data.code : '';
        if (response.status === 404 && !businessCode) {
          smShowToast({ kind: 'error', text: '功能后台未加载，请重启 DSH 后重试', duration: 10000 });
          return { ok: false, code: 'session-move/route-missing' };
        }
        if (data && data.ok === true) {
          if (data.moved === true) {
            if (isUndo) {
              smShowToast({ kind: 'success', text: '已移回「' + (data.toWorkspaceTitle || '') + '」', duration: 3000 });
            } else {
              smShowMoveToast(sessionId, data);
            }
            return data;
          }
          smShowToast({ kind: 'info', text: '对话已在该项目下', duration: 3000 });
          return data;
        }
        const code = businessCode;
        const message = data && typeof data.message === 'string' ? data.message : '';
        let text;
        if (isUndo) {
          if (code === 'session/active' || code === 'session/move-in-progress') {
            text = '对话正在运行或等待，或正在移动中，请等本轮结束后再撤销';
          } else {
            text = message || '撤销失败';
          }
        } else {
          text = smMapMoveError(code, message);
        }
        // N3: surface a rollback warning (partial rollback — something could not
        // be undone) as a small second line under the error text.
        const warning = data && typeof data.warning === 'string' && data.warning ? data.warning : '';
        smShowToast({ kind: 'error', text, warning, duration: 10000 });
        return data || { ok: false, code: code || 'move/failed', message };
      } finally {
        smMoving.delete(sessionId);
      }
    }

    /* ---------------- drag & drop (R3 / B7) ---------------- */

    function smOwnerOfSessionRow(row) {
      try {
        if (!row || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
        const all = Array.from(document.querySelectorAll('[data-row-key]'));
        let idx = all.indexOf(row);
        if (idx < 0) {
          let cur = row;
          let guard = 0;
          while (cur && idx < 0 && guard < 20) {
            idx = all.indexOf(cur);
            cur = cur.parentNode || cur.parentElement || null;
            guard += 1;
          }
        }
        if (idx >= 0) {
          for (let i = idx - 1; i >= 0; i -= 1) {
            const key = all[i] && typeof all[i].getAttribute === 'function' ? (all[i].getAttribute('data-row-key') || '') : '';
            if (key.startsWith('workspace:')) return key.slice('workspace:'.length);
          }
        }
        if (typeof row.getBoundingClientRect === 'function') {
          const rect = row.getBoundingClientRect();
          const rowTop = rect && typeof rect.top === 'number' ? rect.top : null;
          if (rowTop !== null) {
            let best = null;
            let bestTop = -Infinity;
            for (const el of all) {
              const key = el && typeof el.getAttribute === 'function' ? (el.getAttribute('data-row-key') || '') : '';
              if (!key.startsWith('workspace:')) continue;
              if (typeof el.getBoundingClientRect !== 'function') continue;
              const r = el.getBoundingClientRect();
              if (!r || typeof r.top !== 'number') continue;
              if (r.top <= rowTop + 1 && r.top > bestTop) {
                bestTop = r.top;
                best = key.slice('workspace:'.length);
              }
            }
            if (best !== null && best !== '') return best;
          }
        }
        return null;
      } catch (error) {
        return null;
      }
    }

    function smWorkspaceRowFromEvent(event) {
      try {
        const target = event && event.target;
        let wsRow = target && typeof target.closest === 'function' ? target.closest('[data-row-key^="workspace:"]') : null;
        if (!wsRow && typeof document !== 'undefined' && typeof document.elementsFromPoint === 'function'
          && typeof (event && event.clientX) === 'number' && typeof (event && event.clientY) === 'number') {
          const els = document.elementsFromPoint(event.clientX, event.clientY) || [];
          for (const el of els) {
            const found = el && typeof el.closest === 'function' ? el.closest('[data-row-key^="workspace:"]') : null;
            if (found) { wsRow = found; break; }
          }
        }
        return wsRow || null;
      } catch (error) {
        return null;
      }
    }

    function smOnDragStart(event) {
      try {
        smDrag = null;
        if (!isSmEnabled()) return;
        const selection = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
        if (selection && String(selection).length > 0) return;
        const target = event && event.target;
        const row = target && typeof target.closest === 'function' ? target.closest('[data-row-key^="session:"]') : null;
        if (!row) return;
        const key = row.getAttribute('data-row-key') || '';
        const sessionId = key.slice('session:'.length);
        if (!sessionId) return;
        const state = { sessionId, sourceWsId: smOwnerOfSessionRow(row) };
        smDrag = state;
        // Ask the Host which project currently owns the conversation (canonical
        // cwd comparison, not just the DOM position) and correct in place.
        smFetchWorkspacesRaw(sessionId).then((result) => {
          if (smDrag !== state) return;
          if (result && result.ok && result.data && result.data.ok === true && Array.isArray(result.data.items)) {
            const current = result.data.items.find((item) => item && item.isCurrent === true);
            if (current && current.workspaceId) state.sourceWsId = current.workspaceId;
          }
        }).catch(() => {});
      } catch (error) {}
    }

    function smOnDragOver(event) {
      try {
        if (!isSmEnabled() || !smDrag || !smDrag.sessionId) return;
        const wsRow = smWorkspaceRowFromEvent(event);
        if (!wsRow) {
          smClearHighlight();
          return;
        }
        const key = wsRow.getAttribute('data-row-key') || '';
        const targetWsId = key.slice('workspace:'.length);
        if (!smDrag.sourceWsId || smDrag.sourceWsId === targetWsId) {
          smClearHighlight();
          return; // same project: leave the native reorder untouched (no preventDefault)
        }
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (event.dataTransfer) {
          try { event.dataTransfer.dropEffect = 'move'; } catch (error) {}
        }
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        smSetHighlight(wsRow);
      } catch (error) {}
    }

    function smOnDragLeave(event) {
      try {
        if (!smHighlightRow) return;
        const related = event && event.relatedTarget;
        if (related === null || related === undefined) {
          smClearHighlight();
          return;
        }
        if (typeof smHighlightRow.contains !== 'function' || !smHighlightRow.contains(related)) smClearHighlight();
      } catch (error) {}
    }

    function smOnDrop(event) {
      try {
        const drag = smDrag;
        const wsRow = smWorkspaceRowFromEvent(event);
        const targetWsId = wsRow ? (wsRow.getAttribute('data-row-key') || '').slice('workspace:'.length) : '';
        smClearHighlight();
        smDrag = null;
        if (!isSmEnabled() || !wsRow || !drag || !drag.sessionId) return;
        if (!drag.sourceWsId || drag.sourceWsId === targetWsId) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        smPerformMove(drag.sessionId, targetWsId, {});
      } catch (error) {}
    }

    function smOnDragEnd() {
      try {
        smClearHighlight();
        smDrag = null;
      } catch (error) {}
    }

    const smDragHandlers = {
      dragstart: smOnDragStart,
      dragover: smOnDragOver,
      dragleave: smOnDragLeave,
      drop: smOnDrop,
      dragend: smOnDragEnd,
    };

    /* ---------------- menu entry component (R1) ---------------- */

    function SmMenuItem(props) {
      const safe = props || {};
      // Hooks are unconditional and in a fixed order so the rendered menu
      // never changes the hook sequence.
      const menuState = typeof safe.useMenuOpenState === 'function' ? safe.useMenuOpenState() : null;
      const wrapRef = React.useRef(null);
      const ctrlRef = React.useRef(null);
      if (!ctrlRef.current) ctrlRef.current = smCreateController();
      const ctrl = ctrlRef.current;
      ctrl.sessionId = (typeof safe.sessionId === 'string' && safe.sessionId)
        || (safe.target && typeof safe.target.sessionId === 'string' ? safe.target.sessionId : '')
        || (safe.value && typeof safe.value.sessionId === 'string' ? safe.value.sessionId : '')
        || '';
      ctrl.displayTitle = typeof safe.displayTitle === 'string' ? safe.displayTitle : '';
      ctrl.closeMenu = menuState && typeof menuState[1] === 'function' ? menuState[1] : () => {};

      const attachRef = (el) => {
        try {
          if (wrapRef.current && wrapRef.current !== el) {
            if (smControllerByEl.get(wrapRef.current) === ctrl) smControllerByEl.delete(wrapRef.current);
          }
        } catch (error) {}
        wrapRef.current = el;
        if (el) {
          ctrl.triggerEl = el;
          smControllerByEl.set(el, ctrl);
        } else if (ctrl.triggerEl) {
          const old = ctrl.triggerEl;
          ctrl.triggerEl = null;
          try {
            if (smControllerByEl.get(old) === ctrl) smControllerByEl.delete(old);
          } catch (error) {}
        }
      };

      React.useEffect(() => () => {
        try {
          if (ctrl.triggerEl && smControllerByEl.get(ctrl.triggerEl) === ctrl) smControllerByEl.delete(ctrl.triggerEl);
        } catch (error) {}
        smDisposeController(ctrl);
      }, []);

      if (!isSmEnabled()) return null;

      const icon = h('span', {
        'aria-hidden': 'true',
        className: 'dsh-sm-menu-icon',
        style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '16px', height: '16px', flex: '0 0 auto', fontSize: '13px', lineHeight: 1 },
      }, '📁');
      const label = h('span', {
        className: 'dsh-sm-menu-label',
        style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      }, '移动到项目');
      const chevron = h('span', {
        'aria-hidden': 'true',
        className: 'dsh-sm-menu-chevron',
        style: { flex: '0 0 auto', marginLeft: 'auto', fontSize: '11px', opacity: 0.65, lineHeight: 1 },
      }, '▸');
      const inner = SmMenuItemButton
        ? h(SmMenuItemButton, { onSelect: () => {} }, icon, label, chevron)
        : h('button', { type: 'button', role: 'menuitem', className: 'dsh-sm-menu-item' }, icon, label, chevron);
      return h('div', {
        className: 'dsh-sm-trigger-wrap',
        'data-dsh-sm-trigger': '1',
        ref: attachRef,
        style: { display: 'block' },
        onMouseEnter: () => smTriggerEnter(ctrl),
        onMouseLeave: () => smTriggerLeave(ctrl),
      }, inner);
    }

    /* ---------------- install ---------------- */

    function installSessionMove(ctx) {
      const mount = () => {
        if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
        const bindings = [];
        const add = (target, type, fn) => {
          if (!target || typeof target.addEventListener !== 'function') return;
          target.addEventListener(type, fn, true);
          bindings.push([target, type, fn]);
        };
        for (const type of SM_GUARD_EVENTS) add(window, type, smWindowGuard);
        for (const type of SM_DRAG_EVENTS) add(document, type, smDragHandlers[type]);
        smEnsureStyles();
        return () => {
          for (const [target, type, fn] of bindings.splice(0)) {
            try { target.removeEventListener(type, fn, true); } catch (error) {}
          }
          smDisposeAll();
        };
      };
      if (typeof ctx.effect === 'function') ctx.effect(mount, 'dsh-session-move: session move');
      else mount();
      try {
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
          { name: 'sidebar.workspaces.session.menu.item', id: 'dsh-session-move', order: 350 },
          SmMenuItem,
        ));
      } catch (error) {
        console.error('[dsh-session-move] session move slot registration failed', error);
      }
    }

    /* ---------------------------------------------------------------- */
    /* Bundle entry                                                      */
    /* ---------------------------------------------------------------- */

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          installSessionMove(ctx);
        } catch (error) {
          console.error('[dsh-session-move] session move setup failed', error);
        }
      },
    };
  },
});
