// What the cache-ttl page shows: every figure and chart series per route, small enough to embed.
// Runs in Node for a written report, and in the browser when a reader edits a price or policy.

import { thin } from "../stats.mjs";
import { familyOf, ROUTE_CONTROL } from "./policies.mjs";
import { actualRepriced, COL, coverage, prepare, requestCosts, ttlCostModel } from "./sim.mjs";

/** Shortest lifetime of the cost curve, seconds. */
const TMIN = 30;
const DAY = 86_400;
/** Gap histogram edges, seconds; gaps up to the first edge are counted as `early`. */
const EDGES = [60, 90, 120, 180, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200, 14400, 21600, 43200, DAY, 172_800];
const CURVE_STEPS = 239;
/** Turns the timeline draws at most per route; counts always cover every turn. */
const MAX_DOTS = 1500;
const TOP_SESSIONS = 8;

const pad = (n) => String(n).padStart(2, "0");
const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const policyList = (table, g) => Object.entries(table[g]).map(([name, p]) => ({ name, ...p })).sort((a, b) => a.ttlSec - b.ttlSec);

function bandOf(gap, ps) {
  if (!Number.isFinite(gap)) return "cold";
  if (gap <= ps[0].ttlSec) return "short";
  return ps.length > 1 && gap <= ps[ps.length - 1].ttlSec ? "mid" : "long";
}

/**
 * payload: cacheTtlPayload's { rows, warm, models, ... }. prices, policies: the tables in effect.
 * Returns plain data: { noCache, coverage, models: [...], routes: [...] }.
 */
export function cacheView({ rows, warm, models }, prices, policies, prep = prepare(rows, models)) {
  const tokens = models.map(() => 0), turns = models.map(() => 0), logged = models.map(() => 0);
  const byKey = new Map();
  rows.forEach((r, i) => {
    const m = r[COL.model], g = prep.group[m];
    tokens[m] += r[COL.input] + r[COL.cr] + r[COL.cw] + r[COL.out];
    turns[m]++;
    logged[m] += r[COL.cost];
    if (!g) return;
    const key = prep.route[m];
    if (!byKey.has(key)) byKey.set(key, { idx: [], groups: {}, models: new Set() });
    const R = byKey.get(key);
    R.idx.push(i);
    R.models.add(m);
    R.groups[g] = (R.groups[g] ?? 0) + 1;
  });

  const repriced = actualRepriced(prep, prices, warm, policies);
  const none = requestCosts(prep, prices, { id: "none", anthropic: "none", openai: "none" }, policies).cost;
  let noCache = 0;
  const routes = [...byKey].map(([key, { idx: all, groups, models: used }]) => {
    const group = Object.entries(groups).sort((a, b) => b[1] - a[1])[0][0];
    const idx = all.filter((i) => prep.group[rows[i][COL.model]] === group);
    for (const i of idx) if (!Number.isNaN(none[i])) noCache += none[i];
    const list = [...used];
    return {
      key, group, control: ROUTE_CONTROL[key] ?? {},
      estimated: list.some((m) => !prep.reported[m]),
      actualName: prep.actual[list.find((m) => prep.group[m] === group)],
      actualCost: list.reduce((s, m) => s + (repriced.byModel[m] ?? 0), 0),
      tokens: list.reduce((s, m) => s + tokens[m], 0),
      ...routeView({ rows, prep, prices, policies, group, idx }),
    };
  });
  for (const R of routes) {
    // Turns that read cache after the lifetime they ran under; the replay counts them as misses.
    const ttl = policies[R.group][R.actualName]?.ttlSec ?? R.ps[0].ttlSec;
    R.beyond = byKey.get(R.key).idx.filter((i) => prep.group[rows[i][COL.model]] === R.group && Number.isFinite(prep.gap[i]) && prep.gap[i] > ttl && rows[i][COL.cr] > 0).length;
  }
  return {
    noCache, routes, coverage: coverage(prep, prices),
    models: models.map((_, m) => ({ group: prep.group[m], route: prep.route[m], reported: prep.reported[m], actual: prep.actual[m], turns: turns[m], logged: logged[m], repriced: repriced.byModel[m] ?? 0 })),
  };
}

