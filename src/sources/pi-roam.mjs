// Pi Roam adapter: session stores (SQLite) -> CALL, TOOL and COMPACTION records (src/record.mjs).
//
// Pi Roam (Durable) keeps one store per session: the main conversation, its subagents, and the
// forks that wrote a compaction summary. Conversations are linear; entry ids ascend in history order.
//
//   workers/<session>/store.sqlite ─► private snapshot ─► entries in id order ─┬─► native entries: this file
//                                                                             └─► imported old pi lines: pi.mjs
//
// - Safety: the store belongs to a running worker. This file never opens it. It clones the
//   database and its write-ahead log into a private temporary folder and opens the clone.
// - Session: "<store>/<conversation>", so a subagent has its own timeline. `role` tells them apart.
// - Call: a `pi.assistant` entry with tokens. `timestamp` is request start and `durationMs` the
//   time to the response's end. Pi Roam itself keeps no first-token time and no stream timing.
// - Stream timing: AmPi's plugin adds one `hc.ampi.answer-timing` document per answer, seen in steps of
//   `resolution` ms. ttft is up to a step late and `stream` up to two steps short. The record keeps the
//   raw figures; `streamValid` asks for a stream so long that two steps are at most a tenth of it.
// - Route: "provider/model". A provider can be the id of a Pi Roam thing; the server's store names its kind.
// - Compaction: a placed `pi.compaction` entry, joined to the task that made it. A fork owned by that
//   task is the conversation's own model writing the summary; its calls have purpose "compaction".
//   Pi Roam's own summarizer logs no usage for one compaction, and before the forks nothing says who wrote.
// - Imported history: AmPi's importer keeps each old pi line. Those lines go through the pi adapter, so
//   their records are pi records: stream timing is back, and load() drops the copies of a file that still exists.
// - Unitemized spend: `pi.usage` is Pi Roam's own total per conversation. What it holds beyond the
//   entries (its summarizer, prompt-cache refreshes) has no time of its own, so it is a total per store.

import { constants } from "node:fs";
import { copyFile, mkdtemp, open, readdir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { callKey, prompt } from "../record.mjs";
import { initPaths, place } from "./lineage.mjs";
import { pi, toolOutcome } from "./pi.mjs";

const T = "pi.harness.durable:";
const SOURCE = "pi-roam";
const absent = (error) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
};

/** Data folders of the Pis on this machine: PI_ROAM_DATA (":"-separated), else the platform's default place. */
export async function dataDirs(env = process.env) {
  if (env.PI_ROAM_DATA) return env.PI_ROAM_DATA.split(":").filter(Boolean);
  const pis = process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Pi", "pis") : join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "pi", "pis");
  return ((await readdir(pis).catch(absent)) ?? []).map((name) => join(pis, name));
}

