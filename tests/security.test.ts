import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { hashPasswordScrypt, isLoopbackAddress, verifyPasswordScrypt } from '../server/auth.js';
import { parseConfig } from '../server/config.js';
import { createAppServer } from '../server/app.js';

const execFileAsync = promisify(execFile);

test('scrypt password hashing and loopback check', async () => {
  const hash = await hashPasswordScrypt('super-secret-pass');
  assert.ok(await verifyPasswordScrypt('super-secret-pass', hash));
  assert.ok(!(await verifyPasswordScrypt('wrong-pass', hash)));
  assert.ok(isLoopbackAddress('127.0.0.1'));
  assert.ok(isLoopbackAddress('::1'));
  assert.ok(isLoopbackAddress('::ffff:127.0.0.1'));
  assert.ok(!isLoopbackAddress('10.0.0.5'));
});

test('local auth, lockout, CSRF, Host/Origin checks, security headers, and audit log', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-sec-'));
  const pwHash = await hashPasswordScrypt('correct-horse-battery');

  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "local"
  allowedUsers:
    - "alice"
  users:
    alice: "${pwHash}"
  cookieSecure: true
  maxFailedAttempts: 2
  lockoutMinutes: 5
dataDir: "${dataDir}"
`);
  config.listen.port = 0;

  const { start } = createAppServer(config);
  const instance = await start();
  const baseUrl = `http://127.0.0.1:${instance.port}`;

  try {
    // 1. Security headers present on GET /
    const homeRes = await fetch(`${baseUrl}/`);
    assert.ok(homeRes.headers.get('content-security-policy')?.includes("script-src 'self'"));
    assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(homeRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(homeRes.headers.get('referrer-policy'), 'no-referrer');

    // 2. Host check rejects evil Host header (raw http.request to set Host)
    const badHostCode = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: instance.port,
          path: '/api/health',
          headers: { Host: 'evil.attacker.local' },
        },
        (res) => resolve(res.statusCode ?? 0)
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostCode, 403);

    // 3. Unauthenticated /api/sessions returns 401
    const unauthRes = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(unauthRes.status, 401);

    // 4. Cross-origin WS upgrade fails with 403
    const badOriginWsCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${instance.port}/ws/pane?session=foo&mode=rw`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => reject(new Error('Expected 403')));
      ws.on('error', () => {});
    });
    assert.equal(badOriginWsCode, 403);

    // 5. Cross-origin state-changing HTTP request fails with 403
    const badOriginLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ username: 'alice', password: 'wrong' }),
    });
    assert.equal(badOriginLogin.status, 403);

    // 6. Rate limiting & lockout after 2 failed attempts
    for (let i = 0; i < 2; i += 1) {
      const failRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ username: 'alice', password: 'wrong' }),
      });
      assert.equal(failRes.status, 401);
    }
    const lockedRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'alice', password: 'correct-horse-battery' }),
    });
    assert.equal(lockedRes.status, 429);

    // Create a second server without lockout triggered to verify valid login + CSRF + audit
    const dataDir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-sec2-'));
    const cfg2 = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "local"
  allowedUsers:
    - "alice"
  users:
    alice: "${pwHash}"
  cookieSecure: true
dataDir: "${dataDir2}"
`);
    cfg2.listen.port = 0;
    const srv2 = createAppServer(cfg2);
    const inst2 = await srv2.start();
    const base2 = `http://127.0.0.1:${inst2.port}`;

    try {
      const loginRes = await fetch(`${base2}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base2 },
        body: JSON.stringify({ username: 'alice', password: 'correct-horse-battery' }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Strict'));
      assert.ok(setCookie.includes('Secure'));

      const cookiePair = setCookie.split(';')[0];
      const loginBody = (await loginRes.json()) as { csrfToken: string };
      assert.ok(loginBody.csrfToken.length >= 64);

      // PUT /api/layout without CSRF token fails 403
      const noCsrf = await fetch(`${base2}/api/layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: base2, Cookie: cookiePair },
        body: JSON.stringify({ tabs: [] }),
      });
      assert.equal(noCsrf.status, 403);

      // PUT /api/layout with CSRF token succeeds
      const withCsrf = await fetch(`${base2}/api/layout`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Origin: base2,
          Cookie: cookiePair,
          'X-CSRF-Token': loginBody.csrfToken,
        },
        body: JSON.stringify({ tabs: [] }),
      });
      assert.equal(withCsrf.status, 200);

      // Logout
      const logoutRes = await fetch(`${base2}/api/auth/logout`, {
        method: 'POST',
        headers: { Origin: base2, Cookie: cookiePair, 'X-CSRF-Token': loginBody.csrfToken },
      });
      assert.equal(logoutRes.status, 200);

      await srv2.audit.flush();
      const auditText = await fs.readFile(path.join(dataDir2, 'audit.jsonl'), 'utf8');
      const events = auditText
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { event: string });
      assert.ok(events.some((e) => e.event === 'login_success'));
      assert.ok(events.some((e) => e.event === 'layout_change'));
      assert.ok(events.some((e) => e.event === 'logout'));
      assert.ok(!auditText.includes('correct-horse-battery'));
    } finally {
      await inst2.close();
      await fs.rm(dataDir2, { recursive: true, force: true });
    }
  } finally {
    await instance.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('proxy_header auth allows allowlisted user from loopback and rejects unknown user', async () => {
  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "proxy_header"
  allowedUsers:
    - "bob"
`);
  config.listen.port = 0;

  const { start } = createAppServer(config);
  const instance = await start();
  const baseUrl = `http://127.0.0.1:${instance.port}`;

  try {
    const missing = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(missing.status, 401);

    const wrongUser = await fetch(`${baseUrl}/api/sessions`, {
      headers: { 'X-Forwarded-User': 'mallory' },
    });
    assert.equal(wrongUser.status, 401);

    const okUser = await fetch(`${baseUrl}/api/sessions`, {
      headers: { 'X-Forwarded-User': 'bob' },
    });
    assert.equal(okUser.status, 200);
  } finally {
    await instance.close();
  }
});

test('idle timeout closes WebSocket without killing tmux session', async () => {
  const socketName = `testsock-idle-${process.pid}-${Date.now()}`;
  const sessionName = 'idle-keep';
  await execFileAsync('tmux', ['-L', socketName, 'new-session', '-d', '-s', sessionName, '/bin/sh']);

  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "none"
limits:
  idleTimeoutMinutes: 0.005
tmuxSocket: "${socketName}"
`);
  config.listen.port = 0;

  const { start } = createAppServer(config);
  const instance = await start();

  try {
    const closeCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${instance.port}/ws/pane?session=${sessionName}&mode=rw`,
        { headers: { Origin: `http://127.0.0.1:${instance.port}` } }
      );
      const timer = setTimeout(() => reject(new Error('Expected idle timeout')), 5000);
      ws.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(closeCode, 4000);
    const { stdout } = await execFileAsync('tmux', [
      '-L',
      socketName,
      'list-sessions',
      '-F',
      '#{session_name}',
    ]);
    assert.ok(stdout.split(/\r?\n/).includes(sessionName));
  } finally {
    await instance.close();
    try {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']);
    } catch {
      // ignore
    }
  }
});
