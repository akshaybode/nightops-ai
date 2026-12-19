import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { RunStore } from '../src/store.ts';
import { temporaryState } from './fixtures.ts';

test('invalid run IDs cannot create any state files', t => {
  const root = temporaryState(t);
  for (const id of ['', '../outside', '/absolute', 'a/b', 'a\\b', '.hidden', 'two words', 'a'.repeat(65)]) {
    assert.throws(() => new RunStore(id, 'start', {}), /Invalid run ID/);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('state checksum covers the exact payload and rejects a changed payload', t => {
  temporaryState(t);
  const original = { step: 1 };
  const store = new RunStore('hash-check', 'start', original);
  try {
    const path = join(store.dir, 'state.json');
    const { payload, checksum } = JSON.parse(fs.readFileSync(path, 'utf8'));
    assert.equal(payload, JSON.stringify(original));
    assert.equal(checksum, createHash('sha256').update(payload).digest('hex'));
    assert.deepEqual(store.read(), original);
    fs.writeFileSync(path, JSON.stringify({ payload: '{"step":2}', checksum }));
    assert.throws(() => store.read(), /Corrupt run state checksum/);
  } finally { store.close(); }
});

test('injected rename failure preserves committed state and removes the staging file', t => {
  temporaryState(t);
  const store = new RunStore('rename-error', 'start', { step: 1 });
  try {
    const fault = Object.assign(new Error('fixture rename failure'), { code: 'EIO' });
    const rename = t.mock.method(fs, 'renameSync', () => { throw fault; });
    syncBuiltinESMExports();
    try { assert.throws(() => store.save({ step: 2 }), error => error === fault); }
    finally { rename.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(store.read(), { step: 1 });
    assert.deepEqual(fs.readdirSync(store.dir), ['state.json']);
    store.save({ step: 2 });
    assert.deepEqual(store.read(), { step: 2 });
  } finally { store.close(); }
});

test('timeline recovers a torn write after injected ENOSPC without duplicating its prefix', t => {
  temporaryState(t);
  const store = new RunStore('torn-timeline', 'start', {});
  const lines = ['{"step":1}', '{"step":2}'];
  try {
    store.syncTimeline(lines.slice(0, 1));
    const fault = Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
    const originalWrite = fs.writeSync;
    const write = t.mock.method(fs, 'writeSync', (fd: number, bytes: Buffer, offset: number, _length: number, pos: number) => {
      if (offset === 0) return originalWrite(fd, bytes, offset, 3, pos);
      throw fault;
    });
    syncBuiltinESMExports();
    try { assert.throws(() => store.syncTimeline(lines), error => error === fault); }
    finally { write.mock.restore(); syncBuiltinESMExports(); }
    const path = join(store.dir, 'timeline.jsonl');
    assert.equal(fs.readFileSync(path, 'utf8'), `${lines[0]}\n${lines[1].slice(0, 3)}`);
    store.syncTimeline(lines);
    store.syncTimeline(lines);
    assert.equal(fs.readFileSync(path, 'utf8'), `${lines.join('\n')}\n`);
  } finally { store.close(); }
});
