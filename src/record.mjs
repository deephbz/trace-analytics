// The protocol between the input adapters (src/sources) and the analytics (src/analytics).
// This file is the authority for what a record means. Adapters fill it; analytics read it.
//
// A field is null when the source does not record it. Adapters never impute: an estimate
// is an analytics choice. Times are epoch ms; tokens are counts.
//
// CALL: one model request, as one source saw it.
//   source      adapter that read it: "pi", "pi-roam", "codex", "claude", or "magpie" (the gateway ledger)
//   session     session id; null for gateway records
//   role        the session's role: "main", "subagent", or the harness's own label
//               (Codex "guardian_review", "automation", ...); null when unknown
//   id          call id within the source: pi entry id, Codex response id, Claude message
//               id, gateway response id. Copied session files repeat calls: two calls of one
//               source with the same responseId, or the same id and t, are one; load() keeps one.
//   responseId  the vendor response id; null where the source does not keep it
//   prev        id of the nearest earlier call on this call's conversation path, same
//               session; null at the root or when the path is not known
//   reset       what lies between prev and this call: "compaction", "branch" (a branch
//               summary, or a Pi Roam context reset), or null. The prompt prefix of prev is then not this call's prefix.
//   compaction  id of the compaction when reset is "compaction"; null otherwise
//   cause       the input this request answers: "user", "tool", "compaction", "other";
//               null when unknown
//   inputAt     last explicit input entry time on this branch; null if unavailable
//   purpose     "turn" (a conversation request), "compaction" (a summarizer or remote
//               compaction request), "side" (outside the conversation path); null when unknown
//   route       "provider/model" as the source names it
//   t           request start
//   end         end of the response; null when unknown
//   ttft        ms from request start to the first streamed content; null when unknown
//   stream      ms of the streamed window: second update to last (pi-tps), first to last
//               update seen (Pi Roam with AmPi's timing plugin), or first model
//               item's start to the last one's end (codex); null when unknown
//   stall       ms of pauses >= 500 ms inside the stream; null when the source cannot see them
//   stalls      count of stall episodes; null as stall
//   streamValid the source trusts `stream` as a time span (pi-tps guard; Pi Roam: long against the
//               step in which it was observed); false otherwise
//   input       prompt tokens neither read from nor written to the cache. Routes that do
//               not report cache writes fold them in here.
//   cacheRead   prompt tokens read from the cache
//   cacheWrite  prompt tokens written to the cache, as logged; null when the source never
//               logs writes. A logged 0 can still mean "folded into input" (pi on some routes).
//   cacheWrite1h  the part of cacheWrite with a 1-hour TTL; null when not logged
//   out         output tokens, reasoning included
//   reasoning   reasoning tokens inside `out`; null when unknown
//   stop        stop reason; null when unknown
//   cost        USD the harness logged at request time; null when not logged
//
// TOOL: one tool result (Pi, Pi Roam) or completed tool item (Codex).
//   source, session, id: owning source and result entry identity
//   call: requesting assistant call id, or null when its record is missing
//   name: logged tool name; no arguments or output content
//   t, end: response-end to result-entry interval when available; otherwise end only
//   duration: ms between these anchors, or null (never a configured timeout)
//   timing: "response-to-result-proxy" includes execution plus scheduling/overhead;
//           "execution-duration" is Pi Roam's measured run, ending at the result;
//           "execution-events" uses Codex item start/end events;
//           "unknown" has no start. Parallel intervals can overlap.
//   outcome: success | failure | timeout | cancelled | unknown, from logged status.
//            success describes tool-wrapper completion, not success of nested jobs.
//
// COMPACTION: one context compaction.
//   source, session, role   as for a call
//   id          compaction id within the source; (source, id, t) identifies it across copies
//   t           when the compaction was recorded (its end)
//   prev        id of the last call before it on its conversation path; null when unknown
//   method      "pi-native" (pi's summarizer), "pi-blackmagic" (remote Codex compaction from
//               pi), "codex-remote", "claude-summary"; in Pi Roam "roam-turn" (the conversation's
//               own model, in a logged turn), "roam-summarizer" (Pi Roam's, although a
//               turn ran), "roam-unknown" (no turn logged)
//   trigger     the harness's label: "auto", "manual", "threshold", "overflow", "hc-auto-compact",
//               "turn-start", "mid-turn"; null when unknown
//   model       model that compacted; null when the record does not name it
//   before      context tokens before compaction, as the harness counted them
//   afterEst    the harness's estimate of context after; null when not logged
//   usage       { prompt, input, cacheRead, cacheWrite, out, reasoning } of the compaction
//               requests as the record logged them; null when not logged. prompt is the
//               total; the split fields are null when the record does not split them.
//   wall        ms the record attributes to the compaction; null when not logged
//   calls       keys (callKey) of CALLs that performed it, from its own source or, after
//               load() links them, from the gateway ledger; [] when none are known
//   handoff     keys of turn CALLs the harness spent preparing it (hc-auto-compact); [] otherwise
//   handoffStart  time the handoff began; null without a handoff
//   detail      source-specific facts: retainedItems, summaryChars, gapMs (time since the
//               previous session entry), retention, artifactChars, waited (Pi Roam: the
//               conversation stood still for it; null when unknown)

