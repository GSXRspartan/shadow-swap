import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateCorruptError, createStore } from '../store.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'submarine-store-'));

test('writes are atomic, keep the previous version, and leave no temporary file', () => {
  const s = createStore(tmp());
  assert.equal(s.read('r.json', 'none'), 'none');
  s.write('r.json', { v: 1, big: 10n });
  s.write('r.json', { v: 2 });
  assert.deepEqual(s.read('r.json'), { v: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(s.path('r.json') + '.bak', 'utf8')), { v: 1, big: '10' });
  assert.equal(fs.existsSync(s.path('r.json') + '.tmp'), false);
  assert.equal(fs.statSync(s.path('r.json')).mode & 0o777, 0o600, 'state files are private to the user');
});

test('a torn or corrupted record halts the party instead of falling back to an older one', () => {
  const s = createStore(tmp());
  s.write('r.json', { journal: { l1FundingBroadcast: false } });
  s.write('r.json', { journal: { l1FundingBroadcast: true } });
  fs.writeFileSync(s.path('r.json'), '{"journal": {"l1FundingBro'); // an incomplete write
  assert.throws(() => s.read('r.json'), (e) => e instanceof StateCorruptError && e.backup.endsWith('r.json.bak'));
});

test('an interrupted write (temporary file left behind) does not touch the committed record', () => {
  const s = createStore(tmp());
  s.write('r.json', { v: 1 });
  fs.writeFileSync(s.path('r.json') + '.tmp', '{"v": 2'); // crash before the rename
  assert.deepEqual(s.read('r.json'), { v: 1 });
  s.write('r.json', { v: 3 });
  assert.deepEqual(s.read('r.json'), { v: 3 });
});
