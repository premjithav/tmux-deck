import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('built web/index.html and ES modules resolve to existing local files without missing imports', () => {
  const webDist = path.resolve(process.cwd(), 'dist', 'web');
  const html = fs.readFileSync(path.join(webDist, 'index.html'), 'utf8');

  const assetMatches = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assetMatches.length > 0);
  for (const rel of assetMatches) {
    const target = path.join(webDist, rel.slice(1));
    assert.ok(fs.existsSync(target), `Missing referenced asset: ${rel}`);
  }

  for (const file of fs.readdirSync(webDist)) {
    if (!file.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(webDist, file), 'utf8');
    for (const m of src.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]|\bimport\s+['"](\.[^'"]+)['"]/g)) {
      const spec = m[1] ?? m[2];
      const resolved = path.resolve(webDist, spec);
      assert.ok(fs.existsSync(resolved), `Missing JS module import "${spec}" in ${file}`);
    }
  }
});
