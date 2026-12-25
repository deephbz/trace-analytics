// Written pages: they hold their results, say the same as the live view's data, and stay small.
import "./home.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { POLICIES } from "../src/analytics/cache-ttl/policies.mjs";
import { prepare, simulate } from "../src/analytics/cache-ttl/sim.mjs";
import { cacheView } from "../src/analytics/cache-ttl/view.mjs";
import { STUDIES } from "../src/pipeline.mjs";
import { compactionPage } from "../src/reports/compaction/text.mjs";
import { renderPage } from "../src/reports/html.mjs";
import { speedPage } from "../src/reports/speed/text.mjs";

const MIN = 60_000;
const model = "anthropic/claude-opus-5";
const price = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };

/** `n` requests of one chain, 7 minutes apart: past a 5-minute lifetime, inside an hour's. */
function requests(n) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const pred = rows[i - 1];
    rows.push([i * 7 * MIN, 0, 0, 5, 0, 1000 + i * 10, 0, 20, 0, ...(pred ? [pred[0], pred[3] + pred[4] + pred[5], pred[4] + pred[5]] : [-1, 0, 0])]);
  }
  return rows;
}

// Fails if the page's costs cover only the requests it draws.
test("cacheView: a route's costs are the simulation's over every request, though it draws a sample", () => {
  const rows = requests(4000);
  const [route] = cacheView({ rows, warm: [], models: [model] }, [price], POLICIES).routes;
  const prep = prepare(rows, [model]);
  for (const name of ["5m", "1h"]) {
    const { cost } = simulate(prep, [price], { id: name, anthropic: name, openai: "none" });
    assert.ok(Math.abs(route.cost[name] - cost) < 1e-6, `${name}: ${route.cost[name]} != ${cost}`);
  }
  assert.ok(route.cost["1h"] < route.cost["5m"], "7-minute gaps are hits only under the longer lifetime");
  const { length } = JSON.stringify(route);
  assert.ok(length < 200_000, `${length} characters for 4000 requests`);
});

test("speedPage: a small result passes whole; a large one is sampled over its routes and says so", () => {
  const points = (n, route) => Array.from({ length: n }, (_, i) => [i, route, 1]);
  const small = { points: points(100, 0) };
  assert.equal(speedPage(small), small);
  const page = speedPage({ points: [...points(50_000, 0), ...points(10, 1)], routes: ["a", "b"] });
  assert.ok(page.points.length <= 6000);
  assert.equal(page.points.filter((p) => p[1] === 1).length, 10, "a quiet route keeps every point");
  assert.deepEqual(page.drawn, { points: page.points.length, calls: 50_010 });
});

test("compactionPage: only the page's columns, an absent value left out, a zero kept", () => {
  const { rows } = compactionPage({ stats: {}, rows: [{ iso: "2026-01-01T00:00:00Z", group: "g", cost: null, wall_ms: 0, session: "private" }] });
  assert.deepEqual(rows, [{ iso: "2026-01-01T00:00:00Z", group: "g", wall_ms: 0 }]);
});

// Fails if a module inlined into a page collides with the page's own names or breaks its script.
test("the cache page's script parses, written and live, with no import left out of place", async () => {
  const live = await STUDIES["cache-ttl"].routes["/"][1]();
  for (const html of [live, await renderPage(new URL("../src/reports/cache-ttl/page.html", import.meta.url), { DATA: { a: 1 } }, new URL("../src/reports/cache-ttl/conditional.mjs", import.meta.url))]) {
    const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(html)[1];
    assert.ok(!script.includes("/*PRESENTATION*/"));
    assert.ok(!/^\s*(import|export) /m.test(script), "a written page is one file: it imports only when live, on demand");
    runInNewContext(`async () => {${script}\n}`);
  }
});
