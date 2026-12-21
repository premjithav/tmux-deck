import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import type { IPty } from 'node-pty';
import {
  SessionNotFoundError,
  SessionValidationError,
  TmuxClient,
} from './tmux.js';
import type { AppConfig } from './config.js';

export interface WsUpgradeHooks {
  checkOrigin?: (req: IncomingMessage) => boolean;
  checkHost?: (req: IncomingMessage) => boolean;
  authenticate?: (req: IncomingMessage) => { user: string } | null;
  onAudit?: (event: {
    event: 'attach' | 'detach' | 'auth_rejected';
    user: string;
    ip: string;
    session?: string;
    detail?: string;
  }) => void;
  transformOutput?: (chunk: Buffer) => Buffer;
}

interface ControlMessage {
  type: 'resize' | 'ping';
  cols?: number;
  rows?: number;
}

export function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  const safeReason = reason.replace(/[\r\n]+/g, ' ').slice(0, 200);
  const body = `${statusCode} ${safeReason}\n`;
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText(statusCode)}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n${body}`
  );
  socket.destroy();
}

function statusText(code: number): string {
  switch (code) {
    case 400:
      return 'Bad Request';
    case 401:
      return 'Unauthorized';
    case 403:
      return 'Forbidden';
    case 404:
      return 'Not Found';
    case 429:
      return 'Too Many Requests';
    default:
      return 'Error';
  }
}

export function getClientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

export function createPaneWsHandler(
  config: AppConfig,
  tmux: TmuxClient,
  hooks: WsUpgradeHooks = {}
): {
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
  closeAll: () => Promise<void>;
  activeCount: () => number;
} {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const activeSessions = new Set<{ close: () => Promise<void> }>();

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const ip = getClientIp(req);

    if (hooks.checkHost && !hooks.checkHost(req)) {
      rejectUpgrade(socket, 403, 'Forbidden host');
      return;
    }

    if (hooks.checkOrigin && !hooks.checkOrigin(req)) {
      hooks.onAudit?.({
        event: 'auth_rejected',
        user: 'anonymous',
        ip,
        detail: 'origin_rejected',
      });
      rejectUpgrade(socket, 403, 'Forbidden origin');
      return;
    }

    let user = 'local';
    if (hooks.authenticate) {
      const authResult = hooks.authenticate(req);
      if (!authResult) {
        hooks.onAudit?.({
          event: 'auth_rejected',
          user: 'anonymous',
          ip,
          detail: 'unauthenticated_ws',
        });
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      user = authResult.user;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'Invalid request URL');
      return;
    }

    if (parsedUrl.pathname !== '/ws/pane') {
      rejectUpgrade(socket, 404, 'Not found');
      return;
    }

    const sessionParam = parsedUrl.searchParams.get('session') ?? '';
    const modeParam = parsedUrl.searchParams.get('mode') ?? 'rw';
    const groupedParam = parsedUrl.searchParams.get('grouped') === '1';

    if (modeParam !== 'rw' && modeParam !== 'ro') {
      rejectUpgrade(socket, 400, 'Invalid mode (expected rw or ro)');
      return;
    }

    const cols = Number.parseInt(parsedUrl.searchParams.get('cols') ?? '80', 10) || 80;
    const rows = Number.parseInt(parsedUrl.searchParams.get('rows') ?? '24', 10) || 24;

    if (activeSessions.size >= config.limits.maxConcurrentPanes) {
      rejectUpgrade(socket, 429, 'Too many concurrent panes attached');
      return;
    }

    let validatedBase: string;
    try {
      validatedBase = tmux.validateName(sessionParam);
      await tmux.assertSessionExists(validatedBase);
    } catch (err) {
      if (err instanceof SessionValidationError) {
        rejectUpgrade(socket, 400, 'Invalid session name');
        return;
      }
      if (err instanceof SessionNotFoundError) {
        rejectUpgrade(socket, 404, 'Session not found');
        return;
      }
      rejectUpgrade(socket, 500, 'Failed to inspect tmux sessions');
      return;
    }

    let targetSession = validatedBase;
    let createdViewSession: string | null = null;
    if (groupedParam) {
      try {
        createdViewSession = await tmux.createGroupedView(validatedBase);
        targetSession = createdViewSession;
      } catch {
        rejectUpgrade(socket, 500, 'Failed to create grouped view');
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      attachWebSocketToPty(ws, {
        user,
        ip,
        baseSession: validatedBase,
        targetSession,
        createdViewSession,
        readOnly: modeParam === 'ro',
        cols,
        rows,
      });
    });
  }

  function attachWebSocketToPty(
    ws: WebSocket,
    params: {
      user: string;
      ip: string;
      baseSession: string;
      targetSession: string;
      createdViewSession: string | null;
      readOnly: boolean;
      cols: number;
      rows: number;
    }
  ): void {
    let ptyProc: IPty;
    try {
      ptyProc = tmux.attachSession(params.targetSession, {
        readOnly: params.readOnly,
        cols: params.cols,
        rows: params.rows,
      });
    } catch {
      if (params.createdViewSession) {
        void tmux.destroyGroupedView(params.createdViewSession);
      }
      ws.close(1011, 'Failed to attach to tmux session');
      return;
    }

    let cleanedUp = false;
    let idleTimer: NodeJS.Timeout | null = null;
    const idleMs = config.limits.idleTimeoutMinutes * 60 * 1000;

    const cleanup = async (reason: string): Promise<void> => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeSessions.delete(entry);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }

      try {
        ptyProc.kill();
      } catch {
        // already exited
      }

      if (params.createdViewSession) {
        await tmux.destroyGroupedView(params.createdViewSession);
      }

      hooks.onAudit?.({
        event: 'detach',
        user: params.user,
        ip: params.ip,
        session: params.baseSession,
        detail: reason,
      });
    };

    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'IDLE_TIMEOUT',
              message: 'Detached due to idle timeout',
            })
          );
          ws.close(4000, 'Idle timeout');
        }
        void cleanup('idle_timeout');
      }, idleMs);
      idleTimer.unref();
    };

    const entry = {
      close: async () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1001, 'Server shutting down');
        }
        await cleanup('server_shutdown');
      },
    };
    activeSessions.add(entry);
    resetIdleTimer();

    hooks.onAudit?.({
      event: 'attach',
      user: params.user,
      ip: params.ip,
      session: params.baseSession,
      detail: `mode=${params.readOnly ? 'ro' : 'rw'},grouped=${Boolean(params.createdViewSession)}`,
    });

    ws.send(
      JSON.stringify({
        type: 'ready',
        session: params.baseSession,
        targetSession: params.targetSession,
        mode: params.readOnly ? 'ro' : 'rw',
        grouped: Boolean(params.createdViewSession),
      })
    );

    ptyProc.onData((data: string) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      let buf: Buffer = Buffer.from(data, 'utf8');
      if (hooks.transformOutput) {
        buf = hooks.transformOutput(buf);
      }
      if (buf.length > 0) {
        ws.send(buf, { binary: true });
      }
    });

    ptyProc.onExit(({ exitCode }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'exit', code: exitCode }));
        ws.close(1000, 'tmux client exited');
      }
      void cleanup('pty_exit');
    });

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (params.readOnly) return;
        resetIdleTimer();
        const text = rawDataToBuffer(raw).toString('utf8');
        ptyProc.write(text);
        return;
      }

      const text = rawDataToBuffer(raw).toString('utf8');
      let msg: ControlMessage;
      try {
        msg = JSON.parse(text) as ControlMessage;
      } catch {
        return;
      }
      if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        const cols = Math.min(500, Math.max(10, Math.floor(msg.cols)));
        const rows = Math.min(200, Math.max(5, Math.floor(msg.rows)));
        try {
          ptyProc.resize(cols, rows);
        } catch {
          // ignore resize errors after exit
        }
      }
    });

    ws.on('close', () => {
      void cleanup('ws_closed');
    });

    ws.on('error', () => {
      void cleanup('ws_error');
    });
  }

  return {
    handleUpgrade,
    closeAll: async () => {
      await Promise.all([...activeSessions].map((s) => s.close()));
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
    activeCount: () => activeSessions.size,
  };
}

function rawDataToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw) as Buffer;
  return Buffer.from(raw as ArrayBuffer);
}
