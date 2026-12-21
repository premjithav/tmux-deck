import http from 'node:http';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { AuditLogger } from './audit.js';
import { AuthService } from './auth.js';
import { isLoopbackHost, type AppConfig } from './config.js';
import {
  FileAccessDisabledError,
  FileExistsError,
  FileNotFoundError,
  FileService,
  FileTooLargeError,
  FileValidationError,
  formatContentDisposition,
} from './files.js';
import { LayoutStore, LayoutValidationError } from './layout.js';
import { NotesStore, NotesValidationError } from './notes.js';
import { stripOsc52ReadQueries } from './osc52.js';
import {
  checkWsHost,
  checkWsOrigin,
  hostCheckMiddleware,
  originCheckMiddleware,
  securityHeadersMiddleware,
} from './security.js';
import {
  SessionDirValidationError,
  SessionExistsError,
  SessionNotFoundError,
  SessionValidationError,
  TmuxClient,
} from './tmux.js';
import { createPaneWsHandler, getClientIp } from './ws.js';

export interface ServerInstance {
  server: http.Server;
  port: number;
  host: string;
  close: () => Promise<void>;
}

export function createAppServer(
  config: AppConfig,
  options: { webRoot?: string } = {}
): {
  app: express.Express;
  server: http.Server;
  tmux: TmuxClient;
  auth: AuthService;
  audit: AuditLogger;
  wsHandler: ReturnType<typeof createPaneWsHandler>;
  start: () => Promise<ServerInstance>;
} {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);

  const audit = new AuditLogger(config.dataDir);
  const auth = new AuthService(config);
  const tmux = new TmuxClient(config.security.sessionNameRegex, config.tmuxSocket);
  const layoutStore = new LayoutStore(config.dataDir, config.security.sessionNameRegex);
  const notesStore = new NotesStore(config.dataDir);
  const fileService = new FileService(config.security.allowedFileDirs, config.limits.maxUploadBytes);

  app.use(hostCheckMiddleware(config, audit));
  app.use(originCheckMiddleware(config, audit));
  app.use(express.json({ limit: '1536kb' }));

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const identity = auth.authenticateRequest(req);
    if (!identity) {
      void audit.log({
        event: 'auth_rejected',
        user: 'anonymous',
        ip: getClientIp(req),
        detail: `${req.method} ${req.path}`,
      });
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    (req as Request & { authUser?: string; csrfToken?: string | null }).authUser = identity.user;
    (req as Request & { csrfToken?: string | null }).csrfToken = identity.csrfToken;
    next();
  };

  const requireCsrf = (req: Request, res: Response, next: NextFunction): void => {
    const identity = auth.authenticateRequest(req);
    if (!identity || !auth.verifyCsrf(req, identity)) {
      void audit.log({
        event: 'auth_rejected',
        user: identity?.user ?? 'anonymous',
        ip: getClientIp(req),
        detail: `csrf_failed:${req.path}`,
      });
      res.status(403).json({ error: 'Invalid CSRF token' });
      return;
    }
    next();
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    const identity = auth.authenticateRequest(req);
    res.json({
      authenticated: Boolean(identity),
      user: identity?.user ?? null,
      mode: auth.mode,
      csrfToken: identity?.csrfToken ?? null,
    });
  });

  app.post('/api/auth/login', async (req, res) => {
    const body = req.body as { username?: unknown; password?: unknown } | undefined;
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const ip = getClientIp(req);

    if (!username || !password) {
      res.status(400).json({ error: 'Username and password required' });
      return;
    }

    const result = await auth.login(username, password, ip);
    if (!result.ok) {
      await audit.log({
        event: 'login_failure',
        user: username,
        ip,
        detail: result.reason,
      });
      res.status(result.status).json({ error: result.reason === 'locked_out' ? 'Too many failed attempts' : 'Invalid credentials' });
      return;
    }

    auth.setSessionCookie(res, result.session.id);
    await audit.log({
      event: 'login_success',
      user: result.session.user,
      ip,
    });
    res.json({
      authenticated: true,
      user: result.session.user,
      csrfToken: result.session.csrfToken,
    });
  });

  app.post('/api/auth/logout', requireAuth, requireCsrf, async (req, res) => {
    const user = auth.logout(req, res) ?? 'unknown';
    await audit.log({
      event: 'logout',
      user,
      ip: getClientIp(req),
    });
    res.json({ ok: true });
  });

  app.get('/api/sessions', requireAuth, async (_req, res) => {
    try {
      const sessions = await tmux.listSessions();
      res.json({
        sessions,
        allowedSessionDirs: config.security.allowedSessionDirs,
        allowedFileDirs: config.security.allowedFileDirs,
      });
    } catch {
      res.status(500).json({ error: 'Failed to list tmux sessions' });
    }
  });

  app.post('/api/sessions', requireAuth, requireCsrf, async (req, res) => {
    const allowedDirs = config.security.allowedSessionDirs;
    if (allowedDirs.length === 0) {
      res.status(403).json({ error: 'Session creation is disabled (no allowedSessionDirs configured)' });
      return;
    }

    const body = req.body as { name?: unknown; dir?: unknown } | undefined;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const dir = typeof body?.dir === 'string' ? body.dir.trim() : '';

    try {
      await tmux.createSession(name, dir, allowedDirs);
      const user = (req as Request & { authUser?: string }).authUser ?? 'unknown';
      await audit.log({
        event: 'session_create',
        user,
        ip: getClientIp(req),
        session: name,
        detail: dir,
      });
      res.status(201).json({ session: { name, dir } });
    } catch (err) {
      if (err instanceof SessionValidationError || err instanceof SessionDirValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof SessionExistsError) {
        res.status(409).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to create tmux session' });
    }
  });

  app.get('/api/layout', requireAuth, async (_req, res) => {
    try {
      const layout = await layoutStore.load();
      res.json(layout);
    } catch {
      res.status(500).json({ error: 'Failed to load layout' });
    }
  });

  app.put('/api/layout', requireAuth, requireCsrf, async (req, res) => {
    try {
      const saved = await layoutStore.save(req.body);
      const user = (req as Request & { authUser?: string }).authUser ?? 'unknown';
      await audit.log({
        event: 'layout_change',
        user,
        ip: getClientIp(req),
        detail: `tabs=${saved.tabs.length}`,
      });
      res.json(saved);
    } catch (err) {
      if (err instanceof LayoutValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to save layout' });
    }
  });

  app.get('/api/notes', requireAuth, async (_req, res) => {
    try {
      const notes = await notesStore.load();
      res.json(notes);
    } catch {
      res.status(500).json({ error: 'Failed to load notes' });
    }
  });

  app.put('/api/notes', requireAuth, requireCsrf, async (req, res) => {
    try {
      const saved = await notesStore.save(req.body);
      const user = (req as Request & { authUser?: string }).authUser ?? 'unknown';
      await audit.log({
        event: 'notes_change',
        user,
        ip: getClientIp(req),
        detail: `bytes=${Buffer.byteLength(saved.content, 'utf8')}`,
      });
      res.json(saved);
    } catch (err) {
      if (err instanceof NotesValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to save notes' });
    }
  });

  const sendFileError = (res: Response, err: unknown, fallback: string): void => {
    if (err instanceof FileValidationError || err instanceof SessionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    if (err instanceof FileAccessDisabledError) {
      res.status(403).json({ error: err.message });
      return;
    }
    if (err instanceof FileNotFoundError || err instanceof SessionNotFoundError) {
      res.status(404).json({ error: err.message });
      return;
    }
    if (err instanceof FileExistsError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof FileTooLargeError) {
      res.status(413).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: fallback });
  };

  app.get('/api/files', requireAuth, async (req, res) => {
    const rawDir = typeof req.query.dir === 'string' ? req.query.dir : undefined;
    try {
      const listing = await fileService.listDir(rawDir);
      res.json(listing);
    } catch (err) {
      sendFileError(res, err, 'Failed to list directory');
    }
  });

  app.get('/api/files/session-cwd', requireAuth, async (req, res) => {
    const session = typeof req.query.session === 'string' ? req.query.session.trim() : '';
    try {
      const cwd = await tmux.getSessionCwd(session);
      const allowed = await fileService.isPathAllowed(cwd);
      res.json({ session, cwd, allowed });
    } catch (err) {
      sendFileError(res, err, 'Failed to inspect session working directory');
    }
  });

  app.get('/api/files/download', requireAuth, async (req, res) => {
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
    try {
      const handle = await fileService.openDownload(rawPath);
      const user = (req as Request & { authUser?: string }).authUser ?? 'unknown';
      await audit.log({
        event: 'file_download',
        user,
        ip: getClientIp(req),
        detail: `path=${handle.realPath} bytes=${handle.size}`,
      });
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', formatContentDisposition(handle.name));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Length', String(handle.size));
      handle.stream.on('error', () => {
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to read file' });
        } else {
          res.destroy();
        }
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          handle.stream.destroy();
        }
      });
      handle.stream.pipe(res);
    } catch (err) {
      sendFileError(res, err, 'Failed to download file');
    }
  });

  app.put('/api/files/upload', requireAuth, requireCsrf, async (req, res) => {
    const rawDir = typeof req.query.dir === 'string' ? req.query.dir : '';
    const rawName = typeof req.query.name === 'string' ? req.query.name : '';
    const overwrite = req.query.overwrite === '1' || req.query.overwrite === 'true';
    try {
      const saved = await fileService.saveUpload(rawDir, rawName, req, { overwrite });
      const user = (req as Request & { authUser?: string }).authUser ?? 'unknown';
      await audit.log({
        event: 'file_upload',
        user,
        ip: getClientIp(req),
        detail: `path=${saved.path} bytes=${saved.size}`,
      });
      res.status(201).json(saved);
    } catch (err) {
      sendFileError(res, err, 'Failed to upload file');
    }
  });

  app.post('/api/files/mkdir', requireAuth, requireCsrf, async (req, res) => {
    const body = req.body as { dir?: unknown; name?: unknown } | undefined;
    const rawDir = typeof body?.dir === 'string' ? body.dir : '';
    const rawName = typeof body?.name === 'string' ? body.name : '';
    try {
      const created = await fileService.createDir(rawDir, rawName);
      const user = (req as Request & { authUser?: string }).authUser ?? 'unknown';
      await audit.log({
        event: 'file_mkdir',
        user,
        ip: getClientIp(req),
        detail: `path=${created.path}`,
      });
      res.status(201).json(created);
    } catch (err) {
      sendFileError(res, err, 'Failed to create folder');
    }
  });

  const webRoot = options.webRoot ?? path.resolve(process.cwd(), 'dist', 'web');
  app.use(express.static(webRoot, { index: 'index.html' }));

  const server = http.createServer(app);
  const wsHandler = createPaneWsHandler(config, tmux, {
    checkHost: (req) => checkWsHost(req, config),
    checkOrigin: (req) => checkWsOrigin(req, config),
    authenticate: (req) => {
      const identity = auth.authenticateRequest(req);
      return identity ? { user: identity.user } : null;
    },
    onAudit: (ev) => {
      void audit.log(ev);
    },
    transformOutput: stripOsc52ReadQueries,
  });

  server.on('upgrade', (req, socket, head) => {
    void wsHandler.handleUpgrade(req, socket, head);
  });

  const start = (): Promise<ServerInstance> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.listen.port, config.listen.host, () => {
        server.off('error', reject);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : config.listen.port;

        // Only for ephemeral test binding (port: 0 on loopback), allow the assigned port
        if (config.listen.port === 0 && isLoopbackHost(config.listen.host)) {
          const hostPort = `${config.listen.host}:${actualPort}`.toLowerCase();
          if (!config.security.allowedHosts.includes(hostPort)) {
            config.security.allowedHosts.push(hostPort);
          }
          const origin = `http://${hostPort}`;
          if (!config.security.allowedOrigins.includes(origin)) {
            config.security.allowedOrigins.push(origin);
          }
        }

        resolve({
          server,
          port: actualPort,
          host: config.listen.host,
          close: async () => {
            await wsHandler.closeAll();
            await audit.flush();
            await new Promise<void>((resClose, rejClose) =>
              server.close((err) => (err ? rejClose(err) : resClose()))
            );
          },
        });
      });
    });

  return { app, server, tmux, auth, audit, wsHandler, start };
}
