// Bounded Pi transcript prototype. Native JSONL remains authoritative. SQLite holds
// offsets and ancestry; range reads retain at most 400 entries with bounded text.
// The index is private and rebuildable. Call refresh before reading a changed file.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, openSync, closeSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkHost, observe, sessionState, sessionRef } from './session-state.mjs';
import { transcriptEntry } from './transcript.mjs';
import { sourceWork } from './transcript-work.mjs';

// 3: positions are source depth (root 0); schema, reset and rows commit in one refresh transaction.
const VERSION = 3;
const CHUNK = 64 * 1024;
const SAMPLE = 128;
const hash = (x) => createHash('sha256').update(x).digest('hex');

function bytes(fd, at, length) {
  const b = Buffer.allocUnsafe(length);
  const n = readSync(fd, b, 0, length, at);
  if (n !== length) throw new Error('Source changed during range read');
  return b;
}
function sample(fd, length) {
  const n = Math.min(length, SAMPLE);
  return hash(Buffer.concat([bytes(fd, 0, n), bytes(fd, length - n, n)]));
}
function boundary(fd, length) {
  const head = Math.min(length, 4096), tail = Math.min(length, CHUNK);
  return { head: hash(bytes(fd, 0, head)), tail: hash(bytes(fd, length - tail, tail)) };
}
const stamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

/** A preview never claims to be the full entry. Tool arguments remain on disk. */
function preview(entry, maxChars) {
  let left = maxChars, shortened = false;
  const text = (value) => {
    if (typeof value !== 'string') return value;
    const out = value.slice(0, left); left -= out.length;
    shortened ||= out.length !== value.length;
    return out;
  };
  const out = { ...entry };
  for (const key of ['summary', 'text', 'error']) if (key in out) out[key] = text(out[key]);
  if (out.result) out.result = { ...out.result, text: text(out.result.text) };
  if (out.blocks) out.blocks = out.blocks.slice(0, 32).map((block) => {
    if (block.type === 'toolCall') { shortened = true; return { ...block, args: null }; }
    return 'text' in block ? { ...block, text: text(block.text) } : block;
  });
  shortened ||= (entry.blocks?.length ?? 0) > 32;
  return { ...out, truncated: shortened };
}

/**
 * Disk-backed active-branch ranges beside openPiSession. Each index belongs to one
 * Host and source path. Warm reads validate length and head/tail samples; refresh
 * rebuilds on changed same-size files or inode changes. Mutations outside the
 * append-only contract require refresh({ force: true }). No global cache.
 * Open performs no schema or index-row writes; a missing or mismatched index is built by the
 * next refresh, in one transaction. SQLite may still create the file, convert the journal or
 * recover a hot journal. `timeout` (ms) waits out lock contention; without it a lock fails with
 * SQLITE_BUSY (errcode 5) and the last committed index stays. One writer per index file.
 */
