// The plugin in a real test Pi, loaded from the repository as an install has it, with the real study command on
// invented logs: who may run and read, what a frame serves, and that a kept report is the shown one.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type Ctx, isChordError, type PiRoamPrincipal, type Reference, until, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { WidgetKind, type WidgetId } from "@earendil-works/pi-roam/v1/html-widgets";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { owner, type PagePerson, person, type TestServer, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { type Result, STUDIES, Studies, samePick } from "../contract.ts";
import { writeLogs } from "./logs.ts";

const REPOSITORY = resolve(import.meta.dirname, "../..");

let server: TestServer;
let pi: WorkspaceId;
let me: PagePerson;
let studies: Reference<typeof Studies>;
before(async () => {
	server = await testServer({ plugins: [REPOSITORY] }, context);
	await writeLogs(server.home);
	pi = (await thingsStore(server.host, context)).pi;
	me = await signedIn(await owner(server, context));
	studies = await (await server.client(me, context)).get(Studies, {}, context);
});
after(() => server?.close(context));

/** `who` with a sign-in of their own, as a browser has. */
async function signedIn(who: PagePerson): Promise<PagePerson> {
	const { signIn } = await server.host.root(async (ctx) => (await ctx.get(SignIns, {})).issue({ person: who.person, name: who.name, provider: "test", subject: who.person, label: "test", kind: "browser" }, ctx), context);
	return { ...who, signIn } as PagePerson;
}
/** Runs `call` on the server as `who`, with their sign-in: what makes a one-time address. */
const as = <T>(who: PagePerson, call: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => server.host.root(call, context, { principal: who });
const get = (path: string, who?: PagePerson) => fetch(new URL(path, `http://127.0.0.1:${server.port}`), who ? { headers: { authorization: `Bearer ${server.token(who)}` } } : {});
const refusedAs = async (call: Promise<unknown>) => call.then(() => "allowed", (error) => (isChordError(error) ? error.code : Promise.reject(error)));

async function ran(study: Result["study"]): Promise<Result> {
	const pick = { study, window: "7d" } as const;
	await studies.run(pick, context);
	const board = await until(studies.board, (b) => b.running === null && (b.results.some((r) => samePick(r, pick)) || b.failures.some((f) => samePick(f, pick))), context);
	assert.deepEqual(board.failures, []);
	return board.results.find((r) => samePick(r, pick))!;
}

describe("Studies on a Pi", () => {
	for (const study of STUDIES)
		it(`${study}: runs, frames its page once, and keeps exactly that page as a report`, async () => {
			const { window, until: end } = await ran(study);
			const { url } = await as(me, async (ctx) => (await ctx.get(Studies, {})).frame({ study, window, until: end }, ctx));
			const page = await get(url);
			assert.equal(page.status, 200);
			const policy = page.headers.get("content-security-policy") ?? "";
			assert.match(policy, /default-src 'none'/);
			assert.match(policy, /sandbox allow-scripts(;|$)/);
			const html = await page.text();
			assert.match(html, /claude-opus-5-5|Pi, Pi Roam and Codex/, "the page holds the invented calls' results");
			assert.notEqual((await get(url)).status, 200, "the address was good for one load");

			const { thing } = await studies.keep({ study, window, until: end, workspace: pi, name: `Kept ${study}` }, context);
			const kept = await server.host.root(async (ctx) => (await ctx.get(WidgetKind.contract, { workspace: pi, thing: thing as WidgetId })).newest!.value, context);
			assert.equal(kept.version, 1);
			const framed = await as(me, async (ctx) => (await ctx.get(WidgetKind.contract, { workspace: pi, thing: thing as WidgetId })).frame!({}, ctx));
			const report = await (await get(framed.url)).text();
			assert.ok(report.endsWith(html.slice(html.indexOf(">") + 1)), "the report is the shown page behind the widget's own first script");
		});

	it("a person who is no owner gets no results, no run and no page, even one with a role at the Pi", async () => {
		const editor = await signedIn(await person(server, { name: "Robin", in: [pi] }, context));
		const client = await server.client(editor, context);
		assert.equal(await refusedAs(client.get(Studies, {}, context)), "forbidden");
		const { study, window, until: end } = studies.board.value.results[0]!;
		assert.equal((await get(`/x/hc.studies/frame/${study}/${window}/${end}`, editor)).status, 403);
		assert.equal((await get(`/x/hc.studies/frame/${study}/${window}/${end}`, me)).status, 200);
		assert.notEqual((await get(`/x/hc.studies/frame/${study}/${window}/${end}`)).status, 200);
	});

	it("a malformed address is refused and an old one finds nothing", async () => {
		assert.equal((await get("/x/hc.studies/frame/..%2Fspeed/7d/1", me)).status, 400);
		assert.equal((await get("/x/hc.studies/frame/speed/7d/1", me)).status, 404);
	});

	it("results survive a restart, and nothing runs because of it", async () => {
		const before = studies.board.value.results;
		server = await server.restart(context);
		studies = await (await server.client(me, context)).get(Studies, {}, context);
		const byKey = (r: readonly Result[]) => [...r].sort((a, b) => a.study.localeCompare(b.study));
		assert.deepEqual(byKey(studies.board.value.results), byKey(before));
		assert.equal(studies.board.value.running, null);
		assert.deepEqual(server.errors, []);
	});
});
