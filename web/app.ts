import {
  collectPanes,
  randomId,
  removePaneFromTree,
  splitPaneInTree,
  updatePaneInTree,
  updateSplitRatioInTree,
} from './split-tree.js';
import { PaneWidget } from './terminal.js';
import type {
  DeckLayout,
  LayoutNode,
  PaneNode,
  SessionInfo,
  SplitDirection,
  TabLayout,
} from './types.js';

const appRoot = document.getElementById('app') as HTMLDivElement;
const loginScreen = document.getElementById('login-screen') as HTMLDivElement;
const loginForm = document.getElementById('login-form') as HTMLFormElement;
const loginUser = document.getElementById('login-user') as HTMLInputElement;
const loginPass = document.getElementById('login-pass') as HTMLInputElement;
const loginError = document.getElementById('login-error') as HTMLDivElement;
const userBadge = document.getElementById('user-badge') as HTMLSpanElement;
const logoutBtn = document.getElementById('logout-btn') as HTMLButtonElement;
const tabBar = document.getElementById('tab-bar') as HTMLDivElement;
const newTabBtn = document.getElementById('new-tab-btn') as HTMLButtonElement;
const viewTabsBtn = document.getElementById('view-tabs-btn') as HTMLButtonElement;
const viewGridBtn = document.getElementById('view-grid-btn') as HTMLButtonElement;
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement;
const newSessionBtn = document.getElementById('new-session-btn') as HTMLButtonElement;
const newSessionModal = document.getElementById('new-session-modal') as HTMLDivElement;
const newSessionForm = document.getElementById('new-session-form') as HTMLFormElement;
const newSessionName = document.getElementById('new-session-name') as HTMLInputElement;
const newSessionRoot = document.getElementById('new-session-root') as HTMLSelectElement;
const newSessionDir = document.getElementById('new-session-dir') as HTMLInputElement;
const newSessionNewTab = document.getElementById('new-session-newtab') as HTMLInputElement;
const newSessionError = document.getElementById('new-session-error') as HTMLDivElement;
const newSessionCancel = document.getElementById('new-session-cancel') as HTMLButtonElement;
const newSessionCancelBtn = document.getElementById('new-session-cancel-btn') as HTMLButtonElement;
const filesBtn = document.getElementById('files-btn') as HTMLButtonElement;
const filesPane = document.getElementById('files-pane') as HTMLElement;
const filesResizer = document.getElementById('files-resizer') as HTMLDivElement;
const filesFollowBtn = document.getElementById('files-follow-btn') as HTMLButtonElement;
const filesUpBtn = document.getElementById('files-up-btn') as HTMLButtonElement;
const filesMkdirBtn = document.getElementById('files-mkdir-btn') as HTMLButtonElement;
const filesUploadBtn = document.getElementById('files-upload-btn') as HTMLButtonElement;
const filesUploadInput = document.getElementById('files-upload-input') as HTMLInputElement;
const filesRefreshBtn = document.getElementById('files-refresh-btn') as HTMLButtonElement;
const filesCloseBtn = document.getElementById('files-close-btn') as HTMLButtonElement;
const filesRootSelect = document.getElementById('files-root-select') as HTMLSelectElement;
const filesBreadcrumbs = document.getElementById('files-breadcrumbs') as HTMLDivElement;
const filesShowHidden = document.getElementById('files-show-hidden') as HTMLInputElement;
const filesNotice = document.getElementById('files-notice') as HTMLDivElement;
const filesList = document.getElementById('files-list') as HTMLDivElement;
const filesDropOverlay = document.getElementById('files-drop-overlay') as HTMLDivElement;
const filesProgress = document.getElementById('files-progress') as HTMLDivElement;
const filesProgressLabel = document.getElementById('files-progress-label') as HTMLSpanElement;
const filesProgressBar = document.getElementById('files-progress-bar') as HTMLDivElement;
const filesProgressCancel = document.getElementById('files-progress-cancel') as HTMLButtonElement;
const notesBtn = document.getElementById('notes-btn') as HTMLButtonElement;
const notesPane = document.getElementById('notes-pane') as HTMLElement;
const notesResizer = document.getElementById('notes-resizer') as HTMLDivElement;
const notesEditor = document.getElementById('notes-editor') as HTMLTextAreaElement;
const notesStatus = document.getElementById('notes-status') as HTMLSpanElement;
const notesCopyBtn = document.getElementById('notes-copy-btn') as HTMLButtonElement;
const notesCloseBtn = document.getElementById('notes-close-btn') as HTMLButtonElement;
const notesLinks = document.getElementById('notes-links') as HTMLDivElement;
const mobileKeysBtn = document.getElementById('mobile-keys-btn') as HTMLButtonElement;
const mobileKeybar = document.getElementById('mobile-keybar') as HTMLDivElement;
const mkeyCtrl = document.getElementById('mkey-ctrl') as HTMLButtonElement;
const globalStatus = document.getElementById('global-status') as HTMLSpanElement;
const workspace = document.getElementById('workspace') as HTMLDivElement;
const gridWorkspace = document.getElementById('grid-workspace') as HTMLDivElement;
const statusLeft = document.getElementById('status-left') as HTMLSpanElement;

let sessions: SessionInfo[] = [];
let allowedSessionDirs: string[] = [];
let allowedFileDirs: string[] = [];
let layout: DeckLayout = { version: 1, activeTabId: null, tabs: [] };
const paneWidgets = new Map<string, PaneWidget>();
const tabPanels = new Map<string, HTMLDivElement>();
let saveTimer: number | null = null;
let csrfToken: string | null = null;
let viewMode: 'tabs' | 'grid' = 'tabs';
let focusedPaneId: string | null = null;
let zoomedPaneId: string | null = null;
let ctrlArmed = false;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

function defaultPane(session = ''): PaneNode {
  return {
    type: 'pane',
    id: randomId('pane'),
    session,
    mode: 'rw',
    grouped: false,
  };
}

function createTab(title?: string, session?: string): TabLayout {
  const idx = layout.tabs.length + 1;
  const chosenSession = session ?? sessions[0]?.name ?? '';
  return {
    id: randomId('tab'),
    title: title ?? (chosenSession || `Tab ${idx}`),
    root: defaultPane(chosenSession),
  };
}

