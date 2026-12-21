import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export type AuthMode = 'none' | 'local' | 'proxy_header';

export interface AppConfig {
  listen: {
    host: string;
    port: number;
  };
  security: {
    sessionNameRegex: string;
    allowedHosts: string[];
    allowedOrigins: string[];
    allowedSessionDirs: string[];
    allowedFileDirs: string[];
  };
  auth: {
    mode: AuthMode;
    allowedUsers: string[];
    users: Record<string, string>;
    proxyHeaderName: string;
    cookieSecure: boolean;
    sessionTtlMinutes: number;
    maxFailedAttempts: number;
    lockoutMinutes: number;
  };
  limits: {
    idleTimeoutMinutes: number;
    maxConcurrentPanes: number;
    maxUploadBytes: number;
  };
  dataDir: string;
  tmuxSocket?: string;
}

const DEFAULT_CONFIG: AppConfig = {
  listen: {
    host: '127.0.0.1',
    port: 3000,
  },
  security: {
    sessionNameRegex: '^[A-Za-z0-9._-]{1,64}$',
    allowedHosts: ['127.0.0.1:3000', 'localhost:3000'],
    allowedOrigins: ['http://127.0.0.1:3000', 'http://localhost:3000'],
    allowedSessionDirs: [],
    allowedFileDirs: [],
  },
  auth: {
    mode: 'none',
    allowedUsers: [],
    users: {},
    proxyHeaderName: 'x-forwarded-user',
    cookieSecure: true,
    sessionTtlMinutes: 480,
    maxFailedAttempts: 5,
    lockoutMinutes: 15,
  },
  limits: {
    idleTimeoutMinutes: 30,
    maxConcurrentPanes: 16,
    maxUploadBytes: 100 * 1024 * 1024,
  },
  dataDir: './data',
};

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

