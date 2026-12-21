import type { PaneMode, PaneNode, SessionInfo, SplitDirection } from './types.js';

export interface PaneCallbacks {
  onUpdate: (paneId: string, patch: Partial<Pick<PaneNode, 'session' | 'mode' | 'grouped'>>) => void;
  onSplit: (paneId: string, dir: SplitDirection) => void;
  onZoomToggle: (paneId: string) => void;
  onClose: (paneId: string) => void;
  onFocus: (paneId: string) => void;
  onStatusChange?: () => void;
  transformInput?: (data: string) => string;
  getSessions: () => SessionInfo[];
}

export class PaneWidget {
  readonly element: HTMLDivElement;
  private pane: PaneNode;
  private readonly callbacks: PaneCallbacks;
  private readonly dotEl: HTMLSpanElement;
  private readonly sessionSelect: HTMLSelectElement;
  private readonly modeBtn: HTMLButtonElement;
  private readonly groupedLabel: HTMLLabelElement;
  private readonly groupedCheckbox: HTMLInputElement;
  private readonly statusEl: HTMLSpanElement;
  private readonly zoomBtn: HTMLButtonElement;
  private readonly termHost: HTMLDivElement;
  private readonly missingOverlay: HTMLDivElement;
  private readonly missingTitle: HTMLDivElement;

  private term: Terminal | null = null;
  private fitAddon: { fit(): void } | null = null;
  private ws: WebSocket | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private reconnectTimer: number | null = null;
  private connectScheduled = false;
  private reconnectDelayMs = 1000;
  private disposed = false;
  private lastWsKey = '';
  public connectionState: 'connected' | 'error' | 'idle' = 'idle';

  constructor(pane: PaneNode, callbacks: PaneCallbacks) {
    this.pane = { ...pane };
    this.callbacks = callbacks;

    this.element = document.createElement('div');
    this.element.className = 'pane';
    this.element.dataset.paneId = pane.id;

    const header = document.createElement('div');
    header.className = 'pane-header';

    this.dotEl = document.createElement('span');
    this.dotEl.className = 'pane-dot';

    this.sessionSelect = document.createElement('select');
    this.sessionSelect.className = 'pane-session-select';
    this.sessionSelect.title = 'Select tmux session';
    this.sessionSelect.addEventListener('change', () => {
      const next = this.sessionSelect.value;
      this.callbacks.onUpdate(this.pane.id, { session: next });
    });

    this.modeBtn = document.createElement('button');
    this.modeBtn.type = 'button';
    this.modeBtn.className = 'pane-btn';
    this.modeBtn.title = 'Toggle read-write / read-only';
    this.modeBtn.addEventListener('click', () => {
      const nextMode: PaneMode = this.pane.mode === 'rw' ? 'ro' : 'rw';
      this.callbacks.onUpdate(this.pane.id, { mode: nextMode });
    });

    this.groupedLabel = document.createElement('label');
    this.groupedLabel.className = 'pane-grouped';
    this.groupedLabel.title = 'Grouped view (independent window selection on same session)';
    this.groupedCheckbox = document.createElement('input');
    this.groupedCheckbox.type = 'checkbox';
    this.groupedCheckbox.addEventListener('change', () => {
      this.callbacks.onUpdate(this.pane.id, { grouped: this.groupedCheckbox.checked });
    });
    this.groupedLabel.append(this.groupedCheckbox, document.createTextNode('view'));

    this.statusEl = document.createElement('span');
    this.statusEl.className = 'pane-status';

    const splitHBtn = document.createElement('button');
    splitHBtn.type = 'button';
    splitHBtn.className = 'pane-btn';
    splitHBtn.textContent = '◫';
    splitHBtn.title = 'Split Horizontal (side-by-side)';
    splitHBtn.addEventListener('click', () => this.callbacks.onSplit(this.pane.id, 'h'));

    const splitVBtn = document.createElement('button');
    splitVBtn.type = 'button';
    splitVBtn.className = 'pane-btn';
    splitVBtn.textContent = '⬓';
    splitVBtn.title = 'Split Vertical (top/bottom)';
    splitVBtn.addEventListener('click', () => this.callbacks.onSplit(this.pane.id, 'v'));

    this.zoomBtn = document.createElement('button');
    this.zoomBtn.type = 'button';
    this.zoomBtn.className = 'pane-btn';
    this.zoomBtn.textContent = '⤢';
    this.zoomBtn.title = 'Maximize / Restore pane';
    this.zoomBtn.addEventListener('click', () => this.callbacks.onZoomToggle(this.pane.id));

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'pane-btn pane-close-btn';
    closeBtn.textContent = '×';
    closeBtn.title = 'Close pane (detaches only, keeps tmux session alive)';
    closeBtn.addEventListener('click', () => this.callbacks.onClose(this.pane.id));

    header.append(
      this.dotEl,
      this.sessionSelect,
      this.modeBtn,
      this.groupedLabel,
      this.statusEl,
      splitHBtn,
      splitVBtn,
      this.zoomBtn,
      closeBtn
    );

    const body = document.createElement('div');
    body.className = 'pane-body';

    this.termHost = document.createElement('div');
    this.termHost.className = 'pane-terminal';
    this.termHost.addEventListener('mousedown', () => this.callbacks.onFocus(this.pane.id));

    this.missingOverlay = document.createElement('div');
    this.missingOverlay.className = 'pane-missing hidden';
    this.missingTitle = document.createElement('div');
    this.missingTitle.className = 'pane-missing-title';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.textContent = 'Reconnect';
    retryBtn.addEventListener('click', () => {
      this.reconnectDelayMs = 1000;
      this.connect(true);
    });
    this.missingOverlay.append(this.missingTitle, retryBtn);

    body.append(this.termHost, this.missingOverlay);
    this.element.append(header, body);

    this.initTerminal();
    this.syncSessions(callbacks.getSessions());
    this.update(pane);
  }

