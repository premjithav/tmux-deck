import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import WebSocket from 'ws';
import { parseConfig } from '../server/config.js';
import { createAppServer } from '../server/app.js';

const execFileAsync = promisify(execFile);

test('tmux -L testsock attach, echo hello, invalid session 400, and detach keeps session alive', async () => {
  const socketName = `testsock-${process.pid}-${Date.now()}`;
  const sessionName = 'deck-test';

  await execFileAsync('tmux', ['-L', socketName, 'new-session', '-d', '-s', sessionName, '/bin/sh']);

  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "none"
tmuxSocket: "${socketName}"
`);
  config.listen.port = 0;

  const { start } = createAppServer(config);
  const instance = await start();

  try {
    // 1. GET /api/sessions returns our session
    const sessRes = await fetch(`http://127.0.0.1:${instance.port}/api/sessions`);
    assert.equal(sessRes.status, 200);
    const sessBody = (await sessRes.json()) as { sessions: Array<{ name: string }> };
    assert.ok(sessBody.sessions.some((s) => s.name === sessionName));

    // 2. Invalid session name is rejected with HTTP 400
    const badStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${instance.port}/ws/pane?session=${encodeURIComponent('a;rm -rf /')}&mode=rw`,
        { headers: { Origin: `http://127.0.0.1:${instance.port}` } }
      );
      ws.on('unexpected-response', (_req, res: http.IncomingMessage) => {
        resolve(res.statusCode ?? 0);
      });
      ws.on('open', () => reject(new Error('Expected 400 rejection, got open')));
      ws.on('error', () => {
        // expected after unexpected-response
      });
    });
    assert.equal(badStatus, 400);

    // 3. Attach via WebSocket, send "echo hello", assert output
    const output = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${instance.port}/ws/pane?session=${sessionName}&mode=rw&cols=80&rows=24`,
        { headers: { Origin: `http://127.0.0.1:${instance.port}` } }
      );
      ws.binaryType = 'nodebuffer';
      let buf = '';
      let sentCommand = false;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out waiting for hello; got: ${JSON.stringify(buf)}`));
      }, 8000);

      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const ctrl = JSON.parse(data.toString('utf8')) as { type: string };
          if (ctrl.type === 'ready' && !sentCommand) {
            sentCommand = true;
            setTimeout(() => {
              ws.send(Buffer.from('echo TMUX_DECK_HELLO && printf "┌──┬──┐\\n"\r', 'utf8'), {
                binary: true,
              });
            }, 150);
          }
          return;
        }
        buf += data.toString('utf8');
        if (buf.includes('┌──┬──┐') && buf.includes('TMUX_DECK_HELLO')) {
          clearTimeout(timer);
          ws.close(1000);
          resolve(buf);
        }
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.ok(output.includes('TMUX_DECK_HELLO'));

    // Give detach a brief moment, then assert tmux session is still alive
    await new Promise((r) => setTimeout(r, 200));
    const { stdout: lsOut } = await execFileAsync('tmux', [
      '-L',
      socketName,
      'list-sessions',
      '-F',
      '#{session_name}',
    ]);
    assert.ok(lsOut.split(/\r?\n/).includes(sessionName));
  } finally {
    await instance.close();
    try {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']);
    } catch {
      // ignore if already stopped
    }
  }
});

test('grouped view allows two panes on same session to show different windows and cleans up view on close', async () => {
  const socketName = `testsock-grp-${process.pid}-${Date.now()}`;
  const sessionName = 'shared';

  await execFileAsync('tmux', [
    '-L',
    socketName,
    'new-session',
    '-d',
    '-s',
    sessionName,
    '-n',
    'win0',
    '/bin/sh',
  ]);
  await execFileAsync('tmux', [
    '-L',
    socketName,
    'new-window',
    '-t',
    `=${sessionName}`,
    '-n',
    'win1',
    '/bin/sh',
  ]);
  await execFileAsync('tmux', ['-L', socketName, 'select-window', '-t', `=${sessionName}:0`]);

  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "none"
tmuxSocket: "${socketName}"
`);
  config.listen.port = 0;

  const { start } = createAppServer(config);
  const instance = await start();

  try {
    const connectWs = (grouped: boolean) =>
      new Promise<{ ws: WebSocket; ready: { targetSession: string } }>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${instance.port}/ws/pane?session=${sessionName}&mode=rw&grouped=${grouped ? '1' : '0'}&cols=80&rows=24`,
          { headers: { Origin: `http://127.0.0.1:${instance.port}` } }
        );
        ws.binaryType = 'nodebuffer';
        const timer = setTimeout(() => reject(new Error('WS ready timeout')), 5000);
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(data.toString('utf8')) as { type: string; targetSession?: string };
          if (msg.type === 'ready' && msg.targetSession) {
            clearTimeout(timer);
            resolve({ ws, ready: { targetSession: msg.targetSession } });
          }
        });
        ws.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    const p1 = await connectWs(false);
    const p2 = await connectWs(true);

    assert.equal(p1.ready.targetSession, sessionName);
    assert.ok(p2.ready.targetSession.startsWith(`${sessionName}-view-`));

    // Switch grouped pane 2 to window 1 while pane 1 remains on window 0
    await execFileAsync('tmux', [
      '-L',
      socketName,
      'select-window',
      '-t',
      `=${p2.ready.targetSession}:1`,
    ]);

    const { stdout: winOut } = await execFileAsync('tmux', [
      '-L',
      socketName,
      'list-sessions',
      '-F',
      '#{session_name}|#{window_index}',
    ]);
    const map = new Map(
      winOut
        .trim()
        .split(/\r?\n/)
        .map((line) => line.split('|') as [string, string])
    );
    assert.equal(map.get(sessionName), '0');
    assert.equal(map.get(p2.ready.targetSession), '1');

    // Close pane 2 -> ephemeral view session destroyed, base session still alive
    p2.ws.close(1000);
    p1.ws.close(1000);
    await new Promise((r) => setTimeout(r, 300));

    const { stdout: afterOut } = await execFileAsync('tmux', [
      '-L',
      socketName,
      'list-sessions',
      '-F',
      '#{session_name}',
    ]);
    const remaining = afterOut.trim().split(/\r?\n/);
    assert.ok(remaining.includes(sessionName));
    assert.ok(!remaining.includes(p2.ready.targetSession));
  } finally {
    await instance.close();
    try {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']);
    } catch {
      // ignore
    }
  }
});