function routeView({ rows, prep, prices, policies, group, idx }) {
  const ps = policyList(policies, group), short = ps[0], long = ps[ps.length - 1], family = familyOf(group);
  const cost = {}, per = {};
  for (const p of ps) {
    per[p.name] = requestCosts(prep, prices, { id: p.name, anthropic: "default", openai: "default", [family]: p.name }, policies).cost;
    cost[p.name] = idx.reduce((s, i) => (Number.isNaN(per[p.name][i]) ? s : s + per[p.name][i]), 0);
  }
  const band = new Map(idx.map((i) => [i, bandOf(prep.gap[i], ps)]));
  const decisive = idx.filter((i) => band.get(i) === "mid" || band.get(i) === "long");
  return {
    ps, choice: ps.length > 1, cost, delta: cost[long.name] - cost[short.name],
    days: new Set(idx.map((i) => day(rows[i][COL.t]))).size,
    decisive: { turns: decisive.length, days: new Set(decisive.map((i) => day(rows[i][COL.t]))).size, sessions: new Set(decisive.map((i) => rows[i][COL.chain])).size },
    gaps: gapsOf(prep, idx),
    ledger: ps.length > 1 ? ledgerOf(prep, idx, band, per[short.name], per[long.name]) : null,
    curve: curveOf(ttlCostModel(prep, prices, (i) => band.has(i)), ps),
    timeline: timelineOf(rows, prep, idx, band, decisive),
  };
}

/** Reusable tokens by gap. */
function gapsOf(prep, idx) {
  const out = { early: 0, total: 0, bins: EDGES.slice(0, -1).map((lo, k) => ({ lo, hi: EDGES[k + 1], tokens: 0, n: 0 })) };
  for (const i of idx) {
    const g = prep.gap[i], u = prep.reuse[i];
    if (!(u > 0) || !Number.isFinite(g)) continue;
    out.total += u;
    if (g <= EDGES[0]) { out.early += u; continue; }
    const b = out.bins.find((x) => g <= x.hi) ?? out.bins.at(-1);
    b.tokens += u;
    b.n++;
  }
  return out;
}

/** Cost under the long lifetime minus cost under the short one, by gap band. */
function ledgerOf(prep, idx, band, short, long) {
  const bands = ["short", "mid", "long", "cold"].map((k) => ({ k, d: 0, n: 0, tok: 0, lowRead: 0 }));
  const by = Object.fromEntries(bands.map((b) => [b.k, b]));
  let rescued = 0, premium = 0;
  for (const i of idx) {
    if (Number.isNaN(short[i])) continue;
    const b = by[band.get(i)], x = long[i] - short[i];
    b.d += x; b.n++; b.tok += prep.prompt[i];
    if (x < 0) rescued -= x; else premium += x;
    if (b.k === "mid" && prep.reuse[i] < 0.1 * prep.prompt[i]) b.lowRead++;
  }
  return { bands, rescued, premium };
}

/**
 * Prompt cost at lifetime t[k] and write multiplier w: read[k] + w * written[k]. The policies' own
 * lifetimes are among t. crossing: shortest lifetime at which the long policy's writes pay back, or null.
 */
function curveOf(model, ps) {
  const short = ps[0], long = ps[ps.length - 1];
  const t = [...new Set([...Array.from({ length: CURVE_STEPS + 1 }, (_, k) => TMIN * (DAY / TMIN) ** (k / CURVE_STEPS)), ...ps.map((p) => p.ttlSec)])].sort((a, b) => a - b);
  const read = t.map((x) => model.at(x, 0));
  const ref = model.at(short.ttlSec, short.write);
  let crossing = null;
  for (let k = 0; ps.length > 1 && k < 400 && crossing === null; k++) {
    const x = short.ttlSec * (DAY / short.ttlSec) ** (k / 399);
    if (model.at(x, long.write) < ref) crossing = x;
  }
  return { t, read, written: t.map((x, k) => model.at(x, 1) - read[k]), crossing };
}

/** Turns after a gap over the short lifetime, by session. */
function timelineOf(rows, prep, idx, band, decisive) {
  const count = new Map(), byDay = new Map(), ticks = new Set();
  for (const i of decisive) {
    const s = rows[i][COL.chain], d = day(rows[i][COL.t]);
    count.set(s, (count.get(s) ?? 0) + 1);
    byDay.set(d, [...(byDay.get(d) ?? []), i]);
  }
  const top = [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_SESSIONS).map(([s]) => s);
  const rowOf = (s) => (top.includes(s) ? top.indexOf(s) : top.length);
  for (const i of idx) if (count.has(rows[i][COL.chain])) ticks.add(`${rowOf(rows[i][COL.chain])}|${Math.floor(rows[i][COL.t] / 3.6e6)}`);
  const busy = [...byDay.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  return {
    top: top.length, more: count.size > top.length,
    ticks: [...ticks].map((k) => k.split("|").map(Number)),
    dots: thin(decisive, MAX_DOTS).map((i) => ({ t: rows[i][COL.t], row: rowOf(rows[i][COL.chain]), band: band.get(i), gap: Math.round(prep.gap[i]), prompt: prep.prompt[i], reuse: prep.reuse[i] })),
    busiest: busy ? { day: busy[0], turns: busy[1].length, from: rows[busy[1][0]][COL.t], to: rows[busy[1].at(-1)][COL.t], sessions: new Set(busy[1].map((i) => rows[i][COL.chain])).size } : null,
  };
}
