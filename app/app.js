// SPDX-License-Identifier: AGPL-3.0-only
/* ClawDoc — browser app */
(function () {
  'use strict';

  const state = {
    index: null,           // raw index.json
    docs: [],              // array of doc records
    docsByPath: new Map(), // path -> doc
    search: null,          // MiniSearch instance (full-text), built lazily
    searchTexts: null,     // path -> full body text (for snippets)
    searchLoading: null,   // in-flight build promise (dedupes concurrent calls)
    searchGen: 0,          // bumped on invalidation; cancels in-flight builds
    searchTimer: null,     // debounce for the background rebuild
    tree: null,            // root tree node
    nodesByPath: new Map(),// folder path -> tree node
    expanded: new Set(),   // expanded folder paths
    currentDoc: null,
    currentFolder: '',
    // Active CRM view ('dashboard' | 'report' | null). Kept parallel to
    // currentDoc so the sidebar highlight follows the click and other
    // navigation clears it.
    currentCrm: null,
    // { enabled, dbPath, resolvedDbPath, exists, defaultDbPath } once
    // /api/crm/settings resolves; null until then. Sidebar treats null as off.
    crmSettings: null,
    geminiSettings: null,
    sortBy: localStorage.getItem('clawdoc.sortBy') || 'date',
    sortDir: localStorage.getItem('clawdoc.sortDir') || 'desc',
    treeFilter: '',
    treeShowFilenames: localStorage.getItem('clawdoc.treeShowFilenames') === '1',
    mcMode: localStorage.getItem('clawdoc.mcMode') === '1',
    // Per-pane state for the two-pane file manager. Persisted across reloads
    // so the user comes back to the same expanded folders, focused file, and
    // filter string. lastFocused tracks which pane spacebar-preview should
    // act on when both panes have focused items.
    mcPanes: (() => {
      const empty = () => ({ expanded: new Set(['']), focused: '', filter: '' });
      try {
        const raw = localStorage.getItem('clawdoc.mcPanes');
        if (raw) {
          const p = JSON.parse(raw);
          return {
            a: {
              expanded: new Set((p.a && p.a.expanded) || ['']),
              focused: (p.a && p.a.focused) || '',
              filter: (p.a && p.a.filter) || '',
            },
            b: {
              expanded: new Set((p.b && p.b.expanded) || ['']),
              focused: (p.b && p.b.focused) || '',
              filter: (p.b && p.b.filter) || '',
            },
          };
        }
      } catch {}
      return { a: empty(), b: empty() };
    })(),
    mcLastFocusedPane: localStorage.getItem('clawdoc.mcLastFocusedPane') === 'b' ? 'b' : 'a',
    // Favorited folders/docs. Rendered as a pinned section between the CRM
    // root and the workspace list so users can jump straight to hot spots
    // without hunting through a deep tree. Persisted per-browser; server-side
    // sync isn't necessary for the shortcut UX. Each entry: { path, kind }
    // where kind is 'folder' or 'doc'.
    favorites: (() => {
      try {
        const raw = localStorage.getItem('clawdoc.favorites');
        if (!raw) return [];
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return [];
        return arr.filter(x => x && typeof x.path === 'string' && (x.kind === 'folder' || x.kind === 'doc'));
      } catch { return []; }
    })(),
    favExpanded: localStorage.getItem('clawdoc.favExpanded') !== '0',
  };

  // ---------- tabs + persisted ui state ----------
  // Each tab is { id, docPath, folder, expanded: string[] }. The active tab's
  // values are mirrored onto state.currentDoc / .currentFolder / .expanded so
  // the existing render code keeps working unchanged.
  state.tabs = [];
  state.activeTabId = null;
  // #50 — split view: two side-by-side document panes. Both render read-only by
  // default; the active pane is where tree-clicks land and where the single
  // editor mounts on Edit. { on, ratio (left fraction), active, leftPath, rightPath }.
  state.split = { on: false, ratio: 0.5, active: 'left', leftPath: null, rightPath: null };
  // Which pane ('left'|'right') currently hosts the live editor, or null.
  state.editorPane = null;
  state.isEmbed = false;
  // #26 — secondary windows (opened via "Open/Move to new window", marked with
  // ?w=1) persist their tab/UI state to per-window sessionStorage instead of the
  // shared localStorage, so multiple windows don't clobber each other's tab list
  // (and the primary window keeps restore-on-launch via localStorage).
  state.isSecondary = false;
  state.suppressPersist = false;

  function newTabId() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  function makeTab(init) {
    return {
      id: (init && init.id) || newTabId(),
      docPath: (init && init.docPath) || null,
      folder: (init && init.folder) || '',
      expanded: Array.isArray(init && init.expanded) ? init.expanded.slice() : [''],
    };
  }

  function activeTab() { return state.tabs.find(t => t.id === state.activeTabId) || null; }

  function syncStateToActiveTab() {
    const t = activeTab();
    if (!t) return;
    t.docPath = state.currentDoc ? state.currentDoc.path : null;
    t.folder = state.currentFolder || '';
    t.expanded = Array.from(state.expanded);
  }
  function syncActiveTabToState() {
    const t = activeTab();
    if (!t) return;
    state.expanded = new Set(t.expanded && t.expanded.length ? t.expanded : ['']);
    state.currentFolder = t.folder || '';
    state.currentDoc = t.docPath ? (state.docsByPath.get(t.docPath) || null) : null;
    if (t.docPath && !state.currentDoc) {
      // Doc was removed/renamed since last save. Fall back to folder view.
      t.docPath = null;
    }
  }

  // Primary window → localStorage (durable, restored on relaunch).
  // Secondary window → sessionStorage (per-window, dies on close).
  function tabStore() { return state.isSecondary ? sessionStorage : localStorage; }

  function persistTabs() {
    if (state.isEmbed || state.suppressPersist) return;
    syncStateToActiveTab();
    try {
      tabStore().setItem('clawdoc.tabs', JSON.stringify({
        tabs: state.tabs.map(t => ({
          id: t.id, docPath: t.docPath, folder: t.folder, expanded: t.expanded,
        })),
        activeId: state.activeTabId,
      }));
    } catch {}
  }

  function loadPersistedTabs() {
    // New format
    try {
      const raw = tabStore().getItem('clawdoc.tabs');
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && Array.isArray(obj.tabs) && obj.tabs.length) {
          return {
            tabs: obj.tabs.map(t => makeTab(t)),
            activeId: obj.activeId || obj.tabs[0].id,
          };
        }
      }
    } catch {}
    const t = makeTab({ expanded: [''] });
    return { tabs: [t], activeId: t.id };
  }

  // ---------- utilities ----------
  const $ = (sel) => document.querySelector(sel);
  const el = (tag, props, children) => {
    const e = document.createElement(tag);
    if (props) for (const k in props) {
      if (k === 'class') e.className = props[k];
      else if (k === 'dataset') Object.assign(e.dataset, props[k]);
      else if (k.startsWith('on') && typeof props[k] === 'function') e.addEventListener(k.slice(2), props[k]);
      else if (k === 'html') e.innerHTML = props[k];
      else e.setAttribute(k, props[k]);
    }
    if (children) for (const c of [].concat(children)) {
      if (c == null) continue;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return e;
  };
  const debounce = (fn, ms) => {
    let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  };

  // ---------- file-op feedback / lock (#46) ----------
  // Paths optimistically hidden from every listing while a move is in flight,
  // so the source row disappears the instant the move starts (reverted on
  // failure) instead of waiting for the reindex round-trip. The shared sort
  // accessors (sortedChildren / sortedTreeDocs / sortDocs) filter these out.
  const pendingMoveHidden = new Set();
  // Counter of in-flight destructive file ops. While > 0, further
  // move/drag/drop/paste are blocked so the user can't act on stale state.
  let fileOpInFlight = 0;
  function fileOpsBusy() { return fileOpInFlight > 0; }
  function beginFileOp() { fileOpInFlight++; document.body.classList.add('fileop-busy'); }
  function endFileOp() {
    fileOpInFlight = Math.max(0, fileOpInFlight - 1);
    if (!fileOpInFlight) document.body.classList.remove('fileop-busy');
  }
  function setMovePending(paths, on) {
    for (const p of paths) { if (on) pendingMoveHidden.add(p); else pendingMoveHidden.delete(p); }
  }

  // Optimistically rewrite the client-side tree/docs after a successful move,
  // so the item shows up in its destination the instant the /api/move fetch
  // returns — no waiting for the debounced reindex + SSE round-trip. The
  // eventual index-changed event will replace state with the authoritative
  // version; until then, the panes reflect reality.
  //
  // Handles both files and folders: for a moved folder, every descendant
  // doc's path/folder is rewritten to the new prefix so the whole subtree
  // moves with it.
  function applyOptimisticMove(oldPath, newPath) {
    if (!state.docs || oldPath === newPath) return [];
    const oldPrefix = oldPath + '/';
    const changed = [];
    for (const d of state.docs) {
      if (d.path === oldPath) {
        d.path = newPath;
        d.folder = dirname(newPath) || '';
        changed.push(d);
      } else if (d.path.startsWith(oldPrefix)) {
        d.path = newPath + d.path.slice(oldPath.length);
        d.folder = dirname(d.path) || '';
        changed.push(d);
      }
    }
    state.docsByPath = new Map(state.docs.map(d => [d.path, d]));
    // Keep favorites pointing at the same underlying item across renames/moves.
    rewriteFavoritePath(oldPath, newPath);
    // buildTree needs the folder list too so intermediate empty folders survive.
    const folders = (state.index && Array.isArray(state.index.folders))
      ? state.index.folders.map(f => {
          if (f === oldPath) return newPath;
          if (f.startsWith(oldPrefix)) return newPath + f.slice(oldPath.length);
          return f;
        })
      : [];
    if (state.index) state.index.folders = folders;
    state.tree = buildTree(folders, state.docs);
    return changed;
  }

  // Briefly flash a row so the user's eye tracks where the moved item landed.
  // Matches rows in both the MC panes (data-mc-path) and the main tree
  // (data-sel-path). Applied on the next frame so the row exists post-render.
  function pulseHighlightPath(p) {
    if (!p) return;
    requestAnimationFrame(() => {
      const esc = (window.CSS && CSS.escape) ? CSS.escape(p) : p;
      const rows = document.querySelectorAll(
        `[data-mc-path="${esc}"], [data-sel-path="${esc}"]`
      );
      if (!rows.length) return;
      let scrolled = false;
      rows.forEach((row) => {
        row.classList.add('just-moved');
        if (!scrolled && row.scrollIntoView) {
          try { row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch {}
          scrolled = true;
        }
        setTimeout(() => row.classList.remove('just-moved'), 1600);
      });
    });
  }
  // Re-render whichever file surfaces are currently visible so an optimistic
  // hide/unhide takes effect immediately.
  function refreshFileViews() {
    renderTree();
    if (state.mcMode) renderMcMode();
    else if (!state.currentDoc && state.currentFolder != null) renderFolder(state.currentFolder);
  }

  // ---------- multi-selection model (#38) ----------
  // A selection set of workspace-prefixed paths, decoupled from the routing
  // "currently open doc/folder". `anchor` is the range pivot, `lead` the
  // keyboard cursor, `order` the current view's visual ordering (set by the
  // renderer) so Shift-range and arrow-keys follow what the user sees.
  state.selection = { paths: new Set(), anchor: null, lead: null, order: [] };
  const selection = {
    has(p) { return state.selection.paths.has(p); },
    size() { return state.selection.paths.size; },
    list() { return [...state.selection.paths]; },
    setOrder(arr) { state.selection.order = arr.slice(); },
    _after() { applySelectionStyles(); updateSelStatus(); },
    clear() {
      if (!state.selection.paths.size && !state.selection.lead) return;
      state.selection.paths.clear();
      state.selection.anchor = state.selection.lead = null;
      this._after();
    },
    single(p) {
      state.selection.paths = new Set([p]);
      state.selection.anchor = state.selection.lead = p;
      this._after();
    },
    toggle(p) {
      const s = state.selection.paths;
      if (s.has(p)) s.delete(p); else s.add(p);
      state.selection.anchor = state.selection.lead = p;
      this._after();
    },
    range(to, additive) {
      const order = state.selection.order;
      const a = state.selection.anchor != null ? state.selection.anchor : to;
      let i = order.indexOf(a), j = order.indexOf(to);
      if (i < 0 || j < 0) { this.single(to); return; }
      if (i > j) { const t = i; i = j; j = t; }
      const span = order.slice(i, j + 1);
      state.selection.paths = additive
        ? new Set([...state.selection.paths, ...span])
        : new Set(span);
      state.selection.lead = to;
      this._after();
    },
    selectAll() {
      state.selection.paths = new Set(state.selection.order);
      state.selection.lead = state.selection.order[state.selection.order.length - 1] || null;
      this._after();
    },
  };

  // Reflect the selection onto any rendered row carrying data-sel-path. Done by
  // class toggling (not re-render) so selecting stays cheap and never disturbs
  // scroll/focus. `.selected` = in the set; `.sel-lead` = the keyboard cursor.
  function applySelectionStyles() {
    document.querySelectorAll('[data-sel-path]').forEach((row) => {
      const p = row.getAttribute('data-sel-path');
      row.classList.toggle('selected', state.selection.paths.has(p));
      row.classList.toggle('sel-lead', p === state.selection.lead && state.selection.paths.size > 1);
    });
  }
  function updateSelStatus() {
    const n = state.selection.paths.size;
    if (n > 1) setStatus(n + ' selected');
  }

  // Shared modifier-aware click logic for a file row. Returns true if the click
  // was a selection gesture (caller should NOT also open/navigate); false for a
  // plain click (caller proceeds with its open/navigate — single-click-open is
  // preserved). Always leaves a sensible single selection on a plain click.
  function selectionClick(ev, path) {
    if (ev.metaKey || ev.ctrlKey) { selection.range && (ev.shiftKey ? selection.range(path, true) : selection.toggle(path)); return true; }
    if (ev.shiftKey) { selection.range(path, false); return true; }
    selection.single(path);
    return false;
  }
  // For context menus: if you right-click outside the current selection, reset
  // to just that row (Finder behaviour); inside it, keep the multi-selection.
  function selectionForContext(path) {
    if (!selection.has(path)) selection.single(path);
    return selection.list();
  }

  function scrollLeadIntoView() {
    const lead = state.selection.lead;
    if (!lead) return;
    const row = document.querySelector('[data-sel-path="' + (window.CSS && CSS.escape ? CSS.escape(lead) : lead) + '"]');
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
  function openSelPath(path) {
    if (state.nodesByPath && state.nodesByPath.has(path)) selectFolder(path);
    else if (state.docsByPath.has(path)) selectDoc(path);
  }
  // Keyboard for the file listing when it's the focused surface (#38). Returns
  // true if the key was handled.
  function handleListKeydown(ev) {
    const order = state.selection.order;
    const meta = ev.metaKey || ev.ctrlKey;
    if (meta && (ev.key === 'a' || ev.key === 'A')) { ev.preventDefault(); selection.selectAll(); return true; }
    if (ev.key === 'Escape') { if (selection.size()) { ev.preventDefault(); selection.clear(); return true; } return false; }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const delta = ev.key === 'ArrowDown' ? 1 : -1;
      let idx = order.indexOf(state.selection.lead);
      if (idx < 0) idx = delta > 0 ? -1 : 0;
      const target = order[Math.max(0, Math.min(order.length - 1, idx + delta))];
      if (!target) return true;
      if (ev.shiftKey) selection.range(target, false); else selection.single(target);
      scrollLeadIntoView();
      return true;
    }
    if (ev.key === 'Enter' && state.selection.lead) { ev.preventDefault(); openSelPath(state.selection.lead); return true; }
    return false;
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[c]);
  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const formatSize = (n) => {
    if (n < 1024) return n + 'B';
    if (n < 1024*1024) return (n/1024).toFixed(0) + 'K';
    return (n/1048576).toFixed(1) + 'M';
  };
  const dirname = (p) => {
    const i = p.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i);
  };
  const basename = (p) => {
    const i = p.lastIndexOf('/');
    return i < 0 ? p : p.slice(i + 1);
  };
  const normalizePath = (p) => {
    const parts = p.split('/');
    const out = [];
    for (const part of parts) {
      if (part === '' || part === '.') continue;
      if (part === '..') out.pop();
      else out.push(part);
    }
    return out.join('/');
  };
  const resolveRelative = (fromDir, href) => {
    if (!href) return '';
    if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return null; // external
    if (href.startsWith('#')) return null; // anchor only
    if (href.startsWith('/')) return normalizePath(href.slice(1));
    return normalizePath((fromDir ? fromDir + '/' : '') + href);
  };

  // ---------- in-app dialogs ----------
  // Replaces window.alert / confirm / prompt, which don't all work in the
  // packaged Electron app (prompt() in particular is unsupported there). These
  // return Promises: uiAlert -> void, uiConfirm -> bool, uiPrompt -> string|null.
  function uiDialog({ title, message, input, confirm, danger }) {
    return new Promise(resolve => {
      const lastFocus = document.activeElement;
      const overlay = el('div', { class: 'ui-dialog-overlay' });
      const panel = el('div', { class: 'ui-dialog-panel', role: 'dialog', 'aria-modal': 'true' });
      if (title) panel.appendChild(el('div', { class: 'ui-dialog-title' }, title));
      if (message) panel.appendChild(el('div', { class: 'ui-dialog-message' }, message));

      let field = null;
      if (input) {
        field = el('input', {
          class: 'ui-dialog-input', type: 'text',
          value: input.value || '', placeholder: input.placeholder || '',
          spellcheck: 'false', autocomplete: 'off',
        });
        panel.appendChild(field);
      }

      const isPrompt = !!input;
      const isConfirm = !!confirm || isPrompt;
      const actions = el('div', { class: 'ui-dialog-actions' });

      let settled = false;
      const close = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch {}
        resolve(val);
      };

      if (isConfirm) {
        const cancel = el('button', { class: 'ui-dialog-btn' }, (input && input.cancelLabel) || 'Cancel');
        cancel.addEventListener('click', () => close(isPrompt ? null : false));
        actions.appendChild(cancel);
      }
      const okLabel = (input && input.okLabel) || 'OK';
      const ok = el('button', { class: 'ui-dialog-btn ui-dialog-btn-primary' + (danger ? ' ui-dialog-btn-danger' : '') }, okLabel);
      ok.addEventListener('click', () => close(isPrompt ? field.value : (isConfirm ? true : undefined)));
      actions.appendChild(ok);
      panel.appendChild(actions);

      const onKey = (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(isPrompt ? null : (isConfirm ? false : undefined)); }
        else if (ev.key === 'Enter') {
          // In a prompt the input swallows Enter; submit from anywhere.
          ev.preventDefault(); ev.stopPropagation();
          close(isPrompt ? field.value : (isConfirm ? true : undefined));
        }
      };
      document.addEventListener('keydown', onKey, true);
      overlay.addEventListener('mousedown', (ev) => {
        if (ev.target === overlay) close(isPrompt ? null : (isConfirm ? false : undefined));
      });

      overlay.appendChild(panel);
      document.body.appendChild(overlay);
      if (field) { field.focus(); field.select(); }
      else ok.focus();
    });
  }
  const uiAlert   = (message, opts = {}) => uiDialog({ message, title: opts.title, danger: opts.kind === 'danger' });
  const uiConfirm = (message, opts = {}) => uiDialog({ message, title: opts.title, confirm: true, danger: opts.kind === 'danger' });
  const uiPrompt  = (message, value = '', opts = {}) =>
    uiDialog({ message, title: opts.title, danger: opts.kind === 'danger', input: {
      value, placeholder: opts.placeholder || '', okLabel: opts.okLabel, cancelLabel: opts.cancelLabel,
    } });

  // Multi-button chooser (e.g. Save / Discard / Cancel). Resolves to the chosen
  // button's label, or null if dismissed (Esc / backdrop). The last button is
  // treated as the "cancel"/dismiss action; the first as the primary.
  function uiChoice(title, message, buttons) {
    return new Promise(resolve => {
      const lastFocus = document.activeElement;
      const overlay = el('div', { class: 'ui-dialog-overlay' });
      const panel = el('div', { class: 'ui-dialog-panel', role: 'dialog', 'aria-modal': 'true' });
      if (title) panel.appendChild(el('div', { class: 'ui-dialog-title' }, title));
      if (message) panel.appendChild(el('div', { class: 'ui-dialog-message' }, message));
      let settled = false;
      const close = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch {}
        resolve(val);
      };
      const cancelLabel = buttons[buttons.length - 1];
      const actions = el('div', { class: 'ui-dialog-actions' });
      buttons.forEach((label, i) => {
        const btn = el('button', { class: 'ui-dialog-btn' + (i === 0 ? ' ui-dialog-btn-primary' : '') }, label);
        btn.addEventListener('click', () => close(label));
        actions.appendChild(btn);
      });
      panel.appendChild(actions);
      const onKey = (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(cancelLabel); }
        else if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); close(buttons[0]); }
      };
      document.addEventListener('keydown', onKey, true);
      overlay.addEventListener('mousedown', (ev) => { if (ev.target === overlay) close(cancelLabel); });
      overlay.appendChild(panel);
      document.body.appendChild(overlay);
      const first = actions.querySelector('.ui-dialog-btn-primary');
      if (first) first.focus();
    });
  }

  // ---------- toasts (non-blocking feedback for file operations) ----------
  // A single bottom-centre stack. fileOpToast() shows a spinner the instant an
  // async file op starts, then resolves *the same toast in place* into a
  // success (with optional Undo) or error state — so the user sees
  // "Moving…" → "Moved · Undo" without a blocking dialog or a full-screen
  // overlay. The spinner covers the request + reindex lag; the result toast
  // auto-dismisses.
  let toastHost = null;
  function ensureToastHost() {
    if (!toastHost) {
      toastHost = el('div', { class: 'toast-host' });
      document.body.appendChild(toastHost);
    }
    return toastHost;
  }

  function fileOpToast(pendingMessage) {
    const host = ensureToastHost();
    const icon = el('span', { class: 'toast-icon toast-spinner' });
    const msg = el('span', { class: 'toast-msg' }, pendingMessage || 'Working…');
    const actions = el('span', { class: 'toast-actions' });
    const toast = el('div', { class: 'toast toast-pending' }, [icon, msg, actions]);
    host.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('toast-in'));

    let autoTimer = null;
    function dismiss() {
      if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
      if (!toast.isConnected) return;
      toast.classList.remove('toast-in');
      toast.classList.add('toast-out');
      setTimeout(() => { try { toast.remove(); } catch {} }, 200);
    }
    function settle(kind, text, opts = {}) {
      const { actionLabel, onAction, duration = 6000 } = opts;
      toast.className = 'toast toast-in toast-' + kind;
      icon.className = 'toast-icon';
      icon.textContent = kind === 'error' ? '⚠' : '✓';
      msg.textContent = text;
      actions.textContent = '';
      if (actionLabel && onAction) {
        const btn = el('button', { class: 'toast-action' }, actionLabel);
        btn.addEventListener('click', () => { dismiss(); onAction(); });
        actions.appendChild(btn);
      }
      if (duration) autoTimer = setTimeout(dismiss, duration);
    }
    return {
      success: (text, opts) => settle('ok', text, opts),
      error:   (text, opts) => settle('error', text, { duration: 8000, ...opts }),
      dismiss,
    };
  }

  // ---------- icons ----------
  const ICON_FOLDER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z" opacity="0.85"/></svg>';
  const ICON_FOLDER_OPEN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z" opacity="0.85"/></svg>';
  const ICON_MD = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M14 3a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h12zM2 2a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H2z"/><path fill-rule="evenodd" d="M9.146 8.146a.5.5 0 0 1 .708 0L11.5 9.793l1.646-1.647a.5.5 0 0 1 .708.708l-2 2a.5.5 0 0 1-.708 0l-2-2a.5.5 0 0 1 0-.708z"/><path fill-rule="evenodd" d="M11.5 5a.5.5 0 0 1 .5.5v4a.5.5 0 0 1-1 0v-4a.5.5 0 0 1 .5-.5z"/><path d="M3.56 11V7.01h.056l1.428 3.239h.774l1.42-3.24h.056V11h1.073V5.001h-1.2l-1.71 3.894h-.039l-1.71-3.894H2.5V11h1.06z"/></svg>';
  const ICON_HTML = '<svg width="16" height="16" viewBox="0 0 400 400" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M325,105H250a5,5,0,0,1-5-5V25a5,5,0,1,1,10,0V95h70a5,5,0,0,1,0,10Z"/><path d="M325,154.83a5,5,0,0,1-5-5V102.07L247.93,30H100A20,20,0,0,0,80,50v98.17a5,5,0,0,1-10,0V50a30,30,0,0,1,30-30H250a5,5,0,0,1,3.54,1.46l75,75A5,5,0,0,1,330,100v49.83A5,5,0,0,1,325,154.83Z"/><path d="M300,380H100a30,30,0,0,1-30-30V275a5,5,0,0,1,10,0v75a20,20,0,0,0,20,20H300a20,20,0,0,0,20-20V275a5,5,0,0,1,10,0v75A30,30,0,0,1,300,380Z"/><path d="M275,280H125a5,5,0,1,1,0-10H275a5,5,0,0,1,0,10Z"/><path d="M200,330H125a5,5,0,1,1,0-10h75a5,5,0,0,1,0,10Z"/><path d="M325,280H75a30,30,0,0,1-30-30V173.17a30,30,0,0,1,30-30h.2l250,1.66a30.09,30.09,0,0,1,29.81,30V250A30,30,0,0,1,325,280ZM75,153.17a20,20,0,0,0-20,20V250a20,20,0,0,0,20,20H325a20,20,0,0,0,20-20V174.83a20.06,20.06,0,0,0-19.88-20l-250-1.66Z"/><path d="M148.48,236h-9.61V212.84H118.52V236h-9.61V182.68h9.61v21.91h20.35V182.68h9.61Z"/><path d="M178.83,236H168.52V190.92H154.34v-8.24H193v8.24H178.83Z"/><path d="M251.17,236h-9.8V189.32L226.6,236h-5l-14.84-46.68V236h-7.85V182.68h15L225.08,217l11-34.34h15.12Z"/><path d="M295.74,236H262.93V182.68H273v44.61h22.7Z"/></svg>';
  const ICON_PDF = '<svg width="16" height="16" viewBox="-4 0 40 40" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M25.6686 26.0962C25.1812 26.2401 24.4656 26.2563 23.6984 26.145C22.875 26.0256 22.0351 25.7739 21.2096 25.403C22.6817 25.1888 23.8237 25.2548 24.8005 25.6009C25.0319 25.6829 25.412 25.9021 25.6686 26.0962ZM17.4552 24.7459C17.3953 24.7622 17.3363 24.7776 17.2776 24.7939C16.8815 24.9017 16.4961 25.0069 16.1247 25.1005L15.6239 25.2275C14.6165 25.4824 13.5865 25.7428 12.5692 26.0529C12.9558 25.1206 13.315 24.178 13.6667 23.2564C13.9271 22.5742 14.193 21.8773 14.468 21.1894C14.6075 21.4198 14.7531 21.6503 14.9046 21.8814C15.5948 22.9326 16.4624 23.9045 17.4552 24.7459ZM14.8927 14.2326C14.958 15.383 14.7098 16.4897 14.3457 17.5514C13.8972 16.2386 13.6882 14.7889 14.2489 13.6185C14.3927 13.3185 14.5105 13.1581 14.5869 13.0744C14.7049 13.2566 14.8601 13.6642 14.8927 14.2326ZM9.63347 28.8054C9.38148 29.2562 9.12426 29.6782 8.86063 30.0767C8.22442 31.0355 7.18393 32.0621 6.64941 32.0621C6.59681 32.0621 6.53316 32.0536 6.44015 31.9554C6.38028 31.8926 6.37069 31.8476 6.37359 31.7862C6.39161 31.4337 6.85867 30.8059 7.53527 30.2238C8.14939 29.6957 8.84352 29.2262 9.63347 28.8054ZM27.3706 26.1461C27.2889 24.9719 25.3123 24.2186 25.2928 24.2116C24.5287 23.9407 23.6986 23.8091 22.7552 23.8091C21.7453 23.8091 20.6565 23.9552 19.2582 24.2819C18.014 23.3999 16.9392 22.2957 16.1362 21.0733C15.7816 20.5332 15.4628 19.9941 15.1849 19.4675C15.8633 17.8454 16.4742 16.1013 16.3632 14.1479C16.2737 12.5816 15.5674 11.5295 14.6069 11.5295C13.948 11.5295 13.3807 12.0175 12.9194 12.9813C12.0965 14.6987 12.3128 16.8962 13.562 19.5184C13.1121 20.5751 12.6941 21.6706 12.2895 22.7311C11.7861 24.0498 11.2674 25.4103 10.6828 26.7045C9.04334 27.3532 7.69648 28.1399 6.57402 29.1057C5.8387 29.7373 4.95223 30.7028 4.90163 31.7107C4.87693 32.1854 5.03969 32.6207 5.37044 32.9695C5.72183 33.3398 6.16329 33.5348 6.6487 33.5354C8.25189 33.5354 9.79489 31.3327 10.0876 30.8909C10.6767 30.0029 11.2281 29.0124 11.7684 27.8699C13.1292 27.3781 14.5794 27.011 15.985 26.6562L16.4884 26.5283C16.8668 26.4321 17.2601 26.3257 17.6635 26.2153C18.0904 26.0999 18.5296 25.9802 18.976 25.8665C20.4193 26.7844 21.9714 27.3831 23.4851 27.6028C24.7601 27.7883 25.8924 27.6807 26.6589 27.2811C27.3486 26.9219 27.3866 26.3676 27.3706 26.1461ZM30.4755 36.2428C30.4755 38.3932 28.5802 38.5258 28.1978 38.5301H3.74486C1.60224 38.5301 1.47322 36.6218 1.46913 36.2428L1.46884 3.75642C1.46884 1.6039 3.36763 1.4734 3.74457 1.46908H20.263L20.2718 1.4778V7.92396C20.2718 9.21763 21.0539 11.6669 24.0158 11.6669H30.4203L30.4753 11.7218L30.4755 36.2428ZM28.9572 10.1976H24.0169C21.8749 10.1976 21.7453 8.29969 21.7424 7.92417V2.95307L28.9572 10.1976ZM31.9447 36.2428V11.1157L21.7424 0.871022V0.823357H21.6936L20.8742 0H3.74491C2.44954 0 0 0.785336 0 3.75711V36.2435C0 37.5427 0.782956 40 3.74491 40H28.2001C29.4952 39.9997 31.9447 39.2143 31.9447 36.2428Z"/></svg>';
  const ICON_SHEET = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/><line x1="15" y1="3" x2="15" y2="21"/></svg>';
  const ICON_IMAGE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
  const ICON_TEXT = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>';
  const ICON_FILE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>';
  const ICON_DOCX = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/><line x1="8" y1="9" x2="11" y2="9"/></svg>';
  // Rounded-square tile with a mini bar chart inside. The tile shape is the
  // shared visual language for "app module" (not a filesystem folder); the
  // inner glyph identifies the module. Future special folders should follow
  // the same pattern with a domain-specific glyph inside the tile.
  const ICON_CRM_TILE = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><rect x="1.25" y="1.25" width="13.5" height="13.5" rx="2.75" ry="2.75" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="3.9" y="9.5" width="1.6" height="3"/><rect x="7.2" y="6.8" width="1.6" height="5.7"/><rect x="10.5" y="4.3" width="1.6" height="8.2"/></svg>';
  // Checkbox-with-tick glyph for the Todo child under the CRM root.
  const ICON_TODO = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><polyline points="8 12 11 15 16 9"/></svg>';
  // Timeline / bullet-list glyph for the Activity child under the CRM root.
  const ICON_ACTIVITY = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5.5" cy="6.5" r="1.5"/><circle cx="5.5" cy="12" r="1.5"/><circle cx="5.5" cy="17.5" r="1.5"/><line x1="10" y1="6.5" x2="20" y2="6.5"/><line x1="10" y1="12" x2="20" y2="12"/><line x1="10" y1="17.5" x2="20" y2="17.5"/></svg>';
  const ICON_CHEVRON = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="6 9 12 15 18 9"/></svg>';
  const ICON_REFRESH = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>';
  const ICON_CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  const ICON_FULLSCREEN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9V3h6"/><path d="M21 9V3h-6"/><path d="M3 15v6h6"/><path d="M21 15v6h-6"/></svg>';
  const ICON_FULLSCREEN_EXIT = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v6H3"/><path d="M15 3v6h6"/><path d="M9 21v-6H3"/><path d="M15 21v-6h6"/></svg>';
  const ICON_ZOOM_IN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/><line x1="11" y1="8" x2="11" y2="14"/></svg>';
  const ICON_ZOOM_OUT = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>';

  // ---------- load index ----------
  async function loadIndex(opts) {
    const silent = !!(opts && opts.silent);
    if (!silent) setStatus('loading index…');
    try {
      const r = await fetch('/api/index', { cache: 'no-store' });
      if (!r.ok) {
        if (r.status === 404) {
          if (!silent) {
            setStatus('no index — open Settings to Reindex', 'error');
            renderEmpty('No index yet — open <strong>Settings</strong> and click <strong>Reindex</strong> to generate one.');
          }
          return;
        }
        throw new Error('HTTP ' + r.status);
      }
      const data = await r.json();
      state.index = data;
      state.docs = data.docs || [];
      state.docsByPath = new Map(state.docs.map(d => [d.path, d]));
      state.tree = buildTree(data.folders || [], state.docs);
      // The fresh index is authoritative: drop optimistic move-hides whose
      // source no longer exists (the move landed). Anything still present was a
      // failed/not-yet-applied move and stays hidden until its op resolves (#46).
      for (const p of [...pendingMoveHidden]) {
        if (!state.docsByPath.has(p) && !state.nodesByPath.has(p)) pendingMoveHidden.delete(p);
      }
      // Invalidate any prior full-text index and schedule a rebuild for later.
      // Deliberately not built here: the live watcher reindexes on *every*
      // write (Claude's included), and indexing the whole corpus costs seconds
      // of CPU. Running it inline froze the renderer for long enough that
      // keystrokes typed into the Claude panel sat in the event queue and then
      // landed all at once — which also fired the queued Enter.
      invalidateSearchIndex();
      if (!state.isEmbed) scheduleSearchIndexBuild();

      if (state.isEmbed) {
        // Embed mode: no tabs, just render whatever the URL points at.
        state.expanded = new Set(['']);
      } else if (!state.tabs.length) {
        // First load — restore tabs from localStorage (or migrate legacy keys).
        const persisted = loadPersistedTabs();
        // Filter each tab's expanded list and stale doc paths against the new index.
        state.tabs = persisted.tabs.map(t => makeTab({
          id: t.id,
          docPath: t.docPath && state.docsByPath.has(t.docPath) ? t.docPath : null,
          folder: t.folder && (t.folder === '' || state.nodesByPath.has(t.folder)) ? t.folder : '',
          expanded: (t.expanded || []).filter(p => p === '' || state.nodesByPath.has(p)),
        }));
        if (!state.tabs.length) state.tabs = [makeTab()];
        state.activeTabId = state.tabs.some(t => t.id === persisted.activeId)
          ? persisted.activeId
          : state.tabs[0].id;
        syncActiveTabToState();
      } else {
        // Reindex (Reindex button) — just drop stale paths from existing tabs.
        for (const t of state.tabs) {
          if (t.docPath && !state.docsByPath.has(t.docPath)) t.docPath = null;
          if (t.folder && !state.nodesByPath.has(t.folder)) t.folder = '';
          t.expanded = (t.expanded || []).filter(p => p === '' || state.nodesByPath.has(p));
        }
        syncActiveTabToState();
      }
      // Drop MC focus paths that no longer reference anything in the index
      // (file/folder was deleted or renamed). Otherwise spacebar would
      // re-trigger a preview for a row that's no longer visible.
      for (const pid of ['a', 'b']) {
        const f = state.mcPanes[pid].focused;
        if (f && !state.docsByPath.has(f) && !(state.nodesByPath && state.nodesByPath.has(f))) {
          state.mcPanes[pid].focused = '';
        }
      }
      persistMcPanes();
      renderTree();
      renderTabs();
      if (state.mcMode) renderMcMode();
      // Split view (#50): restore persisted state on first load; on later
      // reindexes, refresh the companion pane (its doc may have changed/gone).
      if (!state.isEmbed) {
        if (state._splitInit) refreshSplitForTabs();
        else { state._splitInit = true; restoreSplit(); }
      }
      $('#doc-count').textContent = `${data.stats.docCount} docs · ${data.stats.md} md · ${data.stats.html} html · ${data.stats.pdf || 0} pdf · ${data.stats.xls || 0} sheets · ${data.stats.docx || 0} docx · ${data.stats.folderCount} folders`;
      const gen = new Date(data.generatedAt);
      if (!silent) setStatus('indexed ' + gen.toLocaleTimeString(), 'ok');
      if (!silent) restoreFromHash();
    } catch (err) {
      console.error(err);
      if (!silent) {
        setStatus('load error', 'error');
        renderEmpty('Failed to load index: ' + escapeHtml(err.message));
      }
    }
  }

  // Write text to the OS clipboard. navigator.clipboard only exists in a secure
  // context (127.0.0.1/localhost/https), so opening ClawDoc through a hostname
  // alias like http://clawdoc:7878 left "Copy path" throwing silently. Fall back
  // to the legacy execCommand route, which works on plain http while the click
  // that triggered it is still the active user gesture, and say what happened.
  async function copyTextToClipboard(text, label = 'path') {
    const legacy = () => {
      const prev = document.activeElement;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
      if (prev && typeof prev.focus === 'function') prev.focus();
      return ok;
    };
    // Synchronous first when the async API is missing, so the gesture is intact.
    let ok = false;
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); ok = true; }
      catch { ok = legacy(); }
    } else {
      ok = legacy();
    }
    if (ok) setStatus(`copied ${label}: ${text}`, 'ok');
    else {
      setStatus(`couldn't copy ${label} — ${text}`, 'error');
      console.warn('ClawDoc: clipboard write failed for', text);
    }
    return ok;
  }

  function setStatus(msg, kind) {
    const s = $('#status');
    s.textContent = msg || '';
    s.className = 'status' + (kind ? ' ' + kind : '');
  }

  // ---------- tree construction ----------
  function buildTree(folders, docs) {
    const root = { path: '', name: '/', children: new Map(), docs: [], docCount: 0 };
    state.nodesByPath = new Map([['', root]]);
    const ensure = (p) => {
      if (state.nodesByPath.has(p)) return state.nodesByPath.get(p);
      const parent = ensure(dirname(p));
      const node = { path: p, name: basename(p), children: new Map(), docs: [], docCount: 0 };
      parent.children.set(node.name, node);
      state.nodesByPath.set(p, node);
      return node;
    };
    for (const f of folders) ensure(f);
    for (const d of docs) {
      const folder = d.folder === '.' ? '' : d.folder;
      const node = ensure(folder);
      node.docs.push(d);
    }
    // compute aggregated doc counts
    const count = (n) => {
      let c = n.docs.length;
      for (const ch of n.children.values()) c += count(ch);
      n.docCount = c;
      return c;
    };
    count(root);
    return root;
  }

  // Optimistically add a folder node (and any missing ancestors) to the live
  // tree so a just-created folder shows immediately, before the reindex (#44).
  // No-op if it already exists or the tree isn't built yet.
  function insertTreeFolder(prefixed) {
    if (!prefixed || !state.nodesByPath || state.nodesByPath.has(prefixed)) return;
    const parentPath = dirname(prefixed);
    let parent = state.nodesByPath.get(parentPath);
    if (!parent) { insertTreeFolder(parentPath); parent = state.nodesByPath.get(parentPath); }
    if (!parent) return;
    const node = { path: prefixed, name: basename(prefixed), children: new Map(), docs: [], docCount: 0 };
    parent.children.set(node.name, node);
    state.nodesByPath.set(prefixed, node);
  }

  function expandFolderAndAncestors(folderPath) {
    let p = folderPath;
    state.expanded.add('');
    while (p) {
      state.expanded.add(p);
      p = dirname(p);
    }
  }

  // Expand only the ancestors of folderPath, NOT folderPath itself. Used when
  // selecting a folder so that the click handler can decide whether the folder
  // itself should be open or closed (click-to-toggle behavior).
  function expandAncestorsOf(folderPath) {
    state.expanded.add('');
    let p = dirname(folderPath);
    while (p) {
      state.expanded.add(p);
      p = dirname(p);
    }
  }

  // ---------- render tree ----------
  function renderTree() {
    const root = $('#tree');
    root.innerHTML = '';
    // Pin the CRM virtual root above all workspaces so it reads as an app-level
    // menu, not a workspace. Only shown when the user has enabled it in
    // Settings; otherwise every artifact of the CRM feature stays hidden.
    if (state.crmSettings && state.crmSettings.enabled) {
      const crmNode = renderCrmRoot();
      if (crmNode) root.appendChild(crmNode);
    }
    // Favorites section sits between CRM and the workspace list. Hidden
    // entirely when there are no live favorites, so it never claims real
    // estate for users who don't use it.
    const favNode = renderFavoritesRoot();
    if (favNode) root.appendChild(favNode);
    const filter = state.treeFilter.trim().toLowerCase();
    const matches = filter ? computeTreeMatches(filter) : null;
    // Render top-level workspaces in the order set in Settings; unknown
    // top-level nodes (rare) fall back to alphabetical after them. Subfolders
    // under each workspace stay alphabetical (see sortedChildren).
    for (const child of workspaceOrderedChildren(state.tree)) {
      const n = renderNode(child, 0, matches, filter);
      if (n) root.appendChild(n);
    }
    for (const d of sortedTreeDocs(state.tree)) {
      const n = renderDocNode(d, 0, matches, filter);
      if (n) root.appendChild(n);
    }
  }

  // The synthetic CRM folder + Dashboard/Report children. These aren't real
  // paths — clicks route to openCrmView() which loads a bundled HTML view into
  // the main viewer via an iframe. Expansion state is tracked under the
  // reserved path key "__crm__" alongside real folder paths.
  const CRM_ROOT_KEY = '__crm__';
  function renderCrmRoot() {
    const isExpanded = state.expanded.has(CRM_ROOT_KEY);
    const isActive = state.currentCrm === null && state.currentFolder === CRM_ROOT_KEY;
    const tnode = el('div', { class: 'tnode' + (isExpanded ? '' : ' collapsed') });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    // Tile stays the same when expanded/collapsed — a module isn't a folder
    // that opens and closes, so the icon shouldn't swap with expansion state.
    const icon = el('span', { class: 'ticon', html: ICON_CRM_TILE });
    const name = el('span', { class: 'tname' }, 'CRM');
    const row = el('div', {
      class: 'trow crm-root' + (isActive ? ' active' : ''),
      draggable: 'false',
    }, [chev, icon, name]);
    row.addEventListener('click', (ev) => {
      const clickedChev = ev.target.closest('.tchev');
      if (clickedChev) {
        toggleNode(CRM_ROOT_KEY);
        return;
      }
      if (state.expanded.has(CRM_ROOT_KEY)) state.expanded.delete(CRM_ROOT_KEY);
      else state.expanded.add(CRM_ROOT_KEY);
      state.currentFolder = CRM_ROOT_KEY;
      state.currentDoc = null;
      renderTree();
    });
    tnode.appendChild(row);
    if (isExpanded) {
      const children = el('div', { class: 'tchildren' });
      children.appendChild(renderCrmChild('dashboard', 'Dashboard', ICON_SHEET));
      children.appendChild(renderCrmChild('report', 'Report', ICON_TEXT));
      children.appendChild(renderCrmChild('todo', 'Todo', ICON_TODO));
      children.appendChild(renderCrmChild('activity', 'Activity', ICON_ACTIVITY));
      tnode.appendChild(children);
    }
    return tnode;
  }
  // Favorites: a pinned virtual root that lists user-starred folders and docs
  // for quick access. Sits between the CRM root and the workspace list. Backed
  // by state.favorites (persisted in localStorage); rows reuse the same click
  // handlers as their real counterparts so double-navigation stays consistent.
  const FAV_ROOT_KEY = '__favorites__';
  const ICON_STAR = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const ICON_STAR_OUTLINE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';

  function saveFavorites() {
    try { localStorage.setItem('clawdoc.favorites', JSON.stringify(state.favorites)); } catch {}
  }
  function isFavorited(path) {
    return state.favorites.some(f => f.path === path);
  }
  function addFavorite(path, kind) {
    if (!path || (kind !== 'folder' && kind !== 'doc')) return;
    if (isFavorited(path)) return;
    state.favorites.push({ path, kind });
    saveFavorites();
    renderTree();
  }
  function removeFavorite(path) {
    const before = state.favorites.length;
    state.favorites = state.favorites.filter(f => f.path !== path);
    if (state.favorites.length !== before) {
      saveFavorites();
      renderTree();
    }
  }
  // Rewrite favorite paths when a folder/doc is renamed or moved so the
  // shortcut still points to the same underlying item. Called from the same
  // spot that patches state.docs (applyOptimisticMove).
  function rewriteFavoritePath(oldPath, newPath) {
    if (oldPath === newPath) return false;
    const oldPrefix = oldPath + '/';
    let changed = false;
    for (const f of state.favorites) {
      if (f.path === oldPath) { f.path = newPath; changed = true; }
      else if (f.path.startsWith(oldPrefix)) { f.path = newPath + f.path.slice(oldPath.length); changed = true; }
    }
    if (changed) saveFavorites();
    return changed;
  }

  function renderFavoritesRoot() {
    // Filter out any entries whose target no longer exists in the current
    // index — silent cleanup so deleted items don't linger as broken links.
    const live = state.favorites.filter(f => (
      f.kind === 'folder'
        ? (state.nodesByPath && state.nodesByPath.has(f.path))
        : (state.docsByPath && state.docsByPath.has(f.path))
    ));
    if (live.length === 0) return null;

    const isExpanded = state.favExpanded;
    const tnode = el('div', { class: 'tnode' + (isExpanded ? '' : ' collapsed') });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    const icon = el('span', { class: 'ticon', html: ICON_STAR });
    const name = el('span', { class: 'tname' }, 'Favorites');
    const row = el('div', {
      class: 'trow fav-root',
      draggable: 'false',
    }, [chev, icon, name]);
    row.addEventListener('click', () => {
      state.favExpanded = !state.favExpanded;
      try { localStorage.setItem('clawdoc.favExpanded', state.favExpanded ? '1' : '0'); } catch {}
      renderTree();
    });
    tnode.appendChild(row);

    if (isExpanded) {
      const children = el('div', { class: 'tchildren' });
      // Favorites share the tree filter + expansion state with the workspace
      // list — folders opened here also stay open there and vice-versa. That's
      // desirable: the favorite is a shortcut TO the folder, not a separate
      // copy of it.
      const filter = state.treeFilter.trim().toLowerCase();
      const matches = filter ? computeTreeMatches(filter) : null;
      for (const fav of live) {
        const child = fav.kind === 'folder'
          ? renderFavoriteFolder(fav.path, matches, filter)
          : renderFavoriteDoc(fav.path);
        if (child) children.appendChild(child);
      }
      tnode.appendChild(children);
    }
    return tnode;
  }

  function renderFavoriteFolder(path, matches, filter) {
    const node = state.nodesByPath.get(path);
    if (!node) return null;
    // Reuse the workspace tree's renderer so favorite folders behave exactly
    // like their originals: chevron-expandable, subfolders + docs inline,
    // drag/drop, right-click, keyboard, filter highlighting — all free.
    const rendered = renderNode(node, 0, matches, filter);
    if (rendered) {
      const row = rendered.querySelector(':scope > .trow');
      if (row) row.classList.add('fav-child');
    }
    return rendered;
  }

  function renderFavoriteDoc(path) {
    const doc = state.docsByPath.get(path);
    if (!doc) return null;
    const isActive = state.currentDoc && state.currentDoc.path === path;
    const tnode = el('div', { class: 'tnode leaf' });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    const icon = el('span', { class: 'ticon', html: docIcon(doc) });
    const displayText = state.treeShowFilenames ? doc.name : (doc.title || doc.name);
    const name = el('span', { class: 'tname' }, displayText);
    const row = el('div', {
      class: 'trow doc-row fav-child ' + docKindClass(doc) + (isActive ? ' active' : ''),
      title: docTooltip(doc),
      draggable: 'false',
    }, [chev, icon, name]);
    row.addEventListener('click', () => selectDoc(path));
    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      showDocContextMenu(doc, ev.clientX, ev.clientY);
    });
    tnode.appendChild(row);
    return tnode;
  }

  function renderCrmChild(kind, label, iconHtml) {
    const isActive = state.currentCrm === kind;
    const tnode = el('div', { class: 'tnode leaf' });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    const icon = el('span', { class: 'ticon', html: iconHtml });
    const name = el('span', { class: 'tname' }, label);
    const row = el('div', {
      class: 'trow doc-row crm-child' + (isActive ? ' active' : ''),
      draggable: 'false',
    }, [chev, icon, name]);
    row.addEventListener('click', () => openCrmView(kind));
    tnode.appendChild(row);
    return tnode;
  }

  // Render a CRM view (dashboard/report) into the main viewer as an iframe.
  // No tab/persistence entanglement: reloading the page returns to the last
  // real doc; CRM views are always one click away in the sidebar.
  function openCrmView(kind) {
    if (kind !== 'dashboard' && kind !== 'report' && kind !== 'todo' && kind !== 'activity') return;
    if (!confirmDiscardEdits()) return;
    state.currentDoc = null;
    state.currentCrm = kind;
    state.currentFolder = CRM_ROOT_KEY;
    state.expanded.add(CRM_ROOT_KEY);
    renderTree();
    renderBreadcrumb();
    renderCrmViewInto($('#viewer'), kind);
    const h = '#crm=' + kind;
    if (location.hash !== h) {
      if (!location.hash) history.replaceState({ clawdoc: true }, '', location.pathname + h);
      else history.pushState({ clawdoc: true }, '', location.pathname + h);
    }
    document.title = 'CRM · ' + (kind === 'dashboard' ? 'Dashboard' : 'Report');
  }
  function renderCrmViewInto(host, kind) {
    disposeSpreadsheet();
    disposeSuperdoc();
    disposeCodeEditor();
    host.innerHTML = '';
    const wrap = el('div', { class: 'html-frame-wrap crm-frame-wrap' });
    const iframe = el('iframe', {
      class: 'html-frame crm-frame',
      src: '/crm/' + kind,
      // No sandbox: the CRM views are first-party (bundled with the app) and
      // need to call /api/crm/* on the same origin.
    });
    wrap.appendChild(iframe);
    host.appendChild(wrap);
  }

  function sortedChildren(node) {
    return Array.from(node.children.values())
      .filter(n => !pendingMoveHidden.has(n.path))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // Top-level tree ordering: mirror the workspace order the user set in
  // Settings so reordering there flows through to the sidebar. Anything not
  // in the roots list (shouldn't happen in practice) falls back to alphabetical.
  function workspaceOrderedChildren(rootNode) {
    const kids = Array.from(rootNode.children.values())
      .filter(n => !pendingMoveHidden.has(n.path));
    const order = ((state.index && state.index.roots) || []).map(r => r.name);
    const rank = new Map(order.map((n, i) => [n, i]));
    return kids.sort((a, b) => {
      const ra = rank.has(a.name) ? rank.get(a.name) : Infinity;
      const rb = rank.has(b.name) ? rank.get(b.name) : Infinity;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });
  }
  function sortedTreeDocs(node) {
    // Alphabetical by title (falling back to filename). Tree sort is independent
    // of the right-pane sort control.
    return node.docs.slice()
      .filter(d => !pendingMoveHidden.has(d.path))
      .sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name));
  }

  function docFilterMatches(doc, filter) {
    if (!filter) return true;
    const t = (doc.title || '').toLowerCase();
    const n = doc.name.toLowerCase();
    const p = doc.path.toLowerCase();
    return t.includes(filter) || n.includes(filter) || p.includes(filter);
  }

  function isSheetExt(ext) { return ext === 'csv' || ext === 'xlsx'; }
  function isDocxExt(ext) { return ext === 'docx'; }
  const IMAGE_EXTS = ['png','jpg','jpeg','gif','svg','webp','bmp','ico','avif'];
  const TEXT_EXTS = ['txt','text','tsv','json','jsonc','yaml','yml','xml',
    'toml','ini','cfg','conf','log','js','mjs','cjs','ts','tsx','jsx','css',
    'scss','less','py','rb','go','rs','java','c','h','cpp','hpp','cc','cs',
    'php','sh','bash','zsh','sql','r','lua','pl','swift','kt','dart','vue','svelte'];

  // Render kind for a doc. Spreadsheets are authoritative on ext (so a stale
  // index that labeled .csv as 'text' still opens in the Univer grid); then
  // prefer the indexer's `kind`, falling back to ext for pre-reindex files.
  function docKind(doc) {
    if (isSheetExt(doc.ext)) return 'sheet';
    if (isDocxExt(doc.ext)) return 'docx';
    if (doc.kind) return doc.kind;
    const e = doc.ext;
    if (e === 'md' || e === 'markdown') return 'markdown';
    if (e === 'html' || e === 'htm') return 'html';
    if (e === 'pdf') return 'pdf';
    if (IMAGE_EXTS.includes(e)) return 'image';
    if (TEXT_EXTS.includes(e)) return 'text';
    return 'binary';
  }
  function docKindClass(doc) {
    const k = docKind(doc);
    if (k === 'pdf') return 'doc-pdf';
    if (k === 'html') return 'doc-html';
    if (k === 'sheet') return 'doc-sheet';
    if (k === 'docx') return 'doc-docx';
    if (k === 'image') return 'doc-image';
    if (k === 'text') return 'doc-text';
    if (k === 'binary') return 'doc-binary';
    return 'doc-md';
  }
  function docIcon(doc) {
    const k = docKind(doc);
    if (k === 'pdf') return ICON_PDF;
    if (k === 'html') return ICON_HTML;
    if (k === 'sheet') return ICON_SHEET;
    if (k === 'docx') return ICON_DOCX;
    if (k === 'image') return ICON_IMAGE;
    if (k === 'text') return ICON_TEXT;
    if (k === 'binary') return ICON_FILE;
    return ICON_MD;
  }

  function formatDateTime(ms) {
    if (!ms) return '';
    try {
      const d = new Date(ms);
      // 2026-05-27 14:32  — short, sortable, locale-independent
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch { return ''; }
  }

  function docTooltip(doc) {
    const lines = [doc.name];
    if (doc.mtime) lines.push('Modified: ' + formatDateTime(doc.mtime));
    lines.push('Size: ' + formatSize(doc.size));
    return lines.join('\n');
  }

  function computeTreeMatches(filter) {
    // Match folders by name or by containing docs that match.
    const matched = new Set();
    const matchFolder = (n) => n.name.toLowerCase().includes(filter);
    const matchDoc = (d) =>
      d.name.toLowerCase().includes(filter) ||
      (d.title && d.title.toLowerCase().includes(filter)) ||
      d.path.toLowerCase().includes(filter);
    const visit = (n) => {
      let any = matchFolder(n);
      for (const d of n.docs) if (matchDoc(d)) { any = true; break; }
      for (const ch of n.children.values()) if (visit(ch)) any = true;
      if (any) {
        matched.add(n.path);
        // also auto-expand all ancestors
        let p = dirname(n.path);
        while (p) { matched.add(p); state.expanded.add(p); p = dirname(p); }
        state.expanded.add(n.path);
      }
      return any;
    };
    visit(state.tree);
    return matched;
  }

  function renderNode(node, depth, matches, filter) {
    if (matches && !matches.has(node.path)) return null;
    const hasFolders = node.children.size > 0;
    const hasDocs = node.docs.length > 0;
    const hasContent = hasFolders || hasDocs;
    const isExpanded = state.expanded.has(node.path) || !!matches;
    const isLeaf = !hasContent;
    const isActive = state.currentFolder === node.path && !state.currentDoc;

    const tnode = el('div', { class: 'tnode' + (isExpanded ? '' : ' collapsed') + (isLeaf ? ' leaf' : '') });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    const icon = el('span', { class: 'ticon', html: isExpanded ? ICON_FOLDER_OPEN : ICON_FOLDER });
    const name = el('span', { class: 'tname' });
    name.innerHTML = highlightMatch(node.name, filter);
    const count = el('span', { class: 'tcount' }, node.docCount > 0 ? String(node.docCount) : '');
    // Workspace roots ("Business", "business-shared") can't be dragged but
    // are still valid drop targets for anything dropped INTO that workspace.
    const isWorkspaceRoot = !node.path.includes('/');
    const row = el('div', {
      class: 'trow' + (isActive ? ' active' : ''),
      draggable: isWorkspaceRoot ? 'false' : 'true',
    }, [chev, icon, name, count]);
    row.addEventListener('click', (ev) => {
      const clickedChev = ev.target.closest('.tchev');
      if (clickedChev && hasContent) {
        toggleNode(node.path);
        return;
      }
      // Click-to-toggle: clicking an open folder closes it, clicking a closed
      // folder opens it. selectFolder() doesn't touch this folder's own expand
      // state — only its ancestors — so the toggle below is the source of truth.
      if (hasContent) {
        if (state.expanded.has(node.path)) state.expanded.delete(node.path);
        else state.expanded.add(node.path);
      }
      selectFolder(node.path);
    });
    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      showFolderContextMenu(node, ev.clientX, ev.clientY);
    });
    attachMcDrag(row, node.path);
    attachMcDrop(row, node.path);
    tnode.appendChild(row);

    // Only a folder that's actually open gets its children built. Collapsed
    // ones used to be rendered too and hidden with CSS, which meant every
    // render materialised the whole workspace (tens of thousands of nodes with
    // listeners) — and renderTree runs on every live reindex. Expanding always
    // goes through renderTree, so nothing is left unrendered.
    if (hasContent && isExpanded) {
      const children = el('div', { class: 'tchildren' });
      // Subfolders first
      for (const ch of sortedChildren(node)) {
        const cn = renderNode(ch, depth + 1, matches, filter);
        if (cn) children.appendChild(cn);
      }
      // Then docs as leaf nodes
      for (const d of sortedTreeDocs(node)) {
        const dn = renderDocNode(d, depth + 1, matches, filter);
        if (dn) children.appendChild(dn);
      }
      tnode.appendChild(children);
    }
    return tnode;
  }

  function renderDocNode(doc, depth, matches, filter) {
    // When the tree filter is active, hide individual docs that don't match.
    if (filter && !docFilterMatches(doc, filter)) return null;
    const isActive = state.currentDoc && state.currentDoc.path === doc.path;
    const tnode = el('div', { class: 'tnode leaf' });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    const icon = el('span', { class: 'ticon', html: docIcon(doc) });
    const name = el('span', { class: 'tname' });
    const displayText = state.treeShowFilenames ? doc.name : (doc.title || doc.name);
    name.innerHTML = highlightMatch(displayText, filter);
    const row = el('div', {
      class: 'trow doc-row ' + docKindClass(doc) + (isActive ? ' active' : ''),
      title: docTooltip(doc),
      draggable: 'true',
    }, [chev, icon, name]);
    row.addEventListener('click', () => selectDoc(doc.path));
    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      showDocContextMenu(doc, ev.clientX, ev.clientY);
    });
    attachMcDrag(row, doc.path);
    tnode.appendChild(row);
    return tnode;
  }

  function highlightMatch(text, filter) {
    if (!filter) return escapeHtml(text);
    const re = new RegExp('(' + escapeRegex(filter) + ')', 'ig');
    return escapeHtml(text).replace(re, '<mark>$1</mark>');
  }

  function toggleNode(folderPath) {
    if (state.expanded.has(folderPath)) state.expanded.delete(folderPath);
    else state.expanded.add(folderPath);
    persistTabs();
    renderTree();
  }

  function applyTreeDisplayMode() {
    const sidebar = $('#sidebar');
    if (sidebar) sidebar.setAttribute('data-tree-display', state.treeShowFilenames ? 'filename' : 'title');
    const btn = $('#tree-display-toggle');
    if (btn) {
      btn.title = state.treeShowFilenames
        ? 'Showing filenames — click to show document titles'
        : 'Showing document titles — click to show filenames';
    }
  }

  function toggleTreeDisplay() {
    state.treeShowFilenames = !state.treeShowFilenames;
    try { localStorage.setItem('clawdoc.treeShowFilenames', state.treeShowFilenames ? '1' : '0'); } catch {}
    applyTreeDisplayMode();
    renderTree();
  }

  function expandAllFolders() {
    state.expanded = new Set(state.nodesByPath.keys());
    persistTabs();
    renderTree();
  }

  // #36 — recursively expand/collapse only the given folder's subtree, leaving
  // every folder outside it untouched. A folder's subtree is itself plus any
  // node whose path is prefixed by `folder/`. The empty root path ('') stands
  // for the whole forest, so it matches every node.
  function subtreePaths(folderPath) {
    const prefix = folderPath ? folderPath + '/' : '';
    const out = [];
    for (const p of state.nodesByPath.keys()) {
      if (p === folderPath || (prefix === '' ? p !== '' : p.startsWith(prefix))) out.push(p);
    }
    return out;
  }
  function expandSubtree(folderPath) {
    state.expanded.add(folderPath);
    for (const p of subtreePaths(folderPath)) state.expanded.add(p);
    persistTabs();
    renderTree();
  }
  function collapseSubtree(folderPath) {
    for (const p of subtreePaths(folderPath)) state.expanded.delete(p);
    // Collapse the folder itself too, but never the root ('') — losing the
    // root would hide the entire tree.
    if (folderPath) state.expanded.delete(folderPath);
    persistTabs();
    renderTree();
  }
  function collapseAllFolders() {
    // Keep the root + the chain leading to the current selection so the user
    // never loses sight of where they are.
    state.expanded = new Set(['']);
    let p = state.currentDoc
      ? (state.currentDoc.folder === '.' ? '' : state.currentDoc.folder)
      : (state.currentFolder || '');
    while (p) {
      state.expanded.add(p);
      p = dirname(p);
    }
    persistTabs();
    renderTree();
  }
  // #52 — progressive collapse. Each click on the collapse button closes one
  // level, walking up from the focused folder toward its workspace root: first
  // the focused folder's subtree, then its parent's, then the grandparent's, …
  // The final click leaves the workspace (mounted) folder visible but with all
  // of its subfolders closed, then the walk restarts on the next click.
  function progressiveCollapse() {
    const focus = state.currentFolder
      || (state.currentDoc ? (state.currentDoc.folder === '.' ? '' : state.currentDoc.folder) : '')
      || '';
    // No folder in focus — fall back to the blanket collapse.
    if (!focus) { state.collapseCursor = null; collapseAllFolders(); return; }
    const mount = focus.split('/')[0]; // workspace root that owns the focus

    // (Re)anchor the walk at the focused folder whenever the previous cursor is
    // no longer an ancestor of (or equal to) the focus — e.g. the selection moved.
    let cursor = state.collapseCursor;
    if (!cursor || !(focus === cursor || focus.startsWith(cursor + '/'))) cursor = focus;

    // Collapse this level: the cursor folder plus everything beneath it.
    for (const p of subtreePaths(cursor)) state.expanded.delete(p);

    if (cursor === mount) {
      // Reached the workspace root — keep it expanded but with every subfolder
      // closed, then restart from the focus on the next click.
      state.expanded.add(mount);
      state.collapseCursor = null;
    } else {
      state.collapseCursor = dirname(cursor) || mount;
    }
    persistTabs();
    renderTree();
  }

  // ---------- selection / routing ----------
  function selectFolder(folderPath, pushHash = true) {
    // In split view the panes stay put; a folder click just navigates the tree
    // (files are opened into the active pane via selectDoc).
    if (state.split.on) {
      state.currentFolder = folderPath;
      expandAncestorsOf(folderPath);
      renderTree();
      return;
    }
    if (!confirmDiscardEdits()) return;
    state.currentDoc = null;
    state.currentCrm = null;
    state.currentFolder = folderPath;
    // Make sure ancestors are open so the folder is visible in the tree, but
    // leave the folder's own expansion state alone — the click handler decides
    // whether to open or close it.
    expandAncestorsOf(folderPath);
    persistTabs();
    renderTree();
    renderTabs();
    renderFolder(folderPath);
    if (pushHash) updateHash();
    if (typeof updateChatContext === 'function') updateChatContext();
    if (typeof updateAgentContext === 'function') updateAgentContext();
  }

  function selectDoc(docPath, pushHash = true, anchor = '') {
    const doc = state.docsByPath.get(docPath);
    if (!doc) {
      renderEmpty('Document not found in index: <code>' + escapeHtml(docPath) + '</code>');
      return;
    }
    // Split view: a tree click opens the doc in the ACTIVE pane (read-only),
    // decoupled from tabs/hash. If that pane is mid-edit, guard first.
    if (state.split.on) {
      const pane = state.split.active;
      if (state.editorPane === pane) {
        if (!confirmDiscardEdits()) return;
        disposeLiveEditor();
        state.editorPane = null;
      }
      state.split[pane + 'Path'] = docPath;
      state.currentDoc = doc;
      state.currentFolder = doc.folder === '.' ? '' : doc.folder;
      expandFolderAndAncestors(state.currentFolder);
      renderTree();
      renderBreadcrumb();
      renderPaneReadonly(pane);
      applySplitLayout();
      persistSplit();
      if (typeof updateChatContext === 'function') updateChatContext();
      if (typeof updateAgentContext === 'function') updateAgentContext();
      return;
    }
    // Allow re-selecting the same doc (e.g. tab switch back) without prompting.
    if (state.editor && state.editorDoc && state.editorDoc.path !== docPath) {
      if (!confirmDiscardEdits()) return;
    }
    state.currentDoc = doc;
    state.currentCrm = null;
    state.currentFolder = doc.folder === '.' ? '' : doc.folder;
    expandFolderAndAncestors(state.currentFolder);
    persistTabs();
    renderTree();
    renderTabs();
    renderDoc(doc, anchor);
    if (pushHash) updateHash(anchor);
    if (typeof updateChatContext === 'function') updateChatContext();
    if (typeof updateAgentContext === 'function') updateAgentContext();
  }

  function buildHash(anchor) {
    if (state.currentDoc) {
      let h = '#doc=' + encodeURIComponent(state.currentDoc.path);
      if (anchor) h += '&a=' + encodeURIComponent(anchor);
      return h;
    }
    if (state.currentFolder !== null) {
      return '#folder=' + encodeURIComponent(state.currentFolder);
    }
    return '';
  }

  function updateHash(anchor = '') {
    const h = buildHash(anchor);
    if (location.hash === h) return;
    // First navigation on an empty hash replaces; subsequent ones push so the
    // browser back/forward buttons walk the navigation stack.
    if (!location.hash) history.replaceState({ clawdoc: true }, '', location.pathname + h);
    else history.pushState({ clawdoc: true }, '', location.pathname + h);
  }

  function applyHash() {
    const h = location.hash.replace(/^#/, '');
    const params = new URLSearchParams(h);
    if (params.has('crm')) {
      const kind = params.get('crm');
      if (state.currentCrm !== kind) openCrmView(kind);
      return;
    }
    if (params.has('doc')) {
      const p = params.get('doc');
      const a = params.get('a') || '';
      if (!state.currentDoc || state.currentDoc.path !== p) {
        selectDoc(p, false, a);
      }
    } else if (params.has('folder')) {
      const f = params.get('folder');
      if (state.currentDoc || state.currentFolder !== f) {
        selectFolder(f, false);
      }
    } else {
      if (state.currentDoc || state.currentFolder !== '') selectFolder('', false);
    }
  }

  function restoreFromHash() {
    // Embed mode: render strictly from the hash, no tab/state side-effects.
    if (state.isEmbed) {
      const h = location.hash.replace(/^#/, '');
      const params = new URLSearchParams(h);
      if (params.has('doc') && state.docsByPath.has(params.get('doc'))) {
        renderDoc(state.docsByPath.get(params.get('doc')), params.get('a') || '');
        document.title = state.docsByPath.get(params.get('doc')).title || 'ClawDoc';
      } else {
        renderEmpty('No document specified.');
      }
      return;
    }
    // On initial load we ALWAYS need to render something into the viewer —
    // applyHash() would no-op if state.currentDoc already matches the hash,
    // which happens because syncActiveTabToState() ran first. So we force
    // the render here.
    if (location.hash) {
      const h = location.hash.replace(/^#/, '');
      const params = new URLSearchParams(h);
      if (params.has('doc') && state.docsByPath.has(params.get('doc'))) {
        selectDoc(params.get('doc'), false, params.get('a') || '');
        return;
      }
      if (params.has('folder')) {
        const f = params.get('folder');
        if (f === '' || state.nodesByPath.has(f)) {
          selectFolder(f, false);
          return;
        }
      }
      // Hash points at something we no longer know — fall through.
    }
    // No hash (or unresolvable hash) — restore from the active tab.
    const t = activeTab();
    if (t && t.docPath && state.docsByPath.has(t.docPath)) {
      selectDoc(t.docPath, false);
    } else {
      selectFolder(t ? t.folder || '' : '', false);
    }
  }

  // popstate fires on back/forward through pushState entries; hashchange
  // covers the case where the user types/pastes a different hash.
  window.addEventListener('popstate', applyHash);
  window.addEventListener('hashchange', applyHash);

  // ---------- editor action slot (surfaced in the topbar) ----------
  // An open editor (markdown / spreadsheet / docx) registers its Save/Close,
  // status text, view controls and an info note here instead of rendering its
  // own second toolbar. renderBreadcrumb() hosts these element references in the
  // crumb-actions row, so the top toolbar gains the editor's buttons while it's
  // open. The editor owns the elements (their dirty/disabled/text state lives on
  // the nodes), so re-rendering the breadcrumb just re-homes the same nodes.
  // Shape: { kind, note?, statusEl?, controls?: [el], actions?: [el] }
  state.editorBar = null;
  function setEditorBar(bar) {
    state.editorBar = bar;
    document.body.classList.toggle('has-editor', !!bar);
    renderBreadcrumb();
  }
  function clearEditorBar() {
    if (!state.editorBar) return;
    state.editorBar = null;
    document.body.classList.remove('has-editor');
    renderBreadcrumb();
  }

  // ---------- breadcrumb ----------
  function renderBreadcrumb() {
    const bc = $('#breadcrumb');
    bc.innerHTML = '';
    // The clickable path crumbs live in their own shrinkable/scrollable box so
    // that when the content area narrows (e.g. the Claude panel is pinned) the
    // path truncates instead of pushing the action buttons off the right edge.
    const path = el('div', { class: 'crumb-path' });
    const rootLabel = (state.index && state.index.roots && state.index.roots.length === 1)
      ? state.index.roots[0].name
      : 'Workspaces';
    const root = el('a', { class: 'crumb', href: '#folder=' }, rootLabel);
    root.addEventListener('click', (ev) => { ev.preventDefault(); selectFolder(''); });
    path.appendChild(root);
    const segments = [];
    if (state.currentDoc) {
      const folder = state.currentDoc.folder === '.' ? '' : state.currentDoc.folder;
      if (folder) segments.push(...folder.split('/'));
    } else if (state.currentFolder) {
      segments.push(...state.currentFolder.split('/'));
    }
    let acc = '';
    segments.forEach((seg, i) => {
      path.appendChild(el('span', { class: 'crumb-sep' }, '/'));
      acc = acc ? acc + '/' + seg : seg;
      const c = el('a', { class: 'crumb', href: '#folder=' + encodeURIComponent(acc) }, seg);
      const accSnap = acc;
      c.addEventListener('click', (ev) => { ev.preventDefault(); selectFolder(accSnap); });
      path.appendChild(c);
    });
    if (state.currentDoc) {
      path.appendChild(el('span', { class: 'crumb-sep' }, '/'));
      path.appendChild(el('span', { class: 'crumb current' }, state.currentDoc.title || state.currentDoc.name));
    }
    bc.appendChild(path);
    // actions
    const actions = el('div', { class: 'crumb-actions' });
    if (state.currentDoc) {
      const reveal = el('button', { class: 'crumb-secondary', title: 'Reveal in Finder' }, 'Reveal');
      reveal.addEventListener('click', () => {
        fetch('/api/open?path=' + encodeURIComponent(state.currentDoc.path)).catch(()=>{});
      });
      actions.appendChild(reveal);
      const copy = el('button', { class: 'crumb-secondary', title: 'Copy absolute filesystem path' }, 'Copy path');
      copy.addEventListener('click', () => {
        const p = absolutePathOf(state.currentDoc.path) || state.currentDoc.path;
        copyTextToClipboard(p).then((ok) => { copy.textContent = ok ? 'Copied' : 'Copy failed'; });
        setTimeout(() => copy.textContent = 'Copy path', 1200);
      });
      actions.appendChild(copy);
      const reload = el('button', { class: 'icon-btn', title: 'Reload from filesystem' });
      reload.innerHTML = ICON_REFRESH;
      reload.addEventListener('click', () => {
        const doc = state.currentDoc;
        if (!doc) return;
        renderDoc(doc, '', { reload: true });
        // Brief check-mark confirmation, then restore the refresh icon.
        reload.innerHTML = ICON_CHECK;
        reload.classList.add('ok');
        setTimeout(() => { reload.innerHTML = ICON_REFRESH; reload.classList.remove('ok'); }, 900);
      });
      actions.appendChild(reload);
      const zOut = el('button', { class: 'icon-btn crumb-secondary', title: 'Zoom out (⌘−)' });
      zOut.innerHTML = ICON_ZOOM_OUT;
      zOut.addEventListener('click', zoomOut);
      actions.appendChild(zOut);
      const zLabel = el('button', { class: 'icon-btn zoom-label crumb-secondary', title: 'Reset zoom (⌘0)' }, Math.round(state.zoom * 100) + '%');
      zLabel.addEventListener('click', zoomReset);
      actions.appendChild(zLabel);
      const zIn = el('button', { class: 'icon-btn crumb-secondary', title: 'Zoom in (⌘+)' });
      zIn.innerHTML = ICON_ZOOM_IN;
      zIn.addEventListener('click', zoomIn);
      actions.appendChild(zIn);
      const fs = el('button', { class: 'icon-btn crumb-secondary', title: 'Fullscreen (Esc to exit)' });
      fs.innerHTML = ICON_FULLSCREEN;
      fs.addEventListener('click', toggleFullscreen);
      actions.appendChild(fs);
      const isMd = state.currentDoc.ext === 'md' || state.currentDoc.ext === 'markdown';
      // History button — only shown when the doc's workspace is a git repo.
      const wsName = splitWorkspacePath(state.currentDoc.path).workspace;
      const wsStatus = gh.perWs.get(wsName);
      if (wsStatus && wsStatus.git && wsStatus.git.isRepo) {
        const histBtn = el('button', { title: 'View document history' }, 'History');
        histBtn.addEventListener('click', () => gh.openHistory(state.currentDoc));
        actions.appendChild(histBtn);
      }
      // Hide "Edit" while an editor is already open — its Save/Close take over
      // in the editor cluster. In split view the button edits the ACTIVE pane
      // (docx/sheet included, since split renders them read-only first); in
      // single-pane, markdown → WYSIWYG, plain-text → CodeMirror (docx/sheet
      // already auto-open their editor via renderDoc, so no button is needed).
      const kind = docKind(state.currentDoc);
      if (state.split.on) {
        const editingHere = state.editorPane === state.split.active;
        if (editableKind(state.currentDoc) && !editingHere) {
          const edit = el('button', { class: 'btn-accent', title: 'Edit in the active pane' }, 'Edit');
          edit.addEventListener('click', () => editActivePane());
          actions.appendChild(edit);
        }
      } else if (isMd && !state.editorBar) {
        const edit = el('button', { class: 'btn-accent', title: 'Edit in WYSIWYG editor' }, 'Edit');
        edit.addEventListener('click', () => startEditing(state.currentDoc));
        actions.appendChild(edit);
      } else if (!isMd && !state.editorBar && (kind === 'text' || kind === 'html')) {
        const edit = el('button', { class: 'btn-accent', title: kind === 'html' ? 'Edit HTML source' : 'Edit as plain text' }, 'Edit');
        edit.addEventListener('click', () => startEditingText(state.currentDoc));
        actions.appendChild(edit);
      }
    }
    // Editor action cluster — Save/Close/status/view-controls for the active
    // editor, merged into this toolbar instead of a separate bar (the info note
    // becomes a hover tooltip on the ⓘ button). Rendered independently of
    // currentDoc so an open editor's Save can never be orphaned.
    if (state.editorBar) {
      const eb = state.editorBar;
      const cluster = el('div', { class: 'editor-actions' });
      if (eb.note) cluster.appendChild(el('button', { class: 'editor-info', title: eb.note, 'aria-label': 'About this editor' }, 'ⓘ'));
      (eb.controls || []).forEach(c => cluster.appendChild(c));
      if (eb.statusEl) cluster.appendChild(eb.statusEl);
      (eb.actions || []).forEach(a => cluster.appendChild(a));
      actions.appendChild(cluster);
    }
    bc.appendChild(actions);
    // Keep the topbar git pill in sync with the active workspace.
    try { gh.renderPill(); } catch {}
  }

  // ---------- folder view ----------
  function renderFolder(folderPath) {
    renderBreadcrumb();
    // Selection is per-view: changing folder clears it (#38). A pure reindex
    // re-renders the same folder and re-applies styles via setOrder below.
    if (state._selFolder !== folderPath) { selection.clear(); state._selFolder = folderPath; }
    const node = state.nodesByPath.get(folderPath);
    const viewer = $('#viewer');
    viewer.innerHTML = '';
    const view = el('div', { class: 'folder-view' });
    const head = el('div', { class: 'folder-head' });
    head.appendChild(el('h2', { class: 'folder-title' }, folderPath || 'Workspace'));
    const meta = el('span', { class: 'folder-meta' });
    if (node) meta.textContent = `${node.docCount} document${node.docCount===1?'':'s'} · ${node.children.size} folder${node.children.size===1?'':'s'}`;
    head.appendChild(meta);
    const sortCtl = el('div', { class: 'sort-controls' });
    sortCtl.appendChild(el('span', null, 'Sort:'));
    const sortSelect = el('select');
    [['date','date'],['name','name'],['type','type'],['size','size']].forEach(([v, lbl]) => {
      const opt = el('option', { value: v }, lbl);
      if (state.sortBy === v) opt.setAttribute('selected', 'selected');
      sortSelect.appendChild(opt);
    });
    sortSelect.addEventListener('change', () => {
      state.sortBy = sortSelect.value;
      localStorage.setItem('clawdoc.sortBy', state.sortBy);
      renderFolder(folderPath);
    });
    sortCtl.appendChild(sortSelect);
    const dirBtn = el('button', { title: 'Toggle sort direction' }, state.sortDir === 'asc' ? '↑' : '↓');
    dirBtn.style.cssText = 'height:26px;width:26px;border:1px solid var(--border-strong);border-radius:4px;background:var(--bg-elev);cursor:pointer;';
    dirBtn.addEventListener('click', () => {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      localStorage.setItem('clawdoc.sortDir', state.sortDir);
      renderFolder(folderPath);
    });
    sortCtl.appendChild(dirBtn);
    head.appendChild(sortCtl);
    view.appendChild(head);

    if (!node) {
      view.appendChild(el('div', { class: 'empty-folder' }, 'Folder not found.'));
      viewer.appendChild(view);
      return;
    }

    // Subfolders section
    const childFolders = sortedChildren(node);
    if (childFolders.length) {
      view.appendChild(el('div', { class: 'section-label' }, 'Folders'));
      const list = el('div', { class: 'row-list' });
      for (const ch of childFolders) {
        const row = el('a', { class: 'row folder', href: '#folder=' + encodeURIComponent(ch.path), draggable: 'true', dataset: { selPath: ch.path } });
        row.appendChild(el('span', { class: 'ricon', html: ICON_FOLDER }));
        const tit = el('div', { class: 'rtitle' });
        tit.appendChild(el('div', { class: 'rname' }, ch.name));
        tit.appendChild(el('div', { class: 'rsub' }, ch.path));
        row.appendChild(tit);
        row.appendChild(el('div', { class: 'rdate' }, ''));
        row.appendChild(el('div', { class: 'rtype' }, ch.docCount + ' docs'));
        row.appendChild(el('div', { class: 'rsize' }, ''));
        row.addEventListener('click', (ev) => {
          ev.preventDefault();
          if (selectionClick(ev, ch.path)) return;
          selectFolder(ch.path);
        });
        row.addEventListener('contextmenu', (ev) => {
          ev.preventDefault();
          selectionForContext(ch.path);
          showFolderContextMenu(ch, ev.clientX, ev.clientY);
        });
        // Drag this subfolder out (onto a tree folder), and accept items
        // dropped onto it. Same helpers the left tree uses.
        attachMcDrag(row, ch.path);
        attachMcDrop(row, ch.path);
        list.appendChild(row);
      }
      view.appendChild(list);
    }

    // Documents section
    if (node.docs.length) {
      view.appendChild(el('div', { class: 'section-label' }, 'Documents'));
      const docs = sortDocs(node.docs.slice());
      const list = el('div', { class: 'row-list' });
      for (const d of docs) list.appendChild(renderDocRow(d));
      view.appendChild(list);
    } else if (!childFolders.length) {
      view.appendChild(el('div', { class: 'empty-folder' }, 'No documents in this folder.'));
    }

    viewer.appendChild(view);
    // Selection order = the rows' visual (DOM) order, so Shift-range and arrow
    // keys follow exactly what's on screen (current sort included).
    selection.setOrder([...view.querySelectorAll('[data-sel-path]')].map(e => e.getAttribute('data-sel-path')));
    applySelectionStyles();
  }

  function sortDocs(docs) {
    const dir = state.sortDir === 'asc' ? 1 : -1;
    const cmp = {
      name: (a, b) => a.name.localeCompare(b.name),
      date: (a, b) => (a.date || '').localeCompare(b.date || ''),
      type: (a, b) => (a.docType || '').localeCompare(b.docType || '') || a.name.localeCompare(b.name),
      size: (a, b) => a.size - b.size,
    }[state.sortBy] || ((a, b) => a.name.localeCompare(b.name));
    return docs.filter(d => !pendingMoveHidden.has(d.path)).sort((a, b) => cmp(a, b) * dir);
  }

  function renderDocRow(d) {
    const kindClass = docKindClass(d).replace(/^doc-/, '');
    const icon = docIcon(d);
    const row = el('a', {
      class: 'row ' + kindClass,
      href: '#doc=' + encodeURIComponent(d.path),
      title: docTooltip(d),
      draggable: 'true',
      dataset: { selPath: d.path },
    });
    row.appendChild(el('span', { class: 'ricon', html: icon }));
    const tit = el('div', { class: 'rtitle' });
    tit.appendChild(el('div', { class: 'rname' }, d.title || d.name));
    tit.appendChild(el('div', { class: 'rsub' }, d.name));
    row.appendChild(tit);
    row.appendChild(el('div', { class: 'rdate' }, d.date || ''));
    row.appendChild(el('div', { class: 'rtype' }, d.docType || d.ext));
    row.appendChild(el('div', { class: 'rsize' }, formatSize(d.size)));
    row.addEventListener('click', (ev) => {
      ev.preventDefault();
      // Modifier click = selection gesture only; plain click selects + opens.
      if (selectionClick(ev, d.path)) return;
      selectDoc(d.path);
    });
    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      selectionForContext(d.path);
      showDocContextMenu(d, ev.clientX, ev.clientY);
    });
    // Drag this document (or the whole selection) onto a folder to move it.
    attachMcDrag(row, d.path);
    return row;
  }

  // ---------- spreadsheet view (Univer, editable) ----------
  // Univer's UMD bundle is ~10 MB, so it loads lazily the first time a
  // spreadsheet is opened — not on every app start.
  //
  // Parse (load): SheetJS reads values + formulas (it handles dates/types
  // cleanly). For .xlsx we ALSO parse with ExcelJS to read per-cell styles and
  // merges, so the grid RENDERS the original formatting (fonts, fills, borders,
  // number formats) — the two parsers read the same bytes, aligned by absolute
  // cell address. The bridged style lives inline in Univer's cellData.
  //
  // Save (supersedes the value-only scope of #24): .csv round-trips as plain
  // values via SheetJS. .xlsx is saved by PATCHING the user's edits onto the
  // ORIGINAL workbook with ExcelJS — we re-read the original bytes, pull the
  // live grid via getSnapshot(), diff values/formulas/styles/merges against a
  // load-time snapshot, and rewrite only what changed. Every untouched cell
  // keeps its formula, number format, font/fill/border; the sheet keeps its
  // charts/validation; and formatting the user changes in-app is mapped back.
  // SheetJS stays for parsing/CSV because its community build can't WRITE
  // styles; ExcelJS can. xlsx diffs as a binary blob in git.
  let _univerCoreLoad = null;  // promise: react/rxjs/univer presets + locale + css
  let _sheetJsLoad = null;     // promise: SheetJS (xlsx) parser — load-side only
  let _excelJsLoad = null;     // promise: ExcelJS — save-side full-fidelity writer
  let _activeUniver = null;    // { univer, univerAPI } for the mounted sheet
  let _sheetDoc = null;        // doc currently mounted in the grid
  let _sheetDirty = false;     // has the user edited cells since load/save?
  let _sheetReady = false;     // grid finished loading (ignore load-time mutations)
  let _sheetSaveFn = null;     // bound save handler for ⌘S
  // Per-sheet snapshot of exactly what we fed Univer at load: { name, originRow,
  // originCol, values[][], formulas[][] }. The save path diffs the live grid
  // against this to find user-edited cells, so only those are rewritten and
  // every untouched cell keeps its original styling/formula/format/merge.
  let _sheetSnapshot = null;

  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('failed to load ' + src));
      document.head.appendChild(s);
    });
  }

  function loadUniverAssets() {
    if (_univerCoreLoad) return _univerCoreLoad;
    const base = '/app/vendor/univer/';
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = base + 'univer-preset-sheets-core.css';
    document.head.appendChild(link);
    // UMD bundles read globals set by earlier scripts, so order matters.
    _univerCoreLoad = (async () => {
      await loadScriptOnce(base + 'react.production.min.js');
      await loadScriptOnce(base + 'react-dom.production.min.js');
      await loadScriptOnce(base + 'rxjs.umd.min.js');
      await loadScriptOnce(base + 'univer-presets.umd.js');
      await loadScriptOnce(base + 'univer-preset-sheets-core.umd.js');
      await loadScriptOnce(base + 'univer-preset-sheets-core.en-US.js');
    })();
    return _univerCoreLoad;
  }

  function loadSheetJs() {
    if (!_sheetJsLoad) _sheetJsLoad = loadScriptOnce('/app/vendor/univer/xlsx.full.min.js');
    return _sheetJsLoad;
  }

  // ExcelJS (window.ExcelJS) is the save-side writer. Unlike the bundled
  // SheetJS community build, it round-trips fonts, fills, colors, borders,
  // number formats, merges, charts, data validation and conditional formatting,
  // so a save can patch only the cells the user changed and leave everything
  // else byte-faithful. Lazy — only fetched the first time a sheet is saved.
  function loadExcelJs() {
    if (!_excelJsLoad) _excelJsLoad = loadScriptOnce('/app/vendor/exceljs/exceljs.min.js');
    return _excelJsLoad;
  }

  function disposeSpreadsheet() {
    _sheetDoc = null;
    _sheetDirty = false;
    _sheetReady = false;
    _sheetSaveFn = null;
    _sheetSnapshot = null;
    if (state.editorBar && state.editorBar.kind === 'sheet') clearEditorBar();
    if (!_activeUniver) return;
    try { _activeUniver.univer.dispose(); } catch {}
    _activeUniver = null;
  }

  function isSheetDirty() { return !!(_activeUniver && _sheetDirty); }

  // A formula string, normalized for comparison/storage: no leading '=', no
  // surrounding whitespace, '' / null collapsed to null. Univer hands formulas
  // back with a leading '='; ExcelJS wants them without.
  function normFormula(f) {
    if (f === null || f === undefined || f === '') return null;
    const s = String(f).replace(/^=/, '').trim();
    return s === '' ? null : s;
  }
  function valEq(a, b) {
    const na = (a === null || a === undefined) ? '' : a;
    const nb = (b === null || b === undefined) ? '' : b;
    return na === nb;
  }

  // ---------- style bridge: ExcelJS <-> Univer IStyleData ----------
  // The enum integers (HorizontalAlign etc.) are read off the live Univer
  // global at runtime, so we never hardcode values that could drift between
  // bundle versions. Falls back to the documented @univerjs/core constants if
  // the namespace shape ever changes.
  function univerEnums() {
    const C = window.UniverCore || window.UniverPresets || {};
    return {
      HorizontalAlign: C.HorizontalAlign || { UNSPECIFIED: 0, LEFT: 1, CENTER: 2, RIGHT: 3 },
      VerticalAlign: C.VerticalAlign || { UNSPECIFIED: 0, TOP: 1, MIDDLE: 2, BOTTOM: 3 },
      WrapStrategy: C.WrapStrategy || { UNSPECIFIED: 0, CLIP: 1, OVERFLOW: 2, WRAP: 3 },
      BooleanNumber: C.BooleanNumber || { FALSE: 0, TRUE: 1 },
      BorderStyleTypes: C.BorderStyleTypes || {
        NONE: 0, THIN: 1, HAIR: 2, DOTTED: 3, DASHED: 4, DASH_DOT: 5, DASH_DOT_DOT: 6,
        DOUBLE: 7, MEDIUM: 8, MEDIUM_DASHED: 9, MEDIUM_DASH_DOT: 10, MEDIUM_DASH_DOT_DOT: 11,
        SLANT_DASH_DOT: 12, THICK: 13,
      },
    };
  }
  // ExcelJS uses ARGB hex 'FFRRGGBB'; Univer uses CSS '#RRGGBB' / 'rgb(...)'.
  function argbToHex(argb) {
    if (!argb || typeof argb !== 'string') return null;
    return '#' + (argb.length === 8 ? argb.slice(2) : argb).toUpperCase();
  }
  function hexToArgb(c) {
    if (!c || typeof c !== 'string') return null;
    let s = c.trim();
    const m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (m) { const h = n => Number(n).toString(16).padStart(2, '0'); return ('FF' + h(m[1]) + h(m[2]) + h(m[3])).toUpperCase(); }
    s = s.replace(/^#/, '');
    if (s.length === 3) s = s.split('').map(ch => ch + ch).join('');
    if (s.length === 6) return ('FF' + s).toUpperCase();
    if (s.length === 8) return s.toUpperCase();
    return null;
  }
  function borderMaps(E) {
    const B = E.BorderStyleTypes;
    const toUniver = {
      thin: B.THIN, medium: B.MEDIUM, thick: B.THICK, dotted: B.DOTTED, dashed: B.DASHED,
      double: B.DOUBLE, hair: B.HAIR, dashDot: B.DASH_DOT, dashDotDot: B.DASH_DOT_DOT,
      mediumDashed: B.MEDIUM_DASHED, mediumDashDot: B.MEDIUM_DASH_DOT,
      mediumDashDotDot: B.MEDIUM_DASH_DOT_DOT, slantDashDot: B.SLANT_DASH_DOT,
    };
    const toExcel = {};
    Object.keys(toUniver).forEach(k => { if (toUniver[k] !== undefined) toExcel[toUniver[k]] = k; });
    return { toUniver, toExcel };
  }
  // ExcelJS cell -> Univer IStyleData (load). null when nothing we map is set.
  function excelStyleToUniver(cell, E) {
    const st = {};
    const font = cell.font || {}, fill = cell.fill || {}, align = cell.alignment || {};
    const HA = E.HorizontalAlign, VA = E.VerticalAlign, WS = E.WrapStrategy, BN = E.BooleanNumber;
    if (font.bold) st.bl = BN.TRUE;
    if (font.italic) st.it = BN.TRUE;
    if (font.underline) st.ul = { s: BN.TRUE };
    if (font.strike) st.st = { s: BN.TRUE };
    if (typeof font.size === 'number') st.fs = font.size;
    if (font.name) st.ff = font.name;
    if (font.color && font.color.argb) { const h = argbToHex(font.color.argb); if (h) st.cl = { rgb: h }; }
    if (fill.type === 'pattern' && fill.pattern === 'solid' && fill.fgColor && fill.fgColor.argb) {
      const h = argbToHex(fill.fgColor.argb); if (h) st.bg = { rgb: h };
    }
    if (align.horizontal === 'left') st.ht = HA.LEFT;
    else if (align.horizontal === 'center') st.ht = HA.CENTER;
    else if (align.horizontal === 'right') st.ht = HA.RIGHT;
    if (align.vertical === 'top') st.vt = VA.TOP;
    else if (align.vertical === 'middle') st.vt = VA.MIDDLE;
    else if (align.vertical === 'bottom') st.vt = VA.BOTTOM;
    if (align.wrapText) st.tb = WS.WRAP;
    if (cell.numFmt && cell.numFmt !== 'General') st.n = { pattern: cell.numFmt };
    const { toUniver } = borderMaps(E);
    const sides = { t: 'top', b: 'bottom', l: 'left', r: 'right' };
    const bd = {};
    Object.keys(sides).forEach(k => {
      const side = (cell.border || {})[sides[k]];
      if (side && side.style && toUniver[side.style] !== undefined) {
        const o = { s: toUniver[side.style] };
        if (side.color && side.color.argb) { const h = argbToHex(side.color.argb); if (h) o.cl = { rgb: h }; }
        bd[k] = o;
      }
    });
    if (Object.keys(bd).length) st.bd = bd;
    return Object.keys(st).length ? st : null;
  }
  // Univer IStyleData -> partial ExcelJS style patch (save). Merged onto the
  // original cell so unmapped attributes (gradients, themes, rich text) survive.
  function univerStyleToExcel(st, E) {
    if (!st) return null;
    const BN = E.BooleanNumber, HA = E.HorizontalAlign, VA = E.VerticalAlign, WS = E.WrapStrategy;
    const out = {}, font = {};
    if (st.bl === BN.TRUE) font.bold = true;
    if (st.it === BN.TRUE) font.italic = true;
    if (st.ul && st.ul.s === BN.TRUE) font.underline = true;
    if (st.st && st.st.s === BN.TRUE) font.strike = true;
    if (typeof st.fs === 'number') font.size = st.fs;
    if (st.ff) font.name = st.ff;
    if (st.cl && st.cl.rgb) { const a = hexToArgb(st.cl.rgb); if (a) font.color = { argb: a }; }
    if (Object.keys(font).length) out.font = font;
    if (st.bg && st.bg.rgb) { const a = hexToArgb(st.bg.rgb); if (a) out.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: a } }; }
    const alignment = {};
    if (st.ht === HA.LEFT) alignment.horizontal = 'left';
    else if (st.ht === HA.CENTER) alignment.horizontal = 'center';
    else if (st.ht === HA.RIGHT) alignment.horizontal = 'right';
    if (st.vt === VA.TOP) alignment.vertical = 'top';
    else if (st.vt === VA.MIDDLE) alignment.vertical = 'middle';
    else if (st.vt === VA.BOTTOM) alignment.vertical = 'bottom';
    if (st.tb === WS.WRAP) alignment.wrapText = true;
    if (Object.keys(alignment).length) out.alignment = alignment;
    if (st.n && st.n.pattern) out.numFmt = st.n.pattern;
    if (st.bd) {
      const { toExcel } = borderMaps(E);
      const sides = { t: 'top', b: 'bottom', l: 'left', r: 'right' };
      const border = {};
      Object.keys(sides).forEach(k => {
        const o = st.bd[k];
        if (o && o.s !== undefined && toExcel[o.s]) {
          const side = { style: toExcel[o.s] };
          if (o.cl && o.cl.rgb) { const a = hexToArgb(o.cl.rgb); if (a) side.color = { argb: a }; }
          border[sides[k]] = side;
        }
      });
      if (Object.keys(border).length) out.border = border;
    }
    return Object.keys(out).length ? out : null;
  }
  // Two styles are "the same" when they project to the same Excel patch — this
  // ignores Univer's internal key reordering / default-filling so an untouched
  // cell isn't flagged as restyled on save.
  function sameStyle(a, b, E) {
    return JSON.stringify(univerStyleToExcel(a, E)) === JSON.stringify(univerStyleToExcel(b, E));
  }
  // Apply an Excel style patch onto a cell, merging so unmapped props survive.
  function applyExcelStylePatch(cell, patch) {
    if (!patch) return;
    if (patch.font) cell.font = Object.assign({}, cell.font, patch.font);
    if (patch.fill) cell.fill = patch.fill;
    if (patch.alignment) cell.alignment = Object.assign({}, cell.alignment, patch.alignment);
    if (patch.numFmt) cell.numFmt = patch.numFmt;
    if (patch.border) cell.border = Object.assign({}, cell.border, patch.border);
  }

  // ExcelJS worksheet merges as 1-based {top,left,bottom,right} rectangles.
  function excelMerges(exWs, XLSX) {
    const refs = (exWs && exWs.model && exWs.model.merges) || [];
    return refs.map(ref => {
      const r = XLSX.utils.decode_range(ref);
      return { top: r.s.r + 1, left: r.s.c + 1, bottom: r.e.r + 1, right: r.e.c + 1 };
    });
  }

  // values+formulas+styles (absolute, origin at the sheet's used-range top-left)
  // -> Univer cellData { r: { c: { v, f, s } } }. Formulas carry a leading '='
  // so the grid recalculates them; styles carry inline so the grid RENDERS the
  // original formatting (Fix B) and a later save can diff style edits.
  function gridToCellData(values, formulas, styles) {
    const cellData = {};
    let maxCols = 1;
    values.forEach((row, r) => {
      cellData[r] = {};
      const fRow = (formulas && formulas[r]) || [];
      const sRow = (styles && styles[r]) || [];
      row.forEach((v, c) => {
        const f = normFormula(fRow[c]);
        const s = sRow[c] || null;
        let cell = null;
        if (f) cell = { f: '=' + f, v: (v === '' ? null : v) };
        else if (v !== null && v !== undefined && v !== '') cell = { v };
        if (s) { if (!cell) cell = {}; cell.s = s; }
        if (cell) cellData[r][c] = cell;
      });
      if (row.length > maxCols) maxCols = row.length;
    });
    return {
      cellData,
      rowCount: Math.max(values.length + 20, 50),
      columnCount: Math.max(maxCols + 5, 26),
    };
  }

  // Read one SheetJS worksheet into absolute-coordinate values+formulas grids,
  // anchored at the used range's top-left. originRow/originCol record that
  // anchor so the save path can map Univer's A1-relative grid back onto the
  // original workbook's true cell addresses.
  function sheetToGrid(ws, XLSX) {
    const ref = ws['!ref'];
    if (!ref) return { values: [], formulas: [], originRow: 0, originCol: 0 };
    const range = XLSX.utils.decode_range(ref);
    const originRow = range.s.r, originCol = range.s.c;
    const values = [], formulas = [];
    for (let r = range.s.r; r <= range.e.r; r++) {
      const vRow = [], fRow = [];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        if (!cell) { vRow.push(''); fRow.push(null); continue; }
        vRow.push(cell.v === undefined || cell.v === null ? '' : cell.v);
        fRow.push(cell.f ? normFormula(cell.f) : null);
      }
      values.push(vRow); formulas.push(fRow);
    }
    return { values, formulas, originRow, originCol };
  }

  // Pull the whole live workbook back out of Univer via getSnapshot(): one
  // consistent absolute-coordinate source for values, formulas, styles and
  // merges, per sheet, in sheetOrder. Trailing all-empty rows are trimmed.
  function univerSnapshotToGrids() {
    const api = _activeUniver.univerAPI.getActiveWorkbook();
    const snap = (typeof api.getSnapshot === 'function' ? api.getSnapshot()
               : typeof api.save === 'function' ? api.save() : {}) || {};
    const stylesReg = snap.styles || {};
    const sheetsMap = snap.sheets || {};
    const order = (snap.sheetOrder && snap.sheetOrder.length) ? snap.sheetOrder : Object.keys(sheetsMap);
    const resolveStyle = (sref) =>
      (typeof sref === 'string') ? (stylesReg[sref] || null)
        : (sref && typeof sref === 'object') ? sref : null;
    return order.map((id, idx) => {
      const sd = sheetsMap[id] || {};
      const cd = sd.cellData || {};
      let maxR = -1, maxC = -1;
      Object.keys(cd).forEach(rk => {
        const row = cd[rk] || {};
        Object.keys(row).forEach(ck => {
          const cell = row[ck];
          const has = cell && ((cell.v !== undefined && cell.v !== null && cell.v !== '') || cell.f || cell.s);
          if (has) { maxR = Math.max(maxR, +rk); maxC = Math.max(maxC, +ck); }
        });
      });
      const values = [], formulas = [], styles = [];
      for (let r = 0; r <= maxR; r++) {
        const vRow = [], fRow = [], sRow = [];
        const row = cd[r] || {};
        for (let c = 0; c <= maxC; c++) {
          const cell = row[c];
          if (!cell) { vRow.push(''); fRow.push(null); sRow.push(null); continue; }
          vRow.push(cell.v === undefined || cell.v === null ? '' : cell.v);
          fRow.push(cell.f ? normFormula(cell.f) : null);
          sRow.push(resolveStyle(cell.s));
        }
        values.push(vRow); formulas.push(fRow); styles.push(sRow);
      }
      const rowEmpty = (i) =>
        values[i].every(v => v === '') && formulas[i].every(f => f === null) && styles[i].every(s => s === null);
      while (values.length && rowEmpty(values.length - 1)) { values.pop(); formulas.pop(); styles.pop(); }
      const merges = (sd.mergeData || []).map(m => ({
        sr: m.startRow, sc: m.startColumn, er: m.endRow, ec: m.endColumn,
      }));
      return { name: sd.name || ('Sheet' + (idx + 1)), values, formulas, styles, merges };
    });
  }

  // Patch only user-edited cells onto an ExcelJS workbook loaded from the
  // original bytes, leaving every untouched cell — and all its styling, number
  // format, formula and the sheet's charts/validation — exactly as it was.
  // grids come from univerSnapshotToGrids() (absolute Univer coords); snapshot
  // is what we fed Univer at load (_sheetSnapshot). A cell is rewritten when its
  // formula, value, OR mapped style changed; merges are diffed separately.
  function patchExcelWorkbook(wb, grids, snapshot) {
    const E = univerEnums();
    grids.forEach((cur, i) => {
      const snap = (snapshot && snapshot[i]) || { originRow: 0, originCol: 0, values: [], formulas: [], styles: [], merges: [] };
      let ws = wb.worksheets[i];
      if (!ws) ws = wb.addWorksheet(cur.name || ('Sheet' + (i + 1)));
      if (cur.name && ws.name !== cur.name) { try { ws.name = cur.name; } catch {} }
      const oR = snap.originRow || 0, oC = snap.originCol || 0;
      const maxR = Math.max(snap.values.length, cur.values.length);
      for (let R = 0; R < maxR; R++) {
        const curRow = cur.values[R] || [], curFRow = cur.formulas[R] || [], curSRow = cur.styles[R] || [];
        const snapRow = snap.values[R] || [], snapFRow = snap.formulas[R] || [], snapSRow = (snap.styles && snap.styles[R]) || [];
        const width = Math.max(curRow.length, snapRow.length);
        for (let C = 0; C < width; C++) {
          const cv = curRow[C], cf = normFormula(curFRow[C]);
          const sv = snapRow[C], sf = normFormula(snapFRow[C]);
          const contentChanged = (cf || sf) ? (cf !== sf) : !valEq(cv, sv);
          const styleChanged = !sameStyle(curSRow[C] || null, snapSRow[C] || null, E);
          if (!contentChanged && !styleChanged) continue;
          const cell = ws.getCell(R + oR + 1, C + oC + 1); // ExcelJS is 1-indexed
          if (contentChanged) {
            if (cf) cell.value = { formula: cf, result: (cv === '' || cv === null || cv === undefined ? null : cv) };
            else cell.value = (cv === '' || cv === null || cv === undefined) ? null : cv;
          }
          // Apply the cell's current style when it changed. A cleared style
          // (cur null) leaves the original ExcelJS style in place — we add and
          // change formatting, but don't strip it.
          if (styleChanged) applyExcelStylePatch(cell, univerStyleToExcel(curSRow[C] || null, E));
        }
      }
      // Merge diff: add merges new since load, drop ones removed since load.
      const key = m => m.sr + ',' + m.sc + ',' + m.er + ',' + m.ec;
      const curSet = new Set((cur.merges || []).map(key));
      const snapSet = new Set((snap.merges || []).map(key));
      (cur.merges || []).forEach(m => {
        if (!snapSet.has(key(m))) {
          try { ws.mergeCells(m.sr + oR + 1, m.sc + oC + 1, m.er + oR + 1, m.ec + oC + 1); } catch {}
        }
      });
      (snap.merges || []).forEach(m => {
        if (!curSet.has(key(m))) {
          try { ws.unMergeCells(m.sr + oR + 1, m.sc + oC + 1, m.er + oR + 1, m.ec + oC + 1); } catch {}
        }
      });
    });
    // Drop trailing sheets the user deleted in Univer.
    while (wb.worksheets.length > grids.length) {
      const last = wb.worksheets[wb.worksheets.length - 1];
      wb.removeWorksheet(last.id);
    }
    return wb;
  }

  async function renderSpreadsheet(doc, viewer, bust) {
    const wrap = el('div', { class: 'sheet-frame-wrap' });
    // Editable since #24 phase 2/3. The Save ⌘S button + status live in the top
    // toolbar (the editor cluster), not a separate bar above the grid.
    const isCsv = doc.ext === 'csv';
    // Save-surface note (#42): be explicit about what survives a save. Surfaced
    // as the ⓘ tooltip in the editor cluster.
    const note = isCsv
      ? 'Editable spreadsheet — saves back as CSV: one sheet, cell values only. Extra tabs, formulas, number formats and styles are not saved.'
      : 'Editable spreadsheet — full formatting. Edits are patched onto the original file, so formulas, number formats, fonts, colors, borders and merges are preserved, and formatting you change here is saved too.';
    const status = el('span', { class: 'editor-status' });
    const saveBtn = el('button', { class: 'editor-act primary', disabled: 'true' }, 'Save  ⌘S');
    const host = el('div', { class: 'sheet-host' });
    wrap.appendChild(host);
    viewer.appendChild(wrap);
    setEditorBar({ kind: 'sheet', note, statusEl: status, actions: [saveBtn] });

    const markDirty = () => {
      if (!_sheetReady || _sheetDirty) return;
      _sheetDirty = true;
      saveBtn.disabled = false;
      status.textContent = '● Unsaved changes';
      status.className = 'editor-status dirty';
    };

    const doSave = async () => {
      if (!_activeUniver || !_sheetDirty) return;
      const XLSX = window.XLSX;
      const sheets = univerSnapshotToGrids();
      // CSV is single-sheet by nature; extra tabs the user added via Univer's
      // built-in sheet bar would be silently dropped on save. Make it explicit
      // rather than silent (#42).
      if (isCsv && sheets.length > 1) {
        const keep = sheets[0].name || 'Sheet1';
        const ok = await uiConfirm(
          'CSV files hold a single sheet. Only “' + keep + '” will be saved — the other ' +
          (sheets.length - 1) + ' sheet(s) will be dropped. Save anyway?',
          { title: 'Save as CSV', kind: 'danger' });
        if (!ok) return;
      }
      status.textContent = 'Saving…';
      status.className = 'editor-status';
      saveBtn.disabled = true;
      try {
        let body, contentType;
        if (isCsv) {
          // CSV is single-sheet, value-only by nature — serialize the first
          // sheet's values. RFC-4180 quoting (SheetJS quotes fields with , " or
          // newline), comma delimiter, \n line endings, no forced trailing nl.
          const rows = sheets[0].values.length ? sheets[0].values : [[]];
          const ws = XLSX.utils.aoa_to_sheet(rows);
          body = XLSX.utils.sheet_to_csv(ws, { forceQuotes: false });
          contentType = 'text/csv; charset=utf-8';
        } else {
          // XLSX: patch the user's edits onto the ORIGINAL workbook so styling,
          // number formats, untouched formulas, merges, charts and validation
          // survive byte-faithful. ExcelJS (not the bundled SheetJS, which can't
          // write styles) is the writer. Re-read the original bytes from disk so
          // the patch lands on a full-fidelity model.
          await loadExcelJs();
          const ExcelJS = window.ExcelJS;
          let wbx;
          try {
            const r0 = await fetch('/file?path=' + encodeURIComponent(doc.path), { cache: 'no-store' });
            if (!r0.ok) throw new Error('HTTP ' + r0.status);
            wbx = new ExcelJS.Workbook();
            await wbx.xlsx.load(await r0.arrayBuffer());
          } catch {
            // No readable original (e.g. a freshly-created blank file): start
            // empty. With an empty snapshot every current cell reads as new, so
            // patchExcelWorkbook writes the whole grid fresh.
            wbx = new ExcelJS.Workbook();
          }
          patchExcelWorkbook(wbx, sheets, _sheetSnapshot);
          const out = await wbx.xlsx.writeBuffer();
          body = new Blob([out], { type: 'application/octet-stream' });
          contentType = 'application/octet-stream';
        }
        const resp = await fetch('/api/save?path=' + encodeURIComponent(doc.path), {
          method: 'POST',
          headers: { 'Content-Type': contentType },
          body,
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        _sheetDirty = false;
        status.textContent = 'Saved ✓';
        status.className = 'editor-status ok';
        noteSavedDoc(doc, data);
        setTimeout(() => { if (status.textContent === 'Saved ✓') status.textContent = ''; }, 1500);
      } catch (err) {
        status.textContent = 'Error: ' + err.message;
        status.className = 'editor-status error';
        saveBtn.disabled = false;
      }
    };
    saveBtn.addEventListener('click', doSave);

    try {
      await loadUniverAssets();
      await loadSheetJs();
      const XLSX = window.XLSX;
      const fileUrl = '/file?path=' + encodeURIComponent(doc.path) + (bust ? '&' + bust : '');
      const r = await fetch(fileUrl, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      // SheetJS parses values + formulas (it handles dates/types cleanly). For
      // .xlsx we ALSO parse with ExcelJS to read per-cell styles + merges and
      // render them in the grid (Fix B) — the two parsers read the same bytes,
      // aligned by absolute cell address.
      let buf = null, wb;
      if (doc.ext === 'csv') {
        wb = XLSX.read(await r.text(), { type: 'string' });
      } else {
        buf = await r.arrayBuffer();
        wb = XLSX.read(new Uint8Array(buf), { type: 'array' });
      }
      let exWb = null;
      if (doc.ext !== 'csv') {
        try { await loadExcelJs(); exWb = new window.ExcelJS.Workbook(); await exWb.xlsx.load(buf); }
        catch { exWb = null; } // styles are a bonus; never block the grid on them
      }
      const E = univerEnums();

      const sheets = {};
      const sheetOrder = [];
      const snapshot = [];
      wb.SheetNames.forEach((nm, i) => {
        const id = 'sheet-' + i;
        const grid = sheetToGrid(wb.Sheets[nm], XLSX);
        // Per-cell styles (Univer IStyleData) + merges, aligned to grid coords.
        const exWs = exWb ? exWb.worksheets[i] : null;
        const styles = grid.values.map((row, rr) => row.map((_, cc) =>
          exWs ? excelStyleToUniver(exWs.getCell(rr + grid.originRow + 1, cc + grid.originCol + 1), E) : null));
        const merges = (exWs ? excelMerges(exWs, XLSX) : [])
          .map(m => ({ sr: m.top - 1 - grid.originRow, sc: m.left - 1 - grid.originCol, er: m.bottom - 1 - grid.originRow, ec: m.right - 1 - grid.originCol }))
          .filter(m => m.sr >= 0 && m.sc >= 0);
        const { cellData, rowCount, columnCount } = gridToCellData(grid.values, grid.formulas, styles);
        const mergeData = merges.map(m => ({ startRow: m.sr, startColumn: m.sc, endRow: m.er, endColumn: m.ec }));
        sheets[id] = { id, name: nm || ('Sheet' + (i + 1)), cellData, rowCount, columnCount, mergeData };
        sheetOrder.push(id);
        // Snapshot the exact grid we fed Univer so the save path can diff
        // against it. originRow/originCol map this A1-relative grid back onto
        // the original sheet's true addresses on save.
        snapshot.push({
          name: nm || ('Sheet' + (i + 1)),
          originRow: grid.originRow, originCol: grid.originCol,
          values: grid.values, formulas: grid.formulas, styles, merges,
        });
      });
      if (!sheetOrder.length) {
        sheets['sheet-0'] = { id: 'sheet-0', name: 'Sheet1', cellData: {}, rowCount: 50, columnCount: 26 };
        sheetOrder.push('sheet-0');
        snapshot.push({ name: 'Sheet1', originRow: 0, originCol: 0, values: [], formulas: [], styles: [], merges: [] });
      }
      _sheetSnapshot = snapshot;

      const { createUniver } = window.UniverPresets;
      // LocaleType / mergeLocales live on the UniverCore namespace, not UniverPresets.
      const LocaleType = (window.UniverCore && window.UniverCore.LocaleType) || window.UniverPresets.LocaleType;
      const mergeLocales = (window.UniverCore && window.UniverCore.mergeLocales) || ((x) => x);
      const { UniverSheetsCorePreset } = window.UniverPresetSheetsCore;

      const inst = createUniver({
        locale: LocaleType.EN_US,
        locales: { [LocaleType.EN_US]: mergeLocales(window.UniverPresetSheetsCoreEnUS) },
        presets: [UniverSheetsCorePreset({ container: host })],
      });
      _activeUniver = inst;
      _sheetDoc = doc;
      inst.univerAPI.createWorkbook({ id: 'doc-' + doc.path, name: doc.name, sheetOrder, sheets });

      // Flag dirty on any data-changing command. Univer command types:
      // 0=COMMAND, 1=OPERATION (selection/scroll — ignore), 2=MUTATION (the
      // actual data changes). Gate on _sheetReady so the load-time mutations
      // fired by createWorkbook don't mark a pristine sheet dirty.
      inst.univerAPI.onCommandExecuted((command) => {
        if (command && command.type === 2) markDirty();
      });
      _sheetSaveFn = doSave;
      // Arm the dirty-gate on the first real user interaction rather than a
      // setTimeout tick. Univer flushes some load-time mutations on a later
      // macrotask, so a setTimeout(0) gate races and flips a pristine sheet
      // dirty before the user has touched anything (#40). A pointer/keyboard
      // interaction inside the grid is an unambiguous signal that subsequent
      // mutations are genuine edits; load-time mutations never follow one.
      const armReady = () => { _sheetReady = true; };
      host.addEventListener('pointerdown', armReady, { once: true });
      host.addEventListener('keydown', armReady, { capture: true, once: true });
    } catch (err) {
      host.innerHTML = '';
      wrap.appendChild(el('div', { class: 'empty' }, 'Could not render spreadsheet: ' + escapeHtml(err.message)));
    }
  }

  // ---------- docx view (SuperDoc, editable) ----------
  // SuperDoc's bundle is ~5.5 MB, so it loads lazily the first time a .docx is
  // opened. It's a self-contained IIFE exposing window.SuperDoc.{SuperDoc,...};
  // it imports AND exports .docx fully client-side (ProseMirror + JSZip, no
  // server). We mount it in 'editing' mode with its toolbar, fetch the file as
  // a File object for import, and on save call sd.export({exportType:['docx']})
  // to get a docx Blob that we POST through the same binary save path as #24.
  // Round-trip scope (#27): SuperDoc is OOXML-native, so paragraphs, runs,
  // styles, tables, images, headers/footers, lists, tracked changes and
  // comments survive the round-trip far better than an html bridge would;
  // truly exotic constructs may still normalize. docx diffs as a binary blob.
  let _superdocLoad = null;   // promise: superdoc.min.js + css
  let _activeSuperdoc = null; // SuperDoc instance
  let _docxDoc = null;        // doc currently mounted
  let _docxDirty = false;     // edited since load/save?
  let _docxReady = false;     // editor finished loading (ignore load-time updates)
  let _docxSaveFn = null;     // bound save handler for ⌘S

  function loadSuperdocAssets() {
    if (_superdocLoad) return _superdocLoad;
    const base = '/app/vendor/superdoc/';
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = base + 'superdoc-style.css';
    document.head.appendChild(link);
    _superdocLoad = loadScriptOnce(base + 'superdoc.min.js');
    return _superdocLoad;
  }

  function disposeSuperdoc() {
    _docxDoc = null;
    _docxDirty = false;
    _docxReady = false;
    _docxSaveFn = null;
    if (state.editorBar && state.editorBar.kind === 'docx') clearEditorBar();
    if (!_activeSuperdoc) return;
    try { _activeSuperdoc.destroy(); } catch {}
    _activeSuperdoc = null;
  }

  function isDocxDirty() { return !!(_activeSuperdoc && _docxDirty); }

  async function renderDocx(doc, viewer, bust) {
    const wrap = el('div', { class: 'docx-frame-wrap' });
    const note = 'Editable Word document — saves back as DOCX. Text, styles, tables, images and headers/footers are preserved; exotic constructs may normalize.';
    // View controls surfaced from SuperDoc's API (#41): a read/edit mode
    // toggle (setDocumentMode) and a rulers toggle (toggleRuler). Pagination
    // (page view) and rulers are enabled in the constructor below. These now
    // live in the top toolbar's editor cluster alongside Save.
    const modeBtn = el('button', { class: 'editor-act', title: 'Toggle read-only / editing mode' }, 'Editing');
    const rulerBtn = el('button', { class: 'editor-act', title: 'Show/hide rulers' }, 'Rulers');
    const status = el('span', { class: 'editor-status' });
    const saveBtn = el('button', { class: 'editor-act primary', disabled: 'true' }, 'Save  ⌘S');
    const toolbar = el('div', { class: 'docx-toolbar', id: 'docx-toolbar' });
    const host = el('div', { class: 'docx-host', id: 'docx-host' });
    wrap.appendChild(toolbar);
    wrap.appendChild(host);
    viewer.appendChild(wrap);
    setEditorBar({ kind: 'docx', note, statusEl: status, controls: [modeBtn, rulerBtn], actions: [saveBtn] });

    const markDirty = () => {
      if (!_docxReady || _docxDirty) return;
      _docxDirty = true;
      saveBtn.disabled = false;
      status.textContent = '● Unsaved changes';
      status.className = 'editor-status dirty';
    };

    const doSave = async () => {
      if (!_activeSuperdoc || !_docxDirty) return;
      status.textContent = 'Saving…';
      status.className = 'editor-status';
      saveBtn.disabled = true;
      try {
        // Native client-side docx export → a single Blob (triggerDownload off
        // so we get the bytes rather than a browser download).
        const blob = await _activeSuperdoc.export({ exportType: ['docx'], triggerDownload: false });
        const resp = await fetch('/api/save?path=' + encodeURIComponent(doc.path), {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: blob,
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        _docxDirty = false;
        status.textContent = 'Saved ✓';
        status.className = 'editor-status ok';
        noteSavedDoc(doc, data);
        setTimeout(() => { if (status.textContent === 'Saved ✓') status.textContent = ''; }, 1500);
      } catch (err) {
        status.textContent = 'Error: ' + err.message;
        status.className = 'editor-status error';
        saveBtn.disabled = false;
      }
    };
    saveBtn.addEventListener('click', doSave);

    try {
      await loadSuperdocAssets();
      // The vendored IIFE exposes the SuperDoc class directly as
      // window.SuperDoc, with the other named exports (DOCX, Editor, …) hung
      // off it as properties.
      const SD = window.SuperDoc;
      if (typeof SD !== 'function') throw new Error('SuperDoc failed to load');
      const fileUrl = '/file?path=' + encodeURIComponent(doc.path) + (bust ? '&' + bust : '');
      const r = await fetch(fileUrl, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = await r.arrayBuffer();
      const file = new File([buf], doc.name, { type: SD.DOCX || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });

      const sd = new SD({
        selector: host,
        toolbar: '#docx-toolbar',
        documentMode: 'editing',
        // Paginated page view + rulers, matching Word/Google-Docs defaults.
        // The page itself is centered in .docx-host via CSS (#41).
        pagination: true,
        rulers: true,
        documents: [{ id: 'doc-' + doc.path, type: 'docx', data: file }],
        onReady: () => {
          _docxSaveFn = doSave;
          // Arm the dirty-gate on the first real user interaction. SuperDoc
          // emits load-time editor-update events while the document hydrates,
          // some on a later macrotask than a setTimeout(0) tick, which would
          // flip a pristine doc dirty (#40, same race as the sheet viewer).
          // A pointer/keyboard interaction in the editor body or toolbar is an
          // unambiguous signal that later updates are genuine edits.
          const armReady = () => { _docxReady = true; };
          host.addEventListener('pointerdown', armReady, { once: true });
          host.addEventListener('keydown', armReady, { capture: true, once: true });
          toolbar.addEventListener('pointerdown', armReady, { once: true });
        },
      });
      _activeSuperdoc = sd;
      _docxDoc = doc;
      sd.on('editor-update', markDirty);

      // Wire the surfaced view controls. setDocumentMode / toggleRuler are the
      // SuperDoc instance methods confirmed present in the vendored bundle.
      let docxMode = 'editing';
      modeBtn.addEventListener('click', () => {
        docxMode = docxMode === 'editing' ? 'viewing' : 'editing';
        try { sd.setDocumentMode(docxMode); } catch {}
        modeBtn.textContent = docxMode === 'editing' ? 'Editing' : 'Viewing';
        modeBtn.classList.toggle('active', docxMode === 'viewing');
      });
      let rulersOn = true;
      rulerBtn.classList.add('active');
      rulerBtn.addEventListener('click', () => {
        try { sd.toggleRuler(); } catch {}
        rulersOn = !rulersOn;
        rulerBtn.classList.toggle('active', rulersOn);
      });
    } catch (err) {
      host.innerHTML = '';
      wrap.appendChild(el('div', { class: 'empty' }, 'Could not render document: ' + escapeHtml(err.message)));
    }
  }

  // ---------- document view ----------
  // Shared title + metadata header used by every viewer kind.
  function docHead(doc) {
    const head = el('div', { class: 'doc-head' });
    head.appendChild(el('h1', { class: 'doc-title' }, doc.title || doc.name));
    const bits = [];
    if (doc.date) bits.push(doc.date);
    if (doc.project) bits.push(doc.project);
    if (doc.docType) bits.push(doc.docType);
    bits.push(formatSize(doc.size));
    bits.push(doc.path);
    head.appendChild(el('div', { class: 'doc-meta' }, bits.join('  ·  ')));
    return head;
  }

  // Graceful card for files ClawDoc can't render inline: name/meta plus
  // download and open-externally actions. No hex view by design.
  function renderNoPreview(doc) {
    const view = el('div', { class: 'doc-view' });
    view.appendChild(docHead(doc));
    const card = el('div', { class: 'nopreview' });
    card.appendChild(el('div', { class: 'nopreview-icon', html: ICON_FILE }));
    card.appendChild(el('div', { class: 'nopreview-title' }, 'No preview available'));
    const ext = doc.ext ? '.' + doc.ext : 'this';
    card.appendChild(el('div', { class: 'nopreview-sub' },
      'ClawDoc can’t render ' + ext + ' files inline. You can open or download it instead.'));
    const actions = el('div', { class: 'nopreview-actions' });
    actions.appendChild(el('a', {
      class: 'nopreview-btn primary',
      href: '/file?path=' + encodeURIComponent(doc.path) + '&download=1',
      download: doc.name,
    }, 'Download'));
    const openBtn = el('button', { class: 'nopreview-btn' }, 'Open in default app');
    openBtn.addEventListener('click', () => {
      fetch('/api/open?path=' + encodeURIComponent(doc.path) + '&reveal=0').catch(() => {});
    });
    actions.appendChild(openBtn);
    const revealBtn = el('button', { class: 'nopreview-btn' }, 'Reveal in Finder');
    revealBtn.addEventListener('click', () => {
      fetch('/api/open?path=' + encodeURIComponent(doc.path)).catch(() => {});
    });
    actions.appendChild(revealBtn);
    card.appendChild(actions);
    view.appendChild(card);
    return view;
  }

  async function renderDoc(doc, anchor, opts) {
    renderBreadcrumb();
    const viewer = $('#viewer');
    // Tear down any live spreadsheet/docx editor before clearing the DOM —
    // Univer and SuperDoc keep internal services/listeners that emptying
    // #viewer alone won't release.
    disposeSpreadsheet();
    disposeSuperdoc();
    disposeCodeEditor();
    viewer.innerHTML = '';
    const kind = docKind(doc);
    const reload = !!(opts && opts.reload);
    // Cache-bust on explicit reload so iframes/<embed>/fetched content come
    // straight from disk rather than the browser's resource cache.
    const bust = reload ? ('_ts=' + Date.now()) : '';

    if (kind === 'html') {
      const wrap = el('div', { class: 'html-frame-wrap' });
      // Serve via /raw/<path> so the iframe's base URL matches the document's
      // folder — relative refs like `assets/foo.png` resolve correctly.
      const rawUrl = '/raw/' + doc.path.split('/').map(encodeURIComponent).join('/') + (bust ? '?' + bust : '');
      const iframe = el('iframe', {
        class: 'html-frame',
        src: rawUrl,
        // allow-popups-to-escape-sandbox: links opened in a new tab must not
        // inherit this sandbox, or sites like YouTube refuse to load
        // (ERR_BLOCKED_BY_RESPONSE).
        sandbox: 'allow-same-origin allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads',
      });
      iframe.addEventListener('load', () => hookIframeLinks(iframe, doc));
      wrap.appendChild(iframe);
      viewer.appendChild(wrap);
      // For HTML, render a tiny doc header pinned above? We keep it minimal — breadcrumb already shows title.
      return;
    }

    if (kind === 'pdf') {
      const wrap = el('div', { class: 'pdf-frame-wrap' });
      const src = '/file?path=' + encodeURIComponent(doc.path) + (bust ? '&' + bust : '') + (anchor ? '#' + anchor : '');
      // <embed> works better than <iframe> for PDFs on Safari/Chrome —
      // they hand it off to the native PDF plugin without sandbox restrictions.
      const embed = el('embed', {
        class: 'pdf-frame',
        type: 'application/pdf',
        src,
      });
      const fallback = el('div', { class: 'pdf-fallback' });
      fallback.appendChild(el('span', null, 'If the PDF does not load inline, '));
      const dl = el('a', { href: '/file?path=' + encodeURIComponent(doc.path), target: '_blank', rel: 'noopener' }, 'open it in a new tab');
      fallback.appendChild(dl);
      fallback.appendChild(el('span', null, '.'));
      wrap.appendChild(embed);
      wrap.appendChild(fallback);
      viewer.appendChild(wrap);
      return;
    }

    if (kind === 'sheet') {
      await renderSpreadsheet(doc, viewer, bust);
      return;
    }

    if (kind === 'docx') {
      await renderDocx(doc, viewer, bust);
      return;
    }

    if (kind === 'image') {
      const view = el('div', { class: 'doc-view' });
      view.appendChild(docHead(doc));
      const wrap = el('div', { class: 'image-view' });
      wrap.appendChild(el('img', {
        class: 'image-preview',
        src: '/file?path=' + encodeURIComponent(doc.path) + (bust ? '&' + bust : ''),
        alt: doc.name,
      }));
      view.appendChild(wrap);
      viewer.appendChild(view);
      viewer.scrollTop = 0;
      return;
    }

    if (kind === 'text') {
      let raw;
      try {
        const url = '/file?path=' + encodeURIComponent(doc.path) + (bust ? '&' + bust : '');
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        raw = await r.text();
      } catch (err) {
        renderEmpty('Failed to load: ' + escapeHtml(err.message));
        return;
      }
      const view = el('div', { class: 'doc-view' });
      view.appendChild(docHead(doc));
      const pre = el('pre', { class: 'text-view' });
      pre.textContent = raw;
      view.appendChild(pre);
      viewer.appendChild(view);
      viewer.scrollTop = 0;
      return;
    }

    if (kind === 'binary') {
      viewer.appendChild(renderNoPreview(doc));
      viewer.scrollTop = 0;
      return;
    }

    // Markdown
    let text;
    try {
      const mdUrl = '/file?path=' + encodeURIComponent(doc.path) + (bust ? '&' + bust : '');
      const r = await fetch(mdUrl, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      text = await r.text();
    } catch (err) {
      renderEmpty('Failed to load: ' + escapeHtml(err.message));
      return;
    }
    const view = el('div', { class: 'doc-view' });
    view.appendChild(docHead(doc));

    const md = el('div', { class: 'markdown' });
    // Strip front-matter for display
    const body = stripFrontMatter(text);
    const html = window.marked
      ? window.marked.parse(body, { gfm: true, breaks: false, headerIds: true, mangle: false })
      : '<pre>' + escapeHtml(body) + '</pre>';
    md.innerHTML = html;
    rewriteMarkdownLinksAndImages(md, doc);
    view.appendChild(md);

    // Backlinks
    if (doc.backlinks && doc.backlinks.length) {
      const bl = el('div', { class: 'backlinks' });
      bl.appendChild(el('div', { class: 'backlinks-title' }, `${doc.backlinks.length} backlink${doc.backlinks.length===1?'':'s'}`));
      const list = el('div', { class: 'backlinks-list' });
      for (const p of doc.backlinks) {
        const link = el('a', { href: '#doc=' + encodeURIComponent(p) }, p);
        link.addEventListener('click', (ev) => { ev.preventDefault(); selectDoc(p); });
        list.appendChild(link);
      }
      bl.appendChild(list);
      view.appendChild(bl);
    }

    viewer.appendChild(view);

    // Scroll to top, then to anchor if any
    viewer.scrollTop = 0;
    if (anchor) {
      const tgt = md.querySelector('#' + CSS.escape(anchor));
      if (tgt) tgt.scrollIntoView({ block: 'start' });
    }
  }

  function stripFrontMatter(text) {
    if (!text.startsWith('---')) return text;
    const m = text.match(/^---\n([\s\S]*?)\n---\s*\n?/);
    return m ? text.slice(m[0].length) : text;
  }

  function rewriteMarkdownLinksAndImages(root, doc) {
    const fromDir = doc.folder === '.' ? '' : doc.folder;
    // Images
    root.querySelectorAll('img[src]').forEach(img => {
      const src = img.getAttribute('src');
      if (/^([a-z][a-z0-9+.-]*:|\/\/|data:)/i.test(src)) return;
      const resolved = resolveRelative(fromDir, src);
      if (resolved) img.src = '/asset?path=' + encodeURIComponent(resolved);
    });
    // Links
    root.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href');
      if (!href) return;
      if (/^([a-z][a-z0-9+.-]*:|\/\/|mailto:)/i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        return;
      }
      if (href.startsWith('#')) return; // in-page anchor
      const [pathPart, anchorPart] = href.split('#');
      const resolved = resolveRelative(fromDir, pathPart);
      if (resolved && state.docsByPath.has(resolved)) {
        a.setAttribute('href', '#doc=' + encodeURIComponent(resolved) + (anchorPart ? '&a=' + encodeURIComponent(anchorPart) : ''));
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          selectDoc(resolved, true, anchorPart || '');
        });
      } else {
        a.classList.add('broken');
        a.title = 'Broken link → ' + (resolved || pathPart);
        a.addEventListener('click', (ev) => ev.preventDefault());
      }
    });
  }

  function hookIframeLinks(iframe, doc) {
    let idoc;
    try { idoc = iframe.contentDocument; } catch { return; }
    if (!idoc) return;
    const fromDir = doc.folder === '.' ? '' : doc.folder;
    idoc.addEventListener('click', (ev) => {
      let a = ev.target;
      while (a && a !== idoc && a.tagName !== 'A') a = a.parentNode;
      if (!a || a.tagName !== 'A') return;
      const href = a.getAttribute('href');
      if (!href) return;
      if (/^([a-z][a-z0-9+.-]*:|\/\/|mailto:)/i.test(href)) {
        // External — let it open in new tab
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        return;
      }
      if (href.startsWith('#')) return; // in-page anchor inside iframe
      const [pathPart, anchorPart] = href.split('#');
      const resolved = resolveRelative(fromDir, pathPart);
      if (resolved && state.docsByPath.has(resolved)) {
        ev.preventDefault();
        selectDoc(resolved, true, anchorPart || '');
      }
    }, true);
  }

  function renderEmpty(htmlMsg) {
    $('#viewer').innerHTML = '<div class="empty"><div class="empty-sub">' + htmlMsg + '</div></div>';
    renderBreadcrumb();
  }

  // ---------- search ----------
  // Field weighting intent: title > filename > path > body (#29). Shared by the
  // MiniSearch index (field config) and search-time boosts.
  const SEARCH_FIELDS = ['title', 'name', 'path', 'body'];
  const SEARCH_BOOST = { title: 10, name: 8, path: 4, body: 2 };

  // Light stemmer so "invoicing" and "invoice" share a stem. Applied identically
  // at index and query time (this is the single source of truth — the index is
  // built in-browser, so there's no Node-side copy to keep in sync). Prefix +
  // fuzzy matching at query time covers the cases the stemmer misses.
  function searchStem(term) {
    const t = term.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (!t) return null;
    if (t.length <= 4) return t;
    return t.replace(/(izations|ization|ations|ation|ings|ing|edly|ed|ies|ied|ly|es|s)$/, '');
  }
  const SEARCH_CONFIG = {
    fields: SEARCH_FIELDS,
    idField: 'path',
    processTerm: searchStem,
  };

  // Drop the current full-text index and cancel any build still running. The
  // generation counter is how cancellation works: a build only installs its
  // result if the counter still matches the value it started with.
  function invalidateSearchIndex() {
    state.search = null;
    state.searchTexts = null;
    state.searchLoading = null;
    state.searchGen++;
    if (state.searchTimer) { clearTimeout(state.searchTimer); state.searchTimer = null; }
  }

  // A single Claude turn can touch a dozen files, each one its own reindex.
  // Waiting for the writes to settle collapses that burst into one build.
  const SEARCH_BUILD_DELAY_MS = 1500;
  function scheduleSearchIndexBuild() {
    if (state.searchTimer) clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      state.searchTimer = null;
      ensureSearchIndex().catch(() => {});
    }, SEARCH_BUILD_DELAY_MS);
  }

  // Hand the event loop a turn. A macrotask, not a microtask — only a real
  // task boundary lets the renderer deliver queued keystrokes and paint.
  const yieldToUi = () => new Promise((r) => setTimeout(r, 0));
  // Chunks are sized by body *bytes*, not doc count: body sizes here span
  // zero to ~1.5MB, so a fixed doc count made some chunks 20x longer than
  // others (one 20-doc chunk measured 570ms). The doc cap keeps chunks small
  // for the many empty-body docs; the byte budget keeps them short for the
  // few huge ones.
  const SEARCH_CHUNK_BYTES = 65536;
  const SEARCH_CHUNK_DOCS = 50;

  // Build (once) the in-browser full-text index. Pulls full bodies from
  // /api/search and joins them onto the doc records already in memory. The
  // addAll pass is chunked across tasks so indexing a few thousand docs never
  // holds the main thread; it bails out if a reindex invalidates it midway.
  function ensureSearchIndex() {
    if (state.search) return Promise.resolve(state.search);
    if (state.searchLoading) return state.searchLoading;
    if (state.searchTimer) { clearTimeout(state.searchTimer); state.searchTimer = null; }
    const gen = state.searchGen;
    const build = (async () => {
      const texts = new Map();
      try {
        const r = await fetch('/api/search', { cache: 'no-store' });
        if (r.ok) {
          const data = await r.json();
          for (const [p, b] of Object.entries(data.texts || {})) texts.set(p, b);
        }
      } catch { /* fall back to preview bodies below */ }
      if (gen !== state.searchGen) return null;   // superseded during the fetch
      const docs = state.docs;
      const ms = new MiniSearch(SEARCH_CONFIG);
      let i = 0;
      while (i < docs.length) {
        const batch = [];
        let bytes = 0;
        while (i < docs.length && batch.length < SEARCH_CHUNK_DOCS) {
          const d = docs[i++];
          const body = texts.get(d.path) || d.body || '';
          batch.push({ path: d.path, title: d.title || '', name: d.name || '', body });
          bytes += body.length;
          if (bytes >= SEARCH_CHUNK_BYTES) break;
        }
        ms.addAll(batch);
        await yieldToUi();
        if (gen !== state.searchGen) return null; // a reindex landed; throw it away
      }
      state.searchTexts = texts;
      state.search = ms;
      return ms;
    })();
    state.searchLoading = build;
    // A failed build must not be cached, or every later call replays the
    // rejection and search stays stuck on preview bodies forever.
    build.catch(() => { if (state.searchLoading === build) state.searchLoading = null; });
    return build;
  }

  const runSearch = debounce((q) => {
    const results = $('#search-results');
    q = q.trim();
    if (!q) { results.classList.add('hidden'); results.innerHTML = ''; return; }
    // Kick off the full-text build; re-run this query once it's ready so the
    // first keystrokes use the preview-body fallback and then upgrade silently.
    if (!state.search) {
      ensureSearchIndex().then(() => {
        if ($('#search').value.trim() === q) runSearch($('#search').value);
      }).catch(() => {});
    }
    const hits = searchDocs(q, 30);
    results.innerHTML = '';
    if (!hits.length) {
      results.appendChild(el('div', { class: 'search-empty' }, 'No matches'));
    } else {
      hits.forEach((h, i) => {
        const a = el('a', { class: 'search-result' + (i === 0 ? ' focus' : ''), href: '#doc=' + encodeURIComponent(h.doc.path) });
        a.appendChild(el('div', { class: 'sr-title', html: highlightTerms(h.doc.title || h.doc.name, h.terms) }));
        a.appendChild(el('div', { class: 'sr-path' }, h.doc.path));
        if (h.snippet) a.appendChild(el('div', { class: 'sr-snippet', html: h.snippet }));
        a.addEventListener('click', (ev) => { ev.preventDefault(); selectDoc(h.doc.path); closeSearch(); });
        results.appendChild(a);
      });
    }
    results.classList.remove('hidden');
  }, 80);

  function searchDocs(query, limit) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    // Full-text path: MiniSearch gives stemming, fuzzy/typo tolerance, prefix
    // and BM25 ranking with our field weights. Results carry only the id (path)
    // and score, so resolve the full doc record back via docsByPath.
    if (state.search) {
      const raw = state.search.search(query, {
        boost: SEARCH_BOOST,
        prefix: true,
        fuzzy: 0.2,
        combineWith: 'AND',
      });
      const hits = [];
      for (const r of raw) {
        const doc = state.docsByPath.get(r.id);
        if (!doc) continue;
        const full = (state.searchTexts && state.searchTexts.get(doc.path)) || doc.body || '';
        hits.push({ doc, score: r.score, terms, snippet: makeSnippet(full, terms) });
        if (hits.length >= limit) break;
      }
      return hits;
    }
    // Fallback (index still building): the original substring scan over preview
    // bodies, so search is responsive on the first keystrokes.
    const hits = [];
    for (const d of state.docs) {
      const title = (d.title || '').toLowerCase();
      const name = d.name.toLowerCase();
      const pathStr = d.path.toLowerCase();
      const body = (d.body || '').toLowerCase();
      let score = 0;
      let allFound = true;
      for (const t of terms) {
        let s = 0;
        if (title.includes(t)) s += 10;
        if (name.includes(t)) s += 8;
        if (pathStr.includes(t)) s += 4;
        if (body.includes(t)) s += 2;
        if (s === 0) { allFound = false; break; }
        score += s;
      }
      if (!allFound) continue;
      // Bonus for exact-phrase match in title or body
      if (terms.length > 1) {
        const phrase = terms.join(' ');
        if (title.includes(phrase)) score += 5;
        if (body.includes(phrase)) score += 3;
      }
      hits.push({ doc: d, score, terms, snippet: makeSnippet(d.body || '', terms) });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  function makeSnippet(body, terms) {
    if (!body) return '';
    const lower = body.toLowerCase();
    let idx = -1;
    for (const t of terms) {
      const i = lower.indexOf(t);
      if (i >= 0 && (idx < 0 || i < idx)) idx = i;
    }
    if (idx < 0) return '';
    const start = Math.max(0, idx - 40);
    const end = Math.min(body.length, idx + 120);
    let snip = (start > 0 ? '…' : '') + body.slice(start, end) + (end < body.length ? '…' : '');
    return highlightTerms(snip, terms);
  }

  function highlightTerms(s, terms) {
    let out = escapeHtml(s);
    for (const t of terms) {
      const re = new RegExp('(' + escapeRegex(t) + ')', 'ig');
      out = out.replace(re, '<mark class="hl">$1</mark>');
    }
    return out;
  }

  function closeSearch() {
    $('#search-results').classList.add('hidden');
    $('#search').value = '';
  }

  // ---------- quick open ----------
  function openQuickOpen() {
    const qo = $('#quick-open');
    qo.classList.remove('hidden');
    const input = $('#quick-open-input');
    input.value = '';
    renderQuickOpenResults('');
    setTimeout(() => input.focus(), 0);
  }
  function closeQuickOpen() {
    $('#quick-open').classList.add('hidden');
  }
  function renderQuickOpenResults(q) {
    const list = $('#quick-open-results');
    list.innerHTML = '';
    q = q.trim().toLowerCase();
    let docs;
    if (!q) {
      docs = state.docs.slice().sort((a, b) => b.mtime - a.mtime).slice(0, 40);
    } else {
      const hits = [];
      for (const d of state.docs) {
        const score = fuzzyScore(d, q);
        if (score > 0) hits.push({ d, score });
      }
      hits.sort((a, b) => b.score - a.score);
      docs = hits.slice(0, 40).map(h => h.d);
    }
    docs.forEach((d, i) => {
      const item = el('div', { class: 'qo-item' + (i === 0 ? ' focus' : '') });
      item.appendChild(el('div', { class: 'qo-title' }, d.title || d.name));
      item.appendChild(el('div', { class: 'qo-path' }, d.path));
      item.addEventListener('click', () => { selectDoc(d.path); closeQuickOpen(); });
      list.appendChild(item);
    });
    if (!docs.length) list.appendChild(el('div', { class: 'search-empty' }, 'No matches'));
  }
  function fuzzyScore(d, q) {
    const t = (d.title || '').toLowerCase();
    const n = d.name.toLowerCase();
    const p = d.path.toLowerCase();
    let score = 0;
    if (n.includes(q)) score += 20;
    if (t.includes(q)) score += 15;
    if (p.includes(q)) score += 5;
    // Substring of consecutive chars
    if (score === 0) {
      // Subsequence match
      let i = 0;
      for (const c of n) { if (c === q[i]) i++; if (i === q.length) break; }
      if (i === q.length) score = 3;
    }
    return score;
  }

  // ---------- keyboard ----------
  document.addEventListener('keydown', (ev) => {
    if (state.isEmbed) return;
    const inField = ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName) || document.activeElement.isContentEditable;
    const meta = ev.metaKey || ev.ctrlKey;
    // #38 — file-listing keyboard (arrows/shift/Cmd+A/Esc/Enter). Only when the
    // listing is the active surface and no overlay/input has focus, so it never
    // shadows the search / quick-open arrow handling below.
    if (!inField
        && $('#search-results').classList.contains('hidden')
        && $('#quick-open').classList.contains('hidden')
        && document.querySelector('.folder-view')
        && state.selection.order.length
        && handleListKeydown(ev)) {
      return;
    }
    if (meta && ev.key === 's' && (state.editor || state.codeEditor)) {
      ev.preventDefault();
      if (state.editorSaveFn) state.editorSaveFn();
      return;
    }
    if (meta && ev.key === 's' && _sheetSaveFn) {
      ev.preventDefault();
      _sheetSaveFn();
      return;
    }
    if (meta && ev.key === 's' && _docxSaveFn) {
      ev.preventDefault();
      _docxSaveFn();
      return;
    }
    // Cmd/Ctrl + +, -, 0 — zoom controls
    if (meta && (ev.key === '=' || ev.key === '+')) { ev.preventDefault(); zoomIn(); return; }
    if (meta && ev.key === '-') { ev.preventDefault(); zoomOut(); return; }
    if (meta && ev.key === '0') { ev.preventDefault(); zoomReset(); return; }
    if (meta && ev.key === 't') {
      ev.preventDefault();
      newTab();
      return;
    }
    // #26 — Cmd/Ctrl+Shift+N opens the current doc in a new window.
    if (meta && ev.shiftKey && (ev.key === 'n' || ev.key === 'N')) {
      ev.preventDefault();
      openInNewWindow(state.currentDoc ? state.currentDoc.path : null);
      return;
    }
    if (meta && ev.key === 'w') {
      ev.preventDefault();
      if (state.activeTabId) closeTab(state.activeTabId);
      return;
    }
    if (meta && /^[1-9]$/.test(ev.key)) {
      const idx = parseInt(ev.key, 10) - 1;
      if (state.tabs[idx]) { ev.preventDefault(); switchTab(state.tabs[idx].id); }
      return;
    }
    if (meta && ev.key === 'p') {
      ev.preventDefault();
      openQuickOpen();
      return;
    }
    if (meta && ev.key === 'k') {
      ev.preventDefault();
      $('#tree-filter').focus();
      $('#tree-filter').select();
      return;
    }
    if (!inField && ev.key === '/') {
      ev.preventDefault();
      $('#search').focus();
      $('#search').select();
      return;
    }
    if (ev.key === 'Escape') {
      if (previewIsOpen()) { closePreview(); return; }
      if (!$('#settings-modal').classList.contains('hidden')) { closeSettings(); return; }
      if (!$('#ctx-menu').classList.contains('hidden')) { hideCtxMenu(); return; }
      if (!$('#quick-open').classList.contains('hidden')) { closeQuickOpen(); return; }
      if (!$('#search-results').classList.contains('hidden')) { closeSearch(); return; }
      // When the terminal has focus, Esc belongs to Claude (interrupt) — don't
      // hijack it to close the panel.
      if (chat.open && !inField && !isTerminalFocused()) { closeChat(); return; }
      // Esc while the composer is focused interrupts the turn; otherwise closes.
      if (agent.open && isAgentFocused()) { if (agent.running) { agStop(); return; } }
      if (agent.open && !inField && !isAgentFocused()) { closeAgent(); return; }
      if (state.mcMode && !inField) { exitMcMode(); return; }
      if ($('#tree-filter').value) { $('#tree-filter').value = ''; state.treeFilter = ''; renderTree(); return; }
    }
    // Quick Look-style preview: spacebar toggles preview for the focused MC
    // file. Only fires in MC mode and only when no input has focus so it
    // doesn't fight with spacebar in the pane filter / global search.
    if (ev.key === ' ' && state.mcMode && !inField && !meta && !ev.shiftKey && !ev.altKey) {
      ev.preventDefault();
      toggleMcPreview();
      return;
    }
    // Cmd+C / Cmd+V in MC mode only — outside MC the tabbed view has text
    // selection in the markdown viewer, and we don't want to hijack that.
    if (state.mcMode && !inField && meta && !ev.shiftKey && !ev.altKey) {
      if (ev.key === 'c' || ev.key === 'C') {
        if (mcCopyFocused()) ev.preventDefault();
        return;
      }
      if (ev.key === 'v' || ev.key === 'V') {
        if (mcPasteIntoFocused()) ev.preventDefault();
        return;
      }
    }
    if (ev.key === 'Enter') {
      if (document.activeElement === $('#search')) {
        const first = $('#search-results .search-result.focus') || $('#search-results .search-result');
        if (first) first.click();
        return;
      }
      if (document.activeElement === $('#quick-open-input')) {
        const first = $('#quick-open-results .qo-item.focus') || $('#quick-open-results .qo-item');
        if (first) first.click();
        return;
      }
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      const container =
        (document.activeElement === $('#search')) ? $('#search-results') :
        (document.activeElement === $('#quick-open-input')) ? $('#quick-open-results') : null;
      if (!container) return;
      ev.preventDefault();
      const items = container.querySelectorAll('.search-result, .qo-item');
      if (!items.length) return;
      let idx = -1;
      items.forEach((it, i) => { if (it.classList.contains('focus')) idx = i; });
      if (idx < 0) idx = 0;
      else idx = ev.key === 'ArrowDown' ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
      items.forEach(it => it.classList.remove('focus'));
      items[idx].classList.add('focus');
      items[idx].scrollIntoView({ block: 'nearest' });
    }
  });

  // ---------- reindex ----------
  // `btn` is optional — the Reindex control now lives in the Settings dialog,
  // so callers pass their own button to disable while the rescan runs.
  async function doReindex(btn) {
    if (btn) btn.disabled = true;
    setStatus('reindexing…');
    try {
      const r = await fetch('/api/reindex', { method: 'POST' });
      const data = await r.json();
      if (data.code === 0) {
        await loadIndex();
        setStatus('reindexed', 'ok');
        return true;
      } else {
        console.error(data);
        setStatus('reindex failed', 'error');
        return false;
      }
    } catch (err) {
      console.error(err);
      setStatus('reindex error', 'error');
      return false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // Reindex control rendered inside the Settings → Index section. Reindexing
  // refreshes the stats, so on success we re-render the settings body.
  function buildReindexRow() {
    const row = el('div', { class: 'settings-row' });
    row.appendChild(el('span', { class: 'sr-key' }, 'Reindex'));
    row.appendChild(el('span', { class: 'sr-val' }, 'Rescan the filesystem and rebuild the index'));
    const btn = el('button', { title: 'Regenerate index (rescans the filesystem)' }, 'Reindex');
    btn.addEventListener('click', async () => {
      const orig = btn.textContent;
      btn.textContent = 'Reindexing…';
      const ok = await doReindex(btn);
      btn.textContent = orig;
      if (ok && !$('#settings-modal').classList.contains('hidden')) renderSettings();
    });
    row.appendChild(btn);
    return row;
  }

  // ---------- settings modal ----------
  // Model-provider presets (#43). baseUrl is a best-effort hint the user can
  // edit; compatibility varies and some providers need an Anthropic-compatible
  // proxy in front. Empty baseUrl on 'anthropic' = use the built-in default.
  const PROVIDER_PRESETS = {
    anthropic: { label: 'Anthropic (default)', baseUrl: '', model: '' },
    google:    { label: 'Google AI Studio', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: '' },
    ollama:    { label: 'Ollama (local)', baseUrl: 'http://localhost:11434', model: '' },
    openrouter:{ label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '' },
    custom:    { label: 'Custom', baseUrl: '', model: '' },
  };

  async function loadProviderSettings() {
    try {
      const r = await fetch('/api/provider');
      if (r.ok) state.providerSettings = await r.json();
    } catch {}
  }

  async function loadCrmSettings() {
    try {
      const r = await fetch('/api/crm/settings');
      if (r.ok) state.crmSettings = await r.json();
    } catch {}
  }

  async function loadGeminiSettings() {
    try {
      const r = await fetch('/api/gemini');
      if (r.ok) state.geminiSettings = await r.json();
    } catch {}
  }

  // CRM settings panel: enable toggle + editable DB path. On save the server
  // auto-creates the sqlite file + schema if it doesn't exist yet, so users
  // only have to flip one switch to get a working CRM.
  function renderCrmSection() {
    const section = el('div', { class: 'settings-section' });
    section.appendChild(el('h3', null, 'CRM'));
    const cur = state.crmSettings;
    if (!cur) {
      section.appendChild(el('div', { class: 'settings-help' }, 'Loading…'));
      return section;
    }

    section.appendChild(el('div', { class: 'settings-help' },
      'When enabled, a "CRM" folder appears above your workspaces in the ' +
      'sidebar with Dashboard, Report, Todo, and Activity views backed by ' +
      'a local SQLite database. Deal data never leaves your machine.'));

    const list = el('div', { class: 'settings-list' });
    const mkRow = (label, control) => {
      const row = el('div', { class: 'settings-row' });
      row.appendChild(el('span', { class: 'sr-key' }, label));
      row.appendChild(control);
      return row;
    };

    // Enable toggle
    const enableWrap = el('label', { class: 'settings-toggle' });
    const enableInput = el('input', { type: 'checkbox' });
    if (cur.enabled) enableInput.checked = true;
    enableWrap.appendChild(enableInput);
    enableWrap.appendChild(el('span', null, cur.enabled ? 'Enabled' : 'Disabled'));
    enableInput.addEventListener('change', () => {
      enableWrap.querySelector('span').textContent = enableInput.checked ? 'Enabled' : 'Disabled';
    });
    list.appendChild(mkRow('CRM sidebar', enableWrap));

    // DB path
    const pathInput = el('input', {
      type: 'text', class: 'settings-input',
      placeholder: cur.defaultDbPath,
      spellcheck: 'false', autocomplete: 'off',
      value: cur.dbPath || '',
    });
    list.appendChild(mkRow('Database path', pathInput));

    const pickRow = el('div', { class: 'settings-row' });
    pickRow.appendChild(el('span', { class: 'sr-key' }, ''));
    const browseWrap = el('div', { class: 'settings-inline-actions' });
    const browseBtn = el('button', { title: 'Pick a folder for the sqlite file' }, 'Browse folder…');
    browseBtn.addEventListener('click', async () => {
      browseBtn.textContent = '…';
      const p = await pickFolder();
      browseBtn.textContent = 'Browse folder…';
      if (p) pathInput.value = p.replace(/\/$/, '') + '/crm.sqlite';
    });
    browseWrap.appendChild(browseBtn);
    const defaultBtn = el('button', { title: 'Use ' + cur.defaultDbPath }, 'Use default');
    defaultBtn.addEventListener('click', () => { pathInput.value = ''; });
    browseWrap.appendChild(defaultBtn);
    pickRow.appendChild(browseWrap);
    list.appendChild(pickRow);

    // Status: does the file exist?
    const statusText = cur.exists
      ? 'Database found: ' + cur.resolvedDbPath
      : 'Database will be created at: ' + cur.resolvedDbPath;
    list.appendChild(mkRow('Status', el('span', { class: 'sr-val' }, statusText)));

    section.appendChild(list);

    // Save + status
    const saveRow = el('div', { class: 'settings-row settings-save-row' });
    const status = el('span', { class: 'settings-status' });
    saveRow.appendChild(el('span', { class: 'sr-val' },
      cur.enabled ? 'CRM active.' : 'CRM disabled — sidebar folder hidden.'));
    saveRow.appendChild(status);
    const saveBtn = el('button', { class: 'btn-primary' }, 'Save CRM settings');
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      status.textContent = enableInput.checked ? 'Saving…' : 'Saving…';
      status.className = 'settings-status';
      try {
        const r = await fetch('/api/crm/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: !!enableInput.checked,
            dbPath: pathInput.value,
          }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        state.crmSettings = {
          enabled: data.enabled, dbPath: data.dbPath,
          resolvedDbPath: data.resolvedDbPath, exists: data.exists,
          defaultDbPath: cur.defaultDbPath,
        };
        status.textContent = 'Saved ✓';
        status.className = 'settings-status ok';
        // Refresh the sidebar so the CRM root shows/hides immediately.
        try { renderTree(); } catch {}
        setTimeout(() => { if (!$('#settings-modal').classList.contains('hidden')) renderSettings(); }, 700);
      } catch (err) {
        status.textContent = 'Error: ' + err.message;
        status.className = 'settings-status error';
        saveBtn.disabled = false;
      }
    });
    saveRow.appendChild(saveBtn);
    section.appendChild(saveRow);
    return section;
  }

  function renderProviderSection() {
    const section = el('div', { class: 'settings-section' });
    section.appendChild(el('h3', null, 'Model provider'));
    const cur = state.providerSettings;
    if (!cur) {
      section.appendChild(el('div', { class: 'settings-help' }, 'Loading…'));
      return section;
    }

    section.appendChild(el('div', { class: 'settings-help' },
      'Point the embedded Claude Code at an alternative provider by overriding ' +
      'ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY. Applies to newly opened terminals ' +
      'and agent sessions. Leave on Anthropic to use your existing claude login. ' +
      'The API key is stored in settings.json (mode 0600).'));

    const list = el('div', { class: 'settings-list' });
    const mkRow = (label, control) => {
      const row = el('div', { class: 'settings-row' });
      row.appendChild(el('span', { class: 'sr-key' }, label));
      row.appendChild(control);
      return row;
    };

    // Provider preset
    const sel = el('select', { class: 'settings-input' });
    Object.keys(PROVIDER_PRESETS).forEach(key => {
      sel.appendChild(el('option', { value: key }, PROVIDER_PRESETS[key].label));
    });
    sel.value = PROVIDER_PRESETS[cur.preset] ? cur.preset : 'custom';

    const baseInput = el('input', {
      type: 'text', class: 'settings-input', placeholder: 'https://… (blank = Anthropic default)',
      spellcheck: 'false', autocomplete: 'off', value: cur.baseUrl || '',
    });
    const keyInput = el('input', {
      type: 'password', class: 'settings-input',
      placeholder: cur.hasKey ? '•••••••• (saved — leave blank to keep)' : 'API key',
      spellcheck: 'false', autocomplete: 'off',
    });
    const modelInput = el('input', {
      type: 'text', class: 'settings-input', placeholder: 'model name (optional)',
      spellcheck: 'false', autocomplete: 'off', value: cur.model || '',
    });

    sel.addEventListener('change', () => {
      const preset = PROVIDER_PRESETS[sel.value];
      if (preset) { baseInput.value = preset.baseUrl; modelInput.value = preset.model; }
    });

    list.appendChild(mkRow('Provider', sel));
    list.appendChild(mkRow('Base URL', baseInput));
    list.appendChild(mkRow('API key', keyInput));
    list.appendChild(mkRow('Model', modelInput));
    section.appendChild(list);

    const saveRow = el('div', { class: 'settings-row settings-save-row' });
    const status = el('span', { class: 'settings-status' });
    saveRow.appendChild(el('span', { class: 'sr-val' },
      cur.preset === 'anthropic' ? 'Using Anthropic (default).' : 'Active: ' + (PROVIDER_PRESETS[cur.preset] ? PROVIDER_PRESETS[cur.preset].label : cur.preset)));
    saveRow.appendChild(status);
    const saveBtn = el('button', { class: 'btn-primary' }, 'Save provider');
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      status.textContent = 'Saving…';
      status.className = 'settings-status';
      const keyVal = keyInput.value;
      try {
        const r = await fetch('/api/provider', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            preset: sel.value,
            baseUrl: baseInput.value,
            model: modelInput.value,
            apiKey: keyVal,
            apiKeyProvided: keyVal !== '',
          }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        state.providerSettings = data;
        status.textContent = 'Saved ✓ — opens in new terminals/agents';
        status.className = 'settings-status ok';
        setTimeout(() => { if (!$('#settings-modal').classList.contains('hidden')) renderSettings(); }, 900);
      } catch (err) {
        status.textContent = 'Error: ' + err.message;
        status.className = 'settings-status error';
        saveBtn.disabled = false;
      }
    });
    saveRow.appendChild(saveBtn);
    section.appendChild(saveRow);
    return section;
  }

  // Gemini config for on-demand image asset generation ("nano banana" /
  // gemini-image models). Separate from the "Model provider" section above,
  // which points the embedded Claude Code agent itself at an alternative
  // provider — this one is credentials for doc/asset-generation flows to
  // call the Gemini API directly when an image asset is needed.
  function renderGeminiSection() {
    const section = el('div', { class: 'settings-section' });
    section.appendChild(el('h3', null, 'Gemini (image assets)'));
    const cur = state.geminiSettings;
    if (!cur) {
      section.appendChild(el('div', { class: 'settings-help' }, 'Loading…'));
      return section;
    }

    section.appendChild(el('div', { class: 'settings-help' },
      'Credentials for generating image assets on demand (nano banana / ' +
      'Gemini image models) — used by doc-authoring flows, not the embedded ' +
      'Claude Code agent. The API key is stored in settings.json (mode 0600).'));

    const list = el('div', { class: 'settings-list' });
    const mkRow = (label, control) => {
      const row = el('div', { class: 'settings-row' });
      row.appendChild(el('span', { class: 'sr-key' }, label));
      row.appendChild(control);
      return row;
    };

    const baseInput = el('input', {
      type: 'text', class: 'settings-input',
      placeholder: 'https://generativelanguage.googleapis.com/v1beta',
      spellcheck: 'false', autocomplete: 'off', value: cur.baseUrl || '',
    });
    const keyInput = el('input', {
      type: 'password', class: 'settings-input',
      placeholder: cur.hasKey ? '•••••••• (saved — leave blank to keep)' : 'API key',
      spellcheck: 'false', autocomplete: 'off',
    });
    const modelInput = el('input', {
      type: 'text', class: 'settings-input', placeholder: 'gemini-2.5-flash',
      spellcheck: 'false', autocomplete: 'off', value: cur.defaultModel || '',
    });
    const imageModelInput = el('input', {
      type: 'text', class: 'settings-input', placeholder: 'gemini-3.1-flash-image-preview',
      spellcheck: 'false', autocomplete: 'off', value: cur.imageModel || '',
    });

    list.appendChild(mkRow('Base URL', baseInput));
    list.appendChild(mkRow('API key', keyInput));
    list.appendChild(mkRow('Default model', modelInput));
    list.appendChild(mkRow('Image model', imageModelInput));
    section.appendChild(list);

    const saveRow = el('div', { class: 'settings-row settings-save-row' });
    const status = el('span', { class: 'settings-status' });
    saveRow.appendChild(el('span', { class: 'sr-val' },
      cur.hasKey ? 'Key on file — image generation available.' : 'No key saved yet.'));
    saveRow.appendChild(status);
    const saveBtn = el('button', { class: 'btn-primary' }, 'Save Gemini settings');
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      status.textContent = 'Saving…';
      status.className = 'settings-status';
      const keyVal = keyInput.value;
      try {
        const r = await fetch('/api/gemini', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            baseUrl: baseInput.value,
            defaultModel: modelInput.value,
            imageModel: imageModelInput.value,
            apiKey: keyVal,
            apiKeyProvided: keyVal !== '',
          }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        state.geminiSettings = data;
        status.textContent = 'Saved ✓';
        status.className = 'settings-status ok';
        setTimeout(() => { if (!$('#settings-modal').classList.contains('hidden')) renderSettings(); }, 700);
      } catch (err) {
        status.textContent = 'Error: ' + err.message;
        status.className = 'settings-status error';
        saveBtn.disabled = false;
      }
    });
    saveRow.appendChild(saveBtn);
    section.appendChild(saveRow);
    return section;
  }

  // Which Claude client the single topbar "Claude" button opens. The rich
  // structured client is the default; the PTY terminal is opt-in. Stored in
  // localStorage (clawdoc.claudeClient) — see getClaudeClient/setClaudeClient.
  function renderClaudeClientSection() {
    const section = el('div', { class: 'settings-section' });
    section.appendChild(el('h3', null, 'Claude client'));
    section.appendChild(el('div', { class: 'settings-help' },
      'Pick what the “Claude” button opens. The rich client renders messages, ' +
      'tool calls and diffs in a structured panel. The terminal runs the full ' +
      'Claude Code TUI in a pseudo-terminal (slash commands, plan mode).'));
    const list = el('div', { class: 'settings-list' });
    const row = el('div', { class: 'settings-row' });
    row.appendChild(el('span', { class: 'sr-key' }, 'Client'));
    const sel = el('select', { class: 'settings-input' });
    sel.appendChild(el('option', { value: 'agent' }, 'Rich client (default)'));
    sel.appendChild(el('option', { value: 'pty' }, 'Terminal (PTY)'));
    sel.value = getClaudeClient();
    sel.addEventListener('change', () => setClaudeClient(sel.value));
    row.appendChild(sel);
    list.appendChild(row);
    section.appendChild(list);
    return section;
  }

  function openSettings() {
    // Snapshot the current workspace list into an editable working copy.
    const cur = (state.index && state.index.roots) || [];
    state.editingWorkspaces = cur.map(r => r.path);
    state.settingsBusy = false;
    renderSettings();
    $('#settings-modal').classList.remove('hidden');
    $('#settings-toggle').classList.add('active');
    // Provider config lives server-side; fetch then re-render so the section
    // populates without blocking the rest of the dialog.
    loadProviderSettings().then(() => {
      if (!$('#settings-modal').classList.contains('hidden')) renderSettings();
    });
    loadCrmSettings().then(() => {
      if (!$('#settings-modal').classList.contains('hidden')) renderSettings();
    });
    loadGeminiSettings().then(() => {
      if (!$('#settings-modal').classList.contains('hidden')) renderSettings();
    });
  }
  function closeSettings() {
    delete state.editingWorkspaces;
    state.settingsBusy = false;
    $('#settings-modal').classList.add('hidden');
    $('#settings-toggle').classList.remove('active');
  }
  function toggleSettings() {
    $('#settings-modal').classList.contains('hidden') ? openSettings() : closeSettings();
  }

  async function pickFolder() {
    try {
      const r = await fetch('/api/pick-folder');
      const data = await r.json();
      return data.path || '';
    } catch { return ''; }
  }

  async function saveWorkspacesAndReindex(statusEl) {
    if (state.settingsBusy) return;
    const list = state.editingWorkspaces || [];
    if (!list.length) { statusEl.textContent = 'Need at least one workspace.'; statusEl.className = 'settings-status error'; return; }
    const currentList = ((state.index && state.index.roots) || []).map(r => r.path);
    // Reorder-only: same set of paths, different order. Nothing on disk moved,
    // so skip the filesystem walk — just persist the new order and re-sort the
    // sidebar locally (workspaceOrderedChildren reads state.index.roots).
    const reorderOnly = list.length === currentList.length &&
      new Set(list).size === list.length &&
      list.every(p => currentList.includes(p)) &&
      list.join('\n') !== currentList.join('\n');
    state.settingsBusy = true;
    statusEl.textContent = 'Saving…';
    statusEl.className = 'settings-status';
    try {
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaces: list }),
      });
      const data = await r.json();
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      if (reorderOnly) {
        // Server returns the new ROOTS in order — patch state.index.roots so
        // the sidebar re-sorts without a full reindex.
        if (state.index && Array.isArray(data.workspaces)) state.index.roots = data.workspaces;
        delete state.editingWorkspaces;
        renderTree();
        statusEl.textContent = 'Reordered ✓';
        statusEl.className = 'settings-status ok';
        setTimeout(() => closeSettings(), 700);
        return;
      }
      statusEl.textContent = 'Reindexing…';
      const rr = await fetch('/api/reindex', { method: 'POST' });
      const rd = await rr.json();
      if (rd.code !== 0) throw new Error((rd.stderr || rd.stdout || 'Reindex failed').trim());
      // Reload the index, then refresh tabs to drop stale paths.
      delete state.editingWorkspaces;
      await loadIndex();
      statusEl.textContent = 'Saved ✓';
      statusEl.className = 'settings-status ok';
      setTimeout(() => closeSettings(), 700);
    } catch (err) {
      statusEl.textContent = 'Error: ' + err.message;
      statusEl.className = 'settings-status error';
    } finally {
      state.settingsBusy = false;
    }
  }

  function renderSettings() {
    const body = $('#settings-body');
    body.innerHTML = '';

    // #54 — vertical tabs. A left rail drives a set of panels; each settings
    // group is appended to its own panel instead of straight onto the body, so
    // the dialog is grouped rather than one long scroll.
    const tabsRail = el('div', { class: 'settings-tabs' });
    const panels = el('div', { class: 'settings-panels' });
    body.appendChild(tabsRail);
    body.appendChild(panels);
    const _tabs = [];
    const activateSettingsTab = (id) => {
      state.settingsTab = id;
      _tabs.forEach((t) => {
        const on = t.id === id;
        t.btn.classList.toggle('active', on);
        t.panel.classList.toggle('active', on);
      });
    };
    const tab = (id, label) => {
      const panel = el('div', { class: 'settings-tabpanel', 'data-tab': id });
      panels.appendChild(panel);
      const btn = el('button', { class: 'settings-tab', type: 'button' }, label);
      btn.addEventListener('click', () => activateSettingsTab(id));
      tabsRail.appendChild(btn);
      _tabs.push({ id, btn, panel });
      return panel;
    };

    // ---- Workspaces (editable) ----
    const wsPanel = tab('workspaces', 'Workspaces');
    const wsSection = el('div', { class: 'settings-section' });
    wsSection.appendChild(el('h3', null, 'Workspaces'));

    const wsList = el('div', { class: 'settings-list' });
    const editList = state.editingWorkspaces || [];
    const currentList = ((state.index && state.index.roots) || []).map(r => r.path);
    const minRows = Math.max(editList.length, 1);

    editList.forEach((p, i) => {
      const row = el('div', { class: 'settings-row' });
      const baseName = p.split('/').filter(Boolean).pop() || p;
      row.appendChild(el('span', { class: 'sr-key' }, baseName));
      row.appendChild(el('span', { class: 'sr-val', title: p }, p));
      // Up/down reorder — order here maps 1:1 to the sidebar order, so this
      // is how the user promotes a frequently-used workspace to the top.
      const upBtn = el('button', { class: 'ws-move', title: 'Move up' }, '▲');
      upBtn.disabled = i === 0;
      upBtn.addEventListener('click', () => {
        [editList[i - 1], editList[i]] = [editList[i], editList[i - 1]];
        renderSettings();
      });
      row.appendChild(upBtn);
      const downBtn = el('button', { class: 'ws-move', title: 'Move down' }, '▼');
      downBtn.disabled = i === editList.length - 1;
      downBtn.addEventListener('click', () => {
        [editList[i + 1], editList[i]] = [editList[i], editList[i + 1]];
        renderSettings();
      });
      row.appendChild(downBtn);
      const removeBtn = el('button', { class: 'danger', title: 'Remove this workspace' }, '−');
      removeBtn.disabled = minRows <= 1;
      removeBtn.addEventListener('click', () => {
        if (editList.length <= 1) return;
        editList.splice(i, 1);
        renderSettings();
      });
      row.appendChild(removeBtn);
      wsList.appendChild(row);
    });

    // Add-workspace row
    const addRow = el('div', { class: 'settings-row settings-add-row' });
    const addInput = el('input', {
      type: 'text',
      class: 'settings-input',
      placeholder: '/absolute/path/to/folder',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    addRow.appendChild(addInput);
    const browseBtn = el('button', { title: 'Pick a folder' }, 'Browse…');
    browseBtn.addEventListener('click', async () => {
      browseBtn.textContent = '…';
      const p = await pickFolder();
      browseBtn.textContent = 'Browse…';
      if (p) addInput.value = p;
    });
    addRow.appendChild(browseBtn);
    const addBtn = el('button', { title: 'Add workspace to the list' }, 'Add');
    const doAdd = () => {
      const p = addInput.value.trim();
      if (!p) return;
      if (editList.includes(p)) {
        addInput.value = '';
        return;
      }
      editList.push(p);
      addInput.value = '';
      renderSettings();
      // Re-focus the new input so the user can keep adding.
      setTimeout(() => {
        const fresh = document.querySelector('.settings-add-row .settings-input');
        if (fresh) fresh.focus();
      }, 0);
    };
    addBtn.addEventListener('click', doAdd);
    addInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); doAdd(); }
    });
    addRow.appendChild(addBtn);
    wsList.appendChild(addRow);
    wsSection.appendChild(wsList);

    // Save row — only when there are pending changes
    const dirty = JSON.stringify(currentList) !== JSON.stringify(editList);
    const statusEl = el('span', { class: 'settings-status' });
    if (dirty) {
      // Detect reorder-only (same set of paths, different order) so we can
      // tell the user we won't be reindexing, and label the button honestly.
      const reorderOnly = editList.length === currentList.length &&
        new Set(editList).size === editList.length &&
        editList.every(p => currentList.includes(p));
      const saveRow = el('div', { class: 'settings-row settings-save-row' });
      const msg = el('span', { class: 'sr-val' }, reorderOnly
        ? 'Pending reorder — no reindex needed.'
        : 'Pending changes — applies to settings.json and reindex.');
      saveRow.appendChild(msg);
      saveRow.appendChild(statusEl);
      const resetBtn = el('button', null, 'Revert');
      resetBtn.addEventListener('click', () => {
        state.editingWorkspaces = currentList.slice();
        renderSettings();
      });
      saveRow.appendChild(resetBtn);
      const saveBtn = el('button', { class: 'btn-primary' }, reorderOnly ? 'Save order' : 'Save & reindex');
      saveBtn.addEventListener('click', () => saveWorkspacesAndReindex(statusEl));
      saveRow.appendChild(saveBtn);
      wsSection.appendChild(saveRow);
    } else {
      wsSection.appendChild(el('div', { class: 'settings-help' },
        'Workspaces persist to settings.json next to the ClawDoc scripts. The Reindex button and the index.js CLI both read it.'
      ));
    }
    wsPanel.appendChild(wsSection);

    // GitHub section
    tab('github', 'GitHub').appendChild(gh.renderSettingsSection());

    // Claude client selector + model provider (#43)
    const claudePanel = tab('claude', 'Claude');
    claudePanel.appendChild(renderClaudeClientSection());
    claudePanel.appendChild(renderProviderSection());

    // CRM (sales pipeline) — optional feature; when enabled, adds a virtual
    // "CRM" root above the workspaces with Dashboard + Report children.
    tab('crm', 'CRM').appendChild(renderCrmSection());

    // Gemini — image asset generation ("nano banana") credentials.
    tab('gemini', 'Gemini').appendChild(renderGeminiSection());

    // Stats
    const indexPanel = tab('index', 'Index');
    if (state.index && state.index.stats) {
      const statsSection = el('div', { class: 'settings-section' });
      statsSection.appendChild(el('h3', null, 'Index'));
      const list = el('div', { class: 'settings-list' });
      const s = state.index.stats;
      const generated = state.index.generatedAt ? new Date(state.index.generatedAt).toLocaleString() : '—';
      const rowsData = [
        ['Documents', `${s.docCount} (${s.md} md, ${s.html} html, ${s.pdf || 0} pdf, ${s.xls || 0} sheets, ${s.docx || 0} docx)`],
        ['Folders', String(s.folderCount)],
        ['Generated', generated],
      ];
      for (const [k, v] of rowsData) {
        const row = el('div', { class: 'settings-row' });
        row.appendChild(el('span', { class: 'sr-key' }, k));
        row.appendChild(el('span', { class: 'sr-val' }, v));
        list.appendChild(row);
      }
      statsSection.appendChild(list);
      statsSection.appendChild(buildReindexRow());
      indexPanel.appendChild(statsSection);
    } else {
      // No index yet — still offer a way to generate one from Settings.
      const statsSection = el('div', { class: 'settings-section' });
      statsSection.appendChild(el('h3', null, 'Index'));
      statsSection.appendChild(el('div', { class: 'settings-help' },
        'No index yet — rescan the filesystem to generate one.'));
      statsSection.appendChild(buildReindexRow());
      indexPanel.appendChild(statsSection);
    }

    // Reset / storage
    const prefsPanel = tab('prefs', 'Preferences');
    const resetSection = el('div', { class: 'settings-section' });
    resetSection.appendChild(el('h3', null, 'Saved preferences'));
    const resetList = el('div', { class: 'settings-list' });
    const resetRow = (key, label, getValue) => {
      const row = el('div', { class: 'settings-row' });
      row.appendChild(el('span', { class: 'sr-key' }, label));
      const val = el('span', { class: 'sr-val' }, getValue());
      row.appendChild(val);
      const b = el('button', { class: 'danger', title: 'Clear this preference' }, 'Clear');
      b.addEventListener('click', () => {
        localStorage.removeItem(key);
        val.textContent = '(cleared — reloads on next refresh)';
      });
      row.appendChild(b);
      return row;
    };
    resetList.appendChild(resetRow('clawdoc.tabs', 'Tabs & open docs',
      () => state.tabs.length + ' tabs'));
    resetList.appendChild(resetRow('clawdoc.zoom', 'Zoom level',
      () => Math.round(state.zoom * 100) + '%'));
    resetList.appendChild(resetRow('clawdoc.sidebarWidth', 'Sidebar width',
      () => (localStorage.getItem('clawdoc.sidebarWidth') || 'default') + 'px'));
    resetList.appendChild(resetRow('clawdoc.sortBy', 'Sort by',
      () => state.sortBy));
    resetList.appendChild(resetRow('clawdoc.sortDir', 'Sort direction',
      () => state.sortDir));
    resetSection.appendChild(resetList);

    const clearAllRow = el('div', { class: 'settings-row' });
    clearAllRow.appendChild(el('span', { class: 'sr-key' }, 'Reset everything'));
    clearAllRow.appendChild(el('span', { class: 'sr-val' }, 'Clears all clawdoc.* keys and reloads'));
    const allBtn = el('button', { class: 'danger' }, 'Reset & reload');
    allBtn.addEventListener('click', async () => {
      if (!(await uiConfirm('Reset all saved preferences (tabs, zoom, sidebar, sort) and reload?', { title: 'Reset preferences', kind: 'danger' }))) return;
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('clawdoc.')) localStorage.removeItem(k);
      }
      location.reload();
    });
    clearAllRow.appendChild(allBtn);
    resetSection.appendChild(clearAllRow);
    prefsPanel.appendChild(resetSection);

    // ---- About ----
    const aboutPanel = tab('about', 'About');
    const aboutSection = el('div', { class: 'settings-section' });
    aboutSection.appendChild(el('h3', null, 'About'));
    const aboutBody = el('div', { class: 'settings-help' });
    const ver = (state.index && state.index.appVersion) || (window.CLAWDOC_VERSION) || '0.1.0';
    aboutBody.appendChild(el('div', null, 'ClawDoc ' + ver));
    aboutBody.appendChild(el('div', null, 'Copyright © 2026 Ntelio LLC'));
    aboutBody.appendChild(el('div', null, 'Copyright © 2026 Rabih Nassar'));
    const licWrap = el('div');
    licWrap.appendChild(document.createTextNode('Licensed under '));
    const licLink = el('a', {
      href: 'https://github.com/ntelioai/ClawDoc/blob/main/LICENSE',
      target: '_blank',
      rel: 'noopener',
    }, 'AGPL-3.0-only');
    licWrap.appendChild(licLink);
    licWrap.appendChild(document.createTextNode('. For a commercial license, contact '));
    const mailLink = el('a', { href: 'mailto:rabih@ntelio.ai' }, 'rabih@ntelio.ai');
    licWrap.appendChild(mailLink);
    licWrap.appendChild(document.createTextNode('.'));
    aboutBody.appendChild(licWrap);
    aboutSection.appendChild(aboutBody);
    aboutPanel.appendChild(aboutSection);

    // Restore the previously-active tab (default: Workspaces).
    activateSettingsTab(_tabs.some((t) => t.id === state.settingsTab) ? state.settingsTab : 'workspaces');
  }

  // ---------- zoom ----------
  state.zoom = parseFloat(localStorage.getItem('clawdoc.zoom')) || 1;

  function applyZoom() {
    const v = $('#viewer');
    if (v) v.style.zoom = String(state.zoom);
    const lbl = document.querySelector('.zoom-label');
    if (lbl) lbl.textContent = Math.round(state.zoom * 100) + '%';
  }
  function setZoom(z) {
    state.zoom = Math.max(0.5, Math.min(3, Math.round(z * 100) / 100));
    localStorage.setItem('clawdoc.zoom', String(state.zoom));
    applyZoom();
  }
  function zoomIn()    { setZoom(state.zoom + 0.1); }
  function zoomOut()   { setZoom(state.zoom - 0.1); }
  function zoomReset() { setZoom(1); }

  // ---------- fullscreen + toolbar autohide ----------
  let fsHideTimer = null;
  function showFsBarBriefly(ms) {
    document.body.classList.add('fs-show-bar');
    if (fsHideTimer) clearTimeout(fsHideTimer);
    fsHideTimer = setTimeout(() => {
      document.body.classList.remove('fs-show-bar');
      fsHideTimer = null;
    }, ms);
  }
  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else {
      const target = document.documentElement;
      if (target.requestFullscreen) target.requestFullscreen().catch(() => {});
    }
  }
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) {
      document.body.classList.add('fullscreen');
      // Flash the toolbar so the user knows where the exit controls live.
      showFsBarBriefly(1600);
    } else {
      document.body.classList.remove('fullscreen');
      document.body.classList.remove('fs-show-bar');
      if (fsHideTimer) { clearTimeout(fsHideTimer); fsHideTimer = null; }
    }
  });
  // Trigger zone matches the toolbar height: revealing happens as soon as the
  // mouse enters the top band that the toolbar itself will occupy.
  const FS_BAR_HEIGHT = 40;          // breadcrumb height
  const FS_HIDE_BELOW = FS_BAR_HEIGHT + 12; // small buffer below the bar
  document.addEventListener('mousemove', (ev) => {
    if (!document.body.classList.contains('fullscreen')) return;
    if (ev.clientY < FS_BAR_HEIGHT) {
      // Mouse is inside the top band — reveal the toolbar.
      document.body.classList.add('fs-show-bar');
      if (fsHideTimer) { clearTimeout(fsHideTimer); fsHideTimer = null; }
    } else if (ev.clientY > FS_HIDE_BELOW) {
      // Outside the toolbar zone — schedule a hide.
      if (!fsHideTimer) {
        fsHideTimer = setTimeout(() => {
          document.body.classList.remove('fs-show-bar');
          fsHideTimer = null;
        }, 900);
      }
    } else {
      // In the small buffer just below the bar — cancel any pending hide.
      if (fsHideTimer) { clearTimeout(fsHideTimer); fsHideTimer = null; }
    }
  });

  // ---------- editor (Toast UI WYSIWYG) ----------
  state.editor = null;        // toastui.Editor instance
  state.editorDoc = null;     // doc currently being edited
  state.editorOriginal = '';  // original text for dirty check
  state.editorFrontMatter = ''; // preserved YAML front-matter, prepended on save

  function splitFrontMatter(text) {
    if (!text.startsWith('---')) return { fm: '', body: text };
    const end = text.indexOf('\n---', 3);
    if (end < 0) return { fm: '', body: text };
    return {
      fm: text.slice(0, end + 4) + '\n',
      body: text.slice(end + 4).replace(/^\n+/, ''),
    };
  }

  function isEditorDirty() {
    if (!state.editor) return false;
    const cur = state.editorFrontMatter + state.editor.getMarkdown();
    return cur !== state.editorOriginal;
  }

  // Intentionally uses the native confirm() (which works in packaged Electron —
  // only prompt() is unsupported there). This guard is called synchronously by
  // selectDoc / selectFolder / switchTab / closeTab and their many callers;
  // routing them all through the async uiConfirm would require awaiting at every
  // call site, so we keep this one synchronous.
  function confirmDiscardEdits() {
    // A dirty spreadsheet / docx uses the same nav guard as the markdown
    // editor so every navigation chokepoint protects unsaved edits too.
    // On discard, tear the editor down so the dirty flag is actually cleared —
    // mirroring the markdown branch's destroyEditor(). Folder navigation goes
    // selectFolder → renderFolder, which never calls renderDoc's dispose, so
    // without this the dirty flag would persist and re-prompt on every click
    // (#40).
    if (isSheetDirty()) {
      if (!confirm('You have unsaved spreadsheet changes. Discard them?')) return false;
      disposeSpreadsheet();
    }
    if (isDocxDirty()) {
      if (!confirm('You have unsaved document changes. Discard them?')) return false;
      disposeSuperdoc();
    }
    if (state.codeEditor) {
      if (isCodeEditorDirty() && !confirm('You have unsaved changes. Discard them?')) return false;
      disposeCodeEditor();
    }
    if (!state.editor) return true;
    if (!isEditorDirty()) { destroyEditor(); return true; }
    if (confirm('You have unsaved changes. Discard them?')) { destroyEditor(); return true; }
    return false;
  }

  function destroyEditor() {
    if (state.editor) {
      try { state.editor.destroy(); } catch {}
    }
    state.editor = null;
    state.editorDoc = null;
    state.editorOriginal = '';
    state.editorFrontMatter = '';
    if (state.editorBar && state.editorBar.kind === 'md') clearEditorBar();
  }

  async function startEditing(doc, host) {
    if (!doc) return;
    if (typeof toastui === 'undefined' || !toastui.Editor) {
      uiAlert('Editor failed to load — check network/CDN access.');
      return;
    }
    if (state.editor && !confirmDiscardEdits()) return;

    let text;
    try {
      const r = await fetch('/file?path=' + encodeURIComponent(doc.path) + '&_ts=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      text = await r.text();
    } catch (err) {
      uiAlert('Failed to load file: ' + err.message);
      return;
    }

    const viewer = host || $('#viewer');
    viewer.innerHTML = '';
    const wrap = el('div', { class: 'doc-edit' });

    // Close + Save + status live in the top toolbar's editor cluster, not a
    // separate bar. The toast-ui formatting toolbar stays inside the holder.
    const status = el('span', { class: 'editor-status' });
    const cancelBtn = el('button', { class: 'editor-act' }, 'Close');
    const saveBtn = el('button', { class: 'editor-act primary' }, 'Save  ⌘S');

    const holder = el('div', { class: 'doc-edit-holder', id: 'doc-editor-holder' });
    wrap.appendChild(holder);
    viewer.appendChild(wrap);
    setEditorBar({ kind: 'md', statusEl: status, actions: [cancelBtn, saveBtn] });

    const { fm, body } = splitFrontMatter(text);
    state.editorFrontMatter = fm;
    state.editorOriginal = text;
    state.editorDoc = doc;

    state.editor = new toastui.Editor({
      el: holder,
      initialValue: body,
      initialEditType: 'wysiwyg',
      previewStyle: 'tab',
      height: '100%',
      autofocus: true,
      usageStatistics: false,
      hideModeSwitch: false,
      toolbarItems: [
        ['heading', 'bold', 'italic', 'strike'],
        ['hr', 'quote'],
        ['ul', 'ol', 'task'],
        ['table', 'image', 'link'],
        ['code', 'codeblock'],
      ],
    });

    cancelBtn.addEventListener('click', () => {
      if (!confirmDiscardEdits()) return;
      exitEditor(doc);
    });

    const doSave = async () => {
      if (!state.editor) return;
      const md = state.editorFrontMatter + state.editor.getMarkdown();
      status.textContent = 'Saving…';
      status.className = 'editor-status';
      saveBtn.disabled = true;
      try {
        const r = await fetch('/api/save?path=' + encodeURIComponent(doc.path), {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: md,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        state.editorOriginal = md;
        status.textContent = 'Saved ✓';
        status.className = 'editor-status ok';
        // Update mtime/size in the in-memory index so the tooltip stays accurate.
        noteSavedDoc(doc, data);
        setTimeout(() => { if (status.textContent === 'Saved ✓') status.textContent = ''; }, 1500);
      } catch (err) {
        status.textContent = 'Error: ' + err.message;
        status.className = 'editor-status error';
      } finally {
        saveBtn.disabled = false;
      }
    };
    saveBtn.addEventListener('click', doSave);
    state.editorSaveFn = doSave;
  }

  // ---------- code / text editor (CodeMirror 5, lazy CDN + textarea fallback) ----------
  // Text formats (json, yaml, txt, source code…) render read-only as a <pre> in
  // renderDoc; the breadcrumb "Edit" button opens this editor so they're
  // editable in-app. CodeMirror gives syntax highlighting + line numbers when it
  // loads; if the CDN is blocked we fall back to a plain <textarea> so editing
  // always works (offline / packaged Electron). Save/Close and the dirty-nav
  // guard reuse the same scaffolding as the markdown/sheet/docx editors.
  state.codeEditor = null;      // { getValue, setValue, focus, cm? , ta? }
  state.codeEditorDoc = null;
  state.codeEditorOriginal = '';

  let _cmLoad = null;
  const CM_BASE = 'https://cdn.jsdelivr.net/npm/codemirror@5.65.16/';
  function loadCodeMirror() {
    if (_cmLoad) return _cmLoad;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CM_BASE + 'lib/codemirror.min.css';
    document.head.appendChild(link);
    _cmLoad = (async () => {
      await loadScriptOnce(CM_BASE + 'lib/codemirror.min.js');
      // Modes + addons resolve against CM core at instantiation time, so load
      // them all in parallel; a single failed mode shouldn't block the editor.
      await Promise.all([
        'mode/javascript/javascript.min.js',
        'mode/yaml/yaml.min.js',
        'mode/xml/xml.min.js',
        'mode/css/css.min.js',
        'mode/htmlmixed/htmlmixed.min.js',
        'mode/markdown/markdown.min.js',
        'mode/python/python.min.js',
        'mode/shell/shell.min.js',
        'mode/sql/sql.min.js',
        'mode/clike/clike.min.js',
        'mode/toml/toml.min.js',
        'addon/edit/matchbrackets.min.js',
        'addon/edit/closebrackets.min.js',
        'addon/selection/active-line.min.js',
      ].map(p => loadScriptOnce(CM_BASE + p).catch(() => {})));
    })();
    return _cmLoad;
  }

  function cmModeFor(ext) {
    const e = (ext || '').toLowerCase();
    if (e === 'json' || e === 'jsonc') return { name: 'javascript', json: true };
    if (['js', 'mjs', 'cjs', 'jsx'].includes(e)) return 'text/javascript';
    if (['ts', 'tsx'].includes(e)) return 'text/typescript';
    if (['yaml', 'yml'].includes(e)) return 'yaml';
    if (['html', 'htm', 'vue', 'svelte'].includes(e)) return 'htmlmixed';
    if (['xml', 'svg'].includes(e)) return 'xml';
    if (['css', 'scss', 'less'].includes(e)) return 'css';
    if (['md', 'markdown'].includes(e)) return 'markdown';
    if (e === 'py') return 'python';
    if (['sh', 'bash', 'zsh'].includes(e)) return 'shell';
    if (e === 'sql') return 'sql';
    if (e === 'toml') return 'toml';
    if (['c', 'h', 'cpp', 'hpp', 'cc', 'java', 'cs', 'go', 'rs', 'swift', 'kt', 'dart', 'php'].includes(e)) return 'text/x-csrc';
    return null; // plain text
  }

  // Make a bare <textarea> behave enough like a code editor for the fallback
  // path: Tab inserts spaces (and doesn't move focus), Enter keeps indentation.
  function wireTextareaTabs(ta) {
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const s = ta.selectionStart, en = ta.selectionEnd;
        ta.setRangeText('  ', s, en, 'end');
      } else if (e.key === 'Enter') {
        const s = ta.selectionStart;
        const lineStart = ta.value.lastIndexOf('\n', s - 1) + 1;
        const indent = (ta.value.slice(lineStart, s).match(/^[ \t]*/) || [''])[0];
        if (indent) {
          e.preventDefault();
          ta.setRangeText('\n' + indent, ta.selectionStart, ta.selectionEnd, 'end');
        }
      }
    });
  }

  // Record what we just wrote on both the in-memory index entry and the doc
  // object the editor is holding (they are usually the same object, but a doc
  // captured before a reindex is a stale copy). The live-reload handler
  // compares the freshly indexed mtime against the editor's doc to tell our
  // own save apart from a foreign change — if that comparison misses, the
  // save raises a bogus "changed on disk" banner.
  function noteSavedDoc(doc, data) {
    if (!doc || !data || data.mtime === undefined) return;
    const idx = state.docs.find(d => d.path === doc.path);
    if (idx) { idx.size = data.size; idx.mtime = data.mtime; }
    doc.size = data.size;
    doc.mtime = data.mtime;
  }

  function isCodeEditorDirty() {
    return !!(state.codeEditor && state.codeEditor.getValue() !== state.codeEditorOriginal);
  }
  function disposeCodeEditor() {
    if (state.codeEditor && state.codeEditor.cm) {
      try { state.codeEditor.cm.toTextArea && state.codeEditor.cm.toTextArea(); } catch {}
    }
    state.codeEditor = null;
    state.codeEditorDoc = null;
    state.codeEditorOriginal = '';
    if (state.editorBar && state.editorBar.kind === 'code') clearEditorBar();
  }

  // Strip // and /* */ comments and trailing commas so JSONC / lenient JSON can
  // be validated without falsely rejecting valid-in-context files.
  function looksLikeValidJson(text, lenient) {
    let t = text;
    if (lenient) {
      t = t.replace(/\/\*[\s\S]*?\*\//g, '')
           .replace(/(^|[^:"'])\/\/[^\n\r]*/g, '$1')
           .replace(/,(\s*[}\]])/g, '$1');
    }
    try { JSON.parse(t); return { ok: true }; }
    catch (err) { return { ok: false, error: err.message }; }
  }

  async function startEditingText(doc, host) {
    if (!doc) return;
    if ((state.editor || state.codeEditor || isSheetDirty() || isDocxDirty()) && !confirmDiscardEdits()) return;

    let text;
    try {
      const r = await fetch('/file?path=' + encodeURIComponent(doc.path) + '&_ts=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      text = await r.text();
    } catch (err) {
      uiAlert('Failed to load file: ' + err.message);
      return;
    }

    const viewer = host || $('#viewer');
    viewer.innerHTML = '';
    const wrap = el('div', { class: 'doc-edit' });
    const status = el('span', { class: 'editor-status' });
    const cancelBtn = el('button', { class: 'editor-act' }, 'Close');
    const saveBtn = el('button', { class: 'editor-act primary' }, 'Save  ⌘S');
    const holder = el('div', { class: 'doc-edit-holder code-edit-holder', id: 'code-editor-holder' });
    wrap.appendChild(holder);
    viewer.appendChild(wrap);
    setEditorBar({
      kind: 'code',
      note: 'Plain-text editor — saves the file verbatim (no formatting applied).',
      statusEl: status,
      actions: [cancelBtn, saveBtn],
    });

    let widget;
    try {
      await loadCodeMirror();
      if (!window.CodeMirror) throw new Error('CodeMirror unavailable');
      const cm = window.CodeMirror(holder, {
        value: text,
        mode: cmModeFor(doc.ext),
        lineNumbers: true,
        lineWrapping: false,
        indentUnit: 2,
        tabSize: 2,
        smartIndent: true,
        matchBrackets: true,
        autoCloseBrackets: true,
        styleActiveLine: true,
      });
      cm.setSize('100%', '100%');
      setTimeout(() => { try { cm.refresh(); cm.focus(); } catch {} }, 0);
      widget = { getValue: () => cm.getValue(), focus: () => cm.focus(), cm };
    } catch {
      const ta = el('textarea', { class: 'code-edit-fallback', spellcheck: 'false', wrap: 'off' });
      ta.value = text;
      holder.appendChild(ta);
      wireTextareaTabs(ta);
      widget = { getValue: () => ta.value, focus: () => ta.focus(), ta };
      setTimeout(() => ta.focus(), 0);
    }

    state.codeEditor = widget;
    state.codeEditorDoc = doc;
    state.codeEditorOriginal = text;

    cancelBtn.addEventListener('click', () => {
      if (!confirmDiscardEdits()) return;
      exitEditor(doc);
    });

    const doSave = async () => {
      if (!state.codeEditor) return;
      const body = state.codeEditor.getValue();
      // Format-aware validation: block a save that would write invalid JSON
      // (the most common footgun) unless the user insists.
      const e = (doc.ext || '').toLowerCase();
      if ((e === 'json' || e === 'jsonc') && body.trim()) {
        const v = looksLikeValidJson(body, e === 'jsonc');
        if (!v.ok && !confirm('Invalid JSON: ' + v.error + '\n\nSave anyway?')) return;
      }
      status.textContent = 'Saving…';
      status.className = 'editor-status';
      saveBtn.disabled = true;
      try {
        const r = await fetch('/api/save?path=' + encodeURIComponent(doc.path), {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        state.codeEditorOriginal = body;
        status.textContent = 'Saved ✓';
        status.className = 'editor-status ok';
        noteSavedDoc(doc, data);
        setTimeout(() => { if (status.textContent === 'Saved ✓') status.textContent = ''; }, 1500);
      } catch (err) {
        status.textContent = 'Error: ' + err.message;
        status.className = 'editor-status error';
      } finally {
        saveBtn.disabled = false;
      }
    };
    saveBtn.addEventListener('click', doSave);
    state.editorSaveFn = doSave;
  }

  // ---------- chat panel (Claude Code terminal) ----------
  // xterm.js front-end driving a real PTY on the server. The panel chrome is
  // still called "chat" (CSS/IDs kept stable) but the content is a terminal.
  const TERM_THEMES = {
    dark: {
      background:          '#1d1f21',
      foreground:          '#e6e1cf',
      cursor:              '#f0c674',
      cursorAccent:        '#1d1f21',
      selectionBackground: 'rgba(255,255,255,0.18)',
      black:   '#1d1f21', red:     '#cc6666', green:   '#b5bd68', yellow:  '#f0c674',
      blue:    '#81a2be', magenta: '#b294bb', cyan:    '#8abeb7', white:   '#c5c8c6',
      brightBlack:   '#666666', brightRed:     '#d54e53', brightGreen:   '#b9ca4a',
      brightYellow:  '#e7c547', brightBlue:    '#7aa6da', brightMagenta: '#c397d8',
      brightCyan:    '#70c0b1', brightWhite:   '#eaeaea',
    },
    light: {
      background:          '#fdf6e3',
      foreground:          '#586e75',
      cursor:              '#cb4b16',
      cursorAccent:        '#fdf6e3',
      selectionBackground: 'rgba(0,0,0,0.12)',
      black:   '#073642', red:     '#dc322f', green:   '#859900', yellow:  '#b58900',
      blue:    '#268bd2', magenta: '#d33682', cyan:    '#2aa198', white:   '#eee8d5',
      brightBlack:   '#586e75', brightRed:     '#cb4b16', brightGreen:   '#586e75',
      brightYellow:  '#657b83', brightBlue:    '#839496', brightMagenta: '#6c71c4',
      brightCyan:    '#93a1a1', brightWhite:   '#fdf6e3',
    },
  };
  const TERM_THEME_KEY = 'clawdoc:termTheme';

  const chat = {
    open: false,
    xterm: null,
    fit: null,
    ws: null,
    ro: null,
    initialized: false,
    // Workspace name (top-level segment of state paths) that the live PTY is
    // cwd'd into. Used to decide whether an @path insertion will resolve.
    sessionWorkspace: '',
    // Set to true to send the current doc as `@path ` on the next connect
    // (used by first-open auto-prefill and by user-driven inserts).
    pendingInsert: '',
    theme: (() => {
      try {
        const v = localStorage.getItem(TERM_THEME_KEY);
        return v === 'light' ? 'light' : 'dark';
      } catch { return 'dark'; }
    })(),
  };

  // Splits "Business/Products/foo.md" → { workspace:"Business", rel:"Products/foo.md" }
  function splitWorkspacePath(p) {
    if (!p) return { workspace: '', rel: '' };
    const i = p.indexOf('/');
    if (i < 0) return { workspace: p, rel: '' };
    return { workspace: p.slice(0, i), rel: p.slice(i + 1) };
  }

  // Turn a workspace-prefixed path ("Business/Products/foo.md") into the actual
  // filesystem path ("/Users/…/Google Drive/Business/Products/foo.md") using
  // the roots that came back from /api/index. Returns the input unchanged if
  // the workspace root isn't known yet (index not loaded) — better to hand
  // back the prefixed form than to give the user an empty clipboard.
  function absolutePathOf(prefixedPath) {
    if (!prefixedPath) return '';
    const { workspace, rel } = splitWorkspacePath(prefixedPath);
    const roots = (state.index && state.index.roots) || [];
    const r = roots.find(x => x.name === workspace);
    if (!r || !r.path) return prefixedPath;
    return rel ? r.path.replace(/\/+$/, '') + '/' + rel : r.path;
  }

  // Absolute filesystem path of the current selection, or '' if nothing is
  // selected / the workspace root isn't known yet. The terminal accepts absolute
  // paths for @-references, so cross-workspace insert works without needing the
  // PTY to be rooted in the same tree.
  function currentInsertablePath() {
    const full = state.currentDoc ? state.currentDoc.path
               : state.currentFolder ? state.currentFolder
               : '';
    if (!full) return '';
    return absolutePathOf(full) || '';
  }

  function insertCurrentPathIntoTerminal() {
    const abs = currentInsertablePath();
    if (!abs) return;
    if (!chat.ws || chat.ws.readyState !== 1) return;
    chat.ws.send(JSON.stringify({ t: 'in', d: '@' + abs + ' ' }));
    chat.xterm && chat.xterm.focus();
  }

  function applyTermTheme(name) {
    chat.theme = (name === 'light') ? 'light' : 'dark';
    try { localStorage.setItem(TERM_THEME_KEY, chat.theme); } catch {}
    const panel = $('#chat-panel');
    if (panel) panel.setAttribute('data-term-theme', chat.theme);
    if (chat.xterm) {
      chat.xterm.options.theme = TERM_THEMES[chat.theme];
    }
  }

  function toggleTermTheme() {
    applyTermTheme(chat.theme === 'dark' ? 'light' : 'dark');
  }

  function setChatStatus(msg, kind) {
    const s = $('#chat-status');
    if (!s) return;
    s.textContent = msg || '';
    s.className = 'chat-status' + (kind ? ' ' + kind : '');
  }

  function updateChatContext() {
    const ctx = $('#chat-context');
    const insertBtn = $('#chat-insert');
    if (!ctx) return;
    const full = state.currentDoc ? state.currentDoc.path
               : state.currentFolder ? state.currentFolder
               : '';
    if (!full) {
      ctx.textContent = '';
      ctx.removeAttribute('data-insertable');
      ctx.removeAttribute('title');
      if (insertBtn) {
        insertBtn.disabled = true;
        insertBtn.title = 'Select a file or folder in the tree to insert its path';
      }
      return;
    }
    const isFolder = !state.currentDoc;
    const abs = absolutePathOf(full);
    const showLabel = full + (isFolder ? '/' : '');
    const insertLabel = (abs || full) + (isFolder ? '/' : '');
    // Insert absolute paths so cross-workspace references work regardless of
    // where the PTY is rooted. The header label stays short (workspace-prefixed
    // form) so the crumb doesn't blow up; the tooltip shows what actually gets
    // pasted so there's no surprise.
    ctx.textContent = '@' + showLabel;
    ctx.setAttribute('data-insertable', '1');
    ctx.title = 'Click to insert “@' + insertLabel + '” into the prompt';
    if (insertBtn) {
      const sessionReady = chat.ws && chat.ws.readyState === 1;
      insertBtn.disabled = !sessionReady;
      insertBtn.title = sessionReady
        ? 'Insert “@' + insertLabel + '” at the cursor'
        : 'Open a Claude session first';
    }
  }

  function ensureTerminal() {
    if (chat.initialized) return;
    if (!window.Terminal || !window.FitAddon) {
      setChatStatus('xterm failed to load', 'error');
      return;
    }
    chat.initialized = true;

    const host = $('#terminal');
    chat.xterm = new window.Terminal({
      cursorBlink: true,
      fontFamily: 'Menlo, Monaco, "JetBrains Mono", "Fira Code", "SF Mono", Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.15,
      scrollback: 8000,
      allowProposedApi: true,
      theme: TERM_THEMES[chat.theme],
    });
    chat.fit = new window.FitAddon.FitAddon();
    chat.xterm.loadAddon(chat.fit);
    if (window.WebLinksAddon) {
      try { chat.xterm.loadAddon(new window.WebLinksAddon.WebLinksAddon()); } catch {}
    }
    chat.xterm.open(host);
    try { chat.fit.fit(); } catch {}

    chat.ro = new ResizeObserver(() => {
      if (!chat.open) return;
      try { chat.fit.fit(); } catch {}
      sendResize();
    });
    chat.ro.observe(host);

    chat.xterm.onData((d) => {
      if (chat.ws && chat.ws.readyState === 1) {
        chat.ws.send(JSON.stringify({ t: 'in', d }));
      }
    });

    connectTerminal();
  }

  function connectTerminal() {
    if (chat.ws && chat.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const params = new URLSearchParams();
    if (state.currentDoc) params.set('docPath', state.currentDoc.path);
    else if (state.currentFolder) params.set('folderPath', state.currentFolder);
    if (chat.xterm) {
      params.set('cols', String(chat.xterm.cols));
      params.set('rows', String(chat.xterm.rows));
    }

    // Remember which workspace the PTY is rooted in so the context label can
    // tell us whether `@path` will actually resolve against its cwd.
    const sel = state.currentDoc ? state.currentDoc.path
              : state.currentFolder ? state.currentFolder
              : '';
    const ws_name = splitWorkspacePath(sel).workspace
              || (state.index && state.index.roots && state.index.roots[0] && state.index.roots[0].name)
              || '';
    chat.sessionWorkspace = ws_name;
    updateChatContext();

    const ws = new WebSocket(proto + location.host + '/terminal?' + params.toString());
    chat.ws = ws;
    setChatStatus('connecting…');

    ws.onopen = () => {
      setChatStatus('connected');
      try { chat.fit.fit(); } catch {}
      sendResize();
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'out') {
        chat.xterm.write(msg.d);
      } else if (msg.t === 'exit') {
        const code = msg.code == null ? '?' : msg.code;
        chat.xterm.write(`\r\n\x1b[2m[claude exited (code ${code})]\x1b[0m\r\n`);
        setChatStatus('session ended — click Restart');
      } else if (msg.t === 'error') {
        chat.xterm.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
        setChatStatus('failed', 'error');
      }
    };
    ws.onclose = () => {
      if (chat.ws === ws) setChatStatus('disconnected');
    };
    ws.onerror = () => setChatStatus('connection error', 'error');
  }

  function sendResize() {
    if (!chat.ws || chat.ws.readyState !== 1 || !chat.xterm) return;
    chat.ws.send(JSON.stringify({
      t: 'resize',
      cols: chat.xterm.cols,
      rows: chat.xterm.rows,
    }));
  }

  // ---- Claude client preference (single topbar button) ----
  // One "Claude" button drives whichever client the user picked in Settings.
  // Default is the rich structured client (#agent-panel) — the PTY terminal
  // (#chat-panel) is opt-in. Stored as a UI pref in localStorage.
  const CLAUDE_CLIENT_KEY = 'clawdoc.claudeClient';
  function getClaudeClient() {
    return localStorage.getItem(CLAUDE_CLIENT_KEY) === 'pty' ? 'pty' : 'agent';
  }
  function setClaudeClient(v) {
    const next = v === 'pty' ? 'pty' : 'agent';
    localStorage.setItem(CLAUDE_CLIENT_KEY, next);
    // Close the now-inactive client so the single button reflects one panel.
    if (next === 'pty') { if (agent.open) closeAgent(); }
    else { if (chat.open) closeChat(); }
    updateClaudeButton();
  }
  function updateClaudeButton() {
    const btn = $('#claude-toggle');
    if (!btn) return;
    const pty = getClaudeClient() === 'pty';
    btn.title = pty
      ? 'Open the Claude Code terminal (PTY) for this workspace'
      : 'Open Claude for this workspace';
    btn.classList.toggle('active', pty ? chat.open : agent.open);
  }
  function toggleClaude() {
    getClaudeClient() === 'pty' ? toggleChat() : toggleAgent();
  }

  function openChat() {
    chat.open = true;
    $('#chat-panel').classList.remove('hidden');
    $('#claude-toggle').classList.add('active');
    updateChatContext();
    syncBothClaude();
    // Defer init until the panel is laid out so fit() gets real dimensions.
    requestAnimationFrame(() => {
      ensureTerminal();
      try { chat.fit && chat.fit.fit(); } catch {}
      sendResize();
      chat.xterm && chat.xterm.focus();
    });
  }
  function closeChat() {
    chat.open = false;
    $('#chat-panel').classList.add('hidden');
    if (getClaudeClient() === 'pty') $('#claude-toggle').classList.remove('active');
    syncBothClaude();
  }
  function toggleChat() { chat.open ? closeChat() : openChat(); }

  function restartChat() {
    if (chat.ws) {
      try { chat.ws.close(); } catch {}
    }
    if (chat.xterm) chat.xterm.reset();
    setChatStatus('restarting…');
    connectTerminal();
    setTimeout(() => chat.xterm && chat.xterm.focus(), 0);
  }

  function isTerminalFocused() {
    const host = $('#terminal');
    return host && host.contains(document.activeElement);
  }

  function initChatResize() {
    const handle = $('#chat-resizer');
    const panel = $('#chat-panel');
    if (!handle || !panel) return;
    let startX = 0, startW = 0, dragging = false;
    handle.addEventListener('mousedown', (e) => {
      dragging = true;
      startX = e.clientX;
      startW = panel.getBoundingClientRect().width;
      document.body.style.cursor = 'ew-resize';
      // Disable iframe/embed pointer-events so the drag isn't lost when the
      // cursor passes over a deck/PDF/HTML iframe in the viewer.
      document.body.classList.add('resizing-split');
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const dx = startX - e.clientX;
      const w = Math.max(380, Math.min(window.innerWidth - 200, startW + dx));
      panel.style.width = w + 'px';
      syncClaudePin();
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = '';
      document.body.classList.remove('resizing-split');
      try { chat.fit && chat.fit.fit(); } catch {}
      sendResize();
      syncClaudePin();
    });
  }

  // ---------- rich Claude client (#agent-panel) ----------
  // A structured front-end over `claude` in stream-json mode (server: /agent).
  // Independent of the PTY panel (`chat`) above — both can be open at once so
  // the two can be compared. Event shapes: docs/roadmap/stream-json-notes.md.
  const AGENT_THEME_KEY = 'clawdoc:agentTheme';
  const AGENT_TABS_KEY = 'clawdoc:agentTabs';
  const AGENT_MODE_KEY = 'clawdoc:agentMode';
  const MODE_LABELS = {
    acceptEdits: 'Edit automatically',
    default: 'Ask before edits',
    plan: 'Plan mode',
    bypassPermissions: 'Auto (no prompts)',
  };
  const DEFAULT_AGENT_MODE = 'acceptEdits';
  // Preferred mode for NEW chat tabs — the last mode the user explicitly
  // picked from the dropdown, persisted across reloads. Only user-initiated
  // changes update it; runtime mode switches sent by Claude itself don't.
  function preferredAgentMode() {
    try {
      const v = localStorage.getItem(AGENT_MODE_KEY);
      if (v && MODE_LABELS[v]) return v;
    } catch {}
    return DEFAULT_AGENT_MODE;
  }

  // #63 — the client holds several independent conversations ("tabs"). UI-level
  // state lives on `agent`; each conversation's own state (its own stream, log
  // DOM, sessionId, running flag, tool cards…) lives on a session object in
  // agent.tabs. agent.running mirrors the active session so external callers
  // (the keyboard ESC handler, the client toggle) can read it cheaply.
  const agent = {
    open: false,
    initialized: false,
    running: false,        // mirrors the active session's running flag
    tabs: [],
    activeId: null,
    seq: 0,
    theme: (() => {
      try { return localStorage.getItem(AGENT_THEME_KEY) === 'dark' ? 'dark' : 'light'; }
      catch { return 'light'; }
    })(),
  };

  // Tool names only — they become `--allowedTools` argv for the CLI.
  function dedupeTools(list) {
    const out = [];
    for (const t of list || []) {
      if (/^[A-Za-z][A-Za-z0-9_]*$/.test(t) && !out.includes(t)) out.push(t);
    }
    return out;
  }

  // `--allowedTools` is read by the CLI at spawn time, so granting a tool to a
  // session that already has a `claude` process running does nothing — the
  // grant only took effect on the *next* spawn. That's why approving a tool
  // and sending another message still came back denied. Recycle the connection
  // instead: the socket closes, and the next turn spawns a fresh CLI with the
  // updated allowlist, resumed from the same session id so no context is lost.
  // Deferred while a turn is in flight — closing mid-turn would kill it.
  function agApplyAllowlist(s) {
    if (!s) return;
    if (s.running) { s.allowlistDirty = true; return; }
    s.allowlistDirty = false;
    if (s.ws) {
      s.recycling = true;
      try { s.ws.close(); } catch {}
    }
    s.ws = null;
  }

  // Default to auto-accepting edits so the common "make me a file" case works.
  // (The installed CLI has no headless permission-prompt mechanism, so the
  // "Ask before edits" / default mode can't show a prompt — it just denies.)
  function makeSession(opts) {
    opts = opts || {};
    agent.seq += 1;
    return {
      id: opts.id || ('c' + agent.seq),
      title: opts.title || 'New chat',
      log: el('div', { class: 'agent-log-pane' }),
      ws: null,
      sessionId: opts.sessionId || '',      // Claude session id, used for --resume
      sessionWorkspace: opts.workspace || '',
      cwd: opts.cwd || '',                   // absolute cwd, for path links + resume
      model: opts.model || '',
      mode: opts.mode || preferredAgentMode(),
      running: false,
      stopping: false,
      activeAssistant: null,
      activeText: '',
      toolCards: {},
      queued: '',
      working: null,
      // Pre-approve read-only web tools so questions that require lookup
      // ("analyze <company>", "what's the latest on <topic>") work first-turn
      // instead of getting silently denied by `claude -p`, which has no live
      // permission prompt. The user can still deny by removing them from the
      // session (Settings → Claude panel) if that ever ships.
      // Anything the user allowed after a denial is restored with the tab —
      // otherwise a reload silently revoked every grant they'd made.
      allowedTools: dedupeTools(['WebSearch', 'WebFetch'].concat(opts.allowedTools || [])),
      allowlistDirty: false,   // grant made mid-turn, applied at turn end
      recycling: false,        // deliberate reconnect, not a session ending
      lastUserText: '',
      started: !!opts.started,               // has sent/loaded anything
      needsLoad: !!opts.needsLoad,           // restored tab whose transcript isn't fetched yet
    };
  }
  function AS() { return agent.tabs.find(t => t.id === agent.activeId) || null; }

  // ---- log helpers (all scoped to a session's own pane) ----
  function agNearBottom(s) {
    const l = s.log;
    return l && (l.scrollHeight - l.scrollTop - l.clientHeight < 80);
  }
  function agScroll(s, force) {
    if (s !== AS()) return;                   // only the visible pane scrolls
    const l = s.log;
    if (l && (force || agNearBottom(s))) l.scrollTop = l.scrollHeight;
  }
  function agClearEmpty(s) {
    const e = s.log.querySelector('.agent-empty');
    if (e) e.remove();
  }
  function agSetEmpty(s) {
    s.log.innerHTML = '<div class="agent-empty">Ask Claude anything about your docs — '
      + 'type a message below to get started.</div>';
    s.activeAssistant = null;
    s.activeText = '';
    s.toolCards = {};
    if (s.working) s.working = null;
  }
  function agSetLoading(s) {
    s.log.innerHTML = '<div class="agent-empty">Loading conversation…</div>';
  }
  function agAppend(s, node) {
    const stick = (s === AS()) ? agNearBottom(s) : false;
    agClearEmpty(s);
    s.log.appendChild(node);
    agBumpWorking(s);                          // keep the "working…" row at the bottom
    if (stick) s.log.scrollTop = s.log.scrollHeight;
  }

  function setFooter(msg, kind) {
    const s = $('#agent-status');
    if (!s) return;
    s.textContent = msg || '';
    s.className = 'chat-status' + (kind ? ' ' + kind : '');
  }
  // Per-session status: only writes the shared footer when s is the active tab.
  function agStatus(s, msg, kind) { if (s === AS()) setFooter(msg, kind); }

  // Render markdown into a .msg-body and turn workspace file paths into links.
  function agMarkdownBody(text, s) {
    const body = el('div', { class: 'msg-body' });
    try { body.innerHTML = window.marked.parse(text || '', { gfm: true, breaks: false, mangle: false, headerIds: false }); }
    catch { body.textContent = text || ''; }
    linkifyPaths(body, s);
    return body;
  }

  // Resolve a path token from Claude's output to an index doc path, or null.
  function agResolveDoc(token, s) {
    let p = token;
    const cwd = (s && s.cwd) || '';
    const ws = (s && s.sessionWorkspace) || '';
    if (cwd && p.startsWith(cwd + '/')) p = p.slice(cwd.length + 1);
    else if (p.startsWith('/')) return null;            // absolute, outside cwd
    const full = (ws ? ws + '/' : '') + p.replace(/^\.\//, '');
    return state.docsByPath.has(full) ? full : null;
  }

  const PATH_RE = /((?:[\w.\-]+\/)*[\w.\-]+\.(?:md|markdown|html?|pdf|txt|json|csv|js|ts|css))(?::(\d+))?/g;
  function linkifyPaths(root, s) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const targets = [];
    let n;
    while ((n = walker.nextNode())) {
      const p = n.parentNode;
      if (!p) continue;
      const tag = p.nodeName;
      if (tag === 'A' || tag === 'CODE' || tag === 'PRE') continue;
      if (PATH_RE.test(n.nodeValue)) targets.push(n);
      PATH_RE.lastIndex = 0;
    }
    for (const node of targets) {
      const frag = document.createDocumentFragment();
      let last = 0;
      const str = node.nodeValue;
      let m;
      PATH_RE.lastIndex = 0;
      while ((m = PATH_RE.exec(str))) {
        const full = agResolveDoc(m[1], s);
        if (!full) continue;
        if (m.index > last) frag.appendChild(document.createTextNode(str.slice(last, m.index)));
        const a = el('a', { class: 'agent-file-link', title: 'Open in ClawDoc' }, m[0]);
        a.addEventListener('click', (ev) => { ev.preventDefault(); selectDoc(full); });
        frag.appendChild(a);
        last = m.index + m[0].length;
      }
      if (last > 0) {
        if (last < str.length) frag.appendChild(document.createTextNode(str.slice(last)));
        node.parentNode.replaceChild(frag, node);
      }
    }
  }

  // ---- tool cards ----
  const TOOL_ICONS = {
    read: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    bash: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    task: '<rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/>',
    web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/>',
    todo: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    wrench: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.1 2.1-2.8-.7-.7-2.8z"/>',
  };
  function toolIconKey(name) {
    const n = (name || '').toLowerCase();
    if (n === 'read' || n === 'notebookread') return 'read';
    if (n === 'edit' || n === 'write' || n === 'multiedit' || n === 'notebookedit') return 'edit';
    if (n === 'bash' || n === 'bashoutput' || n === 'killshell') return 'bash';
    if (n === 'grep' || n === 'glob') return 'search';
    if (n === 'task' || n === 'agent') return 'task';
    if (n === 'webfetch' || n === 'websearch') return 'web';
    if (n === 'todowrite') return 'todo';
    return 'wrench';
  }
  function toolSummary(name, input) {
    if (!input) return '';
    const n = (name || '').toLowerCase();
    if (input.file_path) return input.file_path;
    if (n === 'bash') return input.command || '';
    if (n === 'grep') return input.pattern || '';
    if (n === 'glob') return input.pattern || '';
    if (n === 'task') return input.description || input.subagent_type || '';
    if (n === 'webfetch') return input.url || '';
    if (n === 'websearch') return input.query || '';
    try { return JSON.stringify(input).slice(0, 120); } catch { return ''; }
  }
  function agToolCard(s, block) {
    const name = block.name || 'tool';
    const ico = TOOL_ICONS[toolIconKey(name)] || TOOL_ICONS.wrench;
    const card = el('div', { class: 'tool-card running' });
    const head = el('div', { class: 'tool-card-head' }, [
      el('span', { class: 'tool-ico', html: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + ico + '</svg>' }),
      el('span', { class: 'tool-name' }, name),
      el('span', { class: 'tool-summary' }, toolSummary(name, block.input)),
      el('span', { class: 'tool-chevron', html: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>' }),
    ]);
    const bodyEl = el('div', { class: 'tool-card-body' });
    const diff = agBuildDiff(name, block.input);
    if (diff) {
      const host = el('div', { class: 'tool-diff' });
      bodyEl.appendChild(host);
      try { new window.Diff2HtmlUI(host, diff, { drawFileList: false, matching: 'lines', outputFormat: 'line-by-line' }).draw(); }
      catch { host.remove(); }
    } else {
      let inputStr = '';
      try { inputStr = JSON.stringify(block.input, null, 1); } catch {}
      if (inputStr && inputStr !== '{}') bodyEl.appendChild(el('div', { class: 'tool-input' }, inputStr));
    }
    head.addEventListener('click', () => card.classList.toggle('open'));
    card.appendChild(head);
    card.appendChild(bodyEl);
    if (block.id) s.toolCards[block.id] = { card, bodyEl, name };
    agAppend(s, card);
    s.activeAssistant = null; // a tool ends the current text bubble
  }
  function agAttachResult(s, toolUseId, content, isError) {
    const ref = s.toolCards[toolUseId];
    if (!ref) return;
    ref.card.classList.remove('running');
    if (isError) ref.card.classList.add('error');
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) text = content.map(c => (c && c.type === 'text') ? c.text : (typeof c === 'string' ? c : '')).join('\n');
    else if (content != null) { try { text = JSON.stringify(content, null, 1); } catch { text = String(content); } }
    const MAX = 4000;
    const truncated = text.length > MAX;
    const shown = truncated ? text.slice(0, MAX) : text;
    const result = el('div', { class: 'tool-result' + (isError ? ' is-error' : '') });
    const rhead = el('div', { class: 'tool-result-head' }, (isError ? '⚠ result' : 'result') + ' (' + text.split('\n').length + ' lines)');
    const rbody = el('div', { class: 'tool-result-body' }, shown);
    if (truncated) rbody.appendChild(el('div', { class: 'tool-result-more' }, '… ' + (text.length - MAX) + ' more chars truncated'));
    rhead.addEventListener('click', () => result.classList.toggle('open'));
    result.appendChild(rhead);
    result.appendChild(rbody);
    ref.bodyEl.appendChild(result);
  }

  // Build a unified-diff string for Edit/Write so diff2html can render it.
  function agBuildDiff(name, input) {
    const n = (name || '').toLowerCase();
    if (!input) return '';
    const file = input.file_path || 'file';
    const mk = (oldS, newS) => {
      const o = (oldS == null || oldS === '') ? [] : String(oldS).split('\n');
      const nw = (newS == null || newS === '') ? [] : String(newS).split('\n');
      const oStart = o.length ? 1 : 0;
      const nStart = nw.length ? 1 : 0;
      const head = '--- a/' + file + '\n+++ b/' + file +
        '\n@@ -' + oStart + ',' + o.length + ' +' + nStart + ',' + nw.length + ' @@\n';
      const lines = o.map(l => '-' + l).concat(nw.map(l => '+' + l));
      return head + lines.join('\n') + '\n';
    };
    if (n === 'edit') return mk(input.old_string, input.new_string);
    if (n === 'write') return mk('', input.content);
    if (n === 'multiedit' && Array.isArray(input.edits)) {
      return input.edits.map(e => mk(e.old_string, e.new_string)).join('\n');
    }
    return '';
  }

  // ---- thinking + todos ----
  function agThinking(s, text) {
    if (!text) return;
    const block = el('div', { class: 'thinking-block collapsed' });
    const toggle = el('div', { class: 'tb-toggle' }, '✦ thinking');
    const body = el('div', { class: 'tb-text' }, text);
    toggle.addEventListener('click', () => block.classList.toggle('collapsed'));
    block.appendChild(toggle);
    block.appendChild(body);
    agAppend(s, block);
    s.activeAssistant = null;
  }
  function agTodos(s, input) {
    const todos = (input && input.todos) || [];
    if (!todos.length) return;
    const list = el('div', { class: 'todo-list' }, el('div', { class: 'todo-list-title' }, 'Todos'));
    for (const t of todos) {
      const box = t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐';
      list.appendChild(el('div', { class: 'todo-item ' + (t.status || '') }, [
        el('span', { class: 'ti-box' }, box),
        el('span', {}, t.content || ''),
      ]));
    }
    agAppend(s, list);
    s.activeAssistant = null;
  }

  // ---- inline permission prompt (defensive — fires only if the CLI asks) ----
  function agPermPrompt(s, reqId, toolName, input) {
    const box = el('div', { class: 'perm-prompt' });
    box.appendChild(el('div', { class: 'perm-title' }, 'Allow ' + (toolName || 'tool') + '?'));
    let detail = '';
    try { detail = JSON.stringify(input).slice(0, 240); } catch {}
    if (detail) box.appendChild(el('div', { class: 'perm-detail' }, detail));
    const decide = (decision) => {
      if (s.ws && s.ws.readyState === 1) {
        s.ws.send(JSON.stringify({ t: 'permission', requestId: reqId, decision }));
      }
      box.classList.add('answered');
      box.appendChild(el('div', { class: 'perm-detail' }, '→ ' + decision));
    };
    const actions = el('div', { class: 'perm-actions' }, [
      el('button', { class: 'perm-allow', onclick: () => decide('allow') }, 'Allow'),
      el('button', { class: 'perm-deny', onclick: () => decide('deny') }, 'Deny'),
    ]);
    box.appendChild(actions);
    agAppend(s, box);
  }

  // ---- event dispatch ----
  function agHandleEvent(s, ev) {
    if (!ev || !ev.type) return;
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (ev.session_id) { s.sessionId = ev.session_id; agPersist(); }
      if (ev.model) s.model = ev.model;
      if (ev.permissionMode) s.mode = ev.permissionMode;
      return;
    }
    if (ev.type === 'rate_limit_event') return;
    if (ev.type === 'control_request' && ev.request && ev.request.subtype === 'can_use_tool') {
      agPermPrompt(s, ev.request_id, ev.request.tool_name, ev.request.input);
      return;
    }
    if (ev.type === 'assistant') {
      const blocks = (ev.message && ev.message.content) || [];
      for (const b of blocks) {
        if (b.type === 'thinking') agThinking(s, b.thinking);
        else if (b.type === 'text') agAssistantText(s, b.text);
        else if (b.type === 'tool_use') {
          if ((b.name || '').toLowerCase() === 'todowrite') agTodos(s, b.input);
          else agToolCard(s, b);
        }
      }
      return;
    }
    if (ev.type === 'user') {
      const blocks = (ev.message && ev.message.content) || [];
      for (const b of blocks) {
        if (b && b.type === 'tool_result') {
          agAttachResult(s, b.tool_use_id, b.content, b.is_error === true);
        }
      }
      return;
    }
    if (ev.type === 'result') {
      agEndTurn(s);
      if (ev.session_id) { s.sessionId = ev.session_id; agPersist(); }
      const denials = ev.permission_denials || [];
      if (denials.length) agDenialNotice(s, denials, !!ev.is_error);
      if (ev.is_error) agSystem(s, 'Turn ended with an error' + (ev.subtype ? ' (' + ev.subtype + ')' : ''), true);
      return;
    }
  }

  function agAssistantText(s, text) {
    // Skip empty / whitespace-only text blocks (Claude emits these between tool
    // calls; rendered they became tiny empty bubbles).
    if (text == null || !String(text).trim()) return;
    s.activeText = text;
    const body = agMarkdownBody(text, s);
    const msg = el('div', { class: 'msg msg-assistant' }, body);
    s.activeAssistant = msg;
    agAppend(s, msg);
  }

  function agUserBubble(s, text) {
    agAppend(s, el('div', { class: 'msg msg-user' }, el('div', { class: 'msg-body' }, text)));
  }

  function agSystem(s, text, isError) {
    agAppend(s, el('div', { class: 'msg msg-system' + (isError ? ' error' : '') },
      el('div', { class: 'msg-body' }, text)));
  }

  // Strip agent-injected wrappers so a restored user prompt reads cleanly.
  function cleanUserText(t) {
    return String(t || '')
      .replace(/<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/g, '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
      .replace(/<command-[a-z-]+>[\s\S]*?<\/command-[a-z-]+>/g, '')
      .replace(/<local-command-[a-z-]+>[\s\S]*?<\/local-command-[a-z-]+>/g, '')
      .replace(/\[Image[^\]]*\]/g, '')
      .trim();
  }

  // One clear, actionable card when Claude was blocked from using a tool.
  // `turnFailed` = the turn itself ended with is_error. When false (the common
  // case), Claude usually worked around the denied tool, so an automatic
  // resend would duplicate work already done — offer plain "Allow" and hide
  // the retry button by default.
  function agDenialNotice(s, denials, turnFailed) {
    const tools = [...new Set(denials.map(d => d.tool_name).filter(Boolean))];
    if (!tools.length) tools.push('a tool');
    const list = tools.join(', ');
    const many = tools.length > 1;
    const box = el('div', { class: 'perm-prompt' });
    box.appendChild(el('div', { class: 'perm-title' }, '✋ Claude needs permission to use ' + list));
    box.appendChild(el('div', { class: 'perm-detail' }, turnFailed
      ? ('The turn failed because ' + (many ? 'these tools were' : 'this tool was') + ' blocked. Allow and retry to finish.')
      : ('This panel can’t show a live approval prompt, so ' + (many ? 'these tools were' : 'this tool was') +
         ' blocked mid-turn. Claude may have worked around it — allow ' + (many ? 'them' : 'it') +
         ' for this session so the next turn goes through, or retry now if the task isn’t done.')));

    const grantAllow = () => {
      s.allowedTools = dedupeTools(s.allowedTools.concat(tools));
      agPersist();
      // Hand the grant to the CLI, which only reads it when it starts.
      agApplyAllowlist(s);
    };
    const doRetry = () => {
      agApplyAllowlist(s);
      if (s.lastUserText) agSendText(s, s.lastUserText);
    };

    // Primary "Allow" — grants the tool for this session; does NOT resend the
    // last prompt (that was the bug causing duplicate work when a turn had
    // already completed despite the denial).
    const allowBtn = el('button', { class: 'perm-allow' }, 'Allow ' + list);
    allowBtn.addEventListener('click', () => {
      grantAllow();
      box.classList.add('answered');
      box.appendChild(el('div', { class: 'perm-detail' },
        '→ allowed for this session. Send another message or click Retry if the task isn’t finished.'));
    });

    // Retry — only meaningful when Claude actually needed the tool to finish.
    // Auto-primary when the turn failed; secondary otherwise.
    const retryBtn = el('button', { class: turnFailed ? 'perm-allow' : 'perm-retry' },
      turnFailed ? 'Allow & retry' : 'Allow & retry anyway');
    retryBtn.addEventListener('click', () => {
      grantAllow();
      box.classList.add('answered');
      box.appendChild(el('div', { class: 'perm-detail' }, '→ allowed: ' + list + '. Retrying…'));
      doRetry();
    });

    const dismiss = el('button', { class: 'perm-deny' }, 'Not now');
    dismiss.addEventListener('click', () => box.classList.add('answered'));

    // Order: when the turn failed, put retry first (it's what the user needs).
    // When it succeeded, put plain Allow first so it's the safer default.
    const actions = turnFailed ? [retryBtn, allowBtn, dismiss] : [allowBtn, retryBtn, dismiss];
    box.appendChild(el('div', { class: 'perm-actions' }, actions));
    agAppend(s, box);
  }

  // A visible "Claude is working…" row pinned to the bottom of the session's log.
  function agShowWorking(s) {
    if (s.working) return;
    s.working = el('div', { class: 'agent-working' }, [
      el('span', { class: 'aw-dots', html: '<span></span><span></span><span></span>' }),
      el('span', { class: 'aw-label' }, 'Claude is working…'),
    ]);
    agClearEmpty(s);
    s.log.appendChild(s.working);
    agScroll(s, true);
  }
  function agHideWorking(s) {
    if (s.working) { s.working.remove(); s.working = null; }
  }
  function agBumpWorking(s) {
    if (s.working && s.working.parentNode) s.log.appendChild(s.working);
  }

  function agStartTurn(s) {
    s.running = true;
    s.stopping = false;
    s.started = true;
    agShowWorking(s);
    if (s === AS()) {
      agent.running = true;
      const btn = $('#agent-submit');
      if (btn) { btn.classList.add('is-running'); btn.title = 'Stop (interrupt the current turn)'; }
      setFooter('working…', 'run');
    }
    agRenderTabs();
  }
  function agEndTurn(s) {
    s.running = false;
    agHideWorking(s);
    // A grant made mid-turn waits here so it doesn't interrupt the turn.
    if (s.allowlistDirty) agApplyAllowlist(s);
    if (s === AS()) {
      agent.running = false;
      const btn = $('#agent-submit');
      if (btn) { btn.classList.remove('is-running'); btn.title = 'Send (Enter)'; }
      setFooter('ready · ' + (s.model || '') + ' · ' + (MODE_LABELS[s.mode] || s.mode));
    }
    agRenderTabs();
    agPersist();
    if (s.queued) {
      const q = s.queued;
      s.queued = '';
      agSendText(s, q);
    }
  }

  // ---- transport (one WebSocket per session) ----
  function connectAgent(s) {
    if (s.ws && s.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const params = new URLSearchParams();
    // A bound/restored tab pins its own cwd; a fresh tab binds to the current
    // selection on first connect.
    if (s.cwd) params.set('cwd', s.cwd);
    else if (state.currentDoc) params.set('docPath', state.currentDoc.path);
    else if (state.currentFolder) params.set('folderPath', state.currentFolder);
    params.set('mode', s.mode);
    if (s.sessionId) params.set('resume', s.sessionId);
    if (s.allowedTools.length) params.set('allow', s.allowedTools.join(','));

    if (!s.sessionWorkspace) {
      const sel = state.currentDoc ? state.currentDoc.path
                : state.currentFolder ? state.currentFolder : '';
      s.sessionWorkspace = splitWorkspacePath(sel).workspace
        || (state.index && state.index.roots && state.index.roots[0] && state.index.roots[0].name) || '';
    }
    if (s === AS()) updateAgentContext();

    const ws = new WebSocket(proto + location.host + '/agent?' + params.toString());
    s.ws = ws;
    agStatus(s, 'connecting…');
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'started') { s.cwd = m.cwd || s.cwd; if (!s.running) agStatus(s, 'connecting…'); }
      else if (m.t === 'event') agHandleEvent(s, m.ev);
      else if (m.t === 'error') { agSystem(s, m.message, true); agEndTurn(s); }
      else if (m.t === 'exit') {
        if (s.recycling) {
          // We closed this one on purpose to pick up a new allowlist; the next
          // message resumes the same Claude session.
          agEndTurn(s); agStatus(s, 'ready');
          return;
        }
        if (s.stopping) {
          s.stopping = false;
          agSystem(s, 'Stopped. Send another message to continue.');
        } else {
          agSystem(s, 'Session ended (code ' + (m.code == null ? '?' : m.code) + '). Send a message to resume, or click Restart.', m.code !== 0 && m.code != null);
        }
        agEndTurn(s); agStatus(s, 'ready');
      }
    };
    ws.onclose = () => {
      s.recycling = false;
      if (s.ws === ws) { s.ws = null; if (s.running) agEndTurn(s); }
    };
    ws.onerror = () => agStatus(s, 'connection error', 'error');
  }

  function agSendText(s, text) {
    const t = (text || '').trim();
    if (!t) return;
    s.lastUserText = t;
    s.started = true;
    if (!s.ws || s.ws.readyState !== 1) connectAgent(s);
    const fire = () => {
      s.ws.send(JSON.stringify({ t: 'input', text: t }));
      agUserBubble(s, t);
      agStartTurn(s);
      if (s.title === 'New chat') { s.title = t.replace(/\s+/g, ' ').slice(0, 40); agRenderTabs(); agPersist(); }
    };
    if (s.ws.readyState === 1) fire();
    else s.ws.addEventListener('open', fire, { once: true });
  }

  function agSendFromComposer() {
    const s = AS();
    if (!s) return;
    const ta = $('#agent-input');
    const text = ta.value;
    if (!text.trim()) return;
    ta.value = '';
    autoGrowAgentInput();
    if (s.running) {
      // queue the next turn until the current one finishes
      s.queued = (s.queued ? s.queued + '\n' : '') + text.trim();
      setFooter('queued — will send after this turn', 'run');
      agUserBubble(s, text.trim());
      return;
    }
    agSendText(s, text);
  }

  function agStop() {
    const s = AS();
    if (!s) return;
    s.stopping = true;   // so the resulting exit reads as a deliberate stop
    if (s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify({ t: 'interrupt' }));
    agStatus(s, 'stopping…', 'run');
  }

  const AGENT_INPUT_MAX = 160;
  function autoGrowAgentInput() {
    const ta = $('#agent-input');
    if (!ta) return;
    ta.style.height = 'auto';
    const needed = ta.scrollHeight;
    ta.style.height = Math.min(AGENT_INPUT_MAX, needed) + 'px';
    ta.style.overflowY = needed > AGENT_INPUT_MAX ? 'auto' : 'hidden';
  }

  // ---- tab strip ----
  function agRenderTabs() {
    const strip = $('#agent-tabs');
    if (!strip) return;
    strip.innerHTML = '';
    for (const t of agent.tabs) {
      const chip = el('div', {
        class: 'agent-tab' + (t.id === agent.activeId ? ' active' : '') + (t.running ? ' running' : ''),
        title: t.title || 'New chat',
      });
      if (t.running) chip.appendChild(el('span', { class: 'agent-tab-dot' }));
      chip.appendChild(el('span', { class: 'agent-tab-label' }, t.title || 'New chat'));
      const x = el('button', { class: 'agent-tab-close', title: 'Close tab', 'aria-label': 'Close tab' }, '✕');
      x.addEventListener('click', (e) => { e.stopPropagation(); closeSession(t.id); });
      chip.appendChild(x);
      chip.addEventListener('click', () => switchSession(t.id));
      strip.appendChild(chip);
    }
    const add = el('button', { class: 'agent-tab-new', title: 'New chat', 'aria-label': 'New chat' }, '+');
    add.addEventListener('click', () => newSession());
    strip.appendChild(add);
  }

  function agShowActivePane() {
    const cont = $('#agent-log');
    if (!cont) return;
    for (const t of agent.tabs) {
      if (t.log.parentNode !== cont) cont.appendChild(t.log);
      t.log.style.display = (t.id === agent.activeId) ? 'flex' : 'none';
    }
  }

  function agReflectActive() {
    const s = AS();
    agent.running = !!(s && s.running);
    agShowActivePane();
    agRenderTabs();
    const modeSel = $('#agent-mode');
    if (modeSel && s) modeSel.value = s.mode;
    const btn = $('#agent-submit');
    if (btn) {
      btn.classList.toggle('is-running', !!(s && s.running));
      btn.title = (s && s.running) ? 'Stop (interrupt the current turn)' : 'Send (Enter)';
    }
    if (!s) setFooter('idle');
    else if (s.running) setFooter('working…', 'run');
    else if (s.started || s.sessionId) setFooter('ready · ' + (s.model || '') + ' · ' + (MODE_LABELS[s.mode] || s.mode));
    else setFooter('idle');
    updateAgentContext();
  }

  // ---- persistence (survives reloads; restored tabs lazy-load their transcript) ----
  // Primary window only — secondary windows (?w=1) keep their own ephemeral
  // conversation so two windows don't fight over the same persisted tab set.
  function agPersist() {
    if (state.isSecondary) return;
    try {
      localStorage.setItem(AGENT_TABS_KEY, JSON.stringify({
        seq: agent.seq,
        activeId: agent.activeId,
        tabs: agent.tabs.map(t => ({
          id: t.id, title: t.title, sessionId: t.sessionId,
          workspace: t.sessionWorkspace, cwd: t.cwd, mode: t.mode,
          model: t.model, started: t.started, allowedTools: t.allowedTools,
        })),
      }));
    } catch {}
  }
  function agRestorePersisted() {
    if (state.isSecondary) return false;
    let data;
    try { data = JSON.parse(localStorage.getItem(AGENT_TABS_KEY) || 'null'); } catch { data = null; }
    if (!data || !Array.isArray(data.tabs) || !data.tabs.length) return false;
    agent.seq = data.seq || 0;
    for (const t of data.tabs) {
      const s = makeSession({
        id: t.id, title: t.title, sessionId: t.sessionId, workspace: t.workspace,
        cwd: t.cwd, mode: t.mode, model: t.model, started: t.started,
        allowedTools: t.allowedTools,
        needsLoad: !!t.sessionId,
      });
      agSetEmpty(s);
      agent.tabs.push(s);
    }
    agent.activeId = (data.activeId && agent.tabs.some(x => x.id === data.activeId))
      ? data.activeId : agent.tabs[0].id;
    // Keep the id counter ahead of any restored id so new tabs never collide.
    agent.seq = Math.max(agent.seq, ...agent.tabs.map(t => parseInt(String(t.id).replace(/\D/g, ''), 10) || 0));
    return true;
  }

  // ---- session lifecycle (tabs) ----
  function newSession() {
    const s = makeSession({});
    agSetEmpty(s);
    agent.tabs.push(s);
    agent.activeId = s.id;
    agReflectActive();
    agPersist();
    setTimeout(() => { const ta = $('#agent-input'); if (ta) ta.focus(); }, 0);
    return s;
  }
  function switchSession(id) {
    if (id === agent.activeId) return;
    const s = agent.tabs.find(t => t.id === id);
    if (!s) return;
    agent.activeId = id;
    agReflectActive();
    agPersist();
    if (s.needsLoad && s.sessionId) agLoadTranscript(s);
    else agScroll(s, true);
    setTimeout(() => { const ta = $('#agent-input'); if (ta) ta.focus(); }, 0);
  }
  function closeSession(id) {
    const idx = agent.tabs.findIndex(t => t.id === id);
    if (idx < 0) return;
    const s = agent.tabs[idx];
    if (s.running && !confirm('This conversation is still running. Close it anyway?')) return;
    if (s.ws) { try { s.ws.close(); } catch {} }
    if (s.log.parentNode) s.log.parentNode.removeChild(s.log);
    agent.tabs.splice(idx, 1);
    if (!agent.tabs.length) { newSession(); return; }
    if (agent.activeId === id) {
      const next = agent.tabs[idx] || agent.tabs[idx - 1];
      agent.activeId = next.id;
      agReflectActive();
      const cur = AS();
      if (cur && cur.needsLoad && cur.sessionId) agLoadTranscript(cur);
    } else {
      agRenderTabs();
    }
    agPersist();
  }

  // ---- #61: restore / continue a past conversation ----
  async function agLoadTranscript(s) {
    if (!s.sessionId) return;
    s.needsLoad = false;
    agSetLoading(s);
    try {
      const r = await fetch('/agent/session?id=' + encodeURIComponent(s.sessionId));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      s.model = data.model || s.model;
      if (data.cwd) s.cwd = data.cwd;
      if (!s.sessionWorkspace && data.workspace) s.sessionWorkspace = data.workspace;
      agRenderTranscript(s, data.events || [], data.truncated);
      if (s === AS()) agReflectActive();
      agPersist();
    } catch (err) {
      s.log.innerHTML = '';
      agSystem(s, 'Could not load this conversation: ' + (err && err.message || err), true);
    }
  }

  function agRenderTranscript(s, events, truncated) {
    s.log.innerHTML = '';
    s.activeAssistant = null; s.activeText = ''; s.toolCards = {}; s.working = null;
    if (truncated) agSystem(s, 'Showing the most recent part of this conversation.');
    for (const ev of events) {
      if (!ev || !ev.message) continue;
      if (ev.type === 'assistant') {
        const blocks = ev.message.content || [];
        for (const b of blocks) {
          if (!b) continue;
          if (b.type === 'thinking') agThinking(s, b.thinking);
          else if (b.type === 'text') agAssistantText(s, b.text);
          else if (b.type === 'tool_use') {
            if ((b.name || '').toLowerCase() === 'todowrite') agTodos(s, b.input);
            else agToolCard(s, b);
          }
        }
      } else if (ev.type === 'user') {
        const c = ev.message.content;
        if (typeof c === 'string') { const t = cleanUserText(c); if (t) agUserBubble(s, t); }
        else if (Array.isArray(c)) {
          const results = c.filter(b => b && b.type === 'tool_result');
          if (results.length) results.forEach(rz => agAttachResult(s, rz.tool_use_id, rz.content, rz.is_error === true));
          else {
            const t = cleanUserText(c.filter(b => b && b.type === 'text').map(b => b.text || '').join('\n'));
            if (t) agUserBubble(s, t);
          }
        }
      }
    }
    if (!s.log.children.length) agSetEmpty(s);
    s.started = true;
    agScroll(s, true);
  }

  function agRelTime(ms) {
    const diff = Date.now() - ms;
    const sec = Math.round(diff / 1000);
    if (sec < 60) return 'just now';
    const min = Math.round(sec / 60);
    if (min < 60) return min + 'm ago';
    const hr = Math.round(min / 60);
    if (hr < 24) return hr + 'h ago';
    const day = Math.round(hr / 24);
    if (day < 30) return day + 'd ago';
    const mo = Math.round(day / 30);
    if (mo < 12) return mo + 'mo ago';
    return Math.round(mo / 12) + 'y ago';
  }

  function agRestoreSession(sess) {
    const existing = agent.tabs.find(t => t.sessionId === sess.id);
    if (existing) { switchSession(existing.id); return; }
    const s = makeSession({
      title: sess.title || 'Conversation',
      sessionId: sess.id,
      workspace: sess.workspace,
      cwd: sess.cwd,
      started: true,
      needsLoad: true,
    });
    agSetEmpty(s);
    agent.tabs.push(s);
    agent.activeId = s.id;
    agReflectActive();
    agPersist();
    agLoadTranscript(s);
  }

  async function agOpenHistory() {
    const overlay = el('div', { class: 'agent-history-overlay', 'data-term-theme': agent.theme });
    const modal = el('div', { class: 'agent-history-modal' });
    const searchInput = el('input', {
      type: 'search',
      class: 'agent-history-search',
      placeholder: 'Search past conversations…',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const head = el('div', { class: 'agent-history-head' }, [
      el('span', { class: 'agent-history-title' }, 'Past conversations'),
      searchInput,
      el('button', { class: 'agent-history-close', title: 'Close', 'aria-label': 'Close' }, '✕'),
    ]);
    const listWrap = el('div', { class: 'agent-history-list' }, el('div', { class: 'agent-history-empty' }, 'Loading…'));
    modal.appendChild(head);
    modal.appendChild(listWrap);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    const close = () => { try { overlay.remove(); } catch {} };
    head.querySelector('.agent-history-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    const onEsc = (e) => { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onEsc, true); } };
    document.addEventListener('keydown', onEsc, true);

    // Highlight every occurrence of the query inside a snippet so the match
    // is visible without the user re-scanning the text.
    function renderSnippet(text, q) {
      const container = el('div', { class: 'agent-history-item-preview' });
      if (!q) { container.textContent = text || ''; return container; }
      const src = text || '';
      const needle = q.toLowerCase();
      let i = 0;
      const lower = src.toLowerCase();
      while (i < src.length) {
        const idx = lower.indexOf(needle, i);
        if (idx === -1) { container.appendChild(document.createTextNode(src.slice(i))); break; }
        if (idx > i) container.appendChild(document.createTextNode(src.slice(i, idx)));
        const mark = el('mark', null, src.slice(idx, idx + needle.length));
        container.appendChild(mark);
        i = idx + needle.length;
      }
      return container;
    }

    function renderSessions(sessions, query) {
      listWrap.innerHTML = '';
      if (!sessions.length) {
        const msg = query
          ? 'No conversations match “' + query + '”.'
          : 'No past conversations found for these workspaces yet.';
        listWrap.appendChild(el('div', { class: 'agent-history-empty' }, msg));
        return;
      }
      for (const sess of sessions) {
        const row = el('div', { class: 'agent-history-item' });
        const bodyText = query ? (sess.snippet || sess.preview || '') : (sess.preview || '');
        const main = el('div', { class: 'agent-history-item-main' }, [
          el('div', { class: 'agent-history-item-title' }, sess.title || 'Conversation'),
          renderSnippet(bodyText, query),
        ]);
        const metaChildren = [
          el('span', { class: 'agent-history-item-ws' }, sess.workspace || ''),
          el('span', {}, agRelTime(sess.mtime)),
          el('span', {}, (sess.messages || 0) + ' turns'),
        ];
        if (query && sess.hits) {
          metaChildren.push(el('span', { class: 'agent-history-item-hits' }, sess.hits + ' hit' + (sess.hits === 1 ? '' : 's')));
        }
        const meta = el('div', { class: 'agent-history-item-meta' }, metaChildren);
        row.appendChild(main);
        row.appendChild(meta);
        row.addEventListener('click', () => { close(); document.removeEventListener('keydown', onEsc, true); agRestoreSession(sess); });
        listWrap.appendChild(row);
      }
    }

    // Prime with the recent-list; searches replace it on debounce.
    let currentQuery = '';
    let searchReq = 0;
    async function loadRecent() {
      currentQuery = '';
      try {
        const r = await fetch('/agent/sessions');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const sessions = (await r.json()).sessions || [];
        if (searchInput.value.trim()) return; // user has since typed a query
        renderSessions(sessions, '');
      } catch (err) {
        listWrap.innerHTML = '';
        listWrap.appendChild(el('div', { class: 'agent-history-empty' }, 'Could not load history: ' + (err && err.message || err)));
      }
    }
    async function runSearch(q) {
      const my = ++searchReq;
      currentQuery = q;
      listWrap.innerHTML = '';
      listWrap.appendChild(el('div', { class: 'agent-history-empty' }, 'Searching…'));
      try {
        const r = await fetch('/agent/search?q=' + encodeURIComponent(q));
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const data = await r.json();
        if (my !== searchReq) return; // superseded by a later keystroke
        renderSessions(data.sessions || [], q);
      } catch (err) {
        if (my !== searchReq) return;
        listWrap.innerHTML = '';
        listWrap.appendChild(el('div', { class: 'agent-history-empty' }, 'Search failed: ' + (err && err.message || err)));
      }
    }

    const debounced = debounce((q) => {
      if (!q) loadRecent();
      else runSearch(q);
    }, 180);
    searchInput.addEventListener('input', () => debounced(searchInput.value.trim()));

    loadRecent();
    setTimeout(() => { try { searchInput.focus(); } catch {} }, 0);
  }

  // ---- context / @-insert ----
  // The session can access every mounted workspace, so any selected file is
  // insertable: a path relative to the session's cwd root when it lives there,
  // an absolute path otherwise.
  function rootAbsPath(workspaceName) {
    const roots = (state.index && state.index.roots) || [];
    const r = roots.find(x => x.name === workspaceName);
    return r ? r.path : '';
  }
  function agentInsertInfo() {
    const full = state.currentDoc ? state.currentDoc.path
               : state.currentFolder ? state.currentFolder : '';
    if (!full) return null;
    const isFolder = !state.currentDoc;
    const slash = isFolder ? '/' : '';
    // Absolute path is what actually gets inserted so cross-workspace refs
    // work regardless of the session's cwd. Display keeps the short prefixed
    // form so the context strip doesn't overflow; tooltip shows the full path.
    const abs = absolutePathOf(full);
    if (!abs) return null;
    return { insert: abs, display: full + slash, absDisplay: abs + slash };
  }
  function updateAgentContext() {
    const ctx = $('#agent-context');
    const insertBtn = $('#agent-insert');
    if (!ctx) return;
    const info = agentInsertInfo();
    if (!info) {
      ctx.textContent = '';
      ctx.removeAttribute('data-insertable');
      ctx.removeAttribute('title');
      if (insertBtn) { insertBtn.disabled = true; insertBtn.title = 'Select a file or folder in the tree first'; }
      return;
    }
    ctx.textContent = '@' + info.display;
    ctx.setAttribute('data-insertable', '1');
    ctx.title = 'Click to add “@' + (info.absDisplay || info.display) + '” to your message';
    if (insertBtn) { insertBtn.disabled = false; insertBtn.title = 'Add “@' + (info.absDisplay || info.display) + '” to your message'; }
  }
  function agentInsertPath() {
    const info = agentInsertInfo();
    if (!info) return;
    const ta = $('#agent-input');
    const ins = '@' + info.insert + ' ';
    ta.value = ta.value + (ta.value && !ta.value.endsWith(' ') ? ' ' : '') + ins;
    ta.focus();
    autoGrowAgentInput();
  }

  // ---- theme ----
  function applyAgentTheme(name) {
    agent.theme = name === 'light' ? 'light' : 'dark';
    try { localStorage.setItem(AGENT_THEME_KEY, agent.theme); } catch {}
    const panel = $('#agent-panel');
    if (panel) panel.setAttribute('data-term-theme', agent.theme);
  }

  // ---- dual-dock bookkeeping ----
  function syncBothClaude() {
    const both = agent.open && chat.open;
    document.body.classList.toggle('both-claude', both);
    if (both) {
      const w = $('#agent-panel').getBoundingClientRect().width;
      document.body.style.setProperty('--agent-w', w + 'px');
    }
    syncClaudePin();
  }

  // ---- #64: pin/dock the Claude panel beside the editor ----
  // Unpinned (default) the panel floats over the editor as a drawer. Pinned, the
  // page content reflows to the left of the panel: body.claude-pinned +
  // --claude-dock-w (combined width of the open+pinned Claude panels) drive the
  // margin-right on .tabbar/.main (see style.css). State persists across reloads.
  const CLAUDE_PIN_KEY = 'clawdoc:claudePinned';
  function isClaudePinned() {
    try { return localStorage.getItem(CLAUDE_PIN_KEY) === '1'; } catch { return false; }
  }
  function syncClaudePin() {
    const pinned = isClaudePinned();
    let w = 0;
    if (pinned) {
      if (agent.open) { const p = $('#agent-panel'); if (p) w += p.getBoundingClientRect().width; }
      if (chat.open)  { const p = $('#chat-panel');  if (p) w += p.getBoundingClientRect().width; }
    }
    const active = pinned && w > 0;
    document.body.classList.toggle('claude-pinned', active);
    document.body.style.setProperty('--claude-dock-w', (active ? w : 0) + 'px');
  }
  function updatePinButtons() {
    const pinned = isClaudePinned();
    ['#agent-pin', '#chat-pin'].forEach(sel => {
      const b = $(sel);
      if (!b) return;
      b.classList.toggle('active', pinned);
      b.title = pinned ? 'Unpin — float over the editor' : 'Pin — dock beside the editor';
    });
  }
  function toggleClaudePin() {
    try { localStorage.setItem(CLAUDE_PIN_KEY, isClaudePinned() ? '0' : '1'); } catch {}
    updatePinButtons();
    syncClaudePin();
  }

  // ---- lifecycle ----
  function ensureAgent() {
    if (agent.initialized) return;
    agent.initialized = true;
    applyAgentTheme(agent.theme);
    // Lazy: don't spawn a claude process just because the panel opened — claude
    // stays silent until the first user message. Restore any persisted tabs; the
    // active one lazy-loads its transcript, others load when first activated.
    const restored = agRestorePersisted();
    if (!restored) {
      newSession();
    } else {
      agReflectActive();
      const s = AS();
      if (s && s.needsLoad && s.sessionId) agLoadTranscript(s);
    }
  }
  function openAgent() {
    agent.open = true;
    $('#agent-panel').classList.remove('hidden');
    if (getClaudeClient() === 'agent') $('#claude-toggle').classList.add('active');
    ensureAgent();
    updateAgentContext();
    syncBothClaude();
    setTimeout(() => { $('#agent-input') && $('#agent-input').focus(); }, 0);
  }
  function closeAgent() {
    agent.open = false;
    $('#agent-panel').classList.add('hidden');
    if (getClaudeClient() === 'agent') $('#claude-toggle').classList.remove('active');
    syncBothClaude();
  }
  function toggleAgent() { agent.open ? closeAgent() : openAgent(); }

  // Restart = reset the ACTIVE conversation (fresh Claude session, cleared log),
  // leaving other tabs untouched.
  function restartAgent() {
    const s = AS();
    if (!s) { newSession(); return; }
    if (s.ws) { try { s.ws.close(); } catch {} }
    s.ws = null;
    s.sessionId = '';
    s.running = false;
    s.stopping = false;
    s.model = '';
    s.started = false;
    s.needsLoad = false;
    s.toolCards = {};
    s.activeAssistant = null;
    s.activeText = '';
    s.queued = '';
    s.allowedTools = ['WebSearch', 'WebFetch'];
    s.allowlistDirty = false;
    s.working = null;
    s.title = 'New chat';
    agSetEmpty(s);
    agReflectActive();
    agPersist();
  }
  function isAgentFocused() {
    const p = $('#agent-panel');
    return p && p.contains(document.activeElement);
  }

  function initAgentResize() {
    const handle = $('#agent-resizer');
    const panel = $('#agent-panel');
    if (!handle || !panel) return;
    let startX = 0, startW = 0, dragging = false;
    handle.addEventListener('mousedown', (e) => {
      dragging = true; startX = e.clientX;
      startW = panel.getBoundingClientRect().width;
      document.body.style.cursor = 'ew-resize';
      // Disable iframe/embed pointer-events so the drag survives crossing a
      // deck/PDF/HTML iframe in the viewer.
      document.body.classList.add('resizing-split');
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const w = Math.max(380, Math.min(window.innerWidth - 200, startW + (startX - e.clientX)));
      panel.style.width = w + 'px';
      syncBothClaude();
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false; document.body.style.cursor = '';
      document.body.classList.remove('resizing-split');
      syncBothClaude();
    });
  }

  function initAgent() {
    // The topbar "Claude" button (#claude-toggle) routes here via toggleClaude
    // when the rich client is selected; no dedicated agent button anymore.
    $('#agent-close').addEventListener('click', closeAgent);
    $('#agent-restart').addEventListener('click', restartAgent);
    $('#agent-theme').addEventListener('click', () => applyAgentTheme(agent.theme === 'dark' ? 'light' : 'dark'));
    $('#agent-pin').addEventListener('click', toggleClaudePin);
    $('#agent-history').addEventListener('click', agOpenHistory);
    $('#agent-submit').addEventListener('click', () => { const s = AS(); (s && s.running) ? agStop() : agSendFromComposer(); });
    $('#agent-insert').addEventListener('click', agentInsertPath);
    $('#agent-context').addEventListener('click', () => { if ($('#agent-context').hasAttribute('data-insertable')) agentInsertPath(); });
    const modeSel = $('#agent-mode');
    modeSel.value = preferredAgentMode();
    modeSel.addEventListener('change', () => {
      // Persist the pick so newly opened chat tabs inherit this mode instead
      // of resetting to DEFAULT_AGENT_MODE every time.
      try { localStorage.setItem(AGENT_MODE_KEY, modeSel.value); } catch {}
      const s = AS();
      if (!s) return;
      s.mode = modeSel.value;
      // mode changes apply on the next session; restart to take effect now
      restartAgent();
    });
    const ta = $('#agent-input');
    ta.addEventListener('input', autoGrowAgentInput);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); agSendFromComposer(); }
    });
    initAgentResize();
  }

  // ---------- live reload (SSE from /api/events) ----------
  // Server watches the workspace roots via chokidar; on any change it
  // debounces, reindexes, and emits an `index-changed` event. We refetch
  // the index silently, then decide what to refresh in the viewer.
  const live = {
    es: null,
    retryMs: 1000,
    // Track inflight refetches so two events arriving close together don't
    // double-render the viewer. Events that land mid-refresh are coalesced
    // into the next pass rather than dropped — dropping one used to leave the
    // tree showing a stale index until something else forced a reload.
    refreshing: false,
    queued: false,
    pendingPaths: new Set(),
    connected: false,
    lastCatchUp: 0,
    retryTimer: null,
  };

  function connectLiveEvents() {
    if (live.retryTimer) { clearTimeout(live.retryTimer); live.retryTimer = null; }
    if (live.es) return;   // never stack two streams on one client
    try {
      const es = new EventSource('/api/events');
      live.es = es;
      es.addEventListener('open', () => {
        live.retryMs = 1000;
        // Reconnect after a drop (sleep, server restart, network blip): every
        // change made while the stream was down went unannounced, so resync
        // instead of waiting for the next one.
        if (live.connected) catchUpLive();
        live.connected = true;
      });
      es.addEventListener('index-changed', (ev) => handleIndexChanged(ev));
      es.addEventListener('index-error', (ev) => {
        let data; try { data = JSON.parse(ev.data); } catch {}
        console.warn('clawdoc: reindex failed', data);
      });
      es.addEventListener('git-changed', () => { gh.refresh(); });
      es.addEventListener('git-pushed',  () => { gh.refresh(); });
      es.addEventListener('git-error', (ev) => {
        let data; try { data = JSON.parse(ev.data); } catch {}
        console.warn('clawdoc: git error', data);
        gh.refresh();
      });
      es.onerror = () => {
        // EventSource auto-reconnects, but a fast retry loop spams the server
        // if the route disappears (e.g. user upgraded ClawDoc). Back off.
        try { es.close(); } catch {}
        live.es = null;
        live.retryMs = Math.min(live.retryMs * 2, 30000);
        live.retryTimer = setTimeout(connectLiveEvents, live.retryMs);
      };
    } catch (err) {
      console.warn('clawdoc: live updates unavailable', err);
    }
  }

  function handleIndexChanged(ev) {
    let data;
    try { data = JSON.parse(ev.data); } catch { data = { paths: [] }; }
    applyIndexChange(data.paths || []);
  }

  // Refetch the index and refresh whatever the viewer is showing. Serialized:
  // an event arriving mid-refresh queues another pass (with its paths merged)
  // so nothing is silently skipped.
  function applyIndexChange(paths) {
    for (const p of paths || []) live.pendingPaths.add(p);
    if (live.refreshing) { live.queued = true; return; }
    runIndexRefresh();
  }

  // Ask the server to look for changes its watcher may have missed (Google
  // Drive and network mounts often report none), and resync from the index
  // regardless. Called on reconnect and when the window regains focus.
  function catchUpLive() {
    const now = Date.now();
    if (now - live.lastCatchUp < 2000) return;
    live.lastCatchUp = now;
    fetch('/api/rescan', { method: 'POST' }).catch(() => {});
    applyIndexChange([]);
    // Don't sit out the remaining backoff when the user is right here.
    if (!live.es) { live.retryMs = 1000; connectLiveEvents(); }
  }

  async function runIndexRefresh() {
    live.refreshing = true;
    const changedPaths = new Set(live.pendingPaths);
    live.pendingPaths.clear();
    try {
      await indexRefreshPass(changedPaths);
    } catch (err) {
      console.warn('clawdoc: live refresh failed', err);
    } finally {
      live.refreshing = false;
      if (live.queued) { live.queued = false; setTimeout(runIndexRefresh, 0); }
    }
  }

  // One refresh pass. Throwing here is fine — runIndexRefresh's finally clears
  // the inflight flag, so a render error can't wedge live updates for good.
  async function indexRefreshPass(changedPaths) {
    // Capture pre-reload state so we can compare and restore scroll.
    const prevDoc = state.currentDoc;
    const prevFolder = state.currentFolder;
    const editingDoc = liveEditorDoc();
    const viewer = $('#viewer');
    const scrollTop = viewer ? viewer.scrollTop : 0;

    try {
      await loadIndex({ silent: true });
    } catch (err) {
      console.warn('clawdoc: silent reindex load failed', err);
      return;
    }

    // Drain any queued follow-ups (e.g. post-rename navigation). They run
    // against the freshly loaded index and may short-circuit the rest of the
    // handler when they navigate.
    if (typeof reindexFollowups !== 'undefined' && reindexFollowups.length) {
      const queue = reindexFollowups.splice(0);
      for (const fn of queue) {
        try { fn(); } catch (err) { console.warn('reindex follow-up failed', err); }
      }
    }

    // --- an editor is open: never tear it down ---
    // Any editor kind counts — markdown, plain text/code, spreadsheet, docx.
    // A reindex fires for every write in the workspace, and on Google Drive /
    // network mounts also for writes the sync daemon makes on its own, so
    // falling through to the read-only re-render below would drop the user out
    // of edit mode (and lose unsaved work) seconds after they started typing.
    if (editingDoc) {
      const fresh = state.docsByPath.get(editingDoc.path);
      if (!fresh) {
        showEditorStaleBanner({ deleted: true });
        return;
      }
      // The watcher fires for *every* write, including our own save. To avoid
      // flagging the user's own save as a foreign change, compare the freshly
      // indexed mtime against editingDoc.mtime (which doSave bumped to the
      // mtime the server returned). Equal → it was our write; ignore it.
      if (changedPaths.has(editingDoc.path) && fresh.mtime !== editingDoc.mtime) {
        // Unsaved work → ask. Nothing to lose → re-mount the same editor on the
        // fresh content, so the view stays current and edit mode survives.
        if (anyEditorDirty()) showEditorStaleBanner({ deleted: false });
        else await remountEditor(fresh);
      }
      return;
    }

    // --- viewing a doc ---
    if (prevDoc) {
      const stillExists = state.docsByPath.get(prevDoc.path);
      if (!stillExists) {
        renderEmpty(
          'This document was removed or renamed on disk.<br>' +
          '<code>' + escapeHtml(prevDoc.path) + '</code>'
        );
        state.currentDoc = null;
        return;
      }
      // If the current doc is in the changed set, re-render with cache-bust.
      // We also re-render if any sibling changed (folder listing affected).
      if (changedPaths.has(prevDoc.path)) {
        // Use the fresh doc object from the new index (mtime/size up to date).
        state.currentDoc = stillExists;
        await renderDoc(stillExists, '', { reload: true });
        // Restore approximate scroll position so the user doesn't lose place.
        if (viewer) viewer.scrollTop = scrollTop;
      }
      return;
    }

    // --- viewing a folder listing ---
    if (prevFolder !== undefined && prevFolder !== null) {
      // Always re-render the folder — adds/removes in it are common.
      try { renderFolder(prevFolder); } catch {}
      if (viewer) viewer.scrollTop = scrollTop;
    }
  }

  function showEditorStaleBanner(opts) {
    // Replace any existing banner before adding a new one. Scope the lookup to
    // the pane the editor lives in — in split view the companion pane has a
    // wrapper of its own.
    const host = (state.editorPane ? paneHostEl(state.editorPane) : $('#viewer'));
    const wrap = host && host.querySelector('.doc-edit, .sheet-frame-wrap, .docx-frame-wrap');
    if (!wrap) return;
    const existing = wrap.querySelector('.doc-edit-stale');
    if (existing) existing.remove();

    const banner = el('div', { class: 'doc-edit-stale' + (opts.deleted ? ' deleted' : '') });
    const msg = el('span', { class: 'doc-edit-stale-msg' },
      opts.deleted
        ? 'This file was deleted on disk. Your unsaved changes are still here.'
        : 'This file changed on disk while you were editing.'
    );
    banner.appendChild(msg);

    const actions = el('div', { class: 'doc-edit-stale-actions' });
    if (!opts.deleted) {
      const reloadBtn = el('button', { class: 'doc-edit-stale-reload' }, 'Reload from disk');
      reloadBtn.addEventListener('click', async () => {
        const doc = liveEditorDoc();
        if (!doc) return;
        if (anyEditorDirty() &&
            !(await uiConfirm('Discard your unsaved edits and reload from disk?', { title: 'Discard edits', kind: 'danger' }))) return;
        await remountEditor(state.docsByPath.get(doc.path) || doc);
      });
      actions.appendChild(reloadBtn);
    }
    const keepBtn = el('button', { class: 'doc-edit-stale-keep' }, opts.deleted ? 'Keep' : 'Keep my edits');
    keepBtn.addEventListener('click', () => banner.remove());
    actions.appendChild(keepBtn);
    banner.appendChild(actions);

    // The editor toolbar now lives in the topbar, so drop the stale-edit
    // banner at the top of the editor body.
    wrap.insertBefore(banner, wrap.firstChild);
  }

  // ---------- two-pane "midnight commander" mode ----------
  // Two independent file trees side by side, with drag-and-drop to move
  // files/folders between them. Each pane has its own expanded set + filter;
  // both panes are rebuilt from the same state.tree on every reindex/SSE
  // event. Drop targets are folder rows only (and the pane background, which
  // maps to the source workspace's root).

  function persistMcPanes() {
    try {
      localStorage.setItem('clawdoc.mcPanes', JSON.stringify({
        a: {
          expanded: Array.from(state.mcPanes.a.expanded),
          focused: state.mcPanes.a.focused || '',
          filter:  state.mcPanes.a.filter || '',
        },
        b: {
          expanded: Array.from(state.mcPanes.b.expanded),
          focused: state.mcPanes.b.focused || '',
          filter:  state.mcPanes.b.filter || '',
        },
      }));
      localStorage.setItem('clawdoc.mcLastFocusedPane', state.mcLastFocusedPane || 'a');
    } catch {}
  }

  // Track which row got the most recent click so spacebar knows which file
  // to preview when both panes have something focused.
  function setMcFocus(paneId, prefixedPath) {
    state.mcPanes[paneId].focused = prefixedPath;
    state.mcLastFocusedPane = paneId;
    persistMcPanes();
  }

  function applyMcMode() {
    document.body.classList.toggle('mc-on', !!state.mcMode);
    const btn = $('#mc-toggle');
    if (btn) btn.classList.toggle('active', !!state.mcMode);
    const panel = $('#mc-mode');
    if (panel) panel.classList.toggle('hidden', !state.mcMode);
    if (state.mcMode) renderMcMode();
  }

  function enterMcMode() {
    state.mcMode = true;
    try { localStorage.setItem('clawdoc.mcMode', '1'); } catch {}
    applyMcMode();
  }
  function exitMcMode() {
    state.mcMode = false;
    try { localStorage.setItem('clawdoc.mcMode', '0'); } catch {}
    applyMcMode();
  }
  function toggleMcMode() { state.mcMode ? exitMcMode() : enterMcMode(); }

  function renderMcMode() {
    if (!state.tree) return; // index not loaded yet
    renderMcPane('a');
    renderMcPane('b');
  }

  function renderMcPane(paneId) {
    const treeEl = document.querySelector(`[data-pane-tree="${paneId}"]`);
    if (!treeEl) return;
    treeEl.innerHTML = '';
    const pane = state.mcPanes[paneId];
    // Reflect the persisted filter into the input on first render.
    const filterInput = document.querySelector(`[data-pane-filter="${paneId}"]`);
    if (filterInput && filterInput.value !== (pane.filter || '')) {
      filterInput.value = pane.filter || '';
    }
    const filter = (pane.filter || '').trim().toLowerCase();
    // Drop target for the pane background = the source workspace's root.
    // We can't know the workspace at drop-time without inspecting the drag
    // payload, so we set destFolder to '' and let the server resolve it
    // against the source's workspace.
    attachMcDrop(treeEl, '');

    for (const child of sortedChildren(state.tree)) {
      const n = renderMcFolderNode(child, 0, paneId, filter);
      if (n) treeEl.appendChild(n);
    }
    // Root-level docs (rare in this codebase but handle them)
    for (const d of sortedTreeDocs(state.tree)) {
      const dn = renderMcDocNode(d, 0, paneId, filter);
      if (dn) treeEl.appendChild(dn);
    }
  }

  function mcFolderHasMatch(node, filter) {
    if (!filter) return true;
    if (node.name.toLowerCase().includes(filter)) return true;
    for (const d of node.docs) {
      if (d.name.toLowerCase().includes(filter)
        || (d.title && d.title.toLowerCase().includes(filter))) return true;
    }
    for (const ch of node.children.values()) {
      if (mcFolderHasMatch(ch, filter)) return true;
    }
    return false;
  }

  function renderMcFolderNode(node, depth, paneId, filter) {
    if (filter && !mcFolderHasMatch(node, filter)) return null;
    const pane = state.mcPanes[paneId];
    const hasContent = node.children.size > 0 || node.docs.length > 0;
    const isExpanded = pane.expanded.has(node.path) || !!filter;
    const isFocused = pane.focused === node.path;

    const tnode = el('div', { class: 'mctnode' + (isExpanded ? '' : ' collapsed') });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    const icon = el('span', { class: 'ticon', html: isExpanded ? ICON_FOLDER_OPEN : ICON_FOLDER });
    const name = el('span', { class: 'tname' }, node.name);
    const row = el('div', {
      class: 'mctrow folder-row' + (isFocused ? ' focused' : ''),
      'data-mc-path': node.path,
      'data-mc-kind': 'folder',
      draggable: node.path.includes('/') ? 'true' : 'false', // don't drag workspace roots
    }, [chev, icon, name]);

    row.addEventListener('click', () => {
      // Focus this folder (cheap row-class update, no full re-render).
      setMcFocus(paneId, node.path);
      document.querySelectorAll(`[data-pane-tree="${paneId}"] .mctrow.focused`)
        .forEach(r => r.classList.remove('focused'));
      row.classList.add('focused');
      // Single click also toggles expansion for non-empty folders — matches
      // the main tree's behavior.
      if (hasContent) toggleMcNode(paneId, node.path);
    });
    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      setMcFocus(paneId, node.path);
      showFolderContextMenu(node, ev.clientX, ev.clientY, { paneId });
    });

    attachMcDrag(row, node.path);
    attachMcDrop(row, node.path);

    tnode.appendChild(row);

    if (hasContent && isExpanded) {
      const children = el('div', { class: 'mctchildren' });
      for (const ch of sortedChildren(node)) {
        const cn = renderMcFolderNode(ch, depth + 1, paneId, filter);
        if (cn) children.appendChild(cn);
      }
      for (const d of sortedTreeDocs(node)) {
        const dn = renderMcDocNode(d, depth + 1, paneId, filter);
        if (dn) children.appendChild(dn);
      }
      tnode.appendChild(children);
    }
    return tnode;
  }

  function renderMcDocNode(doc, depth, paneId, filter) {
    if (filter && !docFilterMatches(doc, filter)) return null;
    const isFocused = state.mcPanes[paneId].focused === doc.path;
    const tnode = el('div', { class: 'mctnode leaf' });
    const chev = el('span', { class: 'tchev', html: ICON_CHEVRON });
    const icon = el('span', { class: 'ticon', html: docIcon(doc) });
    const displayText = state.treeShowFilenames ? doc.name : (doc.title || doc.name);
    const name = el('span', { class: 'tname' }, displayText);
    const row = el('div', {
      class: 'mctrow doc-row ' + docKindClass(doc) + (isFocused ? ' focused' : ''),
      title: docTooltip(doc),
      'data-mc-path': doc.path,
      'data-mc-kind': 'file',
      draggable: 'true',
    }, [chev, icon, name]);

    row.addEventListener('click', () => {
      setMcFocus(paneId, doc.path);
      // Cheap visual update — just toggle classes within this pane rather
      // than re-rendering the whole tree.
      document.querySelectorAll(`[data-pane-tree="${paneId}"] .mctrow.focused`)
        .forEach(r => r.classList.remove('focused'));
      row.classList.add('focused');
    });
    row.addEventListener('dblclick', () => {
      exitMcMode();
      selectDoc(doc.path);
    });
    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      // Right-click also focuses, so spacebar after dismissing the menu
      // previews the file the user just gestured at.
      setMcFocus(paneId, doc.path);
      showDocContextMenu(doc, ev.clientX, ev.clientY);
    });

    attachMcDrag(row, doc.path);

    tnode.appendChild(row);
    return tnode;
  }

  function toggleMcNode(paneId, folderPath) {
    const pane = state.mcPanes[paneId];
    if (pane.expanded.has(folderPath)) pane.expanded.delete(folderPath);
    else pane.expanded.add(folderPath);
    persistMcPanes();
    renderMcPane(paneId);
  }

  function expandAllInMcPane(paneId) {
    const pane = state.mcPanes[paneId];
    // Every folder in the index becomes expanded; matches main-tree behavior.
    pane.expanded = new Set(state.nodesByPath ? state.nodesByPath.keys() : ['']);
    persistMcPanes();
    renderMcPane(paneId);
  }

  function collapseAllInMcPane(paneId) {
    const pane = state.mcPanes[paneId];
    // Keep just the virtual root entry so workspace roots remain at top level
    // (collapsed, but visible) — matches the main tree's collapse-all.
    pane.expanded = new Set(['']);
    persistMcPanes();
    renderMcPane(paneId);
  }

  // #52 in two-pane mode — progressive collapse scoped to one pane, anchored at
  // the pane's focused folder (or a focused file's folder). Mirrors the main
  // tree's progressiveCollapse but reads/writes the pane's own expanded set and
  // a transient per-pane cursor; falls back to a blanket collapse when nothing
  // is focused.
  function mcProgressiveCollapse(paneId) {
    const pane = state.mcPanes[paneId];
    let focus = pane.focused || '';
    if (focus && state.docsByPath && state.docsByPath.has(focus)) {
      const f = state.docsByPath.get(focus).folder; // file focused -> its folder
      focus = (f && f !== '.') ? f : '';
    }
    if (!focus) { pane.collapseCursor = null; collapseAllInMcPane(paneId); return; }
    const mount = focus.split('/')[0]; // workspace root that owns the focus
    let cursor = pane.collapseCursor;
    if (!cursor || !(focus === cursor || focus.startsWith(cursor + '/'))) cursor = focus;
    for (const p of subtreePaths(cursor)) pane.expanded.delete(p);
    if (cursor === mount) { pane.expanded.add(mount); pane.collapseCursor = null; }
    else { pane.collapseCursor = dirname(cursor) || mount; }
    persistMcPanes();
    renderMcPane(paneId);
  }

  // #36 in two-pane mode — recursively expand/collapse a single folder's subtree
  // within one pane's expanded set (the context-menu "Expand/Collapse subtree").
  function mcExpandSubtree(paneId, folderPath) {
    const pane = state.mcPanes[paneId];
    pane.expanded.add(folderPath);
    for (const p of subtreePaths(folderPath)) pane.expanded.add(p);
    persistMcPanes();
    renderMcPane(paneId);
  }
  function mcCollapseSubtree(paneId, folderPath) {
    const pane = state.mcPanes[paneId];
    for (const p of subtreePaths(folderPath)) pane.expanded.delete(p);
    if (folderPath) pane.expanded.delete(folderPath);
    persistMcPanes();
    renderMcPane(paneId);
  }

  // ---- drag and drop wiring ----
  // Use a single in-memory drag payload alongside dataTransfer so we can
  // refuse cross-workspace drops at hover time (the path tells us the
  // workspace via its first segment).
  let mcDragPath = '';
  // The native drag image is a snapshot of the dragged element. Listing-pane
  // rows are full-width and tall, so the ghost ends up covering several rows
  // and you can't see where you're aiming. We render a compact, row-sized chip
  // instead and feed it to setDragImage. Kept around so dragend can remove it.
  let mcDragGhost = null;

  // The set of paths the current drag is moving — the whole selection when the
  // grabbed row is part of a multi-selection, else just that row (#38).
  let mcDragPaths = [];

  function makeDragGhost(prefixedPath, count) {
    const name = count > 1
      ? count + ' items'
      : (prefixedPath.split('/').pop() || prefixedPath);
    const ghost = el('div', { class: 'mc-drag-ghost' + (count > 1 ? ' mc-drag-ghost-multi' : '') }, name);
    // Must be in the DOM (and on-screen-ish) for setDragImage to snapshot it,
    // but pushed off the visible area so it never flashes.
    ghost.style.position = 'absolute';
    ghost.style.top = '-1000px';
    ghost.style.left = '-1000px';
    document.body.appendChild(ghost);
    return ghost;
  }

  function removeDragGhost() {
    if (mcDragGhost) {
      try { mcDragGhost.remove(); } catch {}
      mcDragGhost = null;
    }
  }

  function attachMcDrag(row, prefixedPath) {
    if (row.getAttribute('draggable') === 'false') return;
    row.addEventListener('dragstart', (ev) => {
      // Don't start a new drag while a move is still resolving (#46).
      if (fileOpsBusy()) { ev.preventDefault(); return; }
      mcDragPath = prefixedPath;
      // Drag the whole selection if this row is part of a multi-selection;
      // otherwise just this row (and make it the selection).
      if (selection.has(prefixedPath) && selection.size() > 1) {
        mcDragPaths = selection.list();
      } else {
        mcDragPaths = [prefixedPath];
      }
      ev.dataTransfer.effectAllowed = 'move';
      try { ev.dataTransfer.setData('text/x-clawdoc-path', prefixedPath); } catch {}
      // Plain-text fallback for browsers that don't accept the custom type.
      try { ev.dataTransfer.setData('text/plain', prefixedPath); } catch {}
      // Replace the bulky default snapshot with a small chip (count if >1).
      removeDragGhost();
      mcDragGhost = makeDragGhost(prefixedPath, mcDragPaths.length);
      try { ev.dataTransfer.setDragImage(mcDragGhost, 12, 12); } catch {}
      row.classList.add('mc-dragging');
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('mc-dragging');
      mcDragPath = '';
      mcDragPaths = [];
      removeDragGhost();
      // Clear any leftover drop highlights.
      document.querySelectorAll('.mc-drop-ok, .mc-drop-bad').forEach(e =>
        e.classList.remove('mc-drop-ok', 'mc-drop-bad'));
    });
  }

  function dropWorkspace(p) { return p ? p.split('/')[0] : ''; }
  // True if dropping `src` onto `destFolder` looks valid client-side. We still
  // let the server have final say.
  function mcDropAcceptable(src, destFolder) {
    if (!src) return false;
    if (src === destFolder) return false;
    // Don't drop into your own parent (no-op).
    const lastSlash = src.lastIndexOf('/');
    const srcParent = lastSlash > 0 ? src.slice(0, lastSlash) : '';
    if (srcParent === destFolder) return false;
    // Don't drop a folder into itself or a descendant.
    if (destFolder === src) return false;
    if (destFolder.startsWith(src + '/')) return false;
    return true;
  }

  function attachMcDrop(el, destFolderPath) {
    el.addEventListener('dragover', (ev) => {
      if (!mcDragPath) return;
      // For the blank pane background, dest = '' which resolves server-side
      // to the source's workspace root — accept those without checking.
      const ok = destFolderPath === ''
        ? !!mcDragPath
        : mcDropAcceptable(mcDragPath, destFolderPath);
      if (!ok) {
        ev.dataTransfer.dropEffect = 'none';
        el.classList.add('mc-drop-bad');
        el.classList.remove('mc-drop-ok');
        return;
      }
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
      el.classList.add('mc-drop-ok');
      el.classList.remove('mc-drop-bad');
    });
    el.addEventListener('dragleave', () => {
      el.classList.remove('mc-drop-ok', 'mc-drop-bad');
    });
    el.addEventListener('drop', (ev) => {
      el.classList.remove('mc-drop-ok', 'mc-drop-bad');
      ev.preventDefault();
      ev.stopPropagation();
      if (fileOpsBusy()) return; // a move is already in flight (#46)
      const src = mcDragPath
        || ev.dataTransfer.getData('text/x-clawdoc-path')
        || ev.dataTransfer.getData('text/plain');
      if (!src) return;
      // Move the whole drag set (selection-aware); fall back to the single src.
      const paths = (mcDragPaths.length ? mcDragPaths : [src])
        .filter(p => destFolderPath === '' || mcDropAcceptable(p, destFolderPath));
      if (!paths.length) return;
      if (paths.length === 1) mcMove(paths[0], destFolderPath);
      else mcMoveMany(paths, destFolderPath);
    });
  }

  // ---------- file preview (Quick-Look-style modal) ----------
  // Reachable from the doc context menu (always) and from spacebar in MC mode
  // (acts on the currently focused file in the last-focused pane). Renders
  // markdown via marked, HTML in a sandboxed iframe, PDF via <embed>, and
  // images directly. Closes on Esc, click backdrop, or spacebar (toggle).
  const preview = { open: false, currentPath: '' };
  // A docx preview mounts its own read-only SuperDoc instance (separate from
  // the main editor's _activeSuperdoc) so it must be torn down on close (#39).
  let _previewSuperdoc = null;
  // The split-view companion pane (#50) renders read-only via the same engine
  // and likewise owns its own docx instance, independent of both above.
  // ---------- split view (#50) ----------
  // Two side-by-side document panes: #viewer (left) and #split-pane-body
  // (right). Both render READ-ONLY by default (renderReadonlyInto); the active
  // pane is where tree-clicks land and where the single editor mounts when you
  // click Edit. At most one editor is ever alive (state.editorPane), so we never
  // pane-scope the editor singletons — editing simply "follows" the active pane.
  // Each pane owns its own read-only docx SuperDoc instance.
  const paneSuperdoc = { left: null, right: null };
  function disposePaneSuperdoc(pane) {
    if (paneSuperdoc[pane]) { try { paneSuperdoc[pane].destroy(); } catch {} paneSuperdoc[pane] = null; }
  }
  function otherPane(p) { return (p || state.split.active) === 'left' ? 'right' : 'left'; }
  function paneHostEl(pane) { return pane === 'right' ? $('#split-pane-body') : $('#viewer'); }
  function activeHostEl() { return state.split.on ? paneHostEl(state.split.active) : $('#viewer'); }
  function paneDoc(pane) { const p = state.split[pane + 'Path']; return p ? (state.docsByPath.get(p) || null) : null; }

  // The doc the live editor is holding, whichever kind is mounted (only one is
  // at a time), or null when nothing is being edited.
  function liveEditorDoc() {
    if (state.editor)      return state.editorDoc;
    if (state.codeEditor)  return state.codeEditorDoc;
    if (_activeUniver)     return _sheetDoc;
    if (_activeSuperdoc)   return _docxDoc;
    return null;
  }

  // Re-mount the live editor on the file's current content, staying in edit
  // mode. Used when the file changed on disk and there is nothing unsaved to
  // lose, so the user keeps editing instead of being bounced to read-only.
  async function remountEditor(doc) {
    if (!doc) return;
    const pane = state.editorPane;
    const host = pane ? paneHostEl(pane) : $('#viewer');
    if (!host) return;
    const kind = docKind(doc);
    disposeLiveEditor();
    host.innerHTML = '';
    const bust = '_ts=' + Date.now();
    if (kind === 'sheet') await renderSpreadsheet(doc, host, bust);
    else if (kind === 'docx') await renderDocx(doc, host, bust);
    else if (kind === 'text' || kind === 'html') await startEditingText(doc, host);
    else await startEditing(doc, host);
    if (pane) { state.editorPane = pane; applySplitLayout(); syncPaneOverlays(); }
  }

  function anyEditorDirty() {
    return (state.editor && isEditorDirty()) || isCodeEditorDirty() || isSheetDirty() || isDocxDirty();
  }
  // Dispose whichever single editor is currently live (any type).
  function disposeLiveEditor() {
    if (state.editor) destroyEditor();
    if (state.codeEditor) disposeCodeEditor();
    if (_activeUniver) disposeSpreadsheet();
    if (_activeSuperdoc) disposeSuperdoc();
  }

  function persistSplit() {
    if (state.isEmbed || state.suppressPersist) return;
    try {
      tabStore().setItem('clawdoc.split', JSON.stringify({
        on: state.split.on, ratio: state.split.ratio, active: state.split.active,
        leftPath: state.split.leftPath, rightPath: state.split.rightPath,
      }));
    } catch {}
  }

  function applySplitLayout() {
    const divider = $('#split-divider'), pane = $('#split-pane'), viewer = $('#viewer');
    const toggle = $('#split-toggle');
    if (toggle) toggle.classList.toggle('active', state.split.on);
    if (!divider || !pane || !viewer) return;
    if (state.split.on) {
      divider.classList.remove('hidden');
      pane.classList.remove('hidden');
      const r = Math.min(0.8, Math.max(0.2, state.split.ratio || 0.5));
      viewer.style.flex = r + ' 1 0';
      pane.style.flex = (1 - r) + ' 1 0';
      viewer.classList.toggle('pane-active', state.split.active === 'left');
      pane.classList.toggle('pane-active', state.split.active === 'right');
      const titleEl = $('#split-pane-title');
      if (titleEl) { const d = paneDoc('right'); titleEl.textContent = d ? (d.title || d.name) : '(empty)'; }
    } else {
      divider.classList.add('hidden');
      pane.classList.add('hidden');
      viewer.style.flex = '';
      pane.style.flex = '';
      viewer.classList.remove('pane-active');
      pane.classList.remove('pane-active');
    }
    syncPaneOverlays();
  }

  // An <iframe>/<embed> (HTML deck, PDF) swallows mouse events, so clicking such
  // a pane never reaches our pane-focus handler. Cover an INACTIVE iframe/embed
  // pane with a transparent overlay whose click activates the pane; the active
  // pane has no overlay, so its content is fully interactive.
  function syncPaneOverlays() {
    ['left', 'right'].forEach(pane => {
      const host = paneHostEl(pane);
      if (!host) return;
      let ov = host.querySelector(':scope > .pane-focus-overlay');
      const needs = state.split.on && state.split.active !== pane && !!host.querySelector(':scope > iframe, :scope > embed, :scope > .html-frame-wrap, :scope > .pdf-frame-wrap');
      if (needs && !ov) {
        ov = el('div', { class: 'pane-focus-overlay', title: 'Click to focus this pane' });
        ov.addEventListener('pointerdown', (e) => { e.preventDefault(); setActivePane(pane); });
        host.appendChild(ov);
      } else if (!needs && ov) {
        ov.remove();
      }
    });
  }

  // Render a pane's doc READ-ONLY into its host. Never touches the other pane.
  async function renderPaneReadonly(pane) {
    const host = paneHostEl(pane);
    disposePaneSuperdoc(pane);
    const d = paneDoc(pane);
    if (!d) {
      host.innerHTML = '';
      host.appendChild(el('div', { class: 'empty' },
        el('div', { class: 'empty-sub' }, 'Click a file in the tree to open it in this pane.')));
      return;
    }
    host.innerHTML = '<div class="preview-loading">Loading…</div>';
    await renderReadonlyInto(d, host, {
      setSuperdoc: (sd) => { paneSuperdoc[pane] = sd; },
      // Still wanted only if split is on, this doc is still assigned here, and
      // the pane hasn't since been switched into edit mode.
      isWanted: () => state.split.on && state.split[pane + 'Path'] === d.path && state.editorPane !== pane,
    });
    syncPaneOverlays();
  }

  // Focus a pane (click). Lightweight: no re-render — just move focus, sync the
  // breadcrumb/tree/context to that pane's doc.
  function setActivePane(pane) {
    if (!state.split.on || state.split.active === pane) return;
    state.split.active = pane;
    const d = paneDoc(pane);
    if (d) {
      state.currentDoc = d;
      state.currentFolder = d.folder === '.' ? '' : d.folder;
      renderTree();
    }
    applySplitLayout();
    renderBreadcrumb();
    persistSplit();
    if (typeof updateChatContext === 'function') updateChatContext();
    if (typeof updateAgentContext === 'function') updateAgentContext();
  }

  // Exit the editor in the current editor-pane back to a read-only view. Called
  // by the md/text Close buttons (heavy editors have no Close — you navigate
  // away). Assumes the caller already ran confirmDiscardEdits() (or there were
  // no unsaved changes).
  function exitEditor(doc) {
    if (state.split.on && state.editorPane) {
      const pane = state.editorPane;
      state.editorPane = null;
      renderPaneReadonly(pane);
      applySplitLayout();
      return;
    }
    const fresh = state.docsByPath.get(doc.path) || doc;
    renderDoc(fresh, '', { reload: true });
  }

  // The active pane's doc has an editor mounted (single-pane docx/sheet auto-edit
  // is off in split — everything opens read-only first, Edit mounts the editor).
  function editableKind(doc) {
    const k = docKind(doc);
    return k === 'markdown' || k === 'text' || k === 'docx' || k === 'sheet' || k === 'html';
  }
  // Mount the editor for the active pane's doc, guarding the OTHER pane's editor.
  async function editActivePane() {
    const pane = state.split.active;
    const d = paneDoc(pane);
    if (!d || !editableKind(d)) return;
    if (state.editorPane === pane) return; // already editing here
    // Cross-pane guard: the other pane has a live editor — offer to save.
    if (state.editorPane && state.editorPane !== pane) {
      const ok = await guardOtherPaneEditor();
      if (!ok) return;
    }
    const host = paneHostEl(pane);
    disposePaneSuperdoc(pane);
    host.innerHTML = '';   // clear the read-only render (heavy editors don't self-clear)
    state.editorPane = pane;
    const k = docKind(d);
    const bust = '_ts=' + Date.now();
    if (k === 'sheet') await renderSpreadsheet(d, host, bust);
    else if (k === 'docx') await renderDocx(d, host, bust);
    else if (k === 'text' || k === 'html') await startEditingText(d, host);
    else await startEditing(d, host);
    applySplitLayout();
    syncPaneOverlays();
  }
  // Save/Discard/Cancel the editor living in the non-active pane, then restore
  // that pane to a read-only view. Returns false if the user cancels.
  async function guardOtherPaneEditor() {
    const p = state.editorPane;
    if (!p) return true;
    if (anyEditorDirty()) {
      const choice = await uiChoice('Unsaved changes',
        'You have unsaved changes in the other pane. Save them before editing this one?',
        ['Save', 'Discard', 'Cancel']);
      if (!choice || choice === 'Cancel') return false;
      if (choice === 'Save' && state.editorSaveFn) { try { await state.editorSaveFn(); } catch {} }
    }
    disposeLiveEditor();
    state.editorPane = null;
    await renderPaneReadonly(p);
    return true;
  }

  // Topbar toggle: open split immediately (freeze current doc into the left
  // pane; right pane starts empty), or close it.
  function toggleSplit() {
    if (state.split.on) { closeSplit(); return; }
    openSplitNow();
  }
  async function openSplitNow() {
    // If the main viewer is mid-edit, guard before freezing it to read-only,
    // then fully dispose it (confirmDiscardEdits leaves a clean docx/sheet
    // editor mounted; we need it gone before rendering read-only).
    if ((state.editor || state.codeEditor || _activeUniver || _activeSuperdoc) && !confirmDiscardEdits()) return;
    disposeLiveEditor();
    state.editorPane = null;
    state.split.on = true;
    state.split.active = 'left';
    state.split.leftPath = state.currentDoc ? state.currentDoc.path : null;
    state.split.rightPath = null;
    applySplitLayout();
    await renderPaneReadonly('left');
    await renderPaneReadonly('right');
    renderBreadcrumb();
    persistSplit();
  }
  function closeSplit() {
    if (!state.split.on) return;
    if (state.editorPane) {
      if (!confirmDiscardEdits()) return;
      disposeLiveEditor();
      state.editorPane = null;
    }
    disposePaneSuperdoc('left');
    disposePaneSuperdoc('right');
    const keep = paneDoc(state.split.active) || state.currentDoc;
    state.split.on = false;
    const body = $('#split-pane-body'); if (body) body.innerHTML = '';
    applySplitLayout();
    // Restore the single-pane view with the active pane's doc.
    if (keep) { state.currentDoc = keep; renderDoc(keep, ''); }
    else { $('#viewer').innerHTML = ''; }
    renderBreadcrumb();
    persistSplit();
  }
  // Swap the two panes' documents (⇄).
  async function swapSplit() {
    if (!state.split.on) return;
    if (state.editorPane) {
      if (!confirmDiscardEdits()) return;
      disposeLiveEditor();
      state.editorPane = null;
    }
    const l = state.split.leftPath;
    state.split.leftPath = state.split.rightPath;
    state.split.rightPath = l;
    await renderPaneReadonly('left');
    await renderPaneReadonly('right');
    applySplitLayout();
    renderBreadcrumb();
    persistSplit();
  }
  // Open a specific doc into the split's right pane (from the tab context menu).
  async function openSplitWithDoc(doc) {
    if (!doc) return;
    if (!state.split.on) { await openSplitNow(); }
    state.split.rightPath = doc.path;
    state.split.active = 'right';
    state.currentDoc = doc;
    await renderPaneReadonly('right');
    applySplitLayout();
    renderBreadcrumb();
    persistSplit();
  }
  // On reindex: drop panes whose doc vanished, re-render the rest.
  function refreshSplitForTabs() {
    if (!state.split.on) return;
    ['left', 'right'].forEach(pane => {
      const p = state.split[pane + 'Path'];
      if (p && !state.docsByPath.has(p) && state.editorPane !== pane) {
        state.split[pane + 'Path'] = null;
        renderPaneReadonly(pane);
      }
    });
    applySplitLayout();
  }
  function restoreSplit() {
    let o = null;
    try { o = JSON.parse(tabStore().getItem('clawdoc.split') || 'null'); } catch {}
    if (!o) return;
    if (typeof o.ratio === 'number') state.split.ratio = o.ratio;
    if (o.on) {
      state.split.on = true;
      state.split.active = o.active === 'right' ? 'right' : 'left';
      state.split.leftPath = (o.leftPath && state.docsByPath.has(o.leftPath)) ? o.leftPath : null;
      state.split.rightPath = (o.rightPath && state.docsByPath.has(o.rightPath)) ? o.rightPath : null;
      applySplitLayout();
      renderPaneReadonly('left');
      renderPaneReadonly('right');
      renderBreadcrumb();
    }
  }
  function initSplitDivider() {
    const divider = $('#split-divider'), splitEl = $('#viewer-split');
    if (!divider || !splitEl) return;
    let activePointerId = null;
    const endDrag = () => {
      if (activePointerId === null) return;
      try { divider.releasePointerCapture(activePointerId); } catch {}
      activePointerId = null;
      divider.classList.remove('dragging');
      document.body.classList.remove('resizing-split');
      persistSplit();
    };
    divider.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !state.split.on) return;
      activePointerId = ev.pointerId;
      divider.setPointerCapture(ev.pointerId);
      divider.classList.add('dragging');
      document.body.classList.add('resizing-split');
      ev.preventDefault();
    });
    divider.addEventListener('pointermove', (ev) => {
      if (ev.pointerId !== activePointerId) return;
      const rect = splitEl.getBoundingClientRect();
      if (rect.width) {
        state.split.ratio = Math.min(0.8, Math.max(0.2, (ev.clientX - rect.left) / rect.width));
        applySplitLayout();
      }
      ev.preventDefault();
    });
    divider.addEventListener('pointerup', endDrag);
    divider.addEventListener('pointercancel', endDrag);
    divider.addEventListener('dblclick', () => { state.split.ratio = 0.5; applySplitLayout(); persistSplit(); });
  }

  function previewIsOpen() { return preview.open; }

  function disposePreviewSuperdoc() {
    if (!_previewSuperdoc) return;
    try { _previewSuperdoc.destroy(); } catch {}
    _previewSuperdoc = null;
  }

  function closePreview() {
    if (!preview.open) return;
    preview.open = false;
    preview.currentPath = '';
    disposePreviewSuperdoc();
    const modal = $('#preview-modal');
    if (modal) modal.classList.add('hidden');
    const body = $('#preview-body');
    if (body) body.innerHTML = ''; // unmount any iframe/embed so it stops loading
  }

  async function previewDoc(doc) {
    if (!doc) return;
    preview.open = true;
    preview.currentPath = doc.path;
    const modal = $('#preview-modal');
    const title = $('#preview-title');
    const sub = $('#preview-sub');
    const body = $('#preview-body');
    if (!modal || !body) return;

    title.textContent = doc.title || doc.name;
    const subBits = [];
    if (doc.date) subBits.push(doc.date);
    subBits.push(doc.path);
    subBits.push(formatSize(doc.size));
    sub.textContent = subBits.join('  ·  ');

    disposePreviewSuperdoc(); // tear down a prior docx preview before reusing the modal
    body.innerHTML = '<div class="preview-loading">Loading…</div>';
    modal.classList.remove('hidden');

    await renderReadonlyInto(doc, body, {
      setSuperdoc: (sd) => { _previewSuperdoc = sd; },
      isWanted: () => preview.open && preview.currentPath === doc.path,
    });
  }

  // Render a doc READ-ONLY into an arbitrary container — the shared engine
  // behind both the Quick-Look preview modal and the split-view companion pane
  // (#50). Every renderable type is handled with instances isolated from the
  // main editors (#39). opts.setSuperdoc(instance) hands the caller the docx
  // SuperDoc instance to own/dispose; opts.isWanted() guards the async docx
  // mount against the target being closed or replaced mid-load.
  async function renderReadonlyInto(doc, body, opts) {
    opts = opts || {};
    const setSuperdoc = opts.setSuperdoc || (() => {});
    const isWanted = opts.isWanted || (() => true);
    const ext = (doc.ext || '').toLowerCase();
    const bust = '_ts=' + Date.now();

    if (ext === 'html' || ext === 'htm') {
      const src = '/raw/' + doc.path.split('/').map(encodeURIComponent).join('/') + '?' + bust;
      const iframe = el('iframe', {
        class: 'preview-iframe',
        src,
        // allow-popups-to-escape-sandbox: links opened in a new tab must not
        // inherit this sandbox, or sites like YouTube refuse to load
        // (ERR_BLOCKED_BY_RESPONSE).
        sandbox: 'allow-same-origin allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads',
      });
      body.innerHTML = '';
      body.appendChild(iframe);
      return;
    }
    if (ext === 'pdf') {
      const src = '/file?path=' + encodeURIComponent(doc.path) + '&' + bust;
      const embed = el('embed', { class: 'preview-pdf', type: 'application/pdf', src });
      body.innerHTML = '';
      body.appendChild(embed);
      return;
    }
    if (['png','jpg','jpeg','gif','svg','webp'].includes(ext)) {
      const src = '/file?path=' + encodeURIComponent(doc.path) + '&' + bust;
      const img = el('img', { class: 'preview-img', src, alt: doc.name });
      body.innerHTML = '';
      body.appendChild(img);
      return;
    }

    // Spreadsheet (.csv/.xlsx) — render every sheet as a read-only HTML table
    // via SheetJS (already vendored). Lightweight and, crucially, independent
    // of the editable Univer viewer's single global instance (#39).
    if (isSheetExt(ext)) {
      try {
        await loadSheetJs();
        const XLSX = window.XLSX;
        const r = await fetch('/file?path=' + encodeURIComponent(doc.path) + '&' + bust, { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const wb = ext === 'csv'
          ? XLSX.read(await r.text(), { type: 'string' })
          : XLSX.read(new Uint8Array(await r.arrayBuffer()), { type: 'array' });
        const wrap = el('div', { class: 'preview-sheet' });
        wb.SheetNames.forEach((nm, i) => {
          if (wb.SheetNames.length > 1) wrap.appendChild(el('div', { class: 'preview-sheet-name' }, nm || ('Sheet' + (i + 1))));
          const holder = el('div', { class: 'preview-sheet-table' });
          holder.innerHTML = XLSX.utils.sheet_to_html(wb.Sheets[nm], { editable: false });
          wrap.appendChild(holder);
        });
        body.innerHTML = '';
        body.appendChild(wrap);
      } catch (err) {
        body.innerHTML = '';
        body.appendChild(el('div', { class: 'preview-error' }, 'Failed to load spreadsheet: ' + err.message));
      }
      return;
    }

    // Word document (.docx) — mount a read-only SuperDoc instance (viewing
    // mode) in its own host so the main editor's instance is untouched (#39).
    if (isDocxExt(ext)) {
      try {
        await loadSuperdocAssets();
        const SD = window.SuperDoc;
        if (typeof SD !== 'function') throw new Error('SuperDoc failed to load');
        const r = await fetch('/file?path=' + encodeURIComponent(doc.path) + '&' + bust, { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const buf = await r.arrayBuffer();
        const file = new File([buf], doc.name, { type: SD.DOCX || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
        const host = el('div', { class: 'preview-docx-host' });
        body.innerHTML = '';
        body.appendChild(host);
        // The caller may close/replace the target before SuperDoc finishes
        // loading; bail out (and dispose) if so.
        const sd = new SD({
          selector: host,
          documentMode: 'viewing',
          pagination: true,
          documents: [{ id: 'ro-' + doc.path, type: 'docx', data: file }],
        });
        if (isWanted()) setSuperdoc(sd);
        else { try { sd.destroy(); } catch {} }
      } catch (err) {
        body.innerHTML = '';
        body.appendChild(el('div', { class: 'preview-error' }, 'Failed to load document: ' + err.message));
      }
      return;
    }

    // Unsupported binary (no inline renderer) — a clean download/open card
    // rather than dumping raw bytes into a <pre> (#39).
    if (docKind(doc) === 'binary') {
      const card = el('div', { class: 'preview-nopreview' });
      card.appendChild(el('div', { class: 'preview-nopreview-title' }, 'No inline preview'));
      const e = ext ? '.' + ext : 'this';
      card.appendChild(el('div', { class: 'preview-nopreview-sub' },
        'ClawDoc can’t preview ' + e + ' files. Open or download it instead.'));
      const actions = el('div', { class: 'preview-nopreview-actions' });
      actions.appendChild(el('a', {
        class: 'nopreview-btn primary',
        href: '/file?path=' + encodeURIComponent(doc.path) + '&download=1',
        download: doc.name,
      }, 'Download'));
      const openBtn = el('button', { class: 'nopreview-btn' }, 'Open in default app');
      openBtn.addEventListener('click', () => {
        fetch('/api/open?path=' + encodeURIComponent(doc.path) + '&reveal=0').catch(() => {});
      });
      actions.appendChild(openBtn);
      card.appendChild(actions);
      body.innerHTML = '';
      body.appendChild(card);
      return;
    }

    // Default: markdown (and txt / unknown text) — fetch and render.
    try {
      const r = await fetch('/file?path=' + encodeURIComponent(doc.path) + '&' + bust, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const text = await r.text();
      const stripped = stripFrontMatter(text);
      const isMd = ext === 'md' || ext === 'markdown' || !ext;
      const wrap = el('div', { class: 'preview-md' });
      if (isMd && window.marked) {
        wrap.innerHTML = window.marked.parse(stripped, {
          gfm: true, breaks: false, headerIds: false, mangle: false,
        });
      } else {
        wrap.appendChild(el('pre', { class: 'preview-pre' }, stripped));
      }
      body.innerHTML = '';
      body.appendChild(wrap);
    } catch (err) {
      body.innerHTML = '';
      body.appendChild(el('div', { class: 'preview-error' }, 'Failed to load: ' + err.message));
    }
  }

  // Preview whatever's focused in the last-used pane. Dispatches by type:
  // file → content preview, folder → stats preview. No cross-pane fallback —
  // if the active pane has nothing focused, do nothing (user expects "what's
  // focused = what I see highlighted").
  function previewFocusedMcItem() {
    if (!state.mcMode) return false;
    const paneId = state.mcLastFocusedPane || 'a';
    const focused = state.mcPanes[paneId] && state.mcPanes[paneId].focused;
    if (!focused) return false;
    const doc = state.docsByPath.get(focused);
    if (doc) { previewDoc(doc); return true; }
    const node = state.nodesByPath && state.nodesByPath.get(focused);
    if (node) { previewFolder(node); return true; }
    // Stale path (file/folder was deleted or renamed) — clear it so the next
    // spacebar press doesn't re-trigger the same dead reference.
    state.mcPanes[paneId].focused = '';
    persistMcPanes();
    renderMcPane(paneId);
    return false;
  }

  function toggleMcPreview() {
    if (previewIsOpen()) { closePreview(); return; }
    previewFocusedMcItem();
  }

  // Walk a tree node and roll up totals so the folder preview can show
  // recursive stats. Cheap — runs over already-loaded index data.
  function computeFolderStats(node) {
    let folders = 0, docs = 0, totalSize = 0, latestMtime = 0;
    const byKind = { md: 0, html: 0, pdf: 0, sheet: 0, docx: 0, other: 0 };
    const visit = (n) => {
      for (const d of n.docs) {
        docs++;
        totalSize += d.size || 0;
        if (d.mtime && d.mtime > latestMtime) latestMtime = d.mtime;
        const ext = (d.ext || '').toLowerCase();
        if (ext === 'md' || ext === 'markdown') byKind.md++;
        else if (ext === 'html' || ext === 'htm') byKind.html++;
        else if (ext === 'pdf') byKind.pdf++;
        else if (ext === 'csv' || ext === 'xlsx') byKind.sheet++;
        else if (ext === 'docx') byKind.docx++;
        else byKind.other++;
      }
      for (const ch of n.children.values()) {
        folders++;
        visit(ch);
      }
    };
    visit(node);
    return { folders, docs, totalSize, byKind, latestMtime };
  }

  function previewFolder(node) {
    preview.open = true;
    preview.currentPath = node.path;
    const modal = $('#preview-modal');
    const title = $('#preview-title');
    const sub = $('#preview-sub');
    const body = $('#preview-body');
    if (!modal || !body) return;

    title.textContent = node.path || 'Workspace root';
    const stats = computeFolderStats(node);
    const subBits = [
      `${stats.folders} folder${stats.folders === 1 ? '' : 's'}`,
      `${stats.docs} doc${stats.docs === 1 ? '' : 's'}`,
      formatSize(stats.totalSize),
    ];
    if (stats.latestMtime) subBits.push('newest: ' + formatDateTime(stats.latestMtime));
    sub.textContent = subBits.join('  ·  ');

    // Body: a couple of summary rows + direct-children listing.
    body.innerHTML = '';
    const wrap = el('div', { class: 'preview-folder' });

    // Breakdown by file type
    const breakdown = el('div', { class: 'preview-folder-breakdown' });
    const kinds = [
      ['Markdown', stats.byKind.md],
      ['HTML',     stats.byKind.html],
      ['PDF',      stats.byKind.pdf],
      ['Sheets',   stats.byKind.sheet],
      ['Word',     stats.byKind.docx],
      ['Other',    stats.byKind.other],
    ];
    for (const [label, n] of kinds) {
      if (n === 0) continue;
      const chip = el('span', { class: 'preview-folder-chip' });
      chip.appendChild(el('strong', null, String(n)));
      chip.appendChild(el('span', null, ' ' + label));
      breakdown.appendChild(chip);
    }
    if (breakdown.children.length) wrap.appendChild(breakdown);

    // Direct-children listings: folders first, then docs (sorted by name).
    const immediateFolders = Array.from(node.children.values())
      .sort((a, b) => a.name.localeCompare(b.name));
    const immediateDocs = node.docs.slice()
      .sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name));

    if (immediateFolders.length) {
      wrap.appendChild(el('h3', { class: 'preview-folder-h' },
        `${immediateFolders.length} folder${immediateFolders.length === 1 ? '' : 's'} here`));
      const list = el('ul', { class: 'preview-folder-list' });
      for (const ch of immediateFolders) {
        const chStats = computeFolderStats(ch);
        const li = el('li', { class: 'preview-folder-row folder' });
        li.appendChild(el('span', { class: 'preview-folder-name' }, ch.name + '/'));
        li.appendChild(el('span', { class: 'preview-folder-meta' },
          `${chStats.docs} doc${chStats.docs === 1 ? '' : 's'} · ${formatSize(chStats.totalSize)}`));
        list.appendChild(li);
      }
      wrap.appendChild(list);
    }

    if (immediateDocs.length) {
      wrap.appendChild(el('h3', { class: 'preview-folder-h' },
        `${immediateDocs.length} doc${immediateDocs.length === 1 ? '' : 's'} here`));
      const list = el('ul', { class: 'preview-folder-list' });
      for (const d of immediateDocs) {
        const li = el('li', { class: 'preview-folder-row doc' });
        li.appendChild(el('span', { class: 'preview-folder-name' }, d.title || d.name));
        const metaBits = [];
        if (d.date) metaBits.push(d.date);
        metaBits.push(formatSize(d.size));
        li.appendChild(el('span', { class: 'preview-folder-meta' }, metaBits.join(' · ')));
        list.appendChild(li);
      }
      wrap.appendChild(list);
    }

    if (!immediateFolders.length && !immediateDocs.length) {
      wrap.appendChild(el('div', { class: 'preview-folder-empty' },
        'This folder is empty.'));
    }

    body.appendChild(wrap);
    modal.classList.remove('hidden');
  }

  async function mcMove(srcPath, destFolderPath) {
    const name = basename(srcPath);
    const destLabel = destFolderPath ? (basename(destFolderPath) || destFolderPath)
                                     : dropWorkspace(srcPath);
    // Spinner shows immediately; it carries the request + reindex lag.
    const toast = fileOpToast('Moving “' + name + '”…');
    // Lock further ops and optimistically drop the source row right away so it
    // doesn't linger until the reindex catches up (#46). Reverted on failure.
    beginFileOp();
    setMovePending([srcPath], true);
    refreshFileViews();
    try {
      const r = await fetch('/api/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ srcPath, destFolder: destFolderPath }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      if (data.unchanged) { setMovePending([srcPath], false); refreshFileViews(); toast.dismiss(); return; }
      setStatus('moved → ' + (destFolderPath || data.newPath.split('/')[0] + '/'), 'ok');
      const dest = destFolderPath || dropWorkspace(srcPath);
      // Expand the destination in both panes + main tree so the arrival lands
      // somewhere visible (rather than inside a still-collapsed folder).
      state.mcPanes.a.expanded.add(dest);
      state.mcPanes.b.expanded.add(dest);
      persistMcPanes();
      state.expanded.add(dest);
      // Optimistically apply the move to state.docs/state.tree so the item
      // shows up in the destination immediately. The eventual index-changed
      // SSE event will replace this with the authoritative reindexed state.
      setMovePending([srcPath], false);
      applyOptimisticMove(srcPath, data.newPath);
      refreshFileViews();
      pulseHighlightPath(data.newPath);
      // Undo = move the item from its new location back to its original parent.
      // A bare workspace name (no slash) means the original parent was the
      // workspace root; '' resolves to the source's workspace root server-side.
      const origParent = dirname(srcPath);
      const undoDest = origParent.includes('/') ? origParent : '';
      toast.success('Moved “' + name + '” to ' + destLabel, {
        actionLabel: 'Undo',
        onAction: () => mcMove(data.newPath, undoDest),
      });
    } catch (err) {
      // Revert the optimistic hide so the source row reappears.
      setMovePending([srcPath], false);
      refreshFileViews();
      setStatus('move failed', 'error');
      toast.error('Move failed: ' + err.message);
    } finally {
      endFileOp();
    }
  }

  // Batch move (#38) — client-side iteration over /api/move, one summary toast
  // with partial-failure reporting. Failed items are left where they are. Undo
  // reverses every item that actually moved, back to its original parent.
  async function mcMoveMany(paths, destFolderPath) {
    const destLabel = destFolderPath ? (basename(destFolderPath) || destFolderPath) : 'workspace root';
    const toast = fileOpToast('Moving ' + paths.length + ' items…');
    // Lock further ops and optimistically drop every source row up front (#46).
    // Each item is un-hidden again only if its own move fails.
    beginFileOp();
    setMovePending(paths, true);
    refreshFileViews();
    const moved = [];
    let failed = 0;
    try {
      for (const srcPath of paths) {
        try {
          const r = await fetch('/api/move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ srcPath, destFolder: destFolderPath }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
          if (!data.unchanged) {
            const origParent = dirname(srcPath);
            moved.push({ newPath: data.newPath, undoDest: origParent.includes('/') ? origParent : '' });
            // Apply the optimistic rewrite as each item succeeds so the panes
            // fill in incrementally — long batches feel responsive instead of
            // silent for their full duration.
            setMovePending([srcPath], false);
            applyOptimisticMove(srcPath, data.newPath);
          } else {
            setMovePending([srcPath], false); // no-op move — keep it visible
          }
        } catch { failed++; setMovePending([srcPath], false); } // revert this one
      }
    } finally {
      endFileOp();
      refreshFileViews(); // reflect any reverted rows immediately
      // Flash every landed item at once — clearer than per-item pulses during
      // a batch, and points the eye at the whole set that just arrived.
      for (const m of moved) pulseHighlightPath(m.newPath);
    }
    const dest = destFolderPath || '';
    if (dest) { state.expanded.add(dest); state.mcPanes.a.expanded.add(dest); state.mcPanes.b.expanded.add(dest); persistMcPanes(); }
    selection.clear();
    if (!moved.length && failed) { setStatus('move failed', 'error'); toast.error('Move failed: ' + failed + ' items'); return; }
    setStatus('moved ' + moved.length + (failed ? ' · ' + failed + ' failed' : ''), failed ? 'error' : 'ok');
    toast.success('Moved ' + moved.length + ' items to ' + destLabel + (failed ? ' · ' + failed + ' failed' : ''), {
      actionLabel: 'Undo',
      onAction: async () => { for (const m of moved) { try { await fetch('/api/move', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ srcPath: m.newPath, destFolder: m.undoDest }) }); } catch {} } },
    });
  }

  // ---------- tabs ----------
  function tabLabel(t) {
    if (t.docPath) {
      const d = state.docsByPath.get(t.docPath);
      if (d) return d.title || d.name;
      return t.docPath.split('/').pop();
    }
    if (t.folder) return t.folder.split('/').pop() || t.folder;
    return 'New tab';
  }

  function tabIconHtml(t) {
    if (t.docPath) {
      const d = state.docsByPath.get(t.docPath);
      if (d) {
        if (d.ext === 'pdf') return ICON_PDF;
        if (d.ext === 'html' || d.ext === 'htm') return ICON_HTML;
        return ICON_MD;
      }
    }
    return ICON_FOLDER;
  }

  function renderTabs() {
    if (state.isEmbed) return;
    const bar = $('#tabs');
    bar.innerHTML = '';
    for (const t of state.tabs) {
      const tab = el('div', {
        class: 'tab' + (t.id === state.activeTabId ? ' active' : ''),
        dataset: { tabId: t.id },
        title: tabLabel(t),
      });
      tab.appendChild(el('span', { class: 'tab-icon', html: tabIconHtml(t) }));
      tab.appendChild(el('span', { class: 'tab-title' }, tabLabel(t)));
      const close = el('button', { class: 'tab-close', title: 'Close tab (Cmd+W)' }, '✕');
      close.addEventListener('click', (ev) => { ev.stopPropagation(); closeTab(t.id); });
      tab.appendChild(close);
      tab.addEventListener('click', () => switchTab(t.id));
      tab.addEventListener('mousedown', (ev) => {
        // Middle-click closes the tab (browser convention).
        if (ev.button === 1) { ev.preventDefault(); closeTab(t.id); }
      });
      tab.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        showTabContextMenu(t, ev.clientX, ev.clientY);
      });
      bar.appendChild(tab);
    }
  }

  function switchTab(id) {
    if (id === state.activeTabId) return;
    if (!state.tabs.some(t => t.id === id)) return;
    if (!confirmDiscardEdits()) return;
    syncStateToActiveTab();
    state.activeTabId = id;
    syncActiveTabToState();
    renderTree();
    renderTabs();
    state.suppressPersist = true;
    try {
      if (state.currentDoc) selectDoc(state.currentDoc.path, true);
      else selectFolder(state.currentFolder || '', true);
    } finally {
      state.suppressPersist = false;
    }
    refreshSplitForTabs();
    persistTabs();
  }

  function newTab(docPath, opts) {
    syncStateToActiveTab();
    const t = makeTab({
      docPath: docPath || null,
      folder: opts && opts.folder ? opts.folder : '',
    });
    state.tabs.push(t);
    state.activeTabId = t.id;
    syncActiveTabToState();
    renderTabs();
    state.suppressPersist = true;
    try {
      if (t.docPath) selectDoc(t.docPath, true);
      else selectFolder(t.folder || '', true);
    } finally {
      state.suppressPersist = false;
    }
    refreshSplitForTabs();
    persistTabs();
  }

  function closeTab(id) {
    const idx = state.tabs.findIndex(t => t.id === id);
    if (idx < 0) return;
    if (id === state.activeTabId && !confirmDiscardEdits()) return;
    const wasActive = id === state.activeTabId;
    state.tabs.splice(idx, 1);
    if (!state.tabs.length) {
      // Always keep at least one tab.
      const t = makeTab();
      state.tabs.push(t);
      state.activeTabId = t.id;
    } else if (wasActive) {
      // Activate the neighbor (prefer the one to the right, fall back left).
      const next = state.tabs[Math.min(idx, state.tabs.length - 1)];
      state.activeTabId = next.id;
    }
    syncActiveTabToState();
    renderTabs();
    renderTree();
    state.suppressPersist = true;
    try {
      if (state.currentDoc) selectDoc(state.currentDoc.path, true);
      else selectFolder(state.currentFolder || '', true);
    } finally {
      state.suppressPersist = false;
    }
    refreshSplitForTabs();
    persistTabs();
  }

  function closeOtherTabs(keepId) {
    // Close every tab except keepId. Switch to it first so the discard guard
    // (if the active tab is dirty) is resolved against the tab we're keeping.
    if (!state.tabs.some(t => t.id === keepId)) return;
    if (state.activeTabId !== keepId) switchTab(keepId);
    if (state.activeTabId !== keepId) return; // switch was cancelled (unsaved edits)
    state.tabs = state.tabs.filter(t => t.id === keepId);
    renderTabs();
    refreshSplitForTabs();
    persistTabs();
  }

  // #26 — right-click a tab.
  function showTabContextMenu(t, x, y) {
    const hasDoc = !!t.docPath;
    const items = [
      { label: 'Open in new window', onClick: () => openInNewWindow(t.docPath) },
      { label: 'Move to new window', onClick: () => { openInNewWindow(t.docPath); closeTab(t.id); } },
      '-',
      { label: 'Close', onClick: () => closeTab(t.id) },
    ];
    if (state.tabs.length > 1) {
      items.push({ label: 'Close others', onClick: () => closeOtherTabs(t.id) });
    }
    // Split view (#50): open this tab's document in the split's right pane.
    if (hasDoc) {
      items.push('-');
      items.push({ label: 'Open in split view', onClick: () => openSplitWithDoc(state.docsByPath.get(t.docPath)) });
      if (state.split.on) items.push({ label: 'Close split view', onClick: () => closeSplit() });
    }
    showCtxMenu(x, y, items, hasDoc ? basename(t.docPath) : 'Tab');
  }

  // ---------- pandoc export (pandoc-wasm, lazy) ----------
  // Reuses the same vendored pandoc.wasm the terminal shim uses, but loaded in
  // the renderer so "Export → Word" works with no terminal / no Claude. ~56 MB,
  // so it loads on first export only.
  let _pandocLoad = null;
  function loadPandoc() {
    if (!_pandocLoad) {
      _pandocLoad = (async () => {
        const mod = await import('/app/vendor/pandoc/core.js');
        const resp = await fetch('/app/vendor/pandoc/pandoc.wasm');
        if (!resp.ok) throw new Error('pandoc.wasm HTTP ' + resp.status);
        return mod.createPandocInstance(await resp.arrayBuffer());
      })();
    }
    return _pandocLoad;
  }

  async function exportDocToDocx(doc) {
    const fromFmt = (doc.ext === 'html' || doc.ext === 'htm') ? 'html' : 'markdown';
    const toast = fileOpToast('Exporting “' + (doc.title || doc.name) + '” to .docx…');
    try {
      const r = await fetch('/file?path=' + encodeURIComponent(doc.path) + '&_ts=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      let text = await r.text();
      // Drop YAML front-matter so it doesn't surface as a stray table in Word.
      if (fromFmt === 'markdown') text = text.replace(/^---\n[\s\S]*?\n---\n+/, '');
      const pandoc = await loadPandoc();
      const result = await pandoc.convert(
        { from: fromFmt, to: 'docx', standalone: true, 'output-file': 'out.docx' }, text, {});
      const blob = result.files['out.docx'];
      if (!blob) throw new Error((result.stderr || 'no output produced').slice(0, 120));
      const base = (doc.name || 'document').replace(/\.[^.]+$/, '');
      const url = URL.createObjectURL(blob);
      const a = el('a', { href: url, download: base + '.docx' });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast.success('Exported ' + base + '.docx');
    } catch (err) {
      toast.error('Export failed: ' + err.message);
    }
  }

  // ---------- context menu ----------
  function buildEmbedUrl(docPath, anchor) {
    return location.origin + location.pathname + '?embed=1#doc=' + encodeURIComponent(docPath) + (anchor ? '&a=' + encodeURIComponent(anchor) : '');
  }
  function openInBrowserTab(docPath) {
    window.open(buildEmbedUrl(docPath), '_blank', 'noopener');
  }
  function openInBrowserWindow(docPath) {
    const w = Math.min(1100, screen.availWidth - 100);
    const h = Math.min(820, screen.availHeight - 100);
    window.open(buildEmbedUrl(docPath), '_blank', `noopener,width=${w},height=${h}`);
  }

  // #26 — open a full, independent ClawDoc window (not the stripped embed view).
  // Marked ?w=1 so it persists tab/UI state to its own sessionStorage; the
  // optional doc is deep-linked via the #doc= hash. Electron turns this
  // window.open into a real BrowserWindow via setWindowOpenHandler; in a plain
  // browser it's a normal popup window. (No `noopener`: per spec the new window
  // inherits a copy of the opener's sessionStorage, a useful seed.)
  function openInNewWindow(docPath) {
    const w = Math.min(1400, screen.availWidth - 80);
    const h = Math.min(900, screen.availHeight - 80);
    const url = location.origin + location.pathname + '?w=1'
      + (docPath ? '#doc=' + encodeURIComponent(docPath) : '');
    window.open(url, '_blank', `width=${w},height=${h}`);
  }

  function hideCtxMenu() { $('#ctx-menu').classList.add('hidden'); }
  function showCtxMenu(x, y, items, headerText) {
    const menu = $('#ctx-menu');
    menu.innerHTML = '';
    if (headerText) {
      const h = el('div', { class: 'ctx-header' }, headerText);
      menu.appendChild(h);
    }
    items.forEach((it) => {
      if (it === '-') { menu.appendChild(document.createElement('hr')); return; }
      const b = el('button', { class: it.danger ? 'ctx-danger' : null }, it.label);
      b.addEventListener('click', () => { hideCtxMenu(); try { it.onClick(); } catch (e) { console.error(e); } });
      menu.appendChild(b);
    });
    // Place — flip if it would overflow the viewport.
    menu.classList.remove('hidden');
    const rect = menu.getBoundingClientRect();
    const px = Math.min(x, window.innerWidth - rect.width - 8);
    const py = Math.min(y, window.innerHeight - rect.height - 8);
    menu.style.left = Math.max(8, px) + 'px';
    menu.style.top = Math.max(8, py) + 'px';
  }

  function showDocContextMenu(doc, x, y) {
    const isRoot = !doc.path.includes('/'); // workspace name only — shouldn't be a doc, but defensive
    // When the right-clicked row is inside a multi-selection, destructive ops
    // act on the whole selection (#38).
    const sel = selection.list();
    const multi = sel.length > 1 && selection.has(doc.path);
    const items = [
      { label: 'Preview  ␣', onClick: () => previewDoc(doc) },
      { label: 'Open in this tab', onClick: () => selectDoc(doc.path) },
      { label: 'Open in new tab', onClick: () => newTab(doc.path) },
      '-',
      { label: 'Open in browser tab', onClick: () => openInBrowserTab(doc.path) },
      { label: 'Open in new browser window', onClick: () => openInBrowserWindow(doc.path) },
      '-',
      { label: 'Copy', onClick: () => copyToClipboard(doc.path, 'file', doc.name) },
    ];
    // Export → Word for text docs (markdown/HTML) via the bundled pandoc-wasm.
    if (!multi && ['md', 'markdown', 'html', 'htm'].includes(doc.ext)) {
      items.push('-', { label: 'Export to Word (.docx)', onClick: () => exportDocToDocx(doc) });
    }
    items.push(
      '-',
      { label: 'Reveal in Finder', onClick: () => { fetch('/api/open?path=' + encodeURIComponent(doc.path)).catch(() => {}); } },
      { label: 'Copy path', onClick: () => copyTextToClipboard(absolutePathOf(doc.path) || doc.path) },
    );
    if (!multi) {
      items.push(
        '-',
        isFavorited(doc.path)
          ? { label: 'Remove from Favorites', onClick: () => removeFavorite(doc.path) }
          : { label: 'Add to Favorites', onClick: () => addFavorite(doc.path, 'doc') },
      );
    }
    if (!isRoot) {
      items.push('-');
      if (!multi) items.push({ label: 'Rename…', onClick: () => renameNode(doc.path, doc.name, false) });
      items.push({
        label: multi ? `Move ${sel.length} items to Trash` : 'Move to Trash',
        danger: true,
        onClick: () => (multi ? deletePaths(sel) : deleteNode(doc.path, doc.name, false)),
      });
    }
    showCtxMenu(x, y, items, multi ? `${sel.length} items` : (doc.title || doc.name));
  }

  // opts.paneId routes the expand/collapse/subtree actions to that two-pane
  // (MC) pane's own state instead of the main tree, so the shared menu drives
  // whichever view it was opened from (#53).
  function showFolderContextMenu(node, x, y, opts) {
    const paneId = opts && opts.paneId;
    const isExpanded = paneId
      ? state.mcPanes[paneId].expanded.has(node.path)
      : state.expanded.has(node.path);
    // Workspace roots have no slash in their path ("Business", "business-shared").
    const isWorkspaceRoot = !node.path.includes('/');
    const items = [
      { label: 'New folder…',          onClick: () => createFolderIn(node.path) },
      { label: 'New markdown file…',   onClick: () => createFileIn(node.path, 'md') },
      { label: 'New Excel file…',      onClick: () => createFileIn(node.path, 'xlsx') },
      { label: 'New Word document…',   onClick: () => createFileIn(node.path, 'docx') },
      '-',
      { label: 'Open in this tab', onClick: () => selectFolder(node.path) },
      { label: 'Open in new tab', onClick: () => newTab(null, { folder: node.path }) },
      '-',
      { label: isExpanded ? 'Collapse' : 'Expand', onClick: () => paneId ? toggleMcNode(paneId, node.path) : toggleNode(node.path) },
      { label: 'Expand subtree', onClick: () => paneId ? mcExpandSubtree(paneId, node.path) : expandSubtree(node.path) },
      { label: 'Collapse subtree', onClick: () => paneId ? mcCollapseSubtree(paneId, node.path) : collapseSubtree(node.path) },
      { label: 'Reveal in Finder', onClick: () => { fetch('/api/open?path=' + encodeURIComponent(node.path)).catch(() => {}); } },
      { label: 'Copy path', onClick: () => copyTextToClipboard(absolutePathOf(node.path) || node.path) },
    ];
    // Copy folder — but never the workspace root pseudo-folder.
    if (!isWorkspaceRoot) {
      items.push(
        '-',
        { label: 'Copy folder', onClick: () => copyToClipboard(node.path, 'folder', node.name) },
      );
    }
    // Star toggle — allowed on any folder (including workspace roots) so users
    // can pin a whole workspace as a shortcut too.
    items.push(
      '-',
      isFavorited(node.path)
        ? { label: 'Remove from Favorites', onClick: () => removeFavorite(node.path) }
        : { label: 'Add to Favorites', onClick: () => addFavorite(node.path, 'folder') },
    );
    // Paste here — only show when there's something on the clipboard.
    if (state.clipboard) {
      items.push({
        label: `Paste “${state.clipboard.name}” here`,
        onClick: () => pasteIntoFolder(node.path),
      });
    }
    if (!isWorkspaceRoot) {
      items.push(
        '-',
        { label: 'Rename folder…', onClick: () => renameNode(node.path, node.name, true) },
        { label: 'Move folder to Trash', danger: true, onClick: () => deleteNode(node.path, node.name, true) },
      );
    }
    showCtxMenu(x, y, items, node.path || 'Workspace');
  }

  // ---------- file/folder mutations ----------
  // Both wait for the SSE-driven reindex to refresh the tree/viewer. We don't
  // optimistically patch state — the server-side index is the source of truth.
  async function renameNode(prefixedPath, currentName, isFolder) {
    if (fileOpsBusy()) { setStatus('a file operation is in progress', 'error'); return; }
    const newName = await uiPrompt(
      `Rename ${isFolder ? 'folder' : 'file'} "${currentName}" to:`,
      currentName,
      { title: 'Rename' }
    );
    if (newName == null) return; // user cancelled
    const trimmed = newName.trim();
    if (!trimmed || trimmed === currentName) return;
    beginFileOp();
    try {
      const r = await fetch('/api/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: prefixedPath, newName: trimmed }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      setStatus('renamed', 'ok');
      // If we were viewing the renamed file, hop to the new path so the user
      // doesn't get bounced to a "removed" empty state when SSE fires.
      if (!isFolder && state.currentDoc && state.currentDoc.path === prefixedPath) {
        // Defer the navigation until the reindex completes — selectDoc looks
        // up the new path in state.docsByPath which isn't populated yet.
        followupAfterReindex(() => {
          if (state.docsByPath.has(data.newPath)) selectDoc(data.newPath);
        });
      } else if (isFolder && state.currentFolder === prefixedPath) {
        followupAfterReindex(() => {
          if (state.nodesByPath && state.nodesByPath.has(data.newPath)) selectFolder(data.newPath);
        });
      }
    } catch (err) {
      uiAlert('Rename failed: ' + err.message);
    } finally {
      endFileOp();
    }
  }

  async function deleteNode(prefixedPath, name, isFolder) {
    if (fileOpsBusy()) { setStatus('a file operation is in progress', 'error'); return; }
    const trashWord = (navigator.platform || '').includes('Mac') ? 'Trash' : 'trash';
    const ok = await uiConfirm(
      `Move ${isFolder ? 'folder' : 'file'} "${name}" to ${trashWord}?` +
      (isFolder ? '\n\nAll files inside will be moved with it.' : ''),
      { title: 'Move to ' + trashWord, kind: 'danger' }
    );
    if (!ok) return;
    const toast = fileOpToast('Deleting “' + name + '”…');
    // Lock + optimistically drop the deleted row so it doesn't linger (#46).
    beginFileOp();
    setMovePending([prefixedPath], true);
    refreshFileViews();
    try {
      const r = await fetch('/api/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: prefixedPath }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      setStatus(data.trashed ? 'moved to Trash' : 'deleted', 'ok');
      toast.success(data.trashed ? `“${name}” moved to ${trashWord}` : `“${name}” deleted`);
      // SSE reindex will re-render the tree; the live-reload handler will
      // also show the "this doc was removed" empty state if the user was
      // viewing the deleted file.
    } catch (err) {
      setMovePending([prefixedPath], false); // revert the optimistic hide
      refreshFileViews();
      toast.error('Delete failed: ' + err.message);
    } finally {
      endFileOp();
    }
  }

  // Batch delete (#38) — one confirmation for N items, client-side iteration
  // over /api/delete, summary toast with partial-failure reporting. Failed
  // items are left in place.
  async function deletePaths(paths) {
    if (paths.length === 1) { return deleteNode(paths[0], basename(paths[0]), false); }
    if (fileOpsBusy()) { setStatus('a file operation is in progress', 'error'); return; }
    const trashWord = (navigator.platform || '').includes('Mac') ? 'Trash' : 'trash';
    const ok = await uiConfirm(
      `Move ${paths.length} items to ${trashWord}?\n\nFolders are moved with all their contents.`,
      { title: 'Move to ' + trashWord, kind: 'danger' }
    );
    if (!ok) return;
    const toast = fileOpToast('Deleting ' + paths.length + ' items…');
    // Lock + optimistically drop every target row; revert any that fail (#46).
    beginFileOp();
    setMovePending(paths, true);
    refreshFileViews();
    let done = 0, failed = 0;
    try {
      for (const p of paths) {
        try {
          const r = await fetch('/api/delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: p }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
          done++;
        } catch { failed++; setMovePending([p], false); }
      }
    } finally {
      endFileOp();
      refreshFileViews();
    }
    selection.clear();
    if (!done && failed) { setStatus('delete failed', 'error'); toast.error('Delete failed: ' + failed + ' items'); return; }
    setStatus('moved ' + done + ' to ' + trashWord + (failed ? ' · ' + failed + ' failed' : ''), failed ? 'error' : 'ok');
    toast.success(done + ' items moved to ' + trashWord + (failed ? ' · ' + failed + ' failed' : ''));
  }

  // Queue a callback to run the next time SSE delivers an `index-changed`
  // event. Used after rename to navigate to the new path once it exists in
  // the freshly loaded index.
  const reindexFollowups = [];
  function followupAfterReindex(fn) { reindexFollowups.push(fn); }

  // ---------- copy / paste clipboard ----------
  // In-memory only; intentionally doesn't touch the OS clipboard (which
  // would need permissions and can't carry filesystem semantics anyway).
  // Survives only the current session, like Finder.
  state.clipboard = null; // { path, kind: 'file'|'folder', name }

  function copyToClipboard(prefixedPath, kind, displayName) {
    state.clipboard = { path: prefixedPath, kind, name: displayName || prefixedPath.split('/').pop() };
    setStatus('copied: ' + state.clipboard.name, 'ok');
  }

  async function pasteIntoFolder(destFolderPath) {
    if (!state.clipboard) return;
    if (fileOpsBusy()) { setStatus('a file operation is in progress', 'error'); return; }
    const clip = state.clipboard;
    const toast = fileOpToast('Pasting “' + clip.name + '”…');
    beginFileOp();
    try {
      const r = await fetch('/api/copy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ srcPath: clip.path, destFolder: destFolderPath }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      const pastedName = data.newPath.split('/').pop();
      setStatus(data.renamed ? `pasted as ${pastedName}` : 'pasted', 'ok');
      toast.success(data.renamed ? `Pasted as “${pastedName}”` : `Pasted “${pastedName}”`);
      // Expand destination in both panes + main tree so the new item is
      // visible the moment the index update arrives.
      state.expanded.add(destFolderPath);
      state.mcPanes.a.expanded.add(destFolderPath);
      state.mcPanes.b.expanded.add(destFolderPath);
      persistMcPanes();
      // After reindex, focus the new item in the active MC pane (or open
      // it in the viewer if a file in tabbed view).
      followupAfterReindex(() => {
        const isFile = clip.kind === 'file';
        const exists = isFile ? state.docsByPath.has(data.newPath)
                              : state.nodesByPath && state.nodesByPath.has(data.newPath);
        if (!exists) return;
        if (state.mcMode) {
          const paneId = state.mcLastFocusedPane || 'a';
          setMcFocus(paneId, data.newPath);
          renderMcPane(paneId);
        } else if (isFile) {
          selectDoc(data.newPath);
        } else {
          selectFolder(data.newPath);
        }
      });
    } catch (err) {
      setStatus('paste failed', 'error');
      toast.error('Paste failed: ' + err.message);
    } finally {
      endFileOp();
    }
  }

  // For Cmd+C/Cmd+V in MC mode: resolve which path the user means.
  function mcCopyFocused() {
    if (!state.mcMode) return false;
    const paneId = state.mcLastFocusedPane || 'a';
    const focused = state.mcPanes[paneId] && state.mcPanes[paneId].focused;
    if (!focused) return false;
    const doc = state.docsByPath.get(focused);
    if (doc) { copyToClipboard(doc.path, 'file', doc.name); return true; }
    const node = state.nodesByPath && state.nodesByPath.get(focused);
    if (node) {
      // Don't allow copying workspace roots (they're not real folders in the
      // filesystem sense from the user's point of view).
      if (!node.path.includes('/')) { setStatus('cannot copy a workspace root', 'error'); return false; }
      copyToClipboard(node.path, 'folder', node.name);
      return true;
    }
    return false;
  }

  function mcPasteIntoFocused() {
    if (!state.mcMode || !state.clipboard) return false;
    const paneId = state.mcLastFocusedPane || 'a';
    const focused = state.mcPanes[paneId] && state.mcPanes[paneId].focused;
    let destFolder = '';
    if (focused) {
      const doc = state.docsByPath.get(focused);
      if (doc) {
        // File focused → paste into its containing folder.
        const lastSlash = doc.path.lastIndexOf('/');
        destFolder = lastSlash > 0 ? doc.path.slice(0, lastSlash) : '';
      } else if (state.nodesByPath && state.nodesByPath.has(focused)) {
        // Folder focused → paste into it.
        destFolder = focused;
      }
    }
    if (!destFolder) { setStatus('select a folder to paste into', 'error'); return false; }
    pasteIntoFolder(destFolder);
    return true;
  }

  // Parent folder for the sidebar New File / New Folder buttons: the focused
  // folder (state.currentFolder is also set to the open doc's folder), falling
  // back to the first workspace root when nothing is focused. The server's
  // mkdir/touch reject an empty parent, so root must be a workspace name.
  function treeCreateTarget() {
    return state.currentFolder
      || (state.index && state.index.roots && state.index.roots[0] && state.index.roots[0].name)
      || '';
  }

  // Parent folder for an MC pane's New Folder button: the pane's focused item
  // (its parent dir if a file is focused), falling back to the first workspace
  // root when nothing is focused.
  function mcCreateTarget(paneId) {
    const focused = state.mcPanes[paneId] && state.mcPanes[paneId].focused;
    const rootFallback = (state.index && state.index.roots && state.index.roots[0] && state.index.roots[0].name) || '';
    if (!focused) return rootFallback;
    if (state.docsByPath && state.docsByPath.has(focused)) {
      const f = state.docsByPath.get(focused).folder; // a file is focused -> use its folder
      return (f && f !== '.') ? f : rootFallback;
    }
    return focused; // a folder is focused
  }

  async function createFolderIn(parentPath) {
    const name = await uiPrompt('New folder name:', '', { title: 'New folder', placeholder: 'folder-name' });
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const r = await fetch('/api/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent: parentPath, name: trimmed }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      setStatus('folder created', 'ok');
      // Optimistically insert the node so the new (empty) folder appears
      // immediately, without waiting for the reindex round-trip (#44). The
      // subsequent reindex reconciles harmlessly.
      insertTreeFolder(data.path);
      // Expand the parent + the new folder in main tree and both MC panes.
      state.expanded.add(parentPath);
      state.expanded.add(data.path);
      state.mcPanes.a.expanded.add(parentPath); state.mcPanes.a.expanded.add(data.path);
      state.mcPanes.b.expanded.add(parentPath); state.mcPanes.b.expanded.add(data.path);
      persistMcPanes();
      renderTree();
      if (state.mcMode) renderMcMode();
    } catch (err) {
      uiAlert('Create folder failed: ' + err.message);
    }
  }

  // Kinds the "New…" actions can create. The server (handleTouch) maps `kind`
  // to the right extension + initial bytes (blank markdown, empty .xlsx/.docx).
  const NEW_FILE_KINDS = {
    md:   { ext: '`.md`',   label: 'markdown file', placeholder: 'notes.md' },
    xlsx: { ext: '`.xlsx`', label: 'Excel file',    placeholder: 'budget.xlsx' },
    docx: { ext: '`.docx`', label: 'Word document', placeholder: 'memo.docx' },
  };

  async function createFileIn(parentPath, kind = 'md') {
    const k = NEW_FILE_KINDS[kind] || NEW_FILE_KINDS.md;
    const name = await uiPrompt('New ' + k.label + ' (' + k.ext + ' will be added if omitted):', '',
      { title: 'New ' + k.label, placeholder: k.placeholder });
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const r = await fetch('/api/touch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent: parentPath, name: trimmed, kind }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      setStatus('file created', 'ok');
      // Expand the parent in main tree + MC panes so the new file is visible.
      state.expanded.add(parentPath);
      state.mcPanes.a.expanded.add(parentPath);
      state.mcPanes.b.expanded.add(parentPath);
      persistMcPanes();
      // After the index catches up, open the new file in the appropriate
      // surface: focus it in MC mode (last-focused pane), or open it in the
      // viewer in normal mode.
      followupAfterReindex(() => {
        if (!state.docsByPath.has(data.path)) return;
        if (state.mcMode) {
          const paneId = state.mcLastFocusedPane || 'a';
          setMcFocus(paneId, data.path);
          renderMcPane(paneId);
        } else {
          selectDoc(data.path);
        }
      });
    } catch (err) {
      uiAlert('Create file failed: ' + err.message);
    }
  }
  // Back-compat alias — older call sites create markdown.
  function createMarkdownIn(parentPath) { return createFileIn(parentPath, 'md'); }

  // ---------- sidebar resize ----------
  const SIDEBAR_MIN = 180;
  const SIDEBAR_MAX = 720;
  const SIDEBAR_DEFAULT = 320;

  function applySidebarWidth(w) {
    const clamped = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, w));
    $('#sidebar').style.width = clamped + 'px';
    return clamped;
  }

  function initSidebarResize() {
    const stored = parseInt(localStorage.getItem('clawdoc.sidebarWidth'), 10);
    if (stored && !Number.isNaN(stored)) applySidebarWidth(stored);

    const resizer = $('#sidebar-resizer');
    const sidebar = $('#sidebar');
    let startX = 0;
    let startW = 0;
    let activePointerId = null;

    const endDrag = () => {
      if (activePointerId === null) return;
      try { resizer.releasePointerCapture(activePointerId); } catch {}
      activePointerId = null;
      resizer.classList.remove('dragging');
      document.body.classList.remove('resizing-sidebar');
      const w = parseInt(sidebar.style.width, 10);
      if (w) localStorage.setItem('clawdoc.sidebarWidth', String(w));
    };

    resizer.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      activePointerId = ev.pointerId;
      startX = ev.clientX;
      startW = sidebar.getBoundingClientRect().width;
      resizer.setPointerCapture(ev.pointerId);
      resizer.classList.add('dragging');
      document.body.classList.add('resizing-sidebar');
      ev.preventDefault();
    });

    resizer.addEventListener('pointermove', (ev) => {
      if (ev.pointerId !== activePointerId) return;
      applySidebarWidth(startW + (ev.clientX - startX));
      ev.preventDefault();
    });

    resizer.addEventListener('pointerup', endDrag);
    resizer.addEventListener('pointercancel', endDrag);
    resizer.addEventListener('lostpointercapture', endDrag);

    resizer.addEventListener('dblclick', () => {
      applySidebarWidth(SIDEBAR_DEFAULT);
      localStorage.setItem('clawdoc.sidebarWidth', String(SIDEBAR_DEFAULT));
    });
  }

  // ---------- wire up ----------
  function init() {
    // Embed mode — strip chrome and bypass tabs/chat/resize.
    const urlParams = new URLSearchParams(location.search);
    // Secondary window (#26): full app, but tab state is per-window. Set before
    // any persistence/restore runs so loadPersistedTabs reads the right store.
    state.isSecondary = urlParams.has('w');
    if (urlParams.has('embed')) {
      state.isEmbed = true;
      document.body.classList.add('embed');
      loadIndex();
      return;
    }

    // Load CRM settings early so the sidebar can decide whether to render the
    // virtual "CRM" root. Re-render if it arrives after the first tree paint.
    loadCrmSettings().then(() => { try { renderTree(); } catch {} });

    $('#search').addEventListener('input', (e) => runSearch(e.target.value));
    $('#search').addEventListener('focus', () => {
      if ($('#search').value.trim()) runSearch($('#search').value);
    });
    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('.search-wrap')) $('#search-results').classList.add('hidden');
    });
    $('#tree-filter').addEventListener('input', debounce((e) => {
      state.treeFilter = e.target.value;
      renderTree();
    }, 80));
    $('#tree-expand-all').addEventListener('click', expandAllFolders);
    $('#tree-collapse-all').addEventListener('click', progressiveCollapse);
    $('#tree-new').addEventListener('click', (ev) => {
      // Stop the document-level click handler from immediately dismissing the
      // menu we're about to open.
      ev.stopPropagation();
      const rect = ev.currentTarget.getBoundingClientRect();
      const target = treeCreateTarget();
      showCtxMenu(rect.left, rect.bottom + 4, [
        { label: 'New folder…',        onClick: () => createFolderIn(target) },
        { label: 'New markdown file…', onClick: () => createFileIn(target, 'md') },
        { label: 'New Excel file…',    onClick: () => createFileIn(target, 'xlsx') },
        { label: 'New Word document…', onClick: () => createFileIn(target, 'docx') },
      ]);
    });
    applyTreeDisplayMode();
    $('#tree-display-toggle').addEventListener('click', toggleTreeDisplay);
    // #49 — hide/show the whole folder panel, persisted across sessions.
    const applySidebarHidden = (hidden) => {
      document.body.classList.toggle('sidebar-hidden', hidden);
      const btn = $('#sidebar-toggle');
      if (btn) btn.title = hidden ? 'Show folder panel' : 'Hide folder panel';
    };
    applySidebarHidden(localStorage.getItem('clawdoc.sidebarHidden') === '1');
    $('#sidebar-toggle').addEventListener('click', () => {
      const hidden = !document.body.classList.contains('sidebar-hidden');
      localStorage.setItem('clawdoc.sidebarHidden', hidden ? '1' : '0');
      applySidebarHidden(hidden);
    });
    $('#quick-open').addEventListener('click', (ev) => {
      if (ev.target.id === 'quick-open') closeQuickOpen();
    });
    $('#quick-open-input').addEventListener('input', (e) => renderQuickOpenResults(e.target.value));

    // MC two-pane mode
    $('#mc-toggle').addEventListener('click', toggleMcMode);
    $('#mc-exit').addEventListener('click', exitMcMode);

    // Split view (#50)
    $('#split-toggle').addEventListener('click', toggleSplit);
    $('#split-close').addEventListener('click', closeSplit);
    $('#split-swap').addEventListener('click', swapSplit);
    // Click a pane to make it active (where tree-clicks land / Edit mounts).
    $('#viewer').addEventListener('mousedown', () => setActivePane('left'), true);
    $('#split-pane').addEventListener('mousedown', () => setActivePane('right'), true);
    initSplitDivider();
    document.querySelectorAll('[data-pane-filter]').forEach((inp) => {
      const paneId = inp.getAttribute('data-pane-filter');
      inp.addEventListener('input', debounce((ev) => {
        state.mcPanes[paneId].filter = ev.target.value;
        persistMcPanes();
        renderMcPane(paneId);
      }, 80));
    });
    document.querySelectorAll('[data-pane-expand-all]').forEach((btn) => {
      btn.addEventListener('click', () => expandAllInMcPane(btn.getAttribute('data-pane-expand-all')));
    });
    document.querySelectorAll('[data-pane-collapse-all]').forEach((btn) => {
      // Progressive collapse (#52), matching the main tree's collapse button.
      btn.addEventListener('click', () => mcProgressiveCollapse(btn.getAttribute('data-pane-collapse-all')));
    });
    document.querySelectorAll('[data-pane-new]').forEach((btn) => {
      // Full +/new menu (folder / markdown / Excel / Word), matching #tree-new.
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const paneId = btn.getAttribute('data-pane-new');
        const rect = btn.getBoundingClientRect();
        const target = mcCreateTarget(paneId);
        showCtxMenu(rect.left, rect.bottom + 4, [
          { label: 'New folder…',        onClick: () => createFolderIn(target) },
          { label: 'New markdown file…', onClick: () => createFileIn(target, 'md') },
          { label: 'New Excel file…',    onClick: () => createFileIn(target, 'xlsx') },
          { label: 'New Word document…', onClick: () => createFileIn(target, 'docx') },
        ]);
      });
    });
    applyMcMode(); // restore persisted mc state

    // Preview modal
    $('#preview-close').addEventListener('click', closePreview);
    $('#preview-modal').addEventListener('click', (ev) => {
      if (ev.target.id === 'preview-modal') closePreview();
    });
    $('#preview-open').addEventListener('click', () => {
      if (!preview.currentPath) return;
      const p = preview.currentPath;
      closePreview();
      if (state.mcMode) exitMcMode();
      // Dispatch by type so the Open button works for folder previews too.
      if (state.docsByPath.has(p)) selectDoc(p);
      else if (state.nodesByPath && state.nodesByPath.has(p)) selectFolder(p);
    });

    // Single "Claude" button → routes to the PTY terminal or rich client
    // depending on the Settings preference (default: rich client).
    $('#claude-toggle').addEventListener('click', toggleClaude);
    updateClaudeButton();
    $('#chat-close').addEventListener('click', closeChat);
    $('#chat-restart').addEventListener('click', restartChat);
    $('#chat-theme').addEventListener('click', toggleTermTheme);
    $('#chat-pin').addEventListener('click', toggleClaudePin);
    $('#chat-context').addEventListener('click', insertCurrentPathIntoTerminal);
    $('#chat-insert').addEventListener('click', insertCurrentPathIntoTerminal);
    applyTermTheme(chat.theme); // set initial data-term-theme on the panel
    updatePinButtons();
    initChatResize();

    // rich Claude client (structured, stream-json) — 2nd button
    initAgent();
    window.addEventListener('beforeunload', () => {
      if (chat.ws) try { chat.ws.close(); } catch {}
    });

    initSidebarResize();
    applyZoom();

    // Settings
    $('#settings-toggle').addEventListener('click', toggleSettings);
    $('#settings-close').addEventListener('click', closeSettings);
    $('#settings-modal').addEventListener('click', (ev) => {
      if (ev.target.id === 'settings-modal') closeSettings();
    });

    // Tabs
    $('#tab-new').addEventListener('click', () => newTab());

    // Context menu — close on outside click / escape / scroll
    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('#ctx-menu')) hideCtxMenu();
    });
    document.addEventListener('scroll', hideCtxMenu, true);
    window.addEventListener('blur', hideCtxMenu);

    // Browser-level prompt if the user tries to close the tab with unsaved
    // edits (the browser ignores the custom message but still shows a prompt).
    window.addEventListener('beforeunload', (ev) => {
      if ((state.editor && isEditorDirty()) || isCodeEditorDirty()) {
        ev.preventDefault();
        ev.returnValue = '';
      }
    });

    loadIndex();
    connectLiveEvents();
    // Coming back to ClawDoc is the moment stale content is most visible —
    // the user has just been adding files in Finder or another app. Resync
    // then, which also covers a stream that died while we were hidden.
    window.addEventListener('focus', () => catchUpLive());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) catchUpLive();
    });
    gh.init();
  }

  // ---------- GitHub / Git integration ----------
  // Client-side coordinator: keeps per-workspace git status fresh, drives the
  // topbar pill, renders the settings GitHub section, and powers the document
  // history modal (commits list + diff2html viewer).
  const gh = {
    github: { connected: false, login: null, name: null, deviceFlow: false },
    perWs: new Map(),       // workspace name -> last status payload
    deviceSession: null,    // { id, timer }
    refreshing: false,
    historyOpen: false,
    historyCommits: [],
    historyDoc: null,
    historyActiveOid: null,
    // Remembered across app restarts so power users stay maximized (issue #25).
    historyMaximized: localStorage.getItem('clawdoc.historyMaximized') === '1',
  };

  gh.init = function init() {
    const pill = $('#git-pill');
    pill.addEventListener('click', () => {
      openSettings();
      // Scroll to the GitHub section after the modal opens.
      setTimeout(() => {
        const section = document.querySelector('.settings-section[data-section="github"]');
        if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 80);
    });
    const histClose = $('#history-close');
    if (histClose) histClose.addEventListener('click', closeHistoryModal);
    const histMax = $('#history-maximize');
    if (histMax) {
      histMax.innerHTML = ICON_FULLSCREEN;
      histMax.addEventListener('click', toggleHistoryMaximize);
    }
    const histModal = $('#history-modal');
    if (histModal) histModal.addEventListener('click', (ev) => {
      if (ev.target.id === 'history-modal') closeHistoryModal();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && gh.historyOpen) {
        ev.preventDefault();
        closeHistoryModal();
      }
    });
    // Initial fetch.
    gh.refresh();
    // Periodic refresh as a safety net for status drift (push from another
    // device, manual git operations from the terminal, etc).
    setInterval(() => gh.refresh(), 60_000);
  };

  gh.refresh = async function refresh() {
    if (gh.refreshing) return;
    gh.refreshing = true;
    try {
      const meR = await fetch('/api/github/me');
      gh.github = await meR.json();
      const roots = (state.index && state.index.roots) || [];
      for (const r of roots) {
        try {
          const s = await fetch('/api/git/status?workspace=' + encodeURIComponent(r.name)).then(r => r.json());
          if (s && s.ok) gh.perWs.set(r.name, s);
        } catch {}
      }
      gh.renderPill();
      // If the settings modal is open, repaint its github section.
      if (!$('#settings-modal').classList.contains('hidden')) renderSettings();
    } finally {
      gh.refreshing = false;
    }
  };

  // The pill reflects the workspace of the currently-viewed doc/folder (so the
  // user sees what's relevant to what they're looking at). Falls back to the
  // first workspace if nothing is selected.
  gh.renderPill = function renderPill() {
    const pill = $('#git-pill');
    const text = pill.querySelector('.git-pill-text');
    const wsName = currentWorkspaceName();
    const s = wsName ? gh.perWs.get(wsName) : null;
    if (!s) { pill.classList.add('hidden'); return; }
    pill.classList.remove('hidden');
    let state_, label;
    if (!s.git.isRepo) {
      state_ = 'disconnected'; label = wsName + ' · not a git repo';
    } else if (!gh.github.connected || !s.git.remote) {
      state_ = 'disconnected';
      label = wsName + ' · ' + (gh.github.connected ? 'no remote' : 'not connected');
    } else if (s.git.dirty) {
      state_ = 'dirty';
      label = wsName + ' · ' + s.git.changed + s.git.untracked + s.git.staged + ' uncommitted';
    } else if (s.git.ahead) {
      state_ = 'syncing'; label = wsName + ' · ' + s.git.ahead + ' to push';
    } else {
      state_ = 'synced'; label = wsName + ' · synced';
    }
    pill.dataset.state = state_;
    text.textContent = label;
    pill.title = `Workspace: ${wsName}\nBranch: ${s.git.branch || '—'}\nRemote: ${s.git.remote || '—'}\nGitHub: ${gh.github.connected ? gh.github.login : 'not connected'}\nClick for settings.`;
  };

  function currentWorkspaceName() {
    const p = state.currentDoc ? state.currentDoc.path : state.currentFolder || '';
    if (p) return splitWorkspacePath(p).workspace;
    const roots = (state.index && state.index.roots) || [];
    return roots[0] ? roots[0].name : null;
  }

  // Called from renderSettings — returns the DOM for the GitHub settings
  // section (account + per-workspace cards).
  gh.renderSettingsSection = function renderSettingsSection() {
    const section = el('div', { class: 'settings-section', dataset: { section: 'github' } });
    section.appendChild(el('h3', null, 'GitHub'));

    // ---- account
    if (gh.github.connected) {
      const card = el('div', { class: 'gh-account' });
      card.appendChild(el('div', null, [
        el('div', { class: 'gh-login' }, '@' + (gh.github.login || '?')),
        el('div', { class: 'gh-status ok' }, 'Connected'),
      ]));
      const actions = el('div', { class: 'gh-actions' });
      const disc = el('button', { class: 'danger' }, 'Disconnect');
      disc.addEventListener('click', async () => {
        await fetch('/api/github/disconnect', { method: 'POST' });
        await gh.refresh();
      });
      actions.appendChild(disc);
      card.appendChild(actions);
      section.appendChild(card);
    } else {
      const card = el('div', { class: 'gh-connect-area' });
      card.appendChild(el('div', { class: 'settings-help' },
        'Connect a GitHub account to push your workspaces and view document history.'));
      // PAT path
      const tokenRow = el('div', { class: 'gh-row' });
      const tokenInput = el('input', {
        type: 'password',
        class: 'gh-token',
        placeholder: 'Paste a personal access token (scope: repo)',
        autocomplete: 'off',
        spellcheck: 'false',
      });
      tokenRow.appendChild(tokenInput);
      const tokenBtn = el('button', { class: 'btn-primary' }, 'Connect');
      const statusLine = el('div', { class: 'gh-status' });
      const doTokenConnect = async () => {
        const t = tokenInput.value.trim();
        if (!t) return;
        statusLine.textContent = 'Validating…'; statusLine.className = 'gh-status';
        try {
          const r = await fetch('/api/github/connect', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ token: t }),
          });
          const j = await r.json();
          if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
          statusLine.textContent = 'Connected as @' + j.login;
          statusLine.className = 'gh-status ok';
          tokenInput.value = '';
          await gh.refresh();
        } catch (err) {
          statusLine.textContent = err.message;
          statusLine.className = 'gh-status error';
        }
      };
      tokenBtn.addEventListener('click', doTokenConnect);
      tokenInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); doTokenConnect(); } });
      tokenRow.appendChild(tokenBtn);
      card.appendChild(tokenRow);
      card.appendChild(el('div', { class: 'settings-help' },
        'Create one at github.com/settings/tokens (classic) with the “repo” scope, or use a fine-grained token with read+write Contents on the repos you want to sync.'));
      card.appendChild(statusLine);

      // Device flow (only if server has client_id)
      if (gh.github.deviceFlow) {
        const sep = el('div', { class: 'settings-help' }, 'Or use Device Flow:');
        sep.style.marginTop = '10px';
        card.appendChild(sep);
        const dfBtn = el('button', null, 'Connect via Device Flow');
        const dfCard = el('div', { class: 'gh-device-card', style: 'display:none;' });
        dfBtn.addEventListener('click', () => gh.startDeviceFlow(dfCard, statusLine));
        card.appendChild(dfBtn);
        card.appendChild(dfCard);
      }
      section.appendChild(card);
    }

    // ---- per-workspace cards
    const roots = (state.index && state.index.roots) || [];
    for (const r of roots) {
      section.appendChild(gh.renderWorkspaceCard(r));
    }
    return section;
  };

  gh.renderWorkspaceCard = function renderWorkspaceCard(root) {
    const s = gh.perWs.get(root.name);
    const card = el('div', { class: 'git-ws-card', dataset: { ws: root.name } });
    const head = el('div', { class: 'git-ws-head' });
    head.appendChild(el('div', { class: 'git-ws-name' }, root.name));
    head.appendChild(el('div', { class: 'git-ws-status' }, gh.statusSummary(s)));
    card.appendChild(head);

    if (!s) {
      card.appendChild(el('div', { class: 'settings-help' }, 'Loading…'));
      return card;
    }
    const cfg = s.config || {};

    if (!s.git.isRepo) {
      const help = el('div', { class: 'settings-help' },
        'Not a git repository. Click Initialize to create one and start tracking changes.');
      card.appendChild(help);
      const actions = el('div', { class: 'git-ws-actions' });
      const initBtn = el('button', { class: 'btn-primary' }, 'Initialize git');
      initBtn.addEventListener('click', () => gh.initRepo(root));
      actions.appendChild(initBtn);
      card.appendChild(actions);
      return card;
    }

    // is-repo
    if (s.git.remote) {
      card.appendChild(el('div', { class: 'settings-help' }, 'Remote: ' + s.git.remote));
    } else {
      card.appendChild(el('div', { class: 'settings-help' },
        gh.github.connected
          ? 'No remote configured. Connect this workspace to a GitHub repo to enable push.'
          : 'No remote configured. Connect GitHub first, then attach a repo.'));
    }
    // toggles
    const t1 = el('label', { class: 'git-toggle-row' });
    const cb1 = el('input', { type: 'checkbox' });
    if (cfg.autoCommit) cb1.setAttribute('checked', '');
    cb1.addEventListener('change', () => gh.setConfig(root.name, { autoCommit: cb1.checked }));
    t1.appendChild(cb1);
    t1.appendChild(document.createTextNode('Auto-commit changes (debounced)'));
    card.appendChild(t1);
    const t2 = el('label', { class: 'git-toggle-row' });
    const cb2 = el('input', { type: 'checkbox' });
    if (cfg.autoPush) cb2.setAttribute('checked', '');
    cb2.addEventListener('change', () => gh.setConfig(root.name, { autoPush: cb2.checked }));
    t2.appendChild(cb2);
    t2.appendChild(document.createTextNode('Auto-push after commit'));
    card.appendChild(t2);

    // actions
    const actions = el('div', { class: 'git-ws-actions' });
    if (!s.git.remote && gh.github.connected) {
      const createBtn = el('button', null, 'Create GitHub repo…');
      createBtn.addEventListener('click', () => gh.promptCreateRepo(root));
      actions.appendChild(createBtn);
      const attachBtn = el('button', null, 'Attach existing repo URL…');
      attachBtn.addEventListener('click', () => gh.promptAttachRepo(root));
      actions.appendChild(attachBtn);
    }
    if (s.git.remote) {
      const pushBtn = el('button', null, s.git.ahead ? `Push (${s.git.ahead})` : 'Push');
      pushBtn.disabled = !gh.github.connected;
      pushBtn.addEventListener('click', () => gh.push(root.name, pushBtn));
      actions.appendChild(pushBtn);
      const pullBtn = el('button', null, s.git.behind ? `Pull (${s.git.behind})` : 'Pull');
      pullBtn.disabled = !gh.github.connected;
      pullBtn.addEventListener('click', () => gh.pull(root.name, pullBtn));
      actions.appendChild(pullBtn);
    }
    if (s.git.dirty) {
      const commitBtn = el('button', null, 'Commit now');
      commitBtn.addEventListener('click', () => gh.commitNow(root.name, commitBtn));
      actions.appendChild(commitBtn);
    }
    card.appendChild(actions);
    return card;
  };

  gh.statusSummary = function statusSummary(s) {
    if (!s) return '—';
    if (!s.git.isRepo) return 'not a repo';
    const bits = [];
    if (s.git.branch) bits.push(s.git.branch);
    if (s.git.dirty) bits.push((s.git.changed + s.git.untracked + s.git.staged) + ' changed');
    else bits.push('clean');
    if (s.git.ahead) bits.push(s.git.ahead + '↑');
    if (s.git.behind) bits.push(s.git.behind + '↓');
    return bits.join(' · ');
  };

  gh.initRepo = async function initRepo(root) {
    const r = await fetch('/api/git/init', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: root.name }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      uiAlert('Init failed: ' + (j.error || r.status));
      return;
    }
    await gh.refresh();
  };

  gh.setConfig = async function setConfig(wsName, patch) {
    await fetch('/api/git/configure', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: wsName, ...patch }),
    });
    await gh.refresh();
  };

  gh.commitNow = async function commitNow(wsName, btn) {
    const orig = btn.textContent; btn.disabled = true; btn.textContent = 'Committing…';
    try {
      const r = await fetch('/api/git/commit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: wsName, message: 'clawdoc: manual commit' }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        uiAlert('Commit failed: ' + (j.error || r.status));
      }
    } finally {
      btn.disabled = false; btn.textContent = orig;
      await gh.refresh();
    }
  };

  gh.push = async function push(wsName, btn) {
    const orig = btn.textContent; btn.disabled = true; btn.textContent = 'Pushing…';
    try {
      const r = await fetch('/api/git/push', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: wsName }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        uiAlert('Push failed: ' + (j.error || r.status));
      }
    } finally {
      btn.disabled = false; btn.textContent = orig;
      await gh.refresh();
    }
  };

  gh.pull = async function pull(wsName, btn) {
    const orig = btn.textContent; btn.disabled = true; btn.textContent = 'Pulling…';
    try {
      const r = await fetch('/api/git/pull', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: wsName }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        uiAlert('Pull failed: ' + (j.error || r.status));
      }
    } finally {
      btn.disabled = false; btn.textContent = orig;
      await gh.refresh();
    }
  };

  gh.promptCreateRepo = async function promptCreateRepo(root) {
    const name = await uiPrompt('Repo name on GitHub:', root.name.toLowerCase().replace(/[^a-z0-9-_]/g, '-'), { title: 'Create GitHub repo' });
    if (!name) return;
    const isPriv = await uiConfirm('Make this repo private? (Cancel = public)', { title: 'Repo visibility' });
    try {
      const r = await fetch('/api/github/repo/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, private: isPriv, description: 'ClawDoc workspace: ' + root.name }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
      // Init local repo (if not already) + add remote.
      await fetch('/api/git/init', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: root.name, repoUrl: j.cloneUrl, branch: j.defaultBranch }),
      });
      await gh.setConfig(root.name, { repo: j.fullName });
      await gh.refresh();
    } catch (err) {
      uiAlert('Create failed: ' + err.message);
    }
  };

  gh.promptAttachRepo = async function promptAttachRepo(root) {
    const url = await uiPrompt('GitHub repo URL (https://github.com/owner/repo.git):', '', { title: 'Attach GitHub repo', placeholder: 'https://github.com/owner/repo.git' });
    if (!url) return;
    try {
      await fetch('/api/git/init', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: root.name, repoUrl: url }),
      });
      // Try to extract owner/name for repo label.
      const m = url.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
      if (m) await gh.setConfig(root.name, { repo: m[1] + '/' + m[2] });
      await gh.refresh();
    } catch (err) {
      uiAlert('Attach failed: ' + err.message);
    }
  };

  gh.startDeviceFlow = async function startDeviceFlow(cardEl, statusEl) {
    cardEl.style.display = '';
    cardEl.innerHTML = 'Starting…';
    try {
      const r = await fetch('/api/github/device/start', { method: 'POST' });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
      gh.deviceSession = { id: j.id };
      gh.pollDeviceFlow(cardEl, statusEl);
    } catch (err) {
      cardEl.textContent = 'Failed to start device flow: ' + err.message;
      cardEl.classList.add('error');
    }
  };

  gh.pollDeviceFlow = async function pollDeviceFlow(cardEl, statusEl) {
    if (!gh.deviceSession) return;
    try {
      const r = await fetch('/api/github/device/poll?id=' + encodeURIComponent(gh.deviceSession.id));
      const j = await r.json();
      if (j.done && j.login) {
        cardEl.innerHTML = '';
        statusEl.textContent = 'Connected as @' + j.login;
        statusEl.className = 'gh-status ok';
        gh.deviceSession = null;
        await gh.refresh();
        return;
      }
      const v = j.verification;
      if (v) {
        cardEl.innerHTML = '';
        cardEl.appendChild(el('div', null, 'Visit:'));
        const a = el('a', { href: v.verification_uri, target: '_blank', rel: 'noopener' }, v.verification_uri);
        cardEl.appendChild(a);
        cardEl.appendChild(el('div', { style: 'margin-top:6px;' }, 'Enter code:'));
        cardEl.appendChild(el('div', { class: 'gh-code' }, v.user_code));
        cardEl.appendChild(el('div', { class: 'gh-status' }, 'Waiting for you to authorize…'));
      }
      setTimeout(() => gh.pollDeviceFlow(cardEl, statusEl), Math.max(2, (v && v.interval) || 5) * 1000);
    } catch (err) {
      cardEl.textContent = 'Poll failed: ' + err.message;
    }
  };

  // ---------- document history ----------
  gh.openHistory = async function openHistory(doc) {
    gh.historyDoc = doc;
    gh.historyCommits = [];
    gh.historyActiveOid = null;
    gh.historyOpen = true;
    $('#history-modal').classList.remove('hidden');
    applyHistoryMaximized();
    $('#history-doc').textContent = doc.path;
    $('#history-commits').innerHTML = '<div class="empty" style="padding:20px;color:var(--text-dim);font-size:13px;">Loading commits…</div>';
    $('#history-diff').innerHTML = '<div class="empty">Select a commit on the left to see what changed.</div>';
    const { workspace, rel } = splitWorkspacePath(doc.path);
    try {
      const r = await fetch('/api/git/log?workspace=' + encodeURIComponent(workspace) +
                           '&path=' + encodeURIComponent(rel) + '&limit=200');
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || 'log failed');
      gh.historyCommits = j.commits || [];
      gh.renderHistoryCommits();
      if (gh.historyCommits.length) {
        gh.showHistoryDiff(gh.historyCommits[0].oid, gh.historyCommits[0].parents[0] || null);
      } else {
        $('#history-diff').innerHTML = '<div class="empty">No commits found for this file. ' +
          (gh.perWs.get(workspace) && gh.perWs.get(workspace).git.isRepo
            ? 'It may not have been committed yet.'
            : 'Initialize git for this workspace to start tracking history.') + '</div>';
      }
    } catch (err) {
      $('#history-commits').innerHTML = '';
      $('#history-diff').innerHTML = '<div class="empty">Error: ' + escapeHtml(err.message) + '</div>';
    }
  };

  gh.renderHistoryCommits = function renderHistoryCommits() {
    const host = $('#history-commits');
    host.innerHTML = '';
    if (!gh.historyCommits.length) {
      host.innerHTML = '<div class="empty" style="padding:20px;color:var(--text-dim);font-size:13px;">No commits.</div>';
      return;
    }
    for (const c of gh.historyCommits) {
      const row = el('div', { class: 'history-commit' + (c.oid === gh.historyActiveOid ? ' active' : '') });
      const when = new Date((c.author.timestamp || 0) * 1000);
      const ago = relativeTime(when);
      row.appendChild(el('div', { class: 'hc-msg' }, (c.message || '').split('\n')[0]));
      row.appendChild(el('div', { class: 'hc-meta' }, [
        el('code', null, c.oid.slice(0, 7)),
        document.createTextNode(' · ' + (c.author.name || '?') + ' · ' + ago),
      ]));
      row.addEventListener('click', () => {
        gh.showHistoryDiff(c.oid, c.parents[0] || null);
      });
      host.appendChild(row);
    }
  };

  gh.showHistoryDiff = async function showHistoryDiff(oid, parentOid) {
    gh.historyActiveOid = oid;
    gh.renderHistoryCommits();
    const { workspace, rel } = splitWorkspacePath(gh.historyDoc.path);
    const host = $('#history-diff');
    host.innerHTML = '<div class="empty">Loading diff…</div>';
    try {
      const q = '/api/git/diff?workspace=' + encodeURIComponent(workspace) +
                '&path=' + encodeURIComponent(rel) +
                '&oid=' + encodeURIComponent(oid) +
                (parentOid ? '&parent=' + encodeURIComponent(parentOid) : '');
      const r = await fetch(q);
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || 'diff failed');
      if (j.unchanged || !j.patch) {
        host.innerHTML = '<div class="empty">No changes to this file in this commit.</div>';
        return;
      }
      host.innerHTML = '';
      // line-by-line (not side-by-side): one line-number column suits the narrow
      // History modal better than two cramped side-by-side panes, and matches the
      // rich-client tool-diff. NOTE: this alone does not fix the gutter-overflow
      // bug (issue #23) — diff2html's gutters are position:absolute in both
      // formats; the actual fix is `.history-diff { position: relative }` in
      // style.css, which makes the scroll pane their containing block.
      const ui = new window.Diff2HtmlUI(host, j.patch, {
        drawFileList: false,
        matching: 'lines',
        outputFormat: 'line-by-line',
      });
      ui.draw();
    } catch (err) {
      host.innerHTML = '<div class="empty">Error: ' + escapeHtml(err.message) + '</div>';
    }
  };

  function closeHistoryModal() {
    gh.historyOpen = false;
    $('#history-modal').classList.add('hidden');
  }

  // Reflect gh.historyMaximized onto the modal + the toggle button. Kept in one
  // place so openHistory() can re-apply the remembered state on each open.
  function applyHistoryMaximized() {
    const modal = $('#history-modal');
    const btn = $('#history-maximize');
    if (modal) modal.classList.toggle('maximized', !!gh.historyMaximized);
    if (btn) {
      btn.innerHTML = gh.historyMaximized ? ICON_FULLSCREEN_EXIT : ICON_FULLSCREEN;
      const label = gh.historyMaximized ? 'Restore' : 'Maximize';
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
  }

  function toggleHistoryMaximize() {
    gh.historyMaximized = !gh.historyMaximized;
    try { localStorage.setItem('clawdoc.historyMaximized', gh.historyMaximized ? '1' : '0'); } catch {}
    applyHistoryMaximized();
  }

  function relativeTime(d) {
    const s = (Date.now() - d.getTime()) / 1000;
    if (s < 60) return Math.floor(s) + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 2592000) return Math.floor(s / 86400) + 'd ago';
    return d.toLocaleDateString();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