function scheduleSave(): void {
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
  }
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    void persistLayout();
  }, 250);
}

async function persistLayout(): Promise<void> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    const res = await fetch('/api/layout', {
      method: 'PUT',
      headers,
      body: JSON.stringify(layout),
    });
    if (!res.ok) {
      globalStatus.textContent = `save failed (${res.status})`;
    }
  } catch {
    globalStatus.textContent = 'save failed';
  }
}

async function fetchSessions(): Promise<void> {
  try {
    const res = await fetch('/api/sessions');
    if (!res.ok) {
      globalStatus.textContent = `sessions error (${res.status})`;
      return;
    }
    const data = (await res.json()) as {
      sessions: SessionInfo[];
      allowedSessionDirs?: string[];
      allowedFileDirs?: string[];
    };
    sessions = data.sessions;
    allowedSessionDirs = Array.isArray(data.allowedSessionDirs) ? data.allowedSessionDirs : [];
    allowedFileDirs = Array.isArray(data.allowedFileDirs) ? data.allowedFileDirs : [];
    newSessionBtn.classList.toggle('hidden', allowedSessionDirs.length === 0);
    filesBtn.classList.toggle('hidden', allowedFileDirs.length === 0);
    if (allowedFileDirs.length === 0) {
      toggleFilesPane(false);
    }
    globalStatus.textContent = `${sessions.length} session${sessions.length === 1 ? '' : 's'}`;
    for (const widget of paneWidgets.values()) {
      widget.syncSessions(sessions);
    }
  } catch {
    globalStatus.textContent = 'sessions unreachable';
  }
}

async function loadInitialLayout(): Promise<void> {
  try {
    const res = await fetch('/api/layout');
    if (res.ok) {
      const loaded = (await res.json()) as DeckLayout;
      if (loaded && Array.isArray(loaded.tabs) && loaded.tabs.length > 0) {
        layout = loaded;
        return;
      }
    }
  } catch {
    // fallback to default tab
  }
  const initial = createTab(sessions[0]?.name ?? 'Main', sessions[0]?.name ?? '');
  layout = { version: 1, activeTabId: initial.id, tabs: [initial] };
  scheduleSave();
}

function updateFocusUI(paneId: string | null): void {
  focusedPaneId = paneId;
  for (const [id, widget] of paneWidgets.entries()) {
    widget.setFocused(id === focusedPaneId);
  }
  updateStatusBar();
  if (!filesPane.classList.contains('hidden') && filesFollowCwd) {
    void syncFilesToActiveSession();
  }
}

function updateStatusBar(): void {
  const modeLabel = viewMode === 'grid' ? 'Tile Grid' : 'Tabs';
  if (!focusedPaneId) {
    statusLeft.textContent = `${modeLabel} · ${layout.tabs.length} tab(s)`;
    return;
  }
  const tab = findTabByPane(focusedPaneId);
  const pane = tab ? collectPanes(tab.root).find((p) => p.id === focusedPaneId) : undefined;
  const widget = paneWidgets.get(focusedPaneId);
  const dims = widget?.getDimensions();
  const sessLabel = pane?.session || 'unassigned';
  const dimText = dims ? `${dims.cols}×${dims.rows}` : '';
  statusLeft.textContent = `${modeLabel} · ${tab?.title ?? ''} · ${sessLabel} (${pane?.mode ?? 'rw'}) ${dimText}`;
}

function getOrCreatePaneWidget(pane: PaneNode): PaneWidget {
  const existing = paneWidgets.get(pane.id);
  if (existing) {
    existing.update(pane);
    return existing;
  }
  const created = new PaneWidget(pane, {
    getSessions: () => sessions,
    onUpdate: (paneId, patch) => {
      const tab = findTabByPane(paneId);
      if (!tab) return;
      tab.root = updatePaneInTree(tab.root, paneId, patch);
      const w = paneWidgets.get(paneId);
      const updated = collectPanes(tab.root).find((p) => p.id === paneId);
      if (w && updated) w.update(updated);
      updateStatusBar();
      scheduleSave();
    },
    onSplit: (paneId, dir: SplitDirection) => {
      const tab = findTabByPane(paneId);
      if (!tab) return;
      zoomedPaneId = null;
      const source = collectPanes(tab.root).find((p) => p.id === paneId);
      const nextPane = defaultPane(source?.session ?? sessions[0]?.name ?? '');
      if (source?.session) {
        nextPane.grouped = true;
      }
      tab.root = splitPaneInTree(tab.root, paneId, dir, nextPane);
      if (viewMode === 'grid') {
        setViewMode('tabs');
      } else {
        renderWorkspace();
      }
      updateFocusUI(nextPane.id);
      scheduleSave();
    },
    onZoomToggle: (paneId) => {
      if (viewMode === 'grid') {
        const tab = findTabByPane(paneId);
        if (tab) {
          layout.activeTabId = tab.id;
        }
        zoomedPaneId = paneId;
        setViewMode('tabs');
        updateFocusUI(paneId);
        return;
      }
      zoomedPaneId = zoomedPaneId === paneId ? null : paneId;
      renderWorkspace();
      updateFocusUI(paneId);
    },
    onClose: (paneId) => {
      const tab = findTabByPane(paneId);
      if (!tab) return;
      if (zoomedPaneId === paneId) zoomedPaneId = null;
      const nextRoot = removePaneFromTree(tab.root, paneId);
      disposePaneWidget(paneId);
      if (!nextRoot) {
        closeTab(tab.id);
      } else {
        tab.root = nextRoot;
        renderWorkspace();
        scheduleSave();
      }
    },
    onFocus: (paneId) => {
      updateFocusUI(paneId);
    },
    onStatusChange: () => {
      renderTabs();
      updateStatusBar();
    },
    transformInput: (data) => {
      if (!ctrlArmed) return data;
      ctrlArmed = false;
      mkeyCtrl.classList.remove('armed');
      if (data.length === 1) {
        const upper = data.toUpperCase().charCodeAt(0);
        if (upper >= 64 && upper <= 95) {
          return String.fromCharCode(upper - 64);
        }
      }
      return data;
    },
  });
  paneWidgets.set(pane.id, created);
  return created;
}

