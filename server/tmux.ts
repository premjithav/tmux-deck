import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import pty from 'node-pty';
import type { IPty } from 'node-pty';

const execFileAsync = promisify(execFile);

export interface TmuxSessionInfo {
  name: string;
  windows: number;
  attached: number;
  created: number;
}

const LIST_FORMAT = '#{session_name}|#{session_windows}|#{session_attached}|#{session_created}';

export function validateSessionName(name: string, pattern: RegExp): string {
  if (typeof name !== 'string' || !pattern.test(name)) {
    throw new SessionValidationError('Invalid tmux session name');
  }
  return name;
}

export class SessionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionValidationError';
  }
}

export class SessionNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionExistsError';
  }
}

export class SessionDirValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionDirValidationError';
  }
}

const SAFE_DIR_REGEX = /^[A-Za-z0-9._/@+\- ]{1,512}$/;

export function validateSessionDir(dir: string, allowedDirs: string[]): string {
  if (allowedDirs.length === 0) {
    throw new SessionDirValidationError('Session creation is disabled (no allowedSessionDirs configured)');
  }
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new SessionDirValidationError('Directory path is required');
  }
  if (dir.includes('\0') || !SAFE_DIR_REGEX.test(dir)) {
    throw new SessionDirValidationError('Invalid characters in directory path');
  }
  if (!path.posix.isAbsolute(dir) || dir.split('/').includes('..')) {
    throw new SessionDirValidationError('Directory must be an absolute path without ".."');
  }
  const normalized = path.posix.normalize(dir).replace(/\/+$/, '') || '/';
  const isAllowed = allowedDirs.some((rawRoot) => {
    const root = path.posix.normalize(rawRoot).replace(/\/+$/, '') || '/';
    if (root === '/') return true;
    return normalized === root || normalized.startsWith(`${root}/`);
  });
  if (!isAllowed) {
    throw new SessionDirValidationError('Directory is outside allowedSessionDirs');
  }
  return normalized;
}

export class TmuxClient {
  private readonly socketArgs: string[];
  private readonly sessionRegex: RegExp;
  private readonly activeGroupedViews = new Set<string>();

  constructor(sessionNameRegex: string | RegExp, socketName?: string) {
    this.sessionRegex =
      typeof sessionNameRegex === 'string' ? new RegExp(sessionNameRegex) : sessionNameRegex;
    const args: string[] = [];
    if (process.env.TMUX_NO_START_SERVER === '1') {
      args.push('-N');
    }
    if (socketName) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(socketName)) {
        throw new Error(`Invalid tmux socket name: ${socketName}`);
      }
      args.push('-L', socketName);
    }
    this.socketArgs = args;
  }

  validateName(name: string): string {
    return validateSessionName(name, this.sessionRegex);
  }

  async listSessions(): Promise<TmuxSessionInfo[]> {
    try {
      const { stdout } = await execFileAsync(
        'tmux',
        [...this.socketArgs, 'list-sessions', '-F', LIST_FORMAT],
        { timeout: 5000 }
      );
      return parseListSessionsOutput(stdout);
    } catch (err: unknown) {
      const e = err as { code?: number | string; stderr?: string };
      // tmux returns exit code 1 with "no server running" or "no sessions" when empty
      const stderr = String(e.stderr ?? '');
      if (
        e.code === 1 &&
        (stderr.includes('no server running') ||
          stderr.includes('no sessions') ||
          stderr.includes('No such file or directory'))
      ) {
        return [];
      }
      throw err;
    }
  }

  async assertSessionExists(name: string): Promise<TmuxSessionInfo> {
    const validated = this.validateName(name);
    const sessions = await this.listSessions();
    const match = sessions.find((s) => s.name === validated);
    if (!match) {
      throw new SessionNotFoundError(`Session "${validated}" not found`);
    }
    return match;
  }

  async getSessionCwd(name: string): Promise<string> {
    const validated = this.validateName(name);
    await this.assertSessionExists(validated);
    const { stdout } = await execFileAsync(
      'tmux',
      [...this.socketArgs, 'display-message', '-p', '-t', `=${validated}:`, '#{pane_current_path}'],
      { timeout: 5000 }
    );
    return stdout.trim();
  }

  async createSession(name: string, dir: string, allowedDirs: string[]): Promise<void> {
    const validatedName = this.validateName(name);
    const validatedDir = validateSessionDir(dir, allowedDirs);
    const existing = await this.listSessions();
    if (existing.some((s) => s.name === validatedName)) {
      throw new SessionExistsError(`Session "${validatedName}" already exists`);
    }
    await execFileAsync(
      'tmux',
      [...this.socketArgs, 'new-session', '-d', '-s', validatedName, '-c', validatedDir],
      { timeout: 5000 }
    );
  }

  async createGroupedView(baseName: string): Promise<string> {
    const validatedBase = this.validateName(baseName);
    await this.assertSessionExists(validatedBase);

    const suffix = crypto.randomBytes(4).toString('hex');
    const maxBaseLen = Math.max(1, 64 - '-view-'.length - suffix.length);
    const candidate = `${validatedBase.slice(0, maxBaseLen)}-view-${suffix}`;
    const viewName = this.validateName(candidate);

    await execFileAsync(
      'tmux',
      [...this.socketArgs, 'new-session', '-d', '-s', viewName, '-t', `=${validatedBase}`],
      { timeout: 5000 }
    );
    this.activeGroupedViews.add(viewName);
    return viewName;
  }

  async destroyGroupedView(viewName: string): Promise<void> {
    if (!this.activeGroupedViews.has(viewName)) {
      return;
    }
    this.activeGroupedViews.delete(viewName);
    try {
      await execFileAsync('tmux', [...this.socketArgs, 'kill-session', '-t', `=${viewName}`], {
        timeout: 5000,
      });
    } catch {
      // View session may already be gone; ignore cleanup error
    }
  }

  attachSession(targetName: string, options: { readOnly: boolean; cols: number; rows: number }): IPty {
    const validated = this.validateName(targetName);
    const cols = clampInt(options.cols, 10, 500, 80);
    const rows = clampInt(options.rows, 5, 200, 24);
    const args = [
      ...this.socketArgs,
      'attach-session',
      ...(options.readOnly ? ['-r'] : []),
      '-t',
      `=${validated}`,
    ];

    return pty.spawn('tmux', args, {
      name: 'xterm-256color',
      cols,
      rows,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        LC_CTYPE: 'C.UTF-8',
      },
    });
  }
}

export function parseListSessionsOutput(stdout: string): TmuxSessionInfo[] {
  const sessions: TmuxSessionInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length < 4) continue;
    const [name, windowsStr, attachedStr, createdStr] = parts;
    if (!name) continue;
    sessions.push({
      name,
      windows: Number.parseInt(windowsStr, 10) || 0,
      attached: Number.parseInt(attachedStr, 10) || 0,
      created: Number.parseInt(createdStr, 10) || 0,
    });
  }
  return sessions;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
