// Transcript index durability: positions as source depth, one commit per refresh, open checks that never trust a
// version over rows it does not describe, lock contention that leaves the last commit, and a killed writer.
import "./home.mjs";
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openPiSessionRange } from '../src/sources/transcript-range.mjs';

const MODULE = new URL('../src/sources/transcript-range.mjs', import.meta.url).href;
const line = (o) => `${JSON.stringify(o)}\n`;
const header = { type: 'session', id: 'synthetic', timestamp: '2026-01-01T00:00:00Z', cwd: '/example' };
const msg = (id, parentId, text = id) => ({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text }] } });
const chain = (from, to, text) => Array.from({ length: to - from }, (_, i) => msg(`e${from + i}`, from + i ? `e${from + i - 1}` : null, text));
function setup(t, records) {
  const dir = mkdtempSync(join(tmpdir(), 'transcript-durability-'));
  const path = join(dir, 'source.jsonl'), indexPath = join(dir, 'index.sqlite');
  writeFileSync(path, [header, ...records].map(line).join(''));
  const open = (options = {}, at = indexPath) => { const r = openPiSessionRange(path, { host: 'example', indexPath: at, ...options }); t.after(() => { try { r.close(); } catch {} }); return r; };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path, indexPath, open };
}
/** Every row the index serves, with its position and offset. */
const rows = (reader) => { const out = []; reader.visit(({ entry, position, offset }) => out.push([entry.id, position, offset])); return out; };
const snapshot = (reader) => ({ version: reader.info().version, count: reader.info().count, branch: reader.info().branch, rows: rows(reader) });
/** SQLite's file change counter (header bytes 24..27) counts the write transactions that changed the file. */
const commits = (file) => { try { const b = readFileSync(file); return b.length >= 28 ? b.readUInt32BE(24) : 0; } catch { return 0; } };
/** Resolves on the child's first output line; a child that exits first fails the test instead of hanging it. */
const ready = (child) => Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code]) => { throw new Error(`child exited ${code} before it was ready`); })]);
async function clean(t, path, dir) {
  const fresh = openPiSessionRange(path, { host: 'example', indexPath: join(dir, `clean-${Math.random()}.sqlite`) });
  t.after(() => fresh.close());
  await fresh.refresh();
  return snapshot(fresh);
}

test('branch positions are source depth, so a replay and a fresh build number every entry alike', async (t) => {
  const { dir, path, open } = setup(t, [msg('a', null), msg('b', 'a')]);
  const reader = open();
  await reader.refresh();
  assert.deepEqual(rows(reader).map((r) => r[1]), [0, 1]);
  appendFileSync(path, line(msg('c', 'b')));
  await reader.refresh();
  const before = snapshot(reader);
  const later = new Date(statSync(path).mtimeMs + 5000);
  utimesSync(path, later, later);
  assert.equal((await reader.refresh()).replayed, true, 'a later mtime at the same size replays');
  assert.deepEqual(snapshot(reader), before, 'a replay keeps version and numbering');
  appendFileSync(path, line(msg('d', 'c')));
  await reader.refresh();
  assert.deepEqual(rows(reader).map((r) => r.slice(0, 2)), [['a', 0], ['b', 1], ['c', 2], ['d', 3]]);
  assert.deepEqual(snapshot(reader), await clean(t, path, dir));
  appendFileSync(path, line(msg('fork', 'a')));
  await reader.refresh();
  assert.deepEqual(rows(reader).map((r) => r.slice(0, 2)), [['a', 0], ['fork', 1]]);
  assert.deepEqual(snapshot(reader), await clean(t, path, dir));
});

test('a refresh commits once: open writes nothing, a cold build or an append is one commit, an unchanged refresh none', async (t) => {
  const { path, indexPath, open } = setup(t, [msg('a', null), msg('b', 'a')]);
  const reader = open();
  assert.equal(commits(indexPath), 0, 'open writes nothing');
  await reader.refresh();
  assert.equal(commits(indexPath), 1, 'cold build');
  appendFileSync(path, line(msg('c', 'b')));
  await reader.refresh();
  assert.equal(commits(indexPath), 2, 'append');
  await reader.refresh();
  assert.equal(commits(indexPath), 2, 'unchanged');
  reader.close();
  const mismatched = open({ previewChars: 128 });
  assert.equal(commits(indexPath), 2, 'a mismatched open writes nothing');
  assert.equal(mismatched.info().version, null);
  await mismatched.refresh();
  assert.equal(commits(indexPath), 3, 'the mismatch rebuild is one commit');
  assert.deepEqual(mismatched.page().entries.map((e) => e.id), ['a', 'b', 'c']);
});

for (const cut of ['nodes', 'nodes+branch']) test(`an interrupted wipe that kept the meta row (${cut} deleted) is not trusted`, async (t) => {
  // An older opener deletes nodes, branch and meta as three separate commits; a kill between them keeps a current meta.
  const { dir, path, indexPath, open } = setup(t, [msg('a', null), msg('b', 'a')]);
  const first = open();
  await first.refresh(); first.close();
  const db = new DatabaseSync(indexPath);
  db.exec(cut === 'nodes' ? 'DELETE FROM nodes' : 'DELETE FROM nodes; DELETE FROM branch'); db.close();
  const reader = open();
  assert.equal(reader.info().version, null);
  assert.equal(reader.info().count, 0);
  assert.throws(() => reader.page(), /Refresh the reader first/);
  assert.equal((await reader.refresh()).replayed, true);
  assert.deepEqual(reader.page().entries.map((e) => e.id), ['a', 'b']);
  appendFileSync(path, line(msg('c', 'b')));
  await reader.refresh();
  assert.deepEqual(reader.page().entries.map((e) => e.id), ['a', 'b', 'c']);
  assert.deepEqual(snapshot(reader), await clean(t, path, dir));
});