function disposePaneWidget(paneId: string): void {
  const widget = paneWidgets.get(paneId);
  if (widget) {
    widget.dispose();
    paneWidgets.delete(paneId);
  }
  if (focusedPaneId === paneId) focusedPaneId = null;
  if (zoomedPaneId === paneId) zoomedPaneId = null;
}

function findTabByPane(paneId: string): TabLayout | undefined {
  return layout.tabs.find((tab) => collectPanes(tab.root).some((p) => p.id === paneId));
}

function buildSplitDom(tab: TabLayout, node: LayoutNode): HTMLElement {
  if (node.type === 'pane') {
    const w = getOrCreatePaneWidget(node);
    w.setZoomed(zoomedPaneId === node.id);
    return w.element;
  }

  const wrapper = document.createElement('div');
  wrapper.className = `split-node dir-${node.direction}`;

  const firstBox = document.createElement('div');
  firstBox.className = 'split-child';
  firstBox.style.flex = `${node.ratio} 1 0`;
  firstBox.appendChild(buildSplitDom(tab, node.first));

  const gutter = document.createElement('div');
  gutter.className = 'split-gutter';

  const secondBox = document.createElement('div');
  secondBox.className = 'split-child';
  secondBox.style.flex = `${1 - node.ratio} 1 0`;
  secondBox.appendChild(buildSplitDom(tab, node.second));

  gutter.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    gutter.classList.add('dragging');
    try {
      gutter.setPointerCapture(ev.pointerId);
    } catch {
      // ignore if capture unsupported
    }
    const rect = wrapper.getBoundingClientRect();

    const onMove = (moveEv: PointerEvent) => {
      const ratio =
        node.direction === 'h'
          ? (moveEv.clientX - rect.left) / Math.max(1, rect.width)
          : (moveEv.clientY - rect.top) / Math.max(1, rect.height);
      const clamped = Math.min(0.85, Math.max(0.15, ratio));
      firstBox.style.flex = `${clamped} 1 0`;
      secondBox.style.flex = `${1 - clamped} 1 0`;
      tab.root = updateSplitRatioInTree(tab.root, node.id, clamped);
      for (const p of collectPanes(tab.root)) {
        paneWidgets.get(p.id)?.fit();
      }
    };

    const onUp = () => {
      gutter.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      scheduleSave();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  wrapper.append(firstBox, gutter, secondBox);
  return wrapper;
}

function getTabHealth(tab: TabLayout): 'connected' | 'error' | 'idle' {
  const panes = collectPanes(tab.root);
  if (panes.some((p) => paneWidgets.get(p.id)?.connectionState === 'error')) return 'error';
  if (panes.some((p) => paneWidgets.get(p.id)?.connectionState === 'connected')) return 'connected';
  return 'idle';
}

function renderTabs(): void {
  tabBar.innerHTML = '';
  for (let i = 0; i < layout.tabs.length; i += 1) {
    const tab = layout.tabs[i];
    const el = document.createElement('div');
    el.className = tab.id === layout.activeTabId && viewMode === 'tabs' ? 'tab active' : 'tab';
    el.setAttribute('role', 'tab');
    el.title = `${tab.title} (Alt+${i + 1}; double-click to rename)`;

    const idxBadge = document.createElement('span');
    idxBadge.className = 'tab-index';
    idxBadge.textContent = String(i + 1);

    const dot = document.createElement('span');
    const health = getTabHealth(tab);
    dot.className = health === 'idle' ? 'tab-dot' : `tab-dot ${health}`;

    const label = document.createElement('span');
    label.textContent = tab.title;
    label.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      const renamed = window.prompt('Rename tab:', tab.title);
      if (renamed && renamed.trim()) {
        tab.title = renamed.trim().slice(0, 64);
        renderTabs();
        scheduleSave();
      }
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '×';
    closeBtn.title = 'Close tab';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    });

    el.addEventListener('click', () => {
      if (viewMode === 'grid') {
        setViewMode('tabs');
      }
      activateTab(tab.id);
    });
    el.append(idxBadge, dot, label, closeBtn);
    tabBar.appendChild(el);
  }
}

function renderGridWorkspace(): void {
  gridWorkspace.innerHTML = '';
  const allPanes: PaneNode[] = [];
  for (const tab of layout.tabs) {
    allPanes.push(...collectPanes(tab.root));
  }

  const cols = allPanes.length <= 1 ? 1 : allPanes.length <= 4 ? 2 : 3;
  gridWorkspace.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;

  for (const pane of allPanes) {
    const widget = getOrCreatePaneWidget(pane);
    widget.setZoomed(false);
    gridWorkspace.appendChild(widget.element);
  }

  requestAnimationFrame(() => {
    for (const p of allPanes) {
      paneWidgets.get(p.id)?.ensureVisibleReady();
    }
  });
}

function setViewMode(mode: 'tabs' | 'grid'): void {
  viewMode = mode;
  viewTabsBtn.classList.toggle('active', mode === 'tabs');
  viewGridBtn.classList.toggle('active', mode === 'grid');
  workspace.classList.toggle('hidden', mode !== 'tabs');
  gridWorkspace.classList.toggle('hidden', mode !== 'grid');
  renderWorkspace();
}

