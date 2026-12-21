import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import { promisify } from 'node:util';
import type { AppConfig } from './config.js';

const scryptAsync = promisify(crypto.scrypt);

export const SESSION_COOKIE_NAME = 'tmux_deck_sid';

export interface AuthSession {
  id: string;
  user: string;
  csrfToken: string;
  expiresAt: number;
}

export interface AuthIdentity {
  user: string;
  csrfToken: string | null;
}

/**
 * Extension point for future auth providers (e.g. OIDC / GitLab OAuth),
 * always restricted to config.auth.allowedUsers.
 */
export interface AuthProvider {
  readonly mode: string;
  authenticateRequest(req: IncomingMessage): AuthIdentity | null;
}

export async function hashPasswordScrypt(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPasswordScrypt(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, hexKey] = parts;
  if (!salt || !hexKey || hexKey.length % 2 !== 0) {
    return false;
  }
  const expected = Buffer.from(hexKey, 'hex');
  const actual = (await scryptAsync(password, salt, expected.length)) as Buffer;
  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

interface FailureRecord {
  count: number;
  lockedUntil: number;
}

export class AuthService implements AuthProvider {
  readonly mode: AppConfig['auth']['mode'];
  private readonly config: AppConfig;
  private readonly sessions = new Map<string, AuthSession>();
  private readonly failures = new Map<string, FailureRecord>();

  constructor(config: AppConfig) {
    this.config = config;
    this.mode = config.auth.mode;
  }

  private isAllowedUser(username: string): boolean {
    if (!username) return false;
    if (this.config.auth.allowedUsers.length === 0) return false;
    return this.config.auth.allowedUsers.includes(username);
  }

  authenticateRequest(req: IncomingMessage): AuthIdentity | null {
    if (this.mode === 'none') {
      return { user: 'local', csrfToken: null };
    }

    if (this.mode === 'proxy_header') {
      const remoteAddr = req.socket.remoteAddress;
      if (!isLoopbackAddress(remoteAddr)) {
        return null;
      }
      const headerVal = req.headers[this.config.auth.proxyHeaderName];
      const user = typeof headerVal === 'string' ? headerVal.trim() : '';
      if (!this.isAllowedUser(user)) {
        return null;
      }
      return { user, csrfToken: null };
    }

    // mode === 'local'
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE_NAME];
    if (!sid) return null;
    const sess = this.sessions.get(sid);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      this.sessions.delete(sid);
      return null;
    }
    if (!this.isAllowedUser(sess.user)) {
      this.sessions.delete(sid);
      return null;
    }
    return { user: sess.user, csrfToken: sess.csrfToken };
  }

  verifyCsrf(req: Request, identity: AuthIdentity): boolean {
    if (this.mode !== 'local') {
      return true;
    }
    const headerToken = req.header('x-csrf-token') ?? '';
    if (!identity.csrfToken || !headerToken) return false;
    const expected = Buffer.from(identity.csrfToken, 'utf8');
    const actual = Buffer.from(headerToken, 'utf8');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  isLockedOut(key: string): boolean {
    const rec = this.failures.get(key);
    if (!rec) return false;
    if (rec.lockedUntil > Date.now()) {
      return true;
    }
    if (rec.lockedUntil > 0 && rec.lockedUntil <= Date.now()) {
      this.failures.delete(key);
    }
    return false;
  }

  private recordFailure(key: string): void {
    const now = Date.now();
    const rec = this.failures.get(key) ?? { count: 0, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= this.config.auth.maxFailedAttempts) {
      rec.lockedUntil = now + this.config.auth.lockoutMinutes * 60 * 1000;
    }
    this.failures.set(key, rec);
  }

  private clearFailures(key: string): void {
    this.failures.delete(key);
  }

  async login(
    username: string,
    password: string,
    ip: string
  ): Promise<{ ok: true; session: AuthSession } | { ok: false; status: number; reason: string }> {
    if (this.mode !== 'local') {
      return { ok: false, status: 400, reason: 'local_login_disabled' };
    }

    const userKey = `u:${username}`;
    const ipKey = `ip:${ip}`;
    if (this.isLockedOut(userKey) || this.isLockedOut(ipKey)) {
      return { ok: false, status: 429, reason: 'locked_out' };
    }

    const storedHash = this.config.auth.users[username];
    const allowed = this.isAllowedUser(username) && typeof storedHash === 'string';
    const valid = allowed ? await verifyPasswordScrypt(password, storedHash) : false;

    if (!valid) {
      this.recordFailure(userKey);
      this.recordFailure(ipKey);
      return { ok: false, status: 401, reason: 'invalid_credentials' };
    }

    this.clearFailures(userKey);
    this.clearFailures(ipKey);

    // 256-bit random server-side session id and CSRF token
    const sid = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(32).toString('hex');
    const session: AuthSession = {
      id: sid,
      user: username,
      csrfToken,
      expiresAt: Date.now() + this.config.auth.sessionTtlMinutes * 60 * 1000,
    };
    this.sessions.set(sid, session);
    return { ok: true, session };
  }

  logout(req: Request, res: Response): string | null {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE_NAME];
    let user: string | null = null;
    if (sid) {
      const sess = this.sessions.get(sid);
      user = sess?.user ?? null;
      this.sessions.delete(sid);
    }
    res.setHeader('Set-Cookie', this.buildCookieHeader('', 0));
    return user;
  }

  setSessionCookie(res: Response, sid: string): void {
    const maxAgeSec = Math.floor(this.config.auth.sessionTtlMinutes * 60);
    res.setHeader('Set-Cookie', this.buildCookieHeader(sid, maxAgeSec));
  }

  private buildCookieHeader(value: string, maxAgeSec: number): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAgeSec}`,
    ];
    if (this.config.auth.cookieSecure) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }
}
