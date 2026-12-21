import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from './config.js';
import type { AuditLogger } from './audit.js';

export const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isHostAllowed(hostHeader: string | undefined, allowedHosts: string[]): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return allowedHosts.includes(normalized);
}

export function isOriginAllowed(originHeader: string | undefined, allowedOrigins: string[]): boolean {
  if (!originHeader) return false;
  const normalized = originHeader.trim().toLowerCase();
  return allowedOrigins.includes(normalized);
}

export function securityHeadersMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader('Content-Security-Policy', CSP_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

export function hostCheckMiddleware(config: AppConfig, audit?: AuditLogger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const hostHeader = req.headers.host;
    if (!isHostAllowed(hostHeader, config.security.allowedHosts)) {
      void audit?.log({
        event: 'auth_rejected',
        user: 'anonymous',
        ip: req.socket.remoteAddress ?? 'unknown',
        detail: `host_rejected:${String(hostHeader ?? '')}`,
      });
      res.status(403).json({ error: 'Forbidden host' });
      return;
    }
    next();
  };
}

export function originCheckMiddleware(config: AppConfig, audit?: AuditLogger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }
    const originHeader = req.headers.origin;
    if (!isOriginAllowed(originHeader, config.security.allowedOrigins)) {
      void audit?.log({
        event: 'auth_rejected',
        user: 'anonymous',
        ip: req.socket.remoteAddress ?? 'unknown',
        detail: `origin_rejected:${String(originHeader ?? 'missing')}`,
      });
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    next();
  };
}

export function checkWsHost(req: IncomingMessage, config: AppConfig): boolean {
  return isHostAllowed(req.headers.host, config.security.allowedHosts);
}

export function checkWsOrigin(req: IncomingMessage, config: AppConfig): boolean {
  return isOriginAllowed(req.headers.origin, config.security.allowedOrigins);
}