function renderWorkspace(): void {
  const livePaneIds = new Set<string>();
  for (const tab of layout.tabs) {
    for (const p of collectPanes(tab.root)) {
      livePaneIds.add(p.id);
    }
  }
  for (const id of [...paneWidgets.keys()]) {
    if (!livePaneIds.has(id)) {
      disposePaneWidget(id);
    }
  }

  if (viewMode === 'grid') {
    renderGridWorkspace();
    renderTabs();
    updateStatusBar();
    return;
  }

  const liveTabIds = new Set(layout.tabs.map((t) => t.id));
  for (const [tabId, panel] of [...tabPanels.entries()]) {
    if (!liveTabIds.has(tabId)) {
      panel.remove();
      tabPanels.delete(tabId);
    }
  }

  for (const tab of layout.tabs) {
    let panel = tabPanels.get(tab.id);
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'tab-panel';
      tabPanels.set(tab.id, panel);
      workspace.appendChild(panel);
    }
    panel.className = tab.id === layout.activeTabId ? 'tab-panel active' : 'tab-panel';
    panel.innerHTML = '';

    const panesInTab = collectPanes(tab.root);
    const zoomed = zoomedPaneId ? panesInTab.find((p) => p.id === zoomedPaneId) : undefined;
    if (zoomed) {
      const w = getOrCreatePaneWidget(zoomed);
      w.setZoomed(true);
      panel.appendChild(w.element);
    } else {
      panel.appendChild(buildSplitDom(tab, tab.root));
    }
  }

  renderTabs();
  fitActiveTab();
  updateStatusBar();
}

function fitActiveTab(): void {
  if (viewMode === 'grid') {
    requestAnimationFrame(() => {
      for (const tab of layout.tabs) {
        for (const p of collectPanes(tab.root)) {
          paneWidgets.get(p.id)?.ensureVisibleReady();
        }
      }
    });
    return;
  }
  const active = layout.tabs.find((t) => t.id === layout.activeTabId);
  if (!active) return;
  requestAnimationFrame(() => {
    for (const p of collectPanes(active.root)) {
      paneWidgets.get(p.id)?.ensureVisibleReady();
    }
  });
}

function activateTab(tabId: string): void {
  if (!layout.tabs.some((t) => t.id === tabId)) return;
  layout.activeTabId = tabId;
  zoomedPaneId = null;
  for (const [id, panel] of tabPanels.entries()) {
    panel.className = id === tabId ? 'tab-panel active' : 'tab-panel';
  }
  const active = layout.tabs.find((t) => t.id === tabId);
  const firstPane = active ? collectPanes(active.root)[0] : undefined;
  if (firstPane) updateFocusUI(firstPane.id);
  renderTabs();
  fitActiveTab();
  scheduleSave();
}

function closeTab(tabId: string): void {
  const idx = layout.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const [removed] = layout.tabs.splice(idx, 1);
  for (const p of collectPanes(removed.root)) {
    disposePaneWidget(p.id);
  }
  if (layout.tabs.length === 0) {
    const fresh = createTab(sessions[0]?.name ?? 'Main', sessions[0]?.name ?? '');
    layout.tabs.push(fresh);
    layout.activeTabId = fresh.id;
  } else if (layout.activeTabId === tabId) {
    const nextIdx = Math.min(idx, layout.tabs.length - 1);
    layout.activeTabId = layout.tabs[nextIdx].id;
  }
  renderWorkspace();
  scheduleSave();
}

newTabBtn.addEventListener('click', () => {
  const nextSession =
    sessions.find((s) => !layout.tabs.some((t) => collectPanes(t.root).some((p) => p.session === s.name)))
      ?.name ?? sessions[0]?.name ?? '';
  const tab = createTab(nextSession || undefined, nextSession);
  layout.tabs.push(tab);
  layout.activeTabId = tab.id;
  zoomedPaneId = null;
  renderWorkspace();
  scheduleSave();
});

viewTabsBtn.addEventListener('click', () => setViewMode('tabs'));
viewGridBtn.addEventListener('click', () => setViewMode('grid'));
refreshBtn.addEventListener('click', () => void fetchSessions());

function openNewSessionModal(): void {
  if (allowedSessionDirs.length === 0) return;
  newSessionError.textContent = '';
  newSessionName.value = '';
  newSessionRoot.innerHTML = '';
  for (const dir of allowedSessionDirs) {
    const opt = document.createElement('option');
    opt.value = dir;
    opt.textContent = dir;
    newSessionRoot.appendChild(opt);
  }
  newSessionDir.value = allowedSessionDirs[0];
  newSessionModal.classList.remove('hidden');
  newSessionName.focus();
}

function closeNewSessionModal(): void {
  newSessionModal.classList.add('hidden');
}

newSessionBtn.addEventListener('click', () => openNewSessionModal());
newSessionCancel.addEventListener('click', () => closeNewSessionModal());
newSessionCancelBtn.addEventListener('click', () => closeNewSessionModal());
newSessionModal.addEventListener('click', (ev) => {
  if (ev.target === newSessionModal) closeNewSessionModal();
});
newSessionRoot.addEventListener('change', () => {
  newSessionDir.value = newSessionRoot.value;
});

newSessionForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  newSessionError.textContent = '';
  const name = newSessionName.value.trim();
  const dir = newSessionDir.value.trim();
  const submitBtn = newSessionForm.querySelector('button[type="submit"]') as HTMLButtonElement | null;
  if (submitBtn) submitBtn.disabled = true;

  void (async () => {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name, dir }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        newSessionError.textContent = body.error ?? `Failed (${res.status})`;
        return;
      }
      await fetchSessions();
      closeNewSessionModal();

      if (newSessionNewTab.checked || layout.tabs.length === 0) {
        const tab = createTab(name, name);
        layout.tabs.push(tab);
        layout.activeTabId = tab.id;
        zoomedPaneId = null;
        if (viewMode === 'grid') setViewMode('tabs');
        else renderWorkspace();
        const firstPane = collectPanes(tab.root)[0];
        if (firstPane) updateFocusUI(firstPane.id);
        scheduleSave();
      } else {
        const target = getTargetPaneWidget();
        const targetId = target?.element.dataset.paneId;
        const tab = targetId ? findTabByPane(targetId) : undefined;
        if (targetId && tab) {
          tab.root = updatePaneInTree(tab.root, targetId, { session: name });
          const updated = collectPanes(tab.root).find((p) => p.id === targetId);
          if (updated) paneWidgets.get(targetId)?.update(updated);
          updateStatusBar();
          scheduleSave();
        }
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  })();
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !newSessionModal.classList.contains('hidden')) {
    closeNewSessionModal();
  }
});

// Persistent Notes Scratchpad (hidden behind Notes button until toggled)
let notesSaveTimer: number | null = null;
let notesDirty = false;
const URL_EXTRACT_RE = new RegExp('https?' + '://[^\\s<>"\')\\]]+', 'gi');