  private initTerminal(): void {
    const isMobileViewport = window.matchMedia('(max-width: 768px)').matches;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: isMobileViewport ? 12 : 15,
      lineHeight: 1.0,
      letterSpacing: 0,
      fontFamily: "'Ubuntu Sans Mono', 'DejaVu Sans Mono', 'Liberation Mono', ui-monospace, monospace",
      scrollback: 5000,
      theme: {
        background: '#131820',
        foreground: '#e2e8f0',
        cursor: '#38bdf8',
        cursorAccent: '#131820',
        selectionBackground: 'rgba(44, 121, 170, 0.35)',
        black: '#1c2430',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#facc15',
        blue: '#38bdf8',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#cbd5e1',
        brightBlack: '#64748b',
        brightRed: '#fca5a5',
        brightGreen: '#86efac',
        brightYellow: '#fde047',
        brightBlue: '#7dd3fc',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#f8fafc',
      },
    });

    // Allow Alt+1..9, Alt+[/], and Alt+G to bubble up to window shortcuts
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        if (/^[1-9]$/.test(ev.key) || ev.key === '[' || ev.key === ']' || ev.key.toLowerCase() === 'g') {
          return false;
        }
      }
      return true;
    });

    // OSC 52: allow clipboard writes, block clipboard read queries (?)
    term.parser?.registerOscHandler(52, (data: string) => {
      const idx = data.indexOf(';');
      if (idx === -1) return true;
      const payload = data.slice(idx + 1).trim();
      if (!payload || payload === '?') {
        return true;
      }
      try {
        const binary = atob(payload);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const text = new TextDecoder().decode(bytes);
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).catch(() => {});
        }
      } catch {
        // ignore invalid base64
      }
      return true;
    });

    const fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    try {
      term.loadAddon(new CanvasAddon.CanvasAddon());
    } catch {
      // Fallback to DOM renderer
    }

    term.open(this.termHost);

    const encoder = new TextEncoder();
    term.onData((data) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.pane.mode === 'rw') {
        const next = this.callbacks.transformInput ? this.callbacks.transformInput(data) : data;
        this.ws.send(encoder.encode(next));
      }
    });

    term.onResize(({ cols, rows }) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
      if (this.connectionState === 'connected') {
        this.statusEl.textContent = `${cols}×${rows}`;
        this.callbacks.onStatusChange?.();
      }
    });

    this.resizeObserver = new ResizeObserver(() => {
      this.ensureVisibleReady();
    });
    this.resizeObserver.observe(this.termHost);

    this.initTouchScroll(term);

    this.term = term;
    this.fitAddon = fitAddon;
  }

  private initTouchScroll(term: Terminal): void {
    let startY = 0;
    let lastY = 0;
    let accumY = 0;
    let scrolling = false;
    const STEP_PX = 18;
    const encoder = new TextEncoder();

    this.termHost.addEventListener(
      'touchstart',
      (ev: TouchEvent) => {
        if (ev.touches.length !== 1) return;
        startY = ev.touches[0].clientY;
        lastY = startY;
        accumY = 0;
        scrolling = false;
      },
      { passive: true }
    );

    this.termHost.addEventListener(
      'touchmove',
      (ev: TouchEvent) => {
        if (ev.touches.length !== 1) return;
        const curY = ev.touches[0].clientY;
        if (!scrolling && Math.abs(curY - startY) > 8) {
          scrolling = true;
        }
        if (!scrolling) return;

        // Prevent Safari page bounce while scrolling terminal history
        ev.preventDefault();

        const dy = curY - lastY;
        lastY = curY;
        accumY += dy;

        const ticks = Math.trunc(accumY / STEP_PX);
        if (ticks === 0) return;
        accumY -= ticks * STEP_PX;

        // Finger moving down (dy > 0) scrolls UP into older history
        const scrollUp = ticks > 0;
        const count = Math.min(5, Math.abs(ticks));

        if (term.modes?.mouseTrackingMode && term.modes.mouseTrackingMode !== 'none') {
          if (this.ws && this.ws.readyState === WebSocket.OPEN && this.pane.mode === 'rw') {
            const rect = this.termHost.getBoundingClientRect();
            const relX = Math.max(0, Math.min(rect.width - 1, ev.touches[0].clientX - rect.left));
            const relY = Math.max(0, Math.min(rect.height - 1, curY - rect.top));
            const col = Math.max(1, Math.min(term.cols, Math.floor((relX / Math.max(1, rect.width)) * term.cols) + 1));
            const row = Math.max(1, Math.min(term.rows, Math.floor((relY / Math.max(1, rect.height)) * term.rows) + 1));
            const code = scrollUp ? 64 : 65;
            const seq = `\x1b[<${code};${col};${row}M`.repeat(count);
            this.ws.send(encoder.encode(seq));
          }
          return;
        }

        if (term.buffer?.active?.type === 'alternate') {
          if (this.ws && this.ws.readyState === WebSocket.OPEN && this.pane.mode === 'rw') {
            const seq = (scrollUp ? '\x1b[A' : '\x1b[B').repeat(count);
            this.ws.send(encoder.encode(seq));
          }
          return;
        }

        term.scrollLines(scrollUp ? -count : count);
      },
      { passive: false }
    );
  }

  getDimensions(): { cols: number; rows: number } {
    return { cols: this.term?.cols ?? 80, rows: this.term?.rows ?? 24 };
  }

  setFocused(focused: boolean): void {
    this.element.classList.toggle('focused', focused);
  }

  setZoomed(zoomed: boolean): void {
    this.zoomBtn.classList.toggle('active', zoomed);
  }

  ensureVisibleReady(): void {
    if (this.disposed) return;
    if (this.termHost.clientWidth === 0 || this.termHost.clientHeight === 0) return;
    this.fit();
    if (!this.ws && !this.connectScheduled && this.pane.session && this.reconnectTimer === null) {
      this.connect(true);
      return;
    }
    this.sendCurrentSize();
  }

  fit(): void {
    if (this.disposed || !this.fitAddon) return;
    if (this.termHost.clientWidth === 0 || this.termHost.clientHeight === 0) return;
    try {
      this.fitAddon.fit();
    } catch {
      // ignore when hidden
    }
  }

  private sendCurrentSize(): void {
    this.fit();
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.term) {
      this.ws.send(
        JSON.stringify({ type: 'resize', cols: this.term.cols, rows: this.term.rows })
      );
      if (this.connectionState === 'connected') {
        this.statusEl.textContent = `${this.term.cols}×${this.term.rows}`;
      }
    }
  }

  focus(): void {
    this.term?.focus();
  }

  sendInput(data: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.pane.mode === 'rw') {
      this.ws.send(new TextEncoder().encode(data));
    }
    this.focus();
  }

  syncSessions(sessions: SessionInfo[]): void {
    const prev = this.pane.session;
    this.sessionSelect.innerHTML = '';

    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '-- select session --';
    this.sessionSelect.appendChild(emptyOpt);

    let foundCurrent = false;
    for (const s of sessions) {
      const opt = document.createElement('option');
      opt.value = s.name;
      opt.textContent = `${s.name} (${s.windows}w)`;
      if (s.name === prev) foundCurrent = true;
      this.sessionSelect.appendChild(opt);
    }

    if (prev && !foundCurrent) {
      const missingOpt = document.createElement('option');
      missingOpt.value = prev;
      missingOpt.textContent = `${prev} (missing)`;
      this.sessionSelect.appendChild(missingOpt);
    }

    this.sessionSelect.value = prev;
  }

  update(next: PaneNode): void {
    this.pane = { ...next };
    this.modeBtn.textContent = next.mode;
    this.modeBtn.className = next.mode === 'ro' ? 'pane-btn mode-ro' : 'pane-btn mode-rw';
    this.groupedCheckbox.checked = next.grouped;
    this.sessionSelect.value = next.session;

    const wsKey = `${next.session}|${next.mode}|${next.grouped ? '1' : '0'}`;
    if (wsKey !== this.lastWsKey) {
      this.lastWsKey = wsKey;
      this.reconnectDelayMs = 1000;
      this.scheduleInitialConnect();
    }
  }

  private scheduleInitialConnect(): void {
    if (this.connectScheduled) return;
    this.connectScheduled = true;
    // Wait one animation frame so the pane is mounted in the DOM and FitAddon
    // computes real full-screen cols/rows before opening the WebSocket.
    // Never connect while hidden (0x0), otherwise tmux gets a 80x24 phantom client.
    requestAnimationFrame(() => {
      this.connectScheduled = false;
      if (this.disposed) return;
      if (this.termHost.clientWidth === 0 || this.termHost.clientHeight === 0) return;
      this.connect(true);
    });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket(): void {
    this.clearReconnectTimer();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onclose = null;
      sock.onerror = null;
      try {
        sock.close(1000);
      } catch {
        // ignore
      }
    }
  }

  private setMissing(missing: boolean, message = ''): void {
    if (missing) {
      this.missingTitle.textContent = message || `Session "${this.pane.session}" missing`;
      this.missingOverlay.classList.remove('hidden');
    } else {
      this.missingOverlay.classList.add('hidden');
    }
  }

  private setStatus(text: string, state: 'idle' | 'connected' | 'error' = 'idle'): void {
    this.connectionState = state;
    this.statusEl.textContent = text;
    this.statusEl.className = state === 'idle' ? 'pane-status' : `pane-status ${state}`;

    if (state === 'connected') {
      this.dotEl.className = this.pane.mode === 'ro' ? 'pane-dot ro' : 'pane-dot connected';
    } else if (state === 'error') {
      this.dotEl.className = 'pane-dot error';
    } else {
      this.dotEl.className = 'pane-dot';
    }
    this.callbacks.onStatusChange?.();
  }

  connect(resetTerminal = false): void {
    if (this.disposed) return;
    this.closeSocket();

    if (!this.pane.session) {
      this.setStatus('unassigned', 'idle');
      this.setMissing(true, 'Pick a tmux session from the dropdown');
      return;
    }

    const sessions = this.callbacks.getSessions();
    if (sessions.length > 0 && !sessions.some((s) => s.name === this.pane.session)) {
      this.setStatus('missing', 'error');
      this.setMissing(true, `Session missing: "${this.pane.session}"`);
      this.scheduleReconnect();
      return;
    }

    this.setMissing(false);
    if (resetTerminal && this.term) {
      this.term.write('\x1bc');
    }

    this.fit();
    const cols = this.term?.cols ?? 80;
    const rows = this.term?.rows ?? 24;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl =
      `${proto}//${window.location.host}/ws/pane` +
      `?session=${encodeURIComponent(this.pane.session)}` +
      `&mode=${this.pane.mode}` +
      `&grouped=${this.pane.grouped ? '1' : '0'}` +
      `&cols=${cols}&rows=${rows}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.setStatus('connecting...', 'idle');

    ws.onopen = () => {
      this.reconnectDelayMs = 1000;
      this.setMissing(false);
      this.setStatus(`${cols}×${rows}`, 'connected');
      this.sendCurrentSize();
      requestAnimationFrame(() => this.sendCurrentSize());
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.term?.write(new Uint8Array(ev.data));
        return;
      }
      try {
        const msg = JSON.parse(String(ev.data)) as { type: string; message?: string };
        if (msg.type === 'ready') {
          this.sendCurrentSize();
        } else if (msg.type === 'error') {
          this.setStatus(msg.message ?? 'error', 'error');
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = (ev) => {
      if (this.disposed || this.ws !== ws) return;
      this.ws = null;
      if (ev.code === 4000) {
        this.setStatus('idle timeout', 'error');
        this.setMissing(true, 'Detached due to idle timeout');
        return;
      }
      this.setStatus(`disconnected (${ev.code})`, 'error');
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // handled by onclose
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null || !this.pane.session) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(15000, this.reconnectDelayMs * 2);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(false);
    }, delay);
  }

  dispose(): void {
    this.disposed = true;
    this.closeSocket();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.term) {
      this.term.dispose();
      this.term = null;
    }
    this.element.remove();
  }
}