// SESSION: one harness Session. id is <harness>:<native id>; session is native.
//   reader: protocol version on every CLI record; harness: pi | claude | codex.
//   host: the reading Host's configured name (option, --host, TRACE_ANALYTICS_HOST, or
//   "local"); never derived from the path, so a copy keeps its Host. ref: <host>/<id>.
//   role: solo | leader | worker | automated (provisional inference over the history).
//   parent: Session id or null; cwd, path: logged cwd and selected source file.
//   scratch: cwd is under a temporary directory (null if cwd is unknown).
//   started, updated: epoch ms or null; archived: logged archive state.
//   humanTurns: count on the selected entry stream; resume: {cwd, argv}, no shell.
//   branch: complete | partial (missing parent or cycle) | file-order (Codex).
//   Only with text opt-in: title, firstAsk, lastAsk, lastReply (null when absent).
//   Pi session_info title labels the whole Session; it is exempt from branch scope.
//   Session windows include spans with updated >= since and started < until.
// ENTRY: session is the SESSION id; id and parent identify source entries.
//   host as for SESSION; ref: <host>/<session>#<id>, e.g. local/pi:abc#e1.
//   t: epoch ms or null; kind: human | injected | assistant | tool | compaction |
//   branch-summary | reset (durable context reset) | other; name: tool name or null.
//   Only with text opt-in: text.
//   Pi and Claude walk from the last appended entry to the root without a depth cap.
//   Claude compact_boundary uses logicalParentUuid when parentUuid is null.
//   Codex uses file order; unlabelled entries use line:<ordinal> ids.
// TranscriptEntry (sources/transcript.mjs, Pi only; text by construction): one active-branch
//   entry with ENTRY's ref, id, parent, t, kind, name, plus when logged: role (message
//   role); model, provider, usage {input, output, cacheRead, cacheWrite, cost} on assistant
//   messages; blocks of {type:"text",text} | {type:"thinking",text} |
//   {type:"toolCall",id,name,args} | {type:"image",mimeType} (no image bytes) on non-tool
//   messages; result {callId, isError, text: text parts joined by newline} on tool results;
//   customType and text on custom / custom_message; summary on compaction / branch summary.
//   Durable only: oversized {bytes, sha256, kind} on a stub whose body stays on the node.
//   refresh() -> {reset, added}: reset means added is the whole active branch (first read,
//   shrunk or replaced file, or the tip moved to another branch); otherwise added is the
//   appended entries that extend the active branch.
// SEARCH: session, entry, t identify a match; kind: human | title | reply.
//   snippet carries text. Every whitespace-separated query term must match the same
//   record, case-insensitive. Title entry/time can be null; null times sort last.
export const READER_VERSION = '1';

/** Key of a call or compaction across sources. */
export const callKey = (source, id) => `${source}:${id}`;

/** Total prompt tokens of a call. */
export const prompt = (c) => c.input + c.cacheRead + (c.cacheWrite ?? 0);

/** Wall time, ms; null when the end is unknown. */
export const wall = (c) => (c.end != null && c.end >= c.t ? c.end - c.t : null);

/** Bare model id: the last segment of the route. */
export const modelOf = (route) => (route ?? "").split("/").pop();

export const inWindow = (r, { sinceMs, untilMs }) => r.t >= sinceMs && r.t < untilMs;
