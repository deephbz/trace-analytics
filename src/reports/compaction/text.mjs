// Compaction report as a text table. Input: analyzeCompaction's result. The page
// (page.html) holds the narrative; this is the summary for a terminal.

/** The columns of a compaction row that the page reads. */
const PAGE_COLUMNS = ["iso", "harness", "group", "model", "trigger", "ctx_pre", "req_in_total", "req_cache_read", "req_out", "wall_ms", "cost", "cost_lo", "cost_hi", "ctx_next", "handoff_calls", "tokens_source"];

/** What the page embeds: the statistics, and those columns with a missing value left out. */
export const compactionPage = (res) => ({
  stats: res.stats,
  rows: res.rows.map((r) => Object.fromEntries(PAGE_COLUMNS.filter((c) => r[c] != null).map((c) => [c, r[c]]))),
});

const pct = (x) => (x == null ? "-" : `${(x * 100).toFixed(1)}%`);
/** A share that some compactions have no figure for is a lower bound. */
const share = (x, s, n) => (x != null && s[n] < s.compactions ? "≥" : "") + pct(x);
const n0 = (x) => (x == null ? "-" : Math.round(x).toLocaleString("en-US"));
const s0 = (x) => (x == null ? "-" : `${Math.round(x)} s`);
const num = (x, d) => (Number.isFinite(x) ? x.toFixed(d) : "-");
const usd = (x) => (x == null ? "-" : `$${x.toFixed(x < 0.1 ? 3 : 2)}`);

export function compactionText({ stats: S, rows }) {
  const L = [`compaction  ${S.meta.since.slice(0, 16)} -> ${S.meta.until.slice(0, 16)} UTC  ${rows.length} compactions`, ""];
  L.push(`${"population".padEnd(26)}${"compactions".padStart(12)}${"calls/compaction".padStart(18)}${"input".padStart(8)}${"output".padStart(8)}${"cost".padStart(8)}${"+handoff".padStart(10)}${"time".padStart(8)}${"+handoff".padStart(10)}`);
  for (const [name, s] of Object.entries(S.shares)) {
    if (!s.compactions) continue;
    L.push(`${name.padEnd(26)}${String(s.compactions).padStart(12)}${n0(s.per_1000_calls ? 1000 / s.per_1000_calls : null).padStart(18)}${share(s.input_share, s, "token_rows").padStart(8)}${share(s.output_share, s, "token_rows").padStart(8)}${share(s.cost_share, s, "cost_rows").padStart(8)}${share(s.cost_share_with_handoff, s, "cost_rows").padStart(10)}${share(s.time_share, s, "timed_rows").padStart(8)}${share(s.time_share_with_handoff, s, "timed_rows").padStart(10)}`);
  }
  L.push("", `${"method".padEnd(31)}${"n".padStart(5)}${"ctx before".padStart(12)}${"out".padStart(8)}${"wall p50".padStart(10)}${"wall p90".padStart(10)}${"cost p50".padStart(10)}${"ctx after".padStart(11)}`);
  for (const [g, x] of Object.entries(S.groups)) {
    L.push(`${g.padEnd(31)}${String(x.n).padStart(5)}${n0(x.ctx_pre_p50).padStart(12)}${n0(x.out_p50).padStart(8)}${s0(x.wall_p50).padStart(10)}${s0(x.wall_p90).padStart(10)}${usd(x.cost_p50).padStart(10)}${n0(x.ctx_next_p50).padStart(11)}`);
  }
  const partial = Object.entries(S.shares).filter(([, s]) => s.compactions && (s.token_rows < s.compactions || s.cost_rows < s.compactions || s.timed_rows < s.compactions));
  if (partial.length) L.push("", "≥ marks a lower bound: some compactions have no figure recorded.", ...partial.map(([n, s]) => `  ${n}: of ${s.compactions}, tokens on ${s.token_rows}, cost on ${s.cost_rows}, time on ${s.timed_rows}`));
  if (S.limits.length) L.push("", ...S.limits);
  const U = S.factors.unified;
  if (U) L.push("", `wall ≈ ${num(U.a, 0)} s + ${num(U.b, 2)} × output / ordinary decode speed: R² ${num(U.r2, 2)} over ${U.n} compactions (input alone: R² ${num(U.r2_input_only, 3)})`);
  L.push("", `Left out: ${Object.entries(S.dropped).map(([k, v]) => `${k} ${v}`).join("; ") || "none"}`);
  return L.join("\n");
}