function renderNotesLinks(text: string): void {
  const matches = text.match(URL_EXTRACT_RE);
  const unique = matches ? [...new Set(matches)].slice(0, 50) : [];
  notesLinks.innerHTML = '';
  if (unique.length === 0) {
    notesLinks.classList.add('hidden');
    return;
  }
  notesLinks.classList.remove('hidden');
  for (const url of unique) {
    const row = document.createElement('div');
    row.className = 'notes-link-row';
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = url;

    const copyOne = document.createElement('button');
    copyOne.type = 'button';
    copyOne.className = 'pane-btn';
    copyOne.textContent = 'Copy';
    copyOne.addEventListener('click', () => {
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(url).catch(() => {});
      }
    });

    row.append(anchor, copyOne);
    notesLinks.appendChild(row);
  }
}

async function loadNotes(): Promise<void> {
  try {
    const res = await fetch('/api/notes');
    if (!res.ok) return;
    const data = (await res.json()) as { content: string };
    notesEditor.value = data.content ?? '';
    renderNotesLinks(notesEditor.value);
    notesStatus.textContent = 'saved';
    notesStatus.className = 'notes-status';
    notesDirty = false;
  } catch {
    notesStatus.textContent = 'load error';
    notesStatus.className = 'notes-status error';
  }
}

async function saveNotes(): Promise<void> {
  if (!notesDirty) return;
  notesStatus.textContent = 'saving...';
  notesStatus.className = 'notes-status';
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    const res = await fetch('/api/notes', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: notesEditor.value }),
    });
    if (!res.ok) {
      notesStatus.textContent = `error (${res.status})`;
      notesStatus.className = 'notes-status error';
      return;
    }
    notesDirty = false;
    notesStatus.textContent = 'saved';
    notesStatus.className = 'notes-status';
  } catch {
    notesStatus.textContent = 'save failed';
    notesStatus.className = 'notes-status error';
  }
}

function scheduleNotesSave(): void {
  notesDirty = true;
  notesStatus.textContent = 'editing...';
  notesStatus.className = 'notes-status';
  renderNotesLinks(notesEditor.value);
  if (notesSaveTimer !== null) {
    window.clearTimeout(notesSaveTimer);
  }
  notesSaveTimer = window.setTimeout(() => {
    notesSaveTimer = null;
    void saveNotes();
  }, 400);
}

function toggleNotesPane(force?: boolean): void {
  const show = force !== undefined ? force : notesPane.classList.contains('hidden');
  if (show && !filesPane.classList.contains('hidden')) {
    toggleFilesPane(false);
  }
  notesPane.classList.toggle('hidden', !show);
  notesBtn.classList.toggle('active', show);
  if (show) {
    notesEditor.focus();
  } else if (notesDirty) {
    void saveNotes();
  }
  fitActiveTab();
}

interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: string;
  downloadable: boolean;
  navigable: boolean;
}

interface FileListResponse {
  dir: string;
  parent: string | null;
  roots: string[];
  entries: FileEntry[];
  maxUploadBytes: number;
}

let filesCurrentDir: string | null = null;
let filesParentDir: string | null = null;
let filesRoots: string[] = [];
let filesLastEntries: FileEntry[] = [];
let filesFollowCwd = true;
let filesFollowTimer: number | null = null;
let filesFollowInFlight = false;
let filesDragDepth = 0;
let filesActiveXhr: XMLHttpRequest | null = null;
let filesUploadCancelled = false;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function setFilesNotice(message: string | null): void {
  if (!message) {
    filesNotice.textContent = '';
    filesNotice.classList.add('hidden');
    return;
  }
  filesNotice.textContent = message;
  filesNotice.classList.remove('hidden');
}

function getFocusedSessionName(): string | null {
  if (!focusedPaneId) return null;
  const tab = findTabByPane(focusedPaneId);
  const pane = tab ? collectPanes(tab.root).find((p) => p.id === focusedPaneId) : undefined;
  return pane?.session || null;
}

function renderFilesRootSelect(): void {
  filesRootSelect.innerHTML = '';
  if (filesRoots.length <= 1) {
    filesRootSelect.classList.add('hidden');
    return;
  }
  filesRootSelect.classList.remove('hidden');
  for (const root of filesRoots) {
    const opt = document.createElement('option');
    opt.value = root;
    opt.textContent = root;
    if (filesCurrentDir && (filesCurrentDir === root || filesCurrentDir.startsWith(`${root}/`))) {
      opt.selected = true;
    }
    filesRootSelect.appendChild(opt);
  }
}

function renderFilesBreadcrumbs(): void {
  filesBreadcrumbs.innerHTML = '';
  if (!filesCurrentDir) return;
  const activeRoot =
    filesRoots.find((r) => filesCurrentDir === r || filesCurrentDir!.startsWith(`${r}/`)) ??
    filesCurrentDir;

  const addCrumb = (label: string, targetPath: string): void => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'files-crumb';
    btn.textContent = label;
    btn.addEventListener('click', () => {
      setFilesFollow(false);
      void loadFilesDir(targetPath);
    });
    filesBreadcrumbs.appendChild(btn);
  };

  addCrumb(activeRoot, activeRoot);
  if (filesCurrentDir === activeRoot) return;
  const rel = activeRoot === '/' ? filesCurrentDir.slice(1) : filesCurrentDir.slice(activeRoot.length + 1);
  let acc = activeRoot;
  for (const seg of rel.split('/').filter(Boolean)) {
    const sep = document.createElement('span');
    sep.className = 'files-crumb-sep';
    sep.textContent = '/';
    filesBreadcrumbs.appendChild(sep);
    acc = acc === '/' ? `/${seg}` : `${acc}/${seg}`;
    addCrumb(seg, acc);
  }
}

