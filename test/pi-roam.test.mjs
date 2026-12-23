// Pi Roam stores: the adapter, the safe read, and what the studies make of them. All stores are synthetic.
import "./home.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { analyzeCacheTtl } from "../src/analytics/cache-ttl/index.mjs";
import { analyzeCompaction } from "../src/analytics/compaction.mjs";
import { analyzeIntervals } from "../src/analytics/intervals.mjs";
import { catalogFromDisk } from "../src/analytics/prices.mjs";
import { analyzeSpeed } from "../src/analytics/speed.mjs";
import { compactionText } from "../src/reports/compaction/text.mjs";
import { load } from "../src/sources/load.mjs";
import { pi } from "../src/sources/pi.mjs";
import { dataDirs, importedLine, piRoam, withSnapshot } from "../src/sources/pi-roam.mjs";

const T0 = Date.parse("2026-12-10T05:00:00.000Z");
const S = 1000;
const iso = (t) => new Date(t).toISOString();
const D = "pi.harness.durable:";
const WINDOW = { sinceMs: T0 - 1000 * S, untilMs: T0 + 10_000 * S };
const PRICES = [{ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }];
const price = (keys) => keys.map((k) => (k.includes("claude") ? PRICES[0] : null));

const usage = (input, cacheRead, cacheWrite, output) => ({ input, cacheRead, cacheWrite, cacheWrite1h: 0, output, cost: { total: (input * 4 + cacheRead * 0.2 + cacheWrite * 5 + output * 20) / 1e6 } });
const assistant = (at, ms, u, extra = {}) => ({ role: "assistant", content: [{ type: "text", text: "ok" }], provider: "anthropic", model: "claude-opus-5-5", usage: u, stopReason: "stop", timestamp: T0 + at, durationMs: ms, responseId: `r${at}`, ...extra });
const text = (role, at, t) => ({ role, content: [{ type: "text", text: t }], timestamp: T0 + at });

/** A session store with the tables this adapter reads. */
function makeStore(dir, session, { things = [] } = {}) {
  mkdirSync(join(dir, "workers", session), { recursive: true });
  mkdirSync(join(dir, "server"), { recursive: true });
  if (things.length) {
    const server = new DatabaseSync(join(dir, "server", "store.sqlite"));
    server.exec(`CREATE TABLE "pi.things.store:pi.things.things" (thing TEXT, kind TEXT, name TEXT)`);
    for (const t of things) server.prepare(`INSERT INTO "pi.things.store:pi.things.things" VALUES (?, ?, ?)`).run(...t);
    server.close();
  }
  const path = join(dir, "workers", session, "store.sqlite");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  for (const t of ["entries", "tasks", "conversations", "submissions"]) db.exec(`CREATE TABLE "${D}${t}" (id INTEGER PRIMARY KEY, kind TEXT, record TEXT)`);
  db.exec("CREATE TABLE chord_documents (id INTEGER PRIMARY KEY, owner TEXT, namespace TEXT, kind TEXT, key TEXT, retired_at INTEGER); CREATE TABLE chord_revisions (document_id INTEGER, seq INTEGER, kind TEXT, version INTEGER, content TEXT)");
  let next = 100;
  const put = (table, r) => (db.prepare(`INSERT INTO "${D}${table}" VALUES (?, ?, ?)`).run(r.id, r.kind ?? null, JSON.stringify(r)), r.id);
  const entry = (conversationId, kind, message, rest = {}) => put("entries", { id: next++, conversationId, kind, ...(message && { model: [message] }), ...rest });
  return {
    path, db, entry,
    conversation: (id, rest = {}) => put("conversations", { id, ...rest }),
    task: (r) => put("tasks", r),
    submission: (id, e) => put("submissions", { id, entry: e }),
    ask: (c, at, kind = "person") => entry(c, "pi.harness.input", text("user", at, "ask"), { data: { author: { kind } } }),
    usage: (id, conversationId, models) => {
      db.prepare("INSERT INTO chord_documents VALUES (?, ?, ?, 'pi.usage', '', NULL)").run(id, D.slice(0, -1), `conversation:${conversationId}`);
      db.prepare("INSERT INTO chord_revisions VALUES (?, 1, 'base', 1, ?)").run(id, JSON.stringify({ models }));
    },
    timing: (conversationId, key, value, version = 1) => {
      const { lastInsertRowid: id } = db.prepare("INSERT INTO chord_documents VALUES (NULL, ?, ?, 'hc.ampi.answer-timing', ?, NULL)").run(D.slice(0, -1), `conversation:${conversationId}`, String(key));
      db.prepare("INSERT INTO chord_revisions VALUES (?, 1, 'base', ?, ?)").run(id, version, JSON.stringify(value));
    },
    close: () => db.close(),
  };
}

