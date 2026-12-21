import test from 'node:test';
import assert from 'node:assert/strict';
import { stripOsc52ReadQueries } from '../server/osc52.js';

test('stripOsc52ReadQueries blocks OSC 52 read queries and preserves writes', () => {
  const writeSeq = '\x1b]52;c;aGVsbG8=\x07';
  const readBel = '\x1b]52;c;?\x07';
  const readSt = '\x1b]52;p;?\x1b\\';
  const input = Buffer.from(`before${readBel}${writeSeq}${readSt}after`, 'utf8');

  const out = stripOsc52ReadQueries(input).toString('utf8');
  assert.equal(out, `before${writeSeq}after`);
});