function renderFilesEntries(): void {
  filesList.innerHTML = '';
  const showHidden = filesShowHidden.checked;
  const visible = showHidden
    ? filesLastEntries
    : filesLastEntries.filter((entry) => !entry.name.startsWith('.'));

  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'files-empty';
    empty.textContent = filesLastEntries.length > 0 ? 'Only hidden files in this folder' : 'Folder is empty';
    filesList.appendChild(empty);
    return;
  }

  for (const entry of visible) {
    const row = document.createElement('div');
    row.className = 'files-row';
    row.setAttribute('role', 'listitem');
    if (entry.type === 'symlink' && !entry.downloadable && !entry.navigable) {
      row.classList.add('disabled');
    }

    const iconText = entry.type === 'dir' ? '▸' : entry.type === 'symlink' ? '↪' : '·';
    let mainEl: HTMLElement;
    if (entry.navigable) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'files-row-main';
      btn.title = entry.path;
      btn.addEventListener('click', () => {
        setFilesFollow(false);
        void loadFilesDir(entry.path);
      });
      mainEl = btn;
    } else {
      const span = document.createElement('span');
      span.className = 'files-row-main';
      span.title = entry.path;
      mainEl = span;
    }

    const icon = document.createElement('span');
    icon.className = 'files-row-icon';
    icon.textContent = iconText;
    const nameEl = document.createElement('span');
    nameEl.className = 'files-row-name';
    nameEl.textContent = entry.navigable ? `${entry.name}/` : entry.name;
    mainEl.appendChild(icon);
    mainEl.appendChild(nameEl);
    row.appendChild(mainEl);

    if (entry.downloadable) {
      const sizeEl = document.createElement('span');
      sizeEl.className = 'files-row-size';
      sizeEl.textContent = formatBytes(entry.size);
      row.appendChild(sizeEl);
    }

    const actions = document.createElement('div');
    actions.className = 'files-row-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'pane-btn files-action-btn';
    copyBtn.textContent = '⧉';
    copyBtn.title = 'Copy full path';
    copyBtn.addEventListener('click', () => {
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(entry.path)
          .then(() => {
            copyBtn.textContent = '✓';
            window.setTimeout(() => {
              copyBtn.textContent = '⧉';
            }, 900);
          })
          .catch(() => {});
      }
    });
    actions.appendChild(copyBtn);

    if (entry.downloadable) {
      const dl = document.createElement('a');
      dl.className = 'pane-btn files-action-btn';
      dl.href = `/api/files/download?path=${encodeURIComponent(entry.path)}`;
      dl.download = entry.name;
      dl.textContent = '↓';
      dl.title = `Download ${entry.name}`;
      actions.appendChild(dl);
    }

    row.appendChild(actions);
    filesList.appendChild(row);
  }
}

async function loadFilesDir(dir?: string): Promise<void> {
  try {
    const query = dir ? `?dir=${encodeURIComponent(dir)}` : '';
    const res = await fetch(`/api/files${query}`);
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setFilesNotice(body.error ?? `Failed to list directory (${res.status})`);
      return;
    }
    const data = (await res.json()) as FileListResponse;
    filesCurrentDir = data.dir;
    filesParentDir = data.parent;
    filesRoots = data.roots;
    filesLastEntries = data.entries;
    filesUpBtn.disabled = !filesParentDir;
    setFilesNotice(null);
    renderFilesRootSelect();
    renderFilesBreadcrumbs();
    renderFilesEntries();
  } catch {
    setFilesNotice('Failed to reach file API');
  }
}

async function syncFilesToActiveSession(): Promise<void> {
  if (filesFollowInFlight || filesPane.classList.contains('hidden') || !filesFollowCwd) {
    return;
  }
  const session = getFocusedSessionName();
  if (!session) {
    if (!filesCurrentDir) await loadFilesDir();
    return;
  }
  filesFollowInFlight = true;
  try {
    const res = await fetch(`/api/files/session-cwd?session=${encodeURIComponent(session)}`);
    if (!res.ok) {
      if (!filesCurrentDir) await loadFilesDir();
      return;
    }
    const data = (await res.json()) as { session: string; cwd: string; allowed: boolean };
    if (!data.allowed) {
      setFilesNotice(`Session "${session}" is at ${data.cwd} (outside allowedFileDirs)`);
      if (!filesCurrentDir) await loadFilesDir();
      return;
    }
    if (data.cwd !== filesCurrentDir) {
      await loadFilesDir(data.cwd);
    } else {
      setFilesNotice(null);
    }
  } catch {
    if (!filesCurrentDir) await loadFilesDir();
  } finally {
    filesFollowInFlight = false;
  }
}

function setFilesFollow(enabled: boolean): void {
  filesFollowCwd = enabled;
  filesFollowBtn.classList.toggle('active', enabled);
  filesFollowBtn.textContent = enabled ? 'Follow' : 'Pinned';
  if (enabled && !filesPane.classList.contains('hidden')) {
    startFilesFollowTimer();
    void syncFilesToActiveSession();
  } else {
    stopFilesFollowTimer();
  }
}

function startFilesFollowTimer(): void {
  stopFilesFollowTimer();
  if (!filesFollowCwd || filesPane.classList.contains('hidden')) return;
  filesFollowTimer = window.setInterval(() => {
    void syncFilesToActiveSession();
  }, 2000);
}

function stopFilesFollowTimer(): void {
  if (filesFollowTimer !== null) {
    window.clearInterval(filesFollowTimer);
    filesFollowTimer = null;
  }
}

function toggleFilesPane(force?: boolean): void {
  const show = force !== undefined ? force : filesPane.classList.contains('hidden');
  if (show && allowedFileDirs.length === 0) return;
  if (show && !notesPane.classList.contains('hidden')) {
    toggleNotesPane(false);
  }
  filesPane.classList.toggle('hidden', !show);
  filesBtn.classList.toggle('active', show);
  if (show) {
    if (filesFollowCwd) {
      void syncFilesToActiveSession();
      startFilesFollowTimer();
    } else {
      void loadFilesDir(filesCurrentDir ?? undefined);
    }
  } else {
    stopFilesFollowTimer();
  }
  fitActiveTab();
}