const dataDir = () => mkdtempSync(join(tmpdir(), "roam-test-"));
const loadRoam = (dir, sources = {}) => load({ ...WINDOW, sources: { ...sources, "pi-roam": { ...piRoam, list: () => piRoam.list([dir]) } }, useCache: false, cacheDir: dataDir() });

/** One conversation that is compacted twice by its own model, and once by Pi Roam's summarizer. */
function compacted(dir) {
  const s = makeStore(dir, "s1");
  s.conversation(1);
  s.ask(1, 0);
  s.entry(1, "pi.assistant", assistant(1 * S, 4 * S, usage(2, 0, 1000, 100), { content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "SECRET" } }], stopReason: "toolUse" }));
  s.entry(1, "pi.tool-result", { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "SECRET" }], isError: false, timestamp: T0 + 8 * S, durationMs: 2 * S });
  s.entry(1, "pi.assistant", assistant(9 * S, 3 * S, usage(2, 1000, 200, 50)));
  // Blocking: the task names the entry it wrote. The fork's answer is inside the summary.
  s.conversation(2, { owner: { conversationId: 1, taskId: 50 }, parent: { conversationId: 1, at: 103 } });
  s.ask(2, 13 * S, "plugin");
  s.entry(2, "pi.assistant", assistant(13 * S, 10 * S, usage(2, 1200, 100, 400), { content: [{ type: "text", text: "own summary" }] }));
  const c1 = s.entry(1, "pi.compaction", text("user", 24 * S, "Before:\nown summary\nEnd"), { head: 1, data: { reason: "threshold" } });
  s.task({ id: 50, kind: "pi.compaction", conversationId: 1, owner: 49, input: { reason: "threshold" }, startedAt: T0 + 12 * S, endedAt: T0 + 24 * S, state: { status: "terminal", outcome: { status: "completed", result: { entryId: c1 } } } });
  s.entry(1, "pi.assistant", assistant(25 * S, 2 * S, usage(2, 0, 300, 20)));
  // In the background: the task names a submission, placed later. The fork's answer was not used.
  s.conversation(3, { owner: { conversationId: 1, taskId: 60 } });
  s.entry(3, "pi.assistant", assistant(30 * S, 5 * S, usage(2, 300, 10, 5), { content: [{ type: "text", text: "refused" }] }));
  const c2 = s.entry(1, "pi.compaction", text("user", 41 * S, "a summarizer's summary"), { head: 1, data: { reason: "manual" } });
  s.submission(7, c2);
  s.task({ id: 60, kind: "pi.compaction", conversationId: 1, input: { reason: "manual" }, startedAt: T0 + 29 * S, endedAt: T0 + 40 * S, state: { status: "terminal", outcome: { status: "completed", result: { submissionId: 7 } } } });
  s.task({ id: 61, kind: "pi.compaction", conversationId: 1, startedAt: T0, endedAt: T0 + S, state: { status: "terminal", outcome: { status: "completed", result: {} } } });
  s.entry(1, "pi.assistant", assistant(42 * S, 2 * S, usage(2, 0, 150, 20)));
  // Pi Roam's total holds one summarizer call more than the entries.
  s.usage(1, 1, { a: { ...usage(8, 1000, 1650, 190) }, summarizer: { ...usage(0, 0, 0, 0), input: 500, cost: { total: 0.25 } } });
  s.close();
}

// Fails if call times, causes, lineage or tool times stop following the entries, or if content leaks into a record.
test("native entries become calls and tools with measured times and no invented first token", async () => {
  const dir = dataDir();
  compacted(dir);
  const { calls, tools, coverage } = await loadRoam(dir);
  const [a, b] = calls.filter((c) => c.session === "s1/1");
  assert.deepEqual([a.t, a.end, a.ttft, a.stream, a.stall, a.cause, a.prev, a.route], [T0 + S, T0 + 5 * S, null, null, null, "user", null, "anthropic/claude-opus-5-5"]);
  assert.deepEqual([b.prev, b.cause, b.cacheRead, b.cacheWrite1h], [a.id, "tool", 1000, 0]);
  assert.deepEqual([tools[0].t, tools[0].duration, tools[0].timing, tools[0].outcome, tools[0].call], [T0 + 6 * S, 2 * S, "execution-duration", "success", a.id]);
  assert.ok(!JSON.stringify({ calls, tools }).includes("SECRET"));
  assert.equal(coverage[0].skipped.compactionsWithoutSummary, 1);
});

