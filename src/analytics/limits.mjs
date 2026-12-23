// What a result cannot show, in sentences, from the sources' coverage. Every report prints them:
// a reader must be able to tell "zero" from "not recorded".

const NAMES = { pi: "Pi", "pi-roam": "Pi Roam", codex: "Codex", claude: "Claude Code", magpie: "Magpie gateway" };
export const sourceName = (source) => NAMES[source] ?? source;

/** topics: which gaps matter to the study ("timing", "compaction", "spend"). */
export function limits(coverage = [], topics) {
  const out = [];
  for (const c of coverage) {
    if (!c.calls && !c.compactions) continue;
    for (const [topic, text] of Object.entries(c.notLogged ?? {})) if (topics.includes(topic)) out.push(`${sourceName(c.source)} does not record ${text}.`);
    const u = c.unitemized;
    if (u && topics.includes("spend")) {
      out.push(`${sourceName(c.source)} counts $${u.usd.toFixed(2)} (${(u.tokens / 1e6).toFixed(1)}M tokens) in its totals for ${u.conversations} conversations that it ties to no call: its own compaction summaries and prompt-cache refreshes. That spend has no date, so it covers each session's whole life and is not in the figures here.`);
    }
  }
  return out;
}
