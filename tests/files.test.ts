import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hashPasswordScrypt } from '../server/auth.js';
import { parseConfig } from '../server/config.js';
import { createAppServer } from '../server/app.js';
import {
  FileService,
  FileValidationError,
  formatContentDisposition,
  validateFilename,
} from '../server/files.js';

const execFileAsync = promisify(execFile);

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('validateFilename and formatContentDisposition handle safe and unsafe names', () => {
  assert.equal(validateFilename('report.csv'), 'report.csv');
  assert.equal(validateFilename('notes (final).md'), 'notes (final).md');

  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\0b', 'a\nb', '.ssh', '.gnupg', '.aws']) {
    assert.throws(() => validateFilename(bad), FileValidationError);
  }

  const header = formatContentDisposition('résumé "final".pdf');
  assert.ok(header.startsWith('attachment; filename="'));
  assert.ok(header.includes("filename*=UTF-8''"));
});

test('FileService lists dirs first, hides sensitive dotdirs, and blocks traversal/escaping symlinks', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-files-root-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-files-out-'));
  const siblingEvil = `${root}_evil`;

  try {
    await fs.mkdir(siblingEvil, { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside-secret');
    await fs.writeFile(path.join(siblingEvil, 'evil.txt'), 'evil-secret');
    await fs.mkdir(path.join(root, 'sub'));
    await fs.mkdir(path.join(root, '.ssh'));
    await fs.writeFile(path.join(root, '.ssh', 'id_rsa'), 'fake-key');
    await fs.writeFile(path.join(root, 'alpha.txt'), 'hello');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape-link'));
    await fs.symlink(path.join(root, 'alpha.txt'), path.join(root, 'safe-link'));

    const service = new FileService([root], 1024 * 1024);
    const listing = await service.listDir(root);
    assert.deepEqual(
      listing.entries.map((e) => e.name),
      ['sub', 'alpha.txt', 'escape-link', 'safe-link']
    );
    assert.equal(listing.entries.find((e) => e.name === 'escape-link')?.downloadable, false);
    assert.equal(listing.entries.find((e) => e.name === 'safe-link')?.downloadable, true);

    await assert.rejects(() => service.listDir(path.join(root, '.ssh')), FileValidationError);
    await assert.rejects(() => service.listDir(siblingEvil), FileValidationError);
    await assert.rejects(() => service.listDir(`${root}/../${path.basename(outside)}`), FileValidationError);
    await assert.rejects(() => service.openDownload(path.join(root, 'escape-link')), FileValidationError);
    await assert.rejects(() => service.openDownload(path.join(root, '.ssh', 'id_rsa')), FileValidationError);
    await assert.rejects(() => service.openDownload(path.join(outside, 'secret.txt')), FileValidationError);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
    await fs.rm(siblingEvil, { recursive: true, force: true });
  }
});

test('File API enforces auth, CSRF, Origin, streaming upload limits, atomic overwrite, download headers, mkdir, and session-cwd', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-files-data-'));
  const fileRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-files-api-'));
  const realFileRoot = await fs.realpath(fileRoot);
  const subDir = path.join(realFileRoot, 'work');
  await fs.mkdir(subDir);

  const socketName = `testsock-files-${process.pid}-${Date.now()}`;
  const sessionName = 'files-sess';
  await execFileAsync('tmux', ['-L', socketName, 'new-session', '-d', '-s', sessionName, '-c', subDir, '/bin/sh']);

  const pwHash = await hashPasswordScrypt('files-secret-pw');
  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
security:
  allowedFileDirs:
    - "${realFileRoot}"
auth:
  mode: "local"
  allowedUsers:
    - "alice"
  users:
    alice: "${pwHash}"
  cookieSecure: true
limits:
  maxUploadBytes: 1024
dataDir: "${dataDir}"
tmuxSocket: "${socketName}"
`);
  config.listen.port = 0;

  const srv = createAppServer(config);
  const instance = await srv.start();
  const baseUrl = `http://127.0.0.1:${instance.port}`;

  try {
    // 1. Unauthenticated blocked with 401
    assert.equal((await fetch(`${baseUrl}/api/files`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/files/session-cwd?session=${sessionName}`)).status, 401);

    // Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'alice', password: 'files-secret-pw' }),
    });
    assert.equal(loginRes.status, 200);
    const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
    const { csrfToken } = (await loginRes.json()) as { csrfToken: string };

    // 2. session-cwd returns the tmux session's working dir and allowed=true
    const cwdRes = await fetch(`${baseUrl}/api/files/session-cwd?session=${sessionName}`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(cwdRes.status, 200);
    const cwdBody = (await cwdRes.json()) as { cwd: string; allowed: boolean };
    assert.equal(cwdBody.cwd, subDir);
    assert.equal(cwdBody.allowed, true);

    // 3. Upload requires CSRF and allowed Origin
    const payload = crypto.randomBytes(512);
    const uploadUrl = `${baseUrl}/api/files/upload?dir=${encodeURIComponent(subDir)}&name=sample.bin&overwrite=0`;

    assert.equal(
      (
        await fetch(uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', Origin: baseUrl, Cookie: cookiePair },
          body: payload,
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            Origin: 'https://evil.example.com',
            Cookie: cookiePair,
            'X-CSRF-Token': csrfToken,
          },
          body: payload,
        })
      ).status,
      403
    );

    // 4. Valid streaming upload succeeds
    const okUp = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        Origin: baseUrl,
        Cookie: cookiePair,
        'X-CSRF-Token': csrfToken,
      },
      body: payload,
    });
    assert.equal(okUp.status, 201);

    // 5. Duplicate upload without overwrite returns 409
    const dupUp = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        Origin: baseUrl,
        Cookie: cookiePair,
        'X-CSRF-Token': csrfToken,
      },
      body: Buffer.from('other'),
    });
    assert.equal(dupUp.status, 409);

    // 6. Overwrite=1 replaces file atomically
    const replacement = Buffer.from('replaced-content-payload');
    const ovUp = await fetch(
      `${baseUrl}/api/files/upload?dir=${encodeURIComponent(subDir)}&name=sample.bin&overwrite=1`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          Origin: baseUrl,
          Cookie: cookiePair,
          'X-CSRF-Token': csrfToken,
        },
        body: replacement,
      }
    );
    assert.equal(ovUp.status, 201);

    // 7. Download returns strict headers and exact SHA-256 bytes
    const dlRes = await fetch(
      `${baseUrl}/api/files/download?path=${encodeURIComponent(path.join(subDir, 'sample.bin'))}`,
      { headers: { Cookie: cookiePair } }
    );
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((dlRes.headers.get('content-disposition') ?? '').startsWith('attachment;'));
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(sha256(dlBuf), sha256(replacement));

    // 8. Oversized upload returns 413 and leaves no temp file
    const tooBig = crypto.randomBytes(2048);
    const bigRes = await fetch(
      `${baseUrl}/api/files/upload?dir=${encodeURIComponent(subDir)}&name=huge.bin&overwrite=0`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          Origin: baseUrl,
          Cookie: cookiePair,
          'X-CSRF-Token': csrfToken,
        },
        body: tooBig,
      }
    );
    assert.equal(bigRes.status, 413);
    const remainingFiles = await fs.readdir(subDir);
    assert.deepEqual(remainingFiles, ['sample.bin']);

    // 9. mkdir creates a folder and rejects duplicate
    const mkRes = await fetch(`${baseUrl}/api/files/mkdir`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: cookiePair,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ dir: subDir, name: 'outputs' }),
    });
    assert.equal(mkRes.status, 201);
    const mkDup = await fetch(`${baseUrl}/api/files/mkdir`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: cookiePair,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ dir: subDir, name: 'outputs' }),
    });
    assert.equal(mkDup.status, 409);

    // 10. Audit log contains metadata events and never file contents
    await srv.audit.flush();
    const auditText = await fs.readFile(path.join(dataDir, 'audit.jsonl'), 'utf8');
    assert.ok(auditText.includes('"event":"file_upload"'));
    assert.ok(auditText.includes('"event":"file_download"'));
    assert.ok(auditText.includes('"event":"file_mkdir"'));
    assert.ok(!auditText.includes('replaced-content-payload'));
  } finally {
    await instance.close();
    try {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']);
    } catch {
      // ignore
    }
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(fileRoot, { recursive: true, force: true });
  }
});