// Fails if a timing record reaches another call, if an answer nobody saw stream gets a zero, or if a
// stream too short for the step it was seen in counts for decode speed.
test("AmPi's timing records give a call its first token and stream", async () => {
  const dir = dataDir();
  const s = makeStore(dir, "s1");
  s.conversation(1);
  s.conversation(2, { owner: { taskId: 9 } });
  const seen = { start: T0, ttft: 900, firstKind: "text", stream: 2000, stall: 600, stalls: 1, updates: 15, resolution: 100 };
  const call = (c, at) => s.entry(c, "pi.assistant", assistant(at * S, 4 * S, usage(2, 0, 1000, 100)));
  s.timing(1, call(1, 1), seen);
  s.timing(1, call(1, 10), { ...seen, stream: 1999 });
  s.timing(1, call(1, 20), { start: T0, updates: 0, resolution: 100 });
  s.timing(1, call(1, 30), seen, 2);
  s.timing(1, call(2, 40), seen); // the key of a call in another conversation
  s.close();
  const data = await loadRoam(dir);
  const none = [null, null, null, null, false];
  assert.deepEqual(data.calls.map((c) => [c.ttft, c.stream, c.stall, c.stalls, c.streamValid]), [[900, 2000, 600, 1, true], [900, 1999, 600, 1, false], none, none, none]);
  const speed = analyzeSpeed({ ...data, calls: Array.from({ length: 30 }, (_, i) => ({ ...data.calls[0], id: `${i}` })) });
  assert.equal(speed.routes.length, 1);
  assert.equal(speed.routes[0].summary.ttft.p50, 900);
});

// Fails if a compaction is joined to the wrong task, or a summary the fork did not write is credited to it.
test("a compaction joins its task and its writer; only a logged turn has usage", async () => {
  const dir = dataDir();
  compacted(dir);
  const data = await loadRoam(dir);
  const [own, other] = data.compactions;
  assert.deepEqual([own.method, own.trigger, own.wall, own.before, own.detail.waited], ["roam-turn", "threshold", 12 * S, 1202, true]);
  assert.deepEqual([own.usage.prompt, own.usage.cacheRead, own.usage.out, own.model], [1302, 1200, 400, "anthropic/claude-opus-5-5"]);
  assert.deepEqual([other.method, other.trigger, other.wall, other.usage, other.model, other.detail.waited], ["roam-summarizer", "manual", 11 * S, null, null, false]);
  assert.deepEqual(data.calls.filter((c) => c.purpose === "compaction").map((c) => c.session), ["s1/1", "s1/1"]);
  // The call after a compaction does not continue the old prefix.
  assert.equal(data.calls.find((c) => c.t === T0 + 25 * S).reset, "compaction");
});

// Fails if a figure the store does not have turns into zero, or the un-itemized spend goes unmentioned.
test("studies say what Pi Roam does not record", async () => {
  const dir = dataDir();
  compacted(dir);
  const data = await loadRoam(dir);
  assert.equal(Math.round(data.coverage[0].unitemized.tokens), 500);
  const c = analyzeCompaction(data, price);
  assert.equal(c.rows[1].req_out, null);
  assert.equal(c.rows[1].cost, null);
  assert.equal(c.rows[0].ctx_next, 302);
  assert.deepEqual([c.stats.shares["pi roam"].compactions, c.stats.shares["pi roam"].cost_rows, c.stats.shares["pi roam"].timed_rows], [2, 1, 2]);
  assert.match(compactionText(c), /pi roam +2 .*≥/);
  assert.match(compactionText(c), /\$0\.25 \(0\.0M tokens\)/);
  const speed = analyzeSpeed({ ...data, calls: Array.from({ length: 30 }, (_, i) => ({ ...data.calls[0], id: `${i}` })) });
  assert.equal(speed.routes.length, 0);
  assert.deepEqual([speed.endToEndOnly[0].source, speed.endToEndOnly[0].p50, speed.endToEndOnly[0].wallP50], ["pi-roam", 25, 4 * S]);
  assert.match(speed.limits.join(), /Pi Roam does not record when the first token/);
  assert.equal(analyzeCacheTtl(data, [{ provider: "anthropic", id: "claude-opus-5-5", cost: PRICES[0] }]).table.rows.length, 4);
  const time = analyzeIntervals(data);
  assert.equal(time.totals.tool, 2 * S);
  assert.equal(time.totals.compaction, 23 * S);
});