export function parseConfig(rawYaml: string, baseDir = process.cwd()): AppConfig {
  const parsed = rawYaml.trim() ? (YAML.parse(rawYaml) as Record<string, unknown>) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('config.yaml must parse to a YAML mapping');
  }

  const listenRaw = (parsed.listen ?? {}) as Record<string, unknown>;
  const securityRaw = (parsed.security ?? {}) as Record<string, unknown>;
  const authRaw = (parsed.auth ?? {}) as Record<string, unknown>;
  const limitsRaw = (parsed.limits ?? {}) as Record<string, unknown>;

  const host = typeof listenRaw.host === 'string' ? listenRaw.host.trim() : DEFAULT_CONFIG.listen.host;
  const port = typeof listenRaw.port === 'number' ? listenRaw.port : DEFAULT_CONFIG.listen.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid listen.port: ${String(port)}`);
  }

  const sessionNameRegex =
    typeof securityRaw.sessionNameRegex === 'string'
      ? securityRaw.sessionNameRegex
      : DEFAULT_CONFIG.security.sessionNameRegex;
  // Validate regex compiles cleanly
  new RegExp(sessionNameRegex);

  const allowedHosts = Array.isArray(securityRaw.allowedHosts)
    ? securityRaw.allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    : [`${host}:${port}`, `localhost:${port}`].map((h) => h.toLowerCase());

  const allowedOrigins = Array.isArray(securityRaw.allowedOrigins)
    ? securityRaw.allowedOrigins.map((o) => String(o).trim().toLowerCase()).filter(Boolean)
    : [`http://${host}:${port}`, `http://localhost:${port}`].map((o) => o.toLowerCase());

  const allowedSessionDirs = Array.isArray(securityRaw.allowedSessionDirs)
    ? securityRaw.allowedSessionDirs
        .map((d) => String(d).trim())
        .filter(Boolean)
        .map((d) => {
          if (!path.posix.isAbsolute(d) || d.split('/').includes('..')) {
            throw new Error(`Invalid security.allowedSessionDirs entry: ${d}`);
          }
          return path.posix.normalize(d).replace(/\/+$/, '') || '/';
        })
    : [];

  const allowedFileDirs = Array.isArray(securityRaw.allowedFileDirs)
    ? securityRaw.allowedFileDirs
        .map((d) => String(d).trim())
        .filter(Boolean)
        .map((d) => {
          if (!path.posix.isAbsolute(d) || d.split('/').includes('..')) {
            throw new Error(`Invalid security.allowedFileDirs entry: ${d}`);
          }
          return path.posix.normalize(d).replace(/\/+$/, '') || '/';
        })
    : [];

  const modeRaw = typeof authRaw.mode === 'string' ? authRaw.mode : DEFAULT_CONFIG.auth.mode;
  if (modeRaw !== 'none' && modeRaw !== 'local' && modeRaw !== 'proxy_header') {
    throw new Error(`Invalid auth.mode: ${modeRaw}`);
  }

  if (!isLoopbackHost(host) && modeRaw === 'none') {
    throw new Error(
      `Refusing to bind to non-loopback host "${host}" without authentication configured (auth.mode must be "local" or "proxy_header").`
    );
  }

  const allowedUsers = Array.isArray(authRaw.allowedUsers)
    ? authRaw.allowedUsers.map((u) => String(u).trim()).filter(Boolean)
    : [];

  const users: Record<string, string> = {};
  if (authRaw.users && typeof authRaw.users === 'object' && !Array.isArray(authRaw.users)) {
    for (const [k, v] of Object.entries(authRaw.users as Record<string, unknown>)) {
      if (typeof v === 'string') {
        users[k] = v;
      }
    }
  }

  const idleTimeoutMinutes =
    typeof limitsRaw.idleTimeoutMinutes === 'number'
      ? limitsRaw.idleTimeoutMinutes
      : DEFAULT_CONFIG.limits.idleTimeoutMinutes;
  const maxConcurrentPanes =
    typeof limitsRaw.maxConcurrentPanes === 'number'
      ? limitsRaw.maxConcurrentPanes
      : DEFAULT_CONFIG.limits.maxConcurrentPanes;
  const maxUploadBytes =
    typeof limitsRaw.maxUploadBytes === 'number'
      ? limitsRaw.maxUploadBytes
      : DEFAULT_CONFIG.limits.maxUploadBytes;

  if (!Number.isFinite(idleTimeoutMinutes) || idleTimeoutMinutes <= 0) {
    throw new Error(`Invalid limits.idleTimeoutMinutes: ${String(idleTimeoutMinutes)}`);
  }
  if (!Number.isInteger(maxConcurrentPanes) || maxConcurrentPanes < 1) {
    throw new Error(`Invalid limits.maxConcurrentPanes: ${String(maxConcurrentPanes)}`);
  }
  if (!Number.isInteger(maxUploadBytes) || maxUploadBytes < 1) {
    throw new Error(`Invalid limits.maxUploadBytes: ${String(maxUploadBytes)}`);
  }

  const dataDirRaw = typeof parsed.dataDir === 'string' ? parsed.dataDir : DEFAULT_CONFIG.dataDir;
  const dataDir = path.resolve(baseDir, dataDirRaw);

  const tmuxSocket =
    typeof parsed.tmuxSocket === 'string' && parsed.tmuxSocket.trim()
      ? parsed.tmuxSocket.trim()
      : undefined;
  if (tmuxSocket && !/^[A-Za-z0-9._-]{1,64}$/.test(tmuxSocket)) {
    throw new Error(`Invalid tmuxSocket: ${tmuxSocket}`);
  }

  return {
    listen: { host, port },
    security: {
      sessionNameRegex,
      allowedHosts,
      allowedOrigins,
      allowedSessionDirs,
      allowedFileDirs,
    },
    auth: {
      mode: modeRaw,
      allowedUsers,
      users,
      proxyHeaderName:
        typeof authRaw.proxyHeaderName === 'string'
          ? authRaw.proxyHeaderName.toLowerCase()
          : DEFAULT_CONFIG.auth.proxyHeaderName,
      cookieSecure:
        typeof authRaw.cookieSecure === 'boolean'
          ? authRaw.cookieSecure
          : DEFAULT_CONFIG.auth.cookieSecure,
      sessionTtlMinutes:
        typeof authRaw.sessionTtlMinutes === 'number' && authRaw.sessionTtlMinutes > 0
          ? authRaw.sessionTtlMinutes
          : DEFAULT_CONFIG.auth.sessionTtlMinutes,
      maxFailedAttempts:
        typeof authRaw.maxFailedAttempts === 'number' && authRaw.maxFailedAttempts >= 1
          ? authRaw.maxFailedAttempts
          : DEFAULT_CONFIG.auth.maxFailedAttempts,
      lockoutMinutes:
        typeof authRaw.lockoutMinutes === 'number' && authRaw.lockoutMinutes >= 1
          ? authRaw.lockoutMinutes
          : DEFAULT_CONFIG.auth.lockoutMinutes,
    },
    limits: {
      idleTimeoutMinutes,
      maxConcurrentPanes,
      maxUploadBytes,
    },
    dataDir,
    tmuxSocket,
  };
}

export function loadConfig(configPath?: string): AppConfig {
  const resolvedPath = configPath ?? process.env.TMUX_DECK_CONFIG ?? path.resolve(process.cwd(), 'config.yaml');
  if (fs.existsSync(resolvedPath)) {
    const content = fs.readFileSync(resolvedPath, 'utf8');
    return parseConfig(content, path.dirname(resolvedPath));
  }
  if (configPath || process.env.TMUX_DECK_CONFIG) {
    throw new Error(`Config file not found: ${resolvedPath}`);
  }
  return parseConfig('', process.cwd());
}