export function openPiSessionRange(path, { host, indexPath, previewChars = 2048, timeout } = {}) {
  host = checkHost(host);
  if (!indexPath) throw new Error('indexPath is required');
  if (!Number.isInteger(previewChars) || previewChars < 0 || previewChars > 8192) throw new Error('Invalid preview budget');
  mkdirSync(dirname(indexPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(indexPath, timeout === undefined ? {} : { timeout });
  const SCHEMA = `CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, parent TEXT, start INTEGER NOT NULL,
      length INTEGER NOT NULL, observation TEXT NOT NULL, preview TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS branch (position INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL);`;
  let schema = false, meta = null;
  try {
    chmodSync(indexPath, 0o600);
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA cache_size=-1024; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;`);
    schema = Number(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('meta','nodes','branch')").get().n) === 3;
    const saved = schema ? db.prepare('SELECT value FROM meta WHERE id=1').get() : undefined;
    meta = saved ? JSON.parse(saved.value) : null;
    // A mismatched index is replaced by the next refresh. An interrupted older wipe can leave a current meta over
    // missing rows, so the saved tip must still name an active-branch node before the meta is trusted.
    if (meta && (meta.version !== VERSION || meta.host !== host || meta.path !== path || meta.previewChars !== previewChars
      || (meta.state.reader.tip != null && !db.prepare('SELECT 1 FROM branch b JOIN nodes n ON n.id=b.id WHERE b.id=?').get(meta.state.reader.tip)))) meta = null;
  } catch (error) { db.close(); throw error; }
  const lazy = (sql) => { let st; const q = () => (st ??= db.prepare(sql)); return { get: (...a) => q().get(...a), run: (...a) => q().run(...a) }; };
  const node = lazy('SELECT * FROM nodes WHERE id=?');
  const put = lazy('INSERT OR REPLACE INTO nodes VALUES (?, ?, ?, ?, ?, ?)');
  const addBranch = lazy('INSERT INTO branch VALUES (?, ?)');
  const writeMeta = lazy('INSERT OR REPLACE INTO meta VALUES (1, ?)');
  let closed = false, refreshing = false;
  let peakHeap = process.memoryUsage().heapUsed;
  const measure = () => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); };
  const assertOpen = () => { if (closed) throw new Error('Reader is closed'); };

  /** Positions are depth from the root-most reachable ancestor, so every build numbers an entry alike. */
  function rebuild(tip) {
    db.exec('DELETE FROM branch');
    let id = tip, n = 0;
    while (id != null) {
      const r = node.get(id);
      if (!r || db.prepare('SELECT 1 FROM branch WHERE id=?').get(id)) break;
      addBranch.run(-++n, id); id = r.parent;
    }
    if (n) db.prepare('UPDATE branch SET position = position + ?').run(n);
    return id == null ? 'complete' : 'partial';
  }

  /** A quota-sized exact proof. No JSON is decoded and no descriptor survives a step. */
  function startVerification(prefix) {
    assertOpen();
    if (!meta) throw new Error('Refresh the reader first');
    const version = info().version, expected = meta.digest, end = meta.offset;
    const initial = statSync(path);
    let offset = 0, digest = hash(''), lineHash = createHash('sha256').update(digest), ended = false;
    let prefixMatches = prefix?.offset === 0 && prefix.digest === digest;
    return {
      step(maxBytes) {
        if (ended) throw new Error('Verification cursor is closed');
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid verification byte allowance');
        let bytesRead = 0;
        const result = (kind) => { if (kind !== 'pending') ended = true; return { kind, bytesRead, version, prefixMatches }; };
        if (`${VERSION}:${meta.digest}:${meta.offset}` !== version || stamp(statSync(path)) !== stamp(initial) || initial.size < end) return result('changed');
        const fd = openSync(path, 'r');
        try {
          const data = bytes(fd, offset, Math.min(CHUNK, maxBytes, end - offset));
          bytesRead = data.length; offset += bytesRead;
          let start = 0;
          for (let nl; (nl = data.indexOf(10, start)) !== -1; start = nl + 1) {
            lineHash.update(data.subarray(start, nl + 1)); digest = lineHash.digest('hex');
            if (offset - data.length + nl + 1 === prefix?.offset) prefixMatches = digest === prefix.digest;
            lineHash = createHash('sha256').update(digest);
          }
          lineHash.update(data.subarray(start));
          if (stamp(statSync(path)) !== stamp(initial)) return result('changed');
          return result(offset < end ? 'pending' : digest === expected ? 'matched' : 'changed');
        } finally { closeSync(fd); }
      },
      close() { ended = true; },
    };
  }

  function witness() {
    assertOpen();
    if (!meta) throw new Error('Refresh the reader first');
    const tip = meta.state.reader.tip;
    return JSON.stringify({ path, host, dev: meta.dev, ino: meta.ino, offset: meta.offset, digest: meta.digest,
      tip: tip == null ? null : { id: tip, offset: Number(node.get(tip).start) } });
  }

  async function refresh({ force = false, verify, expectedPrefix } = {}, readProvider) {
    if (verify !== undefined && verify !== 'boundary' && verify !== 'full') throw new Error('Invalid source verification mode');
    assertOpen();
    if (refreshing) throw new Error('Refresh already in progress');
    const expected = expectedPrefix === undefined ? undefined : JSON.parse(expectedPrefix);
    if (expected && (verify !== 'full' || expected.path !== path || expected.host !== host || !Number.isSafeInteger(expected.offset) || expected.offset < 0 || typeof expected.digest !== 'string')) throw new Error('Invalid prefix witness');
    let provedExpected = false;
    const extendsExpected = () => {
      if (expected === undefined) return undefined;
      if (!provedExpected || meta.dev !== expected.dev || meta.ino !== expected.ino) return false;
      if (expected.tip === null) return true;
      if (!expected.tip || typeof expected.tip.id !== 'string') return false;
      const tip = db.prepare('SELECT b.position, n.start FROM branch b JOIN nodes n ON n.id=b.id WHERE b.id=?').get(expected.tip.id);
      if (!tip || Number(tip.start) !== expected.tip.offset) return false;
      // Every ancestor must still name its original record inside the proved bytes.
      // Rebuildable index generations cannot prove or disprove source ancestry.
      return !db.prepare(`SELECT 1 FROM branch b JOIN nodes n ON n.id=b.id
        WHERE b.position<=? AND n.start+n.length>=? LIMIT 1`).get(tip.position, expected.offset);
    };
    refreshing = true;
    let fd;
    try {
      if (!readProvider) fd = openSync(path, 'r');
      const read = readProvider ?? ((at, length) => bytes(fd, at, length));
      const stat = statSync(path);
      let prefixMatches = !force && meta && stat.size >= meta.offset && sample(fd, meta.offset) === meta.sample;
      if (verify && prefixMatches) {
        if (!meta.boundary || stat.dev !== meta.dev) prefixMatches = false;
        else if (verify === 'boundary') {
          const proof = boundary(fd, meta.offset);
          prefixMatches = proof.head === meta.boundary.head && proof.tail === meta.boundary.tail;
        } else if (!force) {
          const proof = startVerification(expected);
          try {
            let step;
            do { step = proof.step(CHUNK); if (step.kind === 'pending') await new Promise(resolve => setImmediate(resolve)); } while (step.kind === 'pending');
            prefixMatches = step.kind === 'matched';
            provedExpected = prefixMatches && step.prefixMatches;
          } finally { proof.close(); }
        }
      }
      const sameIdentity = meta && stat.ino === meta.ino && (!verify || stat.dev === meta.dev);
      const sameStamp = sameIdentity && stat.size === meta.size && stat.mtimeMs === meta.mtimeMs && (!verify || stat.ctimeMs === meta.ctimeMs);
      if (!force && prefixMatches && sameStamp) return { reset: false, replayed: false, added: 0, ...info(), extendsExpected: extendsExpected() };
      const reset = force || !prefixMatches || !sameIdentity || (verify !== 'full' && stat.size <= (meta?.size ?? 0));
      const next = reset ? { version: VERSION, host, path, previewChars, offset: 0, digest: hash(''),
        state: { reader: sessionState('pi', path, false) }, branch: 'complete', header: null, invalidLines: 0 } : structuredClone(meta);
      // Capture title updates; discard observation text before persisting node metadata.
      next.state.reader.text = true;
      let branchChanged = reset, added = 0, carry = Buffer.alloc(0), pos = next.offset;
      let top = reset ? -1 : Number(db.prepare('SELECT COALESCE(MAX(position),-1) AS n FROM branch').get().n);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!schema) db.exec(SCHEMA);
        if (reset) db.exec('DELETE FROM nodes; DELETE FROM branch');
        while (pos < stat.size) {
          const b = await read(pos, Math.min(CHUNK, stat.size - pos)); pos += b.length;
          const buf = carry.length ? Buffer.concat([carry, b]) : b;
          const base = pos - buf.length;
          let start = 0;
          for (let nl; (nl = buf.indexOf(10, start)) !== -1; start = nl + 1) {
            const raw = buf.subarray(start, nl);
            next.digest = createHash('sha256').update(next.digest).update(buf.subarray(start, nl + 1)).digest('hex');
            next.offset = base + nl + 1;
            if (next.offset === expected?.offset) provedExpected = next.digest === expected.digest;
            let o;
            try { o = JSON.parse(raw.toString('utf8')); } catch { if (raw.length) next.invalidLines++; continue; }
            if (o.type === 'session') next.header = { parentSession: o.parentSession ?? null, timestamp: o.timestamp ?? null };
            const previousTip = next.state.reader.tip;
            let r;
            observe(next.state, o, (record) => { r = record; });
            if (!r) continue;
            delete r.text;
            if (node.get(r.id) || r.parent !== previousTip) branchChanged = true;
            const view = preview(transcriptEntry(o, r, host), previewChars);
            put.run(r.id, r.parent, base + start, nl - start, JSON.stringify(r), JSON.stringify(view));
            if (!branchChanged) addBranch.run(++top, r.id);
            added++; measure();
          }
          carry = Buffer.from(buf.subarray(start));
          measure();
          // One bounded chunk per turn lets callers serve already committed copies.
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (branchChanged) next.branch = rebuild(next.state.reader.tip);
        delete next.branchRevision;
        const n = Math.min(next.offset, SAMPLE), head = Math.min(next.offset, 4096), tail = Math.min(next.offset, CHUNK);
        next.sample = hash(Buffer.concat([await read(0, n), await read(next.offset - n, n)]));
        next.boundary = { head: hash(await read(0, head)), tail: hash(await read(next.offset - tail, tail)) };
        Object.assign(next, { size: stat.size, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
        const finalStat = statSync(path);
        if (finalStat.dev !== stat.dev || finalStat.ino !== stat.ino || finalStat.size < stat.size || (finalStat.size === stat.size && (finalStat.mtimeMs !== stat.mtimeMs || finalStat.ctimeMs !== stat.ctimeMs))) {
          throw new Error('Source changed during indexing; retry refresh');
        }
        writeMeta.run(JSON.stringify(next)); db.exec('COMMIT'); meta = next; schema = true;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { reset: branchChanged, replayed: reset, added, ...info(), extendsExpected: extendsExpected() };
    } finally { if (fd !== undefined) closeSync(fd); refreshing = false; }
  }

  /** Use a private staging index. Completion includes the full active-branch visit. */
  function startRepair(visitor) {
    assertOpen();
    return sourceWork(path, async read => {
      const refreshed = await refresh({ force: true }, read);
      for (const row of db.prepare(`SELECT n.*, b.position FROM branch b JOIN nodes n ON n.id=b.id ORDER BY b.position`).iterate()) {
        const raw = await read(Number(row.start), Number(row.length));
        const native = JSON.parse(raw.toString('utf8'));
        visitor({ native, entry: transcriptEntry(native, JSON.parse(row.observation), host), position: Number(row.position), offset: Number(row.start), length: Number(row.length) });
        measure();
      }
      return refreshed;
    });
  }

  function info() {
    assertOpen();
    return { version: meta ? `${VERSION}:${meta.digest}:${meta.offset}` : null,
      bytes: meta?.offset ?? 0, branch: meta?.branch ?? 'partial', invalidLines: meta?.invalidLines ?? 0,
      count: meta ? Number(db.prepare('SELECT COUNT(*) AS n FROM branch').get().n) : 0, peakHeap };
  }
  function source() {
    assertOpen();
    if (refreshing) throw new Error('Index is refreshing');
    if (!meta) throw new Error('Refresh the reader first');
    const fd = openSync(path, 'r');
    try {
      if (statSync(path).size < meta.offset || sample(fd, meta.offset) !== meta.sample) throw new Error('Source version changed; refresh before reading');
      return fd;
    } catch (error) { closeSync(fd); throw error; }
  }
  function decode(fd, r, full) {
    const value = full
      ? transcriptEntry(JSON.parse(bytes(fd, Number(r.start), Number(r.length)).toString('utf8')), JSON.parse(r.observation), host)
      : JSON.parse(r.preview);
    measure();
    return value;
  }
  function page({ before, limit = 400, version } = {}) {
    assertOpen();
    if (version && version !== info().version) throw new Error('Range cursor is stale');
    if (!Number.isInteger(limit) || limit < 1 || limit > 400) throw new Error('Page limit must be 1..400');
    let position = Number.MAX_SAFE_INTEGER;
    if (before != null) {
      const row = db.prepare('SELECT position FROM branch WHERE id=?').get(before);
      if (!row) throw new Error('Entry is not on the active branch');
      position = Number(row.position);
    }
    const rows = db.prepare(`SELECT n.*, b.position FROM branch b JOIN nodes n ON n.id=b.id
      WHERE b.position < ? ORDER BY b.position DESC LIMIT ?`).all(position, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const fd = source();
    try {
      const entries = rows.reverse().map((r) => decode(fd, r, false));
      measure();
      return { entries, more, version: info().version, branch: meta.branch };
    } finally { closeSync(fd); }
  }
  function entry(id, { full = false, version } = {}) {
    if (version && version !== info().version) throw new Error('Entry reference is stale');
    const fd = source();
    try {
      const r = node.get(id);
      return r ? decode(fd, r, full) : undefined;
    } finally { closeSync(fd); }
  }
  /** Visit source records one at a time. Consumers may persist their own projections. */
  function visit(visitor, { after } = {}) {
    const fd = source();
    try {
      let position = -Number.MAX_SAFE_INTEGER;
      if (after != null) {
        const row = db.prepare('SELECT position FROM branch WHERE id=?').get(after);
        if (!row) throw new Error('Entry is not on the active branch');
        position = Number(row.position);
      }
      for (const row of db.prepare(`SELECT n.*, b.position FROM branch b JOIN nodes n ON n.id=b.id
        WHERE b.position > ? ORDER BY b.position`).iterate(position)) {
        const native = JSON.parse(bytes(fd, Number(row.start), Number(row.length)).toString('utf8'));
        visitor({ native, entry: transcriptEntry(native, JSON.parse(row.observation), host), position: Number(row.position),
          offset: Number(row.start), length: Number(row.length) });
        measure();
      }
    } finally { closeSync(fd); }
  }
  function entryBytes(id, { offset = 0, limit = 65536 } = {}) {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 4 || limit > 65536) throw new Error('Invalid byte range');
    const fd = source();
    try {
      const row = node.get(id);
      if (!row) throw new Error('Entry offset unavailable');
      const remaining = Math.max(0, Number(row.length) - offset);
      const buffer = bytes(fd, Number(row.start) + offset, Math.min(limit, remaining));
      let length = buffer.length;
      // End before a split UTF-8 code point. Subsequent requests use this exact cursor.
      if (remaining > length) {
        let first = length - 1;
        while (first > 0 && (buffer[first] & 0xc0) === 0x80) first--;
        const lead = buffer[first], width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
        if (length - first < width) length = first;
      }
      return { text: buffer.subarray(0, length).toString('utf8'), next: offset + length, more: remaining > length, format: 'native-json' };
    } finally { closeSync(fd); }
  }
  return { refresh, startVerification, startRepair, witness, page, entry, entryBytes, info, visit,
    session() {
      const s = meta?.state.reader;
      return s?.native == null ? null : { id: `pi:${s.native}`, host, ref: sessionRef(host, `pi:${s.native}`),
        cwd: s.cwd, title: s.title, started: s.started, updated: s.updated, tip: s.tip, header: meta.header };
    },
    close() { if (!closed) { if (refreshing) throw new Error('Refresh in progress'); db.close(); closed = true; } },
  };
}