const oldLines = () => {
  const u = { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, cost: { total: 0.01 } };
  return [
    { type: "session", version: 3, id: "old", timestamp: iso(T0 - 100 * S), cwd: "/x" },
    { type: "message", id: "u1", parentId: null, timestamp: iso(T0 - 99 * S), message: { role: "user", content: "hi", timestamp: T0 - 99 * S } },
    { type: "message", id: "a1", parentId: "u1", timestamp: iso(T0 - 90 * S), message: { role: "assistant", content: [], provider: "p", model: "m", usage: u, stopReason: "stop", timestamp: T0 - 98 * S, responseId: "old1" } },
    { type: "custom", customType: "tps", data: { model: { provider: "p", modelId: "m" }, timing: { ttftMs: 700, streamMs: 900, stallMs: 0, stallCount: 0, messageCount: 1 }, isPrimaryBranch: true }, id: "t1", parentId: "a1", timestamp: iso(T0 - 90 * S) },
    { type: "compaction", id: "c1", parentId: "t1", timestamp: iso(T0 - 50 * S), summary: "x", tokensBefore: 900 },
  ];
};

function importOld(s, lines) {
  s.conversation(1);
  for (const [line, o] of lines.entries()) {
    if (o.message) {
      const { message, ...record } = o;
      const { usage: u, ...rest } = message;
      const kind = { user: "pi.user", assistant: "pi.assistant" }[message.role];
      s.entry(1, kind, { ...rest, ...(u && { usage: { ...u, cost: { total: 0 } } }) }, { data: { legacy: { line, offBranch: false, record: JSON.stringify(record), original: JSON.stringify(u ? { usage: u } : {}) } } });
    } else if (o.type === "compaction") s.entry(1, "pi.compaction", text("user", 0, o.summary), { head: 1, data: { reason: "manual", legacy: { line, offBranch: false, record: JSON.stringify(o) } } });
    else s.entry(1, "legacy.metadata", null, { data: { legacy: { line, offBranch: false, record: JSON.stringify(o) } } });
  }
}

// Fails if imported history loses its timing, or is counted again beside the log it came from.
test("imported pi history gives the old log's own records, once", async () => {
  const dir = dataDir();
  const s = makeStore(dir, "s2");
  importOld(s, oldLines());
  s.ask(1, 0);
  s.entry(1, "pi.assistant", assistant(S, S, usage(1, 2, 3, 4)));
  s.close();
  const alone = await loadRoam(dir);
  const old = alone.calls.find((c) => c.source === "pi");
  assert.deepEqual([old.id, old.ttft, old.cost, old.responseId], ["a1", 700, 0.01, "old1"]);
  assert.deepEqual(alone.compactions.map((c) => [c.source, c.id, c.trigger]), [["pi", "c1", null]]);
  assert.equal(alone.calls.find((c) => c.source === "pi-roam").prev, null);

  const logs = join(dataDir(), "--proj--");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "2026-12-10T04-58-20-000Z_old.jsonl"), oldLines().map((l) => JSON.stringify(l)).join("\n") + "\n");
  const both = await loadRoam(dir, { pi: { ...pi, list: () => pi.list(join(logs, "..")) } });
  assert.deepEqual([both.calls.length, both.compactions.length], [2, 1]);
  assert.equal(both.coverage.find((c) => c.source === "pi-roam").copies, 2);
});

// Fails if a rebuilt line drops what the importer changed or removed.
test("an imported message is rebuilt with its original fields", () => {
  const made = importedLine({ model: [{ role: "assistant", content: [], usage: { input: 0 }, timestamp: 5 }], data: { legacy: { record: JSON.stringify({ type: "message", id: "a", parentId: null, timestamp: "t" }), original: JSON.stringify({ usage: null, missingTimestamp: true, content: "was text" }) } } });
  assert.deepEqual(JSON.parse(made), { type: "message", id: "a", parentId: null, timestamp: "t", message: { role: "assistant", content: "was text" } });
  assert.equal(importedLine({ data: { author: { kind: "person" } } }), null);
});