function uploadSingleFile(file: File, dir: string, overwrite: boolean): Promise<'ok' | 'conflict' | 'cancelled' | 'error'> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    filesActiveXhr = xhr;
    const url = `/api/files/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}&overwrite=${overwrite ? '1' : '0'}`;
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (csrfToken) xhr.setRequestHeader('X-CSRF-Token', csrfToken);

    filesProgress.classList.remove('hidden');
    filesProgressLabel.textContent = `Uploading ${file.name} (0%)`;
    filesProgressBar.style.width = '0%';

    xhr.upload.addEventListener('progress', (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
        filesProgressLabel.textContent = `Uploading ${file.name} (${pct}%)`;
        filesProgressBar.style.width = `${pct}%`;
      }
    });

    xhr.addEventListener('load', () => {
      filesActiveXhr = null;
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve('ok');
        return;
      }
      if (xhr.status === 409) {
        resolve('conflict');
        return;
      }
      let msg = `Upload failed (${xhr.status})`;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // ignore
      }
      setFilesNotice(msg);
      resolve('error');
    });

    xhr.addEventListener('abort', () => {
      filesActiveXhr = null;
      resolve('cancelled');
    });

    xhr.addEventListener('error', () => {
      filesActiveXhr = null;
      setFilesNotice(`Upload failed for ${file.name}`);
      resolve('error');
    });

    xhr.send(file);
  });
}

async function uploadFiles(fileList: FileList | File[]): Promise<void> {
  if (!filesCurrentDir) {
    setFilesNotice('No target directory selected');
    return;
  }
  const dir = filesCurrentDir;
  const items = Array.from(fileList);
  if (items.length === 0) return;
  filesUploadCancelled = false;
  let uploadedAny = false;

  try {
    for (const file of items) {
      if (filesUploadCancelled) break;
      let outcome = await uploadSingleFile(file, dir, false);
      if (outcome === 'conflict') {
        const confirmed = window.confirm(`"${file.name}" already exists in ${dir}. Replace it?`);
        if (!confirmed) continue;
        outcome = await uploadSingleFile(file, dir, true);
      }
      if (outcome === 'ok') {
        uploadedAny = true;
      } else if (outcome === 'cancelled') {
        setFilesNotice('Upload cancelled');
        break;
      }
    }
  } finally {
    filesProgress.classList.add('hidden');
    filesProgressBar.style.width = '0%';
    filesUploadInput.value = '';
  }

  if (uploadedAny) {
    setFilesNotice(null);
    await loadFilesDir(dir);
  }
}

filesBtn.addEventListener('click', () => toggleFilesPane());
filesCloseBtn.addEventListener('click', () => toggleFilesPane(false));
filesFollowBtn.addEventListener('click', () => setFilesFollow(!filesFollowCwd));
filesRefreshBtn.addEventListener('click', () => void loadFilesDir(filesCurrentDir ?? undefined));
filesUpBtn.addEventListener('click', () => {
  if (!filesParentDir) return;
  setFilesFollow(false);
  void loadFilesDir(filesParentDir);
});
filesRootSelect.addEventListener('change', () => {
  setFilesFollow(false);
  void loadFilesDir(filesRootSelect.value);
});
filesShowHidden.addEventListener('change', () => renderFilesEntries());
filesUploadBtn.addEventListener('click', () => filesUploadInput.click());
filesUploadInput.addEventListener('change', () => {
  if (filesUploadInput.files && filesUploadInput.files.length > 0) {
    void uploadFiles(filesUploadInput.files);
  }
});
filesProgressCancel.addEventListener('click', () => {
  filesUploadCancelled = true;
  filesActiveXhr?.abort();
});
filesMkdirBtn.addEventListener('click', () => {
  if (!filesCurrentDir) return;
  const name = window.prompt('New folder name:');
  if (!name || !name.trim()) return;
  void (async () => {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
      const res = await fetch('/api/files/mkdir', {
        method: 'POST',
        headers,
        body: JSON.stringify({ dir: filesCurrentDir, name: name.trim() }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setFilesNotice(body.error ?? `Failed to create folder (${res.status})`);
        return;
      }
      await loadFilesDir(filesCurrentDir);
    } catch {
      setFilesNotice('Failed to create folder');
    }
  })();
});

filesPane.addEventListener('dragenter', (ev) => {
  if (!ev.dataTransfer?.types.includes('Files')) return;
  ev.preventDefault();
  filesDragDepth += 1;
  filesDropOverlay.classList.remove('hidden');
});
filesPane.addEventListener('dragover', (ev) => {
  if (!ev.dataTransfer?.types.includes('Files')) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = 'copy';
});
filesPane.addEventListener('dragleave', () => {
  filesDragDepth = Math.max(0, filesDragDepth - 1);
  if (filesDragDepth === 0) {
    filesDropOverlay.classList.add('hidden');
  }
});
filesPane.addEventListener('drop', (ev) => {
  ev.preventDefault();
  filesDragDepth = 0;
  filesDropOverlay.classList.add('hidden');
  if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
    void uploadFiles(ev.dataTransfer.files);
  }
});

filesResizer.addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
  filesResizer.classList.add('dragging');
  try {
    filesResizer.setPointerCapture(ev.pointerId);
  } catch {
    // ignore
  }
  const onMove = (moveEv: PointerEvent) => {
    const nextWidth = Math.min(window.innerWidth * 0.7, Math.max(240, window.innerWidth - moveEv.clientX));
    filesPane.style.width = `${Math.round(nextWidth)}px`;
    fitActiveTab();
  };
  const onUp = () => {
    filesResizer.classList.remove('dragging');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
});

notesBtn.addEventListener('click', () => toggleNotesPane());
notesCloseBtn.addEventListener('click', () => toggleNotesPane(false));
notesEditor.addEventListener('input', () => scheduleNotesSave());
notesEditor.addEventListener('blur', () => {
  if (notesDirty) void saveNotes();
});
notesCopyBtn.addEventListener('click', () => {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(notesEditor.value).then(() => {
      notesStatus.textContent = 'copied';
    }).catch(() => {});
  }
});

notesResizer.addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
  notesResizer.classList.add('dragging');
  try {
    notesResizer.setPointerCapture(ev.pointerId);
  } catch {
    // ignore
  }
  const onMove = (moveEv: PointerEvent) => {
    const nextWidth = Math.min(window.innerWidth * 0.7, Math.max(240, window.innerWidth - moveEv.clientX));
    notesPane.style.width = `${Math.round(nextWidth)}px`;
    fitActiveTab();
  };
  const onUp = () => {
    notesResizer.classList.remove('dragging');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
});
window.addEventListener('resize', () => fitActiveTab());
void document.fonts?.ready.then(() => fitActiveTab());

