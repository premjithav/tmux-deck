import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LayoutStore, LayoutValidationError, validateLayout } from '../server/layout.js';
import { parseConfig } from '../server/config.js';
import { createAppServer } from '../server/app.js';

const REGEX = /^[A-Za-z0-9._-]{1,64}$/;

test('LayoutStore loads empty by default and saves/reloads atomically', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-layout-'));
  try {
    const store = new LayoutStore(dir, REGEX);
    const initial = await store.load();
    assert.equal(initial.tabs.length, 0);
    assert.equal(initial.activeTabId, null);

    const sample = {
      version: 1,
      activeTabId: 'tab-1',
      tabs: [
        {
          id: 'tab-1',
          title: 'Work',
          root: {
            type: 'split',
            id: 'split-1',
            direction: 'h',
            ratio: 0.6,
            first: { type: 'pane', id: 'p-1', session: 'claude', mode: 'rw', grouped: false },
            second: { type: 'pane', id: 'p-2', session: 'claude', mode: 'ro', grouped: true },
          },
        },
      ],
    };

    const saved = await store.save(sample);
    assert.equal(saved.tabs[0].title, 'Work');

    const reloaded = await store.load();
    assert.deepEqual(reloaded, saved);

    const files = await fs.readdir(dir);
    assert.deepEqual(files, ['layout.json']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('validateLayout rejects invalid session names and bad nodes', () => {
  assert.throws(
    () =>
      validateLayout(
        {
          tabs: [
            {
              id: 't1',
              title: 'Bad',
              root: { type: 'pane', id: 'p1', session: 'a;rm -rf /', mode: 'rw', grouped: false },
            },
          ],
        },
        REGEX
      ),
    LayoutValidationError
  );

  assert.throws(
    () =>
      validateLayout(
        {
          tabs: [
            {
              id: 't1',
              title: 'BadMode',
              root: { type: 'pane', id: 'p1', session: 'ok', mode: 'admin', grouped: false },
            },
          ],
        },
        REGEX
      ),
    LayoutValidationError
  );
});

test('GET and PUT /api/layout persist and validate', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-deck-api-layout-'));
  const config = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "none"
dataDir: "${dir}"
`);
  config.listen.port = 0;

  const { start } = createAppServer(config);
  const instance = await start();
  try {
    const badRes = await fetch(`http://127.0.0.1:${instance.port}/api/layout`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${instance.port}`,
      },
      body: JSON.stringify({ tabs: [{ id: 't1', title: 'x', root: { type: 'bogus', id: 'b' } }] }),
    });
    assert.equal(badRes.status, 400);

    const payload = {
      version: 1,
      activeTabId: 't1',
      tabs: [
        {
          id: 't1',
          title: 'Main',
          root: { type: 'pane', id: 'p1', session: 'dev', mode: 'rw', grouped: false },
        },
      ],
    };

    const putRes = await fetch(`http://127.0.0.1:${instance.port}/api/layout`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${instance.port}`,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(putRes.status, 200);

    const getRes = await fetch(`http://127.0.0.1:${instance.port}/api/layout`);
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as { tabs: Array<{ title: string }> };
    assert.equal(body.tabs[0].title, 'Main');
  } finally {
    await instance.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