// Fails if commits still in the write-ahead log are missed, or if reading touches the store or leaves a copy.
test("a store in use is read from a private copy, and left as it was", async () => {
  const dir = dataDir();
  const s = makeStore(dir, "s3");
  s.conversation(1);
  s.ask(1, 0);
  s.entry(1, "pi.assistant", assistant(S, S, usage(1, 2, 3, 4)));
  const files = () => readdirSync(join(dir, "workers", "s3")).map((f) => [f, readFileSync(join(dir, "workers", "s3", f)).toString("base64")]);
  const before = files();
  const own = mkdtempSync(join(tmpdir(), "roam-tmp-")), was = process.env.TMPDIR;
  process.env.TMPDIR = own;
  try {
    assert.equal((await loadRoam(dir)).calls.length, 1);
    await assert.rejects(withSnapshot(s.path, () => { throw new Error("analysis failed"); }), /analysis failed/);
    assert.deepEqual(readdirSync(own).filter((f) => f.startsWith("trace-analytics-roam-")), []);
  } finally {
    if (was === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = was;
  }
  // The shared-memory index belongs to the writer; the database and its log are byte-identical.
  assert.deepEqual(files().filter(([f]) => !f.endsWith("-shm")), before.filter(([f]) => !f.endsWith("-shm")));
  const st = await piRoam.stat(s.path);
  s.entry(1, "pi.assistant", assistant(5 * S, S, usage(1, 2, 3, 4)));
  assert.notDeepEqual(await piRoam.stat(s.path), st);
  s.close();
});

test("a provider that is a Pi Roam thing gets its kind's name; roles and other stores stay apart", async () => {
  const dir = dataDir();
  const s = makeStore(dir, "s4", { things: [["thing-1", "pi.providers.anthropic", "work"]] });
  s.conversation(1);
  s.conversation(2, { owner: { conversationId: 1, taskId: 9 } });
  s.task({ id: 9, kind: "pi.subagents.anchor", conversationId: 1 });
  s.ask(2, 0, "conversation");
  s.entry(2, "pi.assistant", assistant(S, S, usage(1, 2, 3, 4), { provider: "thing-1" }));
  s.close();
  mkdirSync(join(dir, "workers", "empty"));
  new DatabaseSync(join(dir, "workers", "empty", "store.sqlite")).close();
  const [c] = (await loadRoam(dir)).calls;
  assert.deepEqual([c.route, c.role, c.cause, c.session], ["anthropic/claude-opus-5-5", "subagent", "other", "s4/2"]);
  assert.deepEqual(await dataDirs({ PI_ROAM_DATA: "/a:/b" }), ["/a", "/b"]);
});

test("Pi Roam's catalog prices only the models the pi catalog lacks", async () => {
  const root = dataDir(), state = dataDir();
  const data = join(root, "packages", "ai", "dist", "providers", "data");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(root, "pi-roam"), "");
  writeFileSync(join(state, "catalog.json"), JSON.stringify({ savedAt: "then", models: [{ provider: "anthropic", id: "claude-a", cost: { input: 1, output: 2 } }] }));
  const m = (id, input) => ({ [`chat:${id}`]: { id, provider: "anthropic", cost: { input, output: 5 } } });
  writeFileSync(join(data, "anthropic.json"), JSON.stringify({ "anthropic-messages": { ...m("claude-a", 9), ...m("claude-b", 3) } }));
  const { models, source } = await catalogFromDisk(state, { roam: join(root, "pi-roam") });
  assert.deepEqual(models.map((x) => [x.id, x.cost.input]), [["claude-a", 1], ["claude-b", 3]]);
  assert.match(source, /then; newer models/);
  assert.equal((await catalogFromDisk(state, { roam: join(root, "absent") })).models.length, 1);
});

/** Runs a page's script against a document that accepts anything; returns the HTML it wrote per element id. */
function runPage(html, data) {
  const els = {};
  const el = (id) => (els[id] ??= { value: "", textContent: "", innerHTML: "" });
  runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)[1].replace("/*DATA*/null", () => JSON.stringify(data)), { document: { getElementById: el } });
  return els;
}

// Fails if the page needs a harness, a method or a fit that a window does not have.
test("the compaction page renders any window", async () => {
  const html = readFileSync(new URL("../src/reports/compaction/page.html", import.meta.url), "utf8");
  const dir = dataDir();
  compacted(dir);
  const data = await loadRoam(dir);
  const some = analyzeCompaction(data, price);
  const page = runPage(html, { stats: some.stats, rows: some.rows });
  assert.match(page["t-prof"].innerHTML, /pi roam own turn/);
  assert.match(page.limits.innerHTML, /Pi Roam does not record the tokens/);
  const none = analyzeCompaction({ ...data, calls: [], compactions: [], coverage: [] }, price);
  assert.match(runPage(html, { stats: none.stats, rows: none.rows }).abstract.textContent, /No compaction in this window/);
});
