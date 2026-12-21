import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseListSessionsOutput,
  SessionDirValidationError,
  SessionValidationError,
  validateSessionDir,
  validateSessionName,
} from '../server/tmux.js';
import { parseConfig } from '../server/config.js';

const DEFAULT_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

test('validateSessionName accepts valid names and rejects injection payloads', () => {
  assert.equal(validateSessionName('claude-main', DEFAULT_REGEX), 'claude-main');
  assert.equal(validateSessionName('work_01.dev', DEFAULT_REGEX), 'work_01.dev');

  for (const bad of [
    '',
    'a;rm -rf /',
    'foo bar',
    '$(whoami)',
    'a'.repeat(65),
    'foo\nbar',
    '../etc/passwd',
  ]) {
    assert.throws(() => validateSessionName(bad, DEFAULT_REGEX), SessionValidationError);
  }
});

test('parseListSessionsOutput parses tmux list-sessions output', () => {
  const sample = [
    'claude-1|3|1|1733560000',
    'codex|1|0|1733560100',
    '',
  ].join('\n');

  const parsed = parseListSessionsOutput(sample);
  assert.deepEqual(parsed, [
    { name: 'claude-1', windows: 3, attached: 1, created: 1733560000 },
    { name: 'codex', windows: 1, attached: 0, created: 1733560100 },
  ]);
});

test('parseConfig refuses non-loopback host without auth', () => {
  assert.throws(
    () =>
      parseConfig(`
listen:
  host: "0.0.0.0"
  port: 3000
auth:
  mode: "none"
`),
    /non-loopback/
  );

  const ok = parseConfig(`
listen:
  host: "127.0.0.1"
  port: 3000
auth:
  mode: "none"
`);
  assert.equal(ok.listen.host, '127.0.0.1');
});

test('validateSessionDir restricts directories to allowlisted roots', () => {
  const roots = ['/home/user/projects'];
  assert.equal(validateSessionDir('/home/user/projects', roots), '/home/user/projects');
  assert.equal(
    validateSessionDir('/home/user/projects/tmux-deck/', roots),
    '/home/user/projects/tmux-deck'
  );

  for (const bad of [
    '',
    'relative/path',
    '/home/user/projects/../secret',
    '/home/user/projects_evil',
    '/etc',
    '/home/user/projects;rm -rf /',
  ]) {
    assert.throws(() => validateSessionDir(bad, roots), SessionDirValidationError);
  }
  assert.throws(() => validateSessionDir('/home/user/projects', []), SessionDirValidationError);
});