test('POST /api/sessions creates session in allowlisted dir and rejects invalid dirs/duplicates', async () => {
  const socketName = `testsock-new-${process.pid}-${Date.now()}`;
  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
security:
  allowedSessionDirs:
    - "/tmp"
auth:
  mode: "none"
tmuxSocket: "${socketName}"
`);
  config.listen.port = 0;

  const { start } = createAppServer(config);
  const instance = await start();
  const baseUrl = `http://127.0.0.1:${instance.port}`;

  try {
    // Disallowed directory rejected with 400
    const badDir = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ name: 'bad-dir', dir: '/etc' }),
    });
    assert.equal(badDir.status, 400);

    // Invalid session name rejected with 400
    const badName = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ name: 'a;id', dir: '/tmp' }),
    });
    assert.equal(badName.status, 400);

    // Valid creation returns 201 and session is listed
    const okRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ name: 'created-one', dir: '/tmp' }),
    });
    assert.equal(okRes.status, 201);

    const lsRes = await fetch(`${baseUrl}/api/sessions`);
    const lsBody = (await lsRes.json()) as { sessions: Array<{ name: string }>; allowedSessionDirs: string[] };
    assert.ok(lsBody.sessions.some((s) => s.name === 'created-one'));
    assert.deepEqual(lsBody.allowedSessionDirs, ['/tmp']);

    // Duplicate session name returns 409
    const dupRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ name: 'created-one', dir: '/tmp' }),
    });
    assert.equal(dupRes.status, 409);
  } finally {
    await instance.close();
    try {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']);
    } catch {
      // ignore
    }
  }
});
