import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hashPasswordScrypt } from '../server/auth.js';
import { parseConfig } from '../server/config.js';
import { createAppServer } from '../server/app.js';
import { NotesStore, NotesValidationError } from '../server/notes.js';

test('NotesStore loads empty by default and persists notes.md atomically', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-notes-'));
  try {
    const store = new NotesStore(dir);
    const initial = await store.load();
    assert.equal(initial.content, '');
    assert.equal(initial.updatedAt, null);

    const longText = Array.from({ length: 500 }, (_, i) => `line ${i}: link-${i}.internal`).join('\n');
    const saved = await store.save({ content: longText });
    assert.equal(saved.content, longText);
    assert.ok(saved.updatedAt);

    const reloaded = await store.load();
    assert.equal(reloaded.content, longText);

    const files = await fs.readdir(dir);
    assert.deepEqual(files, ['notes.md']);

    await assert.rejects(() => store.save({ content: 123 }), NotesValidationError);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GET and PUT /api/notes require auth + CSRF + Origin and log metadata only', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-notes-api-'));
  const pwHash = await hashPasswordScrypt('notes-secret-pw');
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
dataDir: "${dataDir}"
`);
  config.listen.port = 0;

  const srv = createAppServer(config);
  const instance = await srv.start();
  const baseUrl = `http://127.0.0.1:${instance.port}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/notes`);
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'alice', password: 'notes-secret-pw' }),
    });
    assert.equal(loginRes.status, 200);
    const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
    const { csrfToken } = (await loginRes.json()) as { csrfToken: string };

    const noCsrf = await fetch(`${baseUrl}/api/notes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookiePair },
      body: JSON.stringify({ content: 'secret-note-token' }),
    });
    assert.equal(noCsrf.status, 403);

    const badOrigin = await fetch(`${baseUrl}/api/notes`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
        Cookie: cookiePair,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ content: 'secret-note-token' }),
    });
    assert.equal(badOrigin.status, 403);

    const putRes = await fetch(`${baseUrl}/api/notes`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: cookiePair,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ content: 'important-link-text\nsecond line' }),
    });
    assert.equal(putRes.status, 200);

    const getRes = await fetch(`${baseUrl}/api/notes`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(getRes.status, 200);
    const got = (await getRes.json()) as { content: string };
    assert.equal(got.content, 'important-link-text\nsecond line');

    await srv.audit.flush();
    const auditText = await fs.readFile(path.join(dataDir, 'audit.jsonl'), 'utf8');
    assert.ok(auditText.includes('"event":"notes_change"'));
    assert.ok(!auditText.includes('important-link-text'));
  } finally {
    await instance.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