// Mobile-only virtual keyboard viewport resize & touch keybar (no-op on desktop > 768px)
const mobileQuery = window.matchMedia('(max-width: 768px)');
if (mobileQuery.matches) {
  mobileKeybar.classList.remove('hidden');
}

function getTargetPaneWidget(): PaneWidget | undefined {
  if (focusedPaneId && paneWidgets.has(focusedPaneId)) {
    return paneWidgets.get(focusedPaneId);
  }
  const active = layout.tabs.find((t) => t.id === layout.activeTabId);
  const first = active ? collectPanes(active.root)[0] : undefined;
  return first ? paneWidgets.get(first.id) : undefined;
}

mobileKeysBtn.addEventListener('click', () => {
  mobileKeybar.classList.toggle('hidden');
  fitActiveTab();
});

mobileKeybar.addEventListener('pointerdown', (ev) => {
  // Prevent tapping keybar buttons from dismissing the virtual keyboard
  ev.preventDefault();
});

mobileKeybar.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest('button.mkey') as HTMLButtonElement | null;
  if (!btn) return;
  if (btn === mkeyCtrl) {
    ctrlArmed = !ctrlArmed;
    mkeyCtrl.classList.toggle('armed', ctrlArmed);
    getTargetPaneWidget()?.focus();
    return;
  }
  const seq = btn.dataset.seq;
  if (seq) {
    ctrlArmed = false;
    mkeyCtrl.classList.remove('armed');
    getTargetPaneWidget()?.sendInput(seq);
  }
});

const syncMobileViewportHeight = (): void => {
  if (!mobileQuery.matches) {
    appRoot.style.height = '';
    return;
  }
  const vv = window.visualViewport;
  if (vv) {
    appRoot.style.height = `${vv.height}px`;
    fitActiveTab();
  }
};

window.visualViewport?.addEventListener('resize', syncMobileViewportHeight);
mobileQuery.addEventListener('change', syncMobileViewportHeight);

window.addEventListener('keydown', (ev) => {
  if (!ev.altKey || ev.ctrlKey || ev.metaKey) return;
  if (/^[1-9]$/.test(ev.key)) {
    const idx = Number.parseInt(ev.key, 10) - 1;
    if (idx < layout.tabs.length) {
      ev.preventDefault();
      if (viewMode === 'grid') setViewMode('tabs');
      activateTab(layout.tabs[idx].id);
    }
  } else if (ev.key === '[' || ev.key === ']') {
    const curIdx = layout.tabs.findIndex((t) => t.id === layout.activeTabId);
    if (curIdx !== -1 && layout.tabs.length > 1) {
      ev.preventDefault();
      if (viewMode === 'grid') setViewMode('tabs');
      const delta = ev.key === '[' ? -1 : 1;
      const nextIdx = (curIdx + delta + layout.tabs.length) % layout.tabs.length;
      activateTab(layout.tabs[nextIdx].id);
    }
  } else if (ev.key.toLowerCase() === 'g') {
    ev.preventDefault();
    setViewMode(viewMode === 'tabs' ? 'grid' : 'tabs');
  }
});

interface AuthMeResponse {
  authenticated: boolean;
  user: string | null;
  mode: 'none' | 'local' | 'proxy_header';
  csrfToken: string | null;
}

async function fetchAuthMe(): Promise<AuthMeResponse> {
  const res = await fetch('/api/auth/me');
  return (await res.json()) as AuthMeResponse;
}

function showApp(user: string | null, mode: string): void {
  loginScreen.classList.add('hidden');
  appRoot.classList.remove('hidden');
  userBadge.textContent = user ? user : '';
  if (mode === 'local') {
    logoutBtn.classList.remove('hidden');
  } else {
    logoutBtn.classList.add('hidden');
  }
}

function showLogin(): void {
  appRoot.classList.add('hidden');
  loginScreen.classList.remove('hidden');
  loginUser.focus();
}

let loginInFlight = false;
loginForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (loginInFlight) return;
  loginInFlight = true;
  const submitBtn = loginForm.querySelector('button[type="submit"]') as HTMLButtonElement | null;
  if (submitBtn) submitBtn.disabled = true;
  loginError.textContent = '';
  void (async () => {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: loginUser.value, password: loginPass.value }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        loginError.textContent = body.error ?? `Login failed (${res.status})`;
        return;
      }
      const body = (await res.json()) as { user: string; csrfToken: string };
      loginPass.value = '';
      setCsrfToken(body.csrfToken);
      showApp(body.user, 'local');
      await fetchSessions();
      await loadInitialLayout();
      void loadNotes();
      renderWorkspace();
    } finally {
      loginInFlight = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  })();
});

logoutBtn.addEventListener('click', () => {
  void (async () => {
    const headers: Record<string, string> = {};
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    await fetch('/api/auth/logout', { method: 'POST', headers });
    for (const id of [...paneWidgets.keys()]) {
      disposePaneWidget(id);
    }
    notesEditor.value = '';
    notesLinks.innerHTML = '';
    toggleNotesPane(false);
    filesCurrentDir = null;
    filesParentDir = null;
    filesLastEntries = [];
    filesList.innerHTML = '';
    filesBreadcrumbs.innerHTML = '';
    setFilesNotice(null);
    toggleFilesPane(false);
    setCsrfToken(null);
    showLogin();
  })();
});

export async function bootDeck(): Promise<void> {
  try {
    const me = await fetchAuthMe();
    setCsrfToken(me.csrfToken);
    if (!me.authenticated) {
      showLogin();
      return;
    }
    showApp(me.user, me.mode);
    await fetchSessions();
    await loadInitialLayout();
    void loadNotes();
    renderWorkspace();
  } catch (err) {
    showLogin();
    loginError.textContent = err instanceof Error ? err.message : 'Failed to initialize tmux-deck';
  }
}

void bootDeck();
