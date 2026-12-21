import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function listFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

test('server makes no outbound network requests and imports no outbound network clients', () => {
  const serverDir = path.resolve(process.cwd(), 'server');
  const files = listFiles(serverDir, '.ts');
  assert.ok(files.length > 0);

  const forbiddenImport =
    /\bfrom\s+['"](?:node:)?(?:https|http2|net|tls|dgram|dns|axios|node-fetch|undici|got|superagent)['"]/;
  const forbiddenCall =
    /\b(?:fetch|http\.request|http\.get|https\.request|https\.get|net\.connect|net\.createConnection)\s*\(/;

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!forbiddenImport.test(src), `Forbidden network import in ${file}`);
    assert.ok(!forbiddenCall.test(src), `Forbidden outbound network call in ${file}`);

    // Only server/app.ts may import runtime node:http (and only for http.createServer)
    if (path.basename(file) !== 'app.ts') {
      assert.ok(
        !/^\s*import\s+(?!type\b).*['"](?:node:)?http['"]/m.test(src),
        `Unexpected runtime http import in ${file}`
      );
    }
  }
});

test('web assets contain no external CDN URLs', () => {
  const webDir = path.resolve(process.cwd(), 'web');
  const files = [...listFiles(webDir, '.ts'), ...listFiles(webDir, '.html'), ...listFiles(webDir, '.css')];
  assert.ok(files.length > 0);

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!/https?:\/\//i.test(src), `Unexpected external URL in ${file}`);
  }
});