/** What the write-ahead log was started with; SQLite changes it at each restart of the log. */
async function walHeader(path) {
  const fh = await open(path, "r").catch(absent);
  if (!fh) return "";
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(32), 0, 32, 0);
    return buffer.toString("hex", 0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * Open a private clone of a store that another process may be writing. Only a checkpoint changes the
 * database file; one that ran between the two copies would tear them apart, so that pair is copied again.
 * Frames appended to the log meanwhile are whole commits or are ignored by their checksums.
 */
export async function withSnapshot(path, use) {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await mkdtemp(join(tmpdir(), "trace-analytics-roam-")); // mode 700
  const copy = join(dir, "store.sqlite");
  const mark = async () => {
    const st = await stat(path, { bigint: true });
    return `${st.ino}|${st.size}|${st.mtimeNs}|${await walHeader(`${path}-wal`)}`;
  };
  try {
    for (let attempt = 1; ; attempt++) {
      const before = await mark();
      await copyFile(path, copy, constants.COPYFILE_FICLONE);
      await rm(`${copy}-wal`, { force: true });
      await copyFile(`${path}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE).catch(absent);
      if ((await mark()) === before) break;
      if (attempt === 5) throw new Error(`Pi Roam store kept changing while it was copied: ${path}`);
    }
    const db = new DatabaseSync(copy);
    try {
      return use(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const TIMING = "hc.ampi.answer-timing";
/** A stream of at least this many steps is trusted as a time span. */
const TRUSTED_STEPS = 20;
const NO_TIMING = { ttft: null, stream: null, stall: null, stalls: null, streamValid: false };

const has = (db, table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

/** Kind of each model provider thing: id -> "anthropic", from the server's store beside the workers. */
async function providerNames(path) {
  const server = join(dirname(dirname(dirname(path))), "server", "store.sqlite");
  const things = "pi.things.store:pi.things.things";
  if (!(await stat(server).catch(absent))) return {};
  return withSnapshot(server, (db) => (has(db, things)
    ? Object.fromEntries(db.prepare(`SELECT thing, kind FROM "${things}" WHERE kind LIKE 'pi.providers.%'`).all().map((r) => [r.thing, r.kind.slice("pi.providers.".length)]))
    : {}));
}

const tokensOf = (u) => (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0);
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n"));

/** The old pi line that an imported entry holds, as JSON text; null for a native entry. */
export function importedLine(r) {
  const legacy = r.data?.legacy;
  if (typeof legacy?.record !== "string") return null;
  if (legacy.original === undefined) return legacy.record;
  // The importer split a message from its line and noted what it changed in it.
  const { type, id, parentId, timestamp, ...rest } = JSON.parse(legacy.record);
  const { missingTimestamp, ...original } = JSON.parse(legacy.original);
  const { role, ...message } = { ...r.model[0], ...original };
  if (missingTimestamp) delete message.timestamp;
  if (original.usage === null) delete message.usage;
  return JSON.stringify({ type, id, parentId, timestamp, message: { role, ...message }, ...rest });
}

/** Every record of one open store. names: provider id -> kind. Returns the scan state. */
export function readStore(db, { store, names = {} }, emit) {
  const state = { skipped: { noTokens: 0, compactionsWithoutSummary: 0 }, unitemized: null };
  if (!has(db, `${T}entries`)) return state;
  const rows = function* (sql, ...args) {
    for (const r of db.prepare(sql).iterate(...args)) yield JSON.parse(r.record);
  };

  const taskKind = new Map(db.prepare(`SELECT id, kind FROM "${T}tasks"`).all().map((r) => [r.id, r.kind]));
  const attempts = new Map([...rows(`SELECT record FROM "${T}tasks" WHERE kind = 'pi.compaction'`)].map((t) => [t.id, t]));
  const madeBy = new Map(); // summary entry id -> the task that made it
  const submitted = db.prepare(`SELECT record FROM "${T}submissions" WHERE id = ?`);
  for (const t of attempts.values()) {
    const result = t.state?.outcome?.result;
    const row = result?.submissionId !== undefined ? submitted.get(result.submissionId) : undefined;
    const entry = result?.entryId ?? (row && JSON.parse(row.record).entry);
    if (entry !== undefined) madeBy.set(entry, t);
    else if (t.state?.status === "terminal") state.skipped.compactionsWithoutSummary++;
  }

  // Conversations: a fork that a compaction task owns belongs to the conversation it compacts.
  const convs = new Map();
  const forks = new Map(); // compaction task id -> its forks
  for (const c of rows(`SELECT record FROM "${T}conversations" ORDER BY id`)) {
    const task = c.owner && attempts.get(c.owner.taskId);
    const conv = {
      id: c.id, session: `${store}/${task ? task.conversationId : c.id}`, turn: !!task,
      role: c.owner ? "subagent" : "main",
      paths: initPaths(), tip: null, size: null, inputAt: null, tools: new Map(), calls: [], answer: "", spent: 0, spentTokens: 0,
    };
    if (task) forks.set(task.id, [...(forks.get(task.id) ?? []), conv]);
    convs.set(c.id, conv);
  }
  const usage = usageTotals(db);
  const timings = answerTimings(db);
  const old = pi.init(join("imported", `Z_${store}.jsonl`));
  const step = (conv, id, ...s) => {
    const p = place(conv.paths, id, conv.tip, ...s);
    conv.tip = id;
    return p;
  };

  for (const r of rows(`SELECT record FROM "${T}entries" ORDER BY id`)) {
    const conv = convs.get(r.conversationId);
    if (!conv) continue;
    const id = String(r.id);
    const m = r.model?.[0];
    const line = importedLine(r);
    if (line !== null) {
      const buf = Buffer.from(line);
      pi.line(old, buf, 0, buf.length, emit);
      if (r.kind === "pi.assistant" && m.usage) conv.size = promptOf(m.usage) || conv.size;
      continue;
    }
    if (r.kind === "pi.assistant" && m) assistant(conv, id, m);
    else if (r.kind === "pi.tool-result" && m) tool(conv, id, m);
    else if (r.kind === "pi.compaction") compaction(conv, id, r, m);
    // Any other head starts the context anew, so the earlier prefix is gone.
    else if (r.head !== undefined) step(conv, id, "branch");
    else if (m && m.role !== "system") {
      const person = r.kind === "pi.user" || r.data?.author?.kind === "person";
      conv.inputAt = m.timestamp ?? null;
      step(conv, id, "input", person ? "user" : "other");
    }
  }

  const gap = { usd: 0, tokens: 0, conversations: 0 };
  for (const [id, total] of usage) {
    const conv = convs.get(id);
    if (!conv) continue;
    const usd = total.cost - conv.spent, tokens = total.tokens - conv.spentTokens;
    if (tokens > 0) (gap.usd += usd), (gap.tokens += tokens), gap.conversations++;
  }
  if (gap.conversations) state.unitemized = gap;
  return state;

  function assistant(conv, id, m) {
    for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "toolCall") conv.tools.set(b.id, { call: id, name: b.name ?? null });
    conv.answer = textOf(m.content).trim() || conv.answer;
    const u = m.usage;
    if (!u || !tokensOf(u)) {
      if (u) state.skipped.noTokens++;
      return void step(conv, id, null);
    }
    const [prev, reset, compactionId, cause] = step(conv, id, "call");
    const call = {
      kind: "call", source: SOURCE, session: conv.session, role: conv.role, id, responseId: m.responseId ?? null,
      prev, reset, compaction: compactionId, cause, inputAt: conv.inputAt, purpose: conv.turn ? "compaction" : "turn",
      route: `${names[m.provider] ?? m.provider}/${m.model}`,
      t: m.timestamp, end: m.durationMs != null ? m.timestamp + m.durationMs : null,
      ...(timings.get(`${conv.id}/${id}`) ?? NO_TIMING),
      input: u.input ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, cacheWrite1h: u.cacheWrite1h ?? null,
      out: u.output ?? 0, reasoning: u.reasoning ?? null, stop: m.stopReason ?? null, cost: u.cost?.total ?? null,
    };
    conv.size = prompt(call) || conv.size;
    conv.spent += call.cost ?? 0;
    conv.spentTokens += tokensOf(u);
    if (conv.turn) conv.calls.push(call);
    emit(call);
  }

  function tool(conv, id, m) {
    const asked = conv.tools.get(m.toolCallId);
    const timed = m.durationMs != null;
    emit({
      kind: "tool", source: SOURCE, session: conv.session, id, call: asked?.call ?? null, name: m.toolName ?? asked?.name ?? null,
      t: timed ? m.timestamp - m.durationMs : m.timestamp, end: m.timestamp, duration: timed ? m.durationMs : null,
      timing: timed ? "execution-duration" : "unknown", outcome: toolOutcome(m),
    });
    step(conv, id, "input", "tool");
  }

  function compaction(conv, id, r, m) {
    const task = madeBy.get(r.id);
    const before = conv.size;
    const [prev] = step(conv, id, "compaction");
    const summary = textOf(m?.content);
    const turns = task ? forks.get(task.id) ?? [] : [];
    // A restart can leave several turns for one compaction. All of them were paid for.
    const wrote = turns.some((f) => f.answer && summary.includes(f.answer));
    const timed = task?.startedAt != null && task?.endedAt != null;
    emit({
      kind: "compaction", source: SOURCE, session: conv.session, role: conv.role, id, t: timed ? task.endedAt : m?.timestamp ?? null, prev,
      method: wrote ? "roam-turn" : turns.length ? "roam-summarizer" : "roam-unknown",
      trigger: r.data?.reason ?? null, model: wrote ? turns.at(-1).calls.at(-1)?.route ?? null : null,
      before, afterEst: null, usage: wrote ? turnUsage(turns) : null, wall: timed ? task.endedAt - task.startedAt : null,
      calls: turns.flatMap((f) => f.calls.map((c) => callKey(SOURCE, c.id))), handoff: [], handoffStart: null,
      detail: { summaryChars: summary.length, waited: task ? task.owner !== undefined : null },
    });
  }

  function turnUsage(turns) {
    const s = { prompt: 0, input: 0, cacheRead: 0, cacheWrite: 0, out: 0, reasoning: null, cost: 0 };
    for (const f of turns) for (const c of f.calls) {
      s.input += c.input; s.cacheRead += c.cacheRead; s.cacheWrite += c.cacheWrite; s.out += c.out; s.cost += c.cost ?? 0;
      if (c.reasoning != null) s.reasoning = (s.reasoning ?? 0) + c.reasoning;
    }
    s.prompt = s.input + s.cacheRead + s.cacheWrite;
    return s;
  }
}

const promptOf = (u) => (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);

/** The conversation a document belongs to: one of its two address columns names it. */
const conversationOf = (d) => /^conversation:(\d+)/.exec(d.namespace)?.[1] ?? /^conversation:(\d+)/.exec(d.owner)?.[1];

/** "<conversation>/<answer entry>" -> its timing fields. An answer of which no content was seen has none. */
function answerTimings(db) {
  const out = new Map();
  if (!has(db, "chord_documents") || !db.prepare("SELECT 1 FROM chord_documents WHERE kind = ? LIMIT 1").get(TIMING)) return out;
  const sql = `SELECT d.namespace, d.owner, d.key, r.content FROM chord_documents d JOIN chord_revisions r ON r.document_id = d.id
    WHERE d.kind = ? AND d.retired_at IS NULL AND r.kind = 'base' AND r.version = 1 AND r.seq = (SELECT max(seq) FROM chord_revisions WHERE document_id = d.id)`;
  for (const d of db.prepare(sql).iterate(TIMING)) {
    const { ttft, stream, stall, stalls, resolution } = JSON.parse(d.content);
    if (ttft === undefined) continue;
    out.set(`${conversationOf(d)}/${d.key}`, { ttft, stream, stall, stalls, streamValid: stream >= TRUSTED_STEPS * resolution });
  }
  return out;
}

/** Conversation id -> { cost, tokens } of its `pi.usage` document. Each version of it is stored whole. */
function usageTotals(db) {
  const out = new Map();
  if (!has(db, "chord_documents")) return out;
  const sql = `SELECT d.namespace, d.owner, r.content FROM chord_documents d JOIN chord_revisions r ON r.document_id = d.id
    WHERE d.kind = 'pi.usage' AND r.kind = 'base' AND r.seq = (SELECT max(seq) FROM chord_revisions WHERE document_id = d.id)`;
  for (const d of db.prepare(sql).iterate()) {
    const id = conversationOf(d);
    if (!id) continue;
    let cost = 0, tokens = 0;
    for (const u of Object.values(JSON.parse(d.content).models ?? {})) (cost += u.cost?.total ?? 0), (tokens += tokensOf(u));
    out.set(Number(id), { cost, tokens });
  }
  return out;
}

export const piRoam = {
  name: SOURCE,
  source: import.meta.url,
  uses: ["./lineage.mjs", "./pi.mjs", "../record.mjs"].map((x) => new URL(x, import.meta.url).href),
  notLogged: {
    timing: "when the first token of a call arrived, or pauses in its stream, except where AmPi's timing plugin was on; it always records request start and end",
    compaction: "the tokens and cost of one compaction by its own summarizer",
  },

  async list(dirs) {
    const out = [];
    for (const dir of dirs ?? (await dataDirs())) {
      const workers = join(dir, "workers");
      for (const session of (await readdir(workers).catch(absent)) ?? []) {
        const path = join(workers, session, "store.sqlite");
        if (await stat(path).catch(absent)) out.push(path);
      }
    }
    return out;
  },

  /** A store changes through its write-ahead log first. */
  async stat(path) {
    const [db, wal] = await Promise.all([stat(path), stat(`${path}-wal`).catch(absent)]);
    return { ino: db.ino, size: db.size + (wal?.size ?? 0), mtimeMs: Math.max(db.mtimeMs, wal?.size ? wal.mtimeMs : 0) };
  },

  /** The whole store on each change: 60,000 entries take under a second. */
  async read(path, emit) {
    const names = await providerNames(path);
    return withSnapshot(path, (db) => readStore(db, { store: basename(dirname(path)), names }, emit));
  },
};