test('an exclusive lock during open fails the open with SQLITE_BUSY and leaves the index intact', async (t) => {
  const { indexPath, open } = setup(t, [msg('a', null), msg('b', 'a')]);
  const first = open();
  await first.refresh();
  const version = first.info().version;
  first.close();
  const other = new DatabaseSync(indexPath);
  other.exec('BEGIN EXCLUSIVE');
  try { assert.throws(() => open(), (error) => error.errcode === 5); } finally { other.exec('COMMIT'); other.close(); }
  assert.equal(existsSync(indexPath), true, 'BUSY never unlinks');
  const reopened = open();
  assert.equal(reopened.info().version, version);
  assert.deepEqual(reopened.page().entries.map((e) => e.id), ['a', 'b']);
});

test('a reader holding a transaction across COMMIT fails a refresh without a timeout and keeps the last commit', async (t) => {
  const { path, indexPath, open } = setup(t, [msg('a', null)]);
  const reader = open();
  await reader.refresh();
  const version = reader.info().version;
  appendFileSync(path, line(msg('b', 'a')));
  const other = new DatabaseSync(indexPath);
  other.exec('BEGIN'); other.prepare('SELECT COUNT(*) FROM nodes').get();
  try { await assert.rejects(reader.refresh(), (error) => error.errcode === 5); } finally { other.exec('COMMIT'); other.close(); }
  assert.equal(reader.info().version, version);
  assert.deepEqual(reader.page().entries.map((e) => e.id), ['a']);
  await reader.refresh();
  assert.deepEqual(reader.page().entries.map((e) => e.id), ['a', 'b']);
});

test('a writer with a busy timeout waits out another process holding a read transaction', async (t) => {
  const { path, indexPath, open } = setup(t, [msg('a', null)]);
  const reader = open({ timeout: 5000 });
  await reader.refresh();
  appendFileSync(path, line(msg('b', 'a')));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
    const d = new DatabaseSync(${JSON.stringify(indexPath)}); d.exec('BEGIN'); d.prepare('SELECT COUNT(*) FROM nodes').get();
    process.stdout.write('held\\n'); setTimeout(() => { d.exec('COMMIT'); d.close(); }, 300);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  await ready(child);
  await reader.refresh();
  await exited;
  assert.deepEqual(reader.page().entries.map((e) => e.id), ['a', 'b']);
});

for (const kind of ['cold', 'populated']) test(`a writer killed after spilling pages (${kind}) recovers to a build equal to a clean one`, async (t) => {
  const text = 'x'.repeat(2000);
  const { dir, path, indexPath, open } = setup(t, chain(0, kind === 'cold' ? 1500 : 750, text));
  if (kind === 'populated') { const r = open(); await r.refresh(); r.close(); appendFileSync(path, chain(750, 1500, text).map(line).join('')); }
  const before = statSync(indexPath, { throwIfNoEntry: false })?.size ?? 0;
  // The child freezes inside its open transaction once the database file has grown, then the parent kills it.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { existsSync, statSync } from 'node:fs';
    import { openPiSessionRange } from ${JSON.stringify(MODULE)};
    const indexPath = ${JSON.stringify(indexPath)};
    const r = openPiSessionRange(${JSON.stringify(path)}, { host: 'example', indexPath });
    setInterval(() => {
      if (!existsSync(indexPath + '-journal') || statSync(indexPath).size < ${before} + (1 << 20)) return;
      process.stdout.write('spilled\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }, 1);
    await r.refresh(); process.exit(3);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await ready(child);
  child.kill('SIGKILL'); await once(child, 'exit');
  assert.equal(existsSync(`${indexPath}-journal`), true, 'the killed writer left a hot journal');
  assert.ok(statSync(indexPath).size > before, 'the writer spilled pages into the database file');
  const reader = open();
  await reader.refresh();
  assert.equal(reader.info().count, 1500);
  assert.deepEqual(snapshot(reader), await clean(t, path, dir));
});

test('an Arc prefix witness taken under the previous reader version still proves an append after the upgrade', async (t) => {
  const { path, indexPath, open } = setup(t, [msg('a', null), msg('b', 'a')]);
  const first = open();
  await first.refresh({ verify: 'full' });
  const expectedPrefix = first.witness(), current = Number(first.info().version.split(':')[0]);
  first.close();
  const db = new DatabaseSync(indexPath);
  const meta = JSON.parse(db.prepare('SELECT value FROM meta WHERE id=1').get().value);
  db.prepare('UPDATE meta SET value=? WHERE id=1').run(JSON.stringify({ ...meta, version: current - 1 })); db.close();
  appendFileSync(path, line(msg('c', 'b')));
  const reader = open();
  assert.equal(reader.info().version, null, 'the previous reader version is not trusted');
  assert.equal((await reader.refresh({ verify: 'full', expectedPrefix })).extendsExpected, true);
  assert.deepEqual(reader.page().entries.map((e) => e.id), ['a', 'b', 'c']);
});
