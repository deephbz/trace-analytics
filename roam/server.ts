// The server half: one local object owns the results and the run; the owners' object and the frame route read it.
import { join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import type { HttpRequest, HttpResponse } from "@earendil-works/chord/http";
import {
	checkValue,
	contribute,
	type Ctx,
	defineFacet,
	EpochMs,
	forbidden,
	invalid,
	isChordError,
	method,
	nul,
	obj,
	str,
	union,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import { admitOwner, Http, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { Board, Pick, STUDIES, Studies, Study, Window, WINDOW_DAYS } from "./contract.ts";
import { messages } from "./messages.ts";
import { studiesPlugin } from "./plugin.ts";
import { Runner } from "./runner.ts";

const TIMEOUT_MS = 10 * 60_000;
const FRAME_PATH = studiesPlugin.route("frame");

/** Every result and the run at work. Server code only: it checks no caller. */
const Results = studiesPlugin.local("results", {
	version: 1,
	params: {},
	members: {
		board: Board,
		run: method(Pick),
		page: method(obj({ pick: Pick, until: EpochMs }), union([str(), nul()])),
	},
});

/**
 * The page's policy: one file with inline code and embedded data. It reaches nothing, not even this Pi, and the sandbox
 * gives it an origin of its own.
 */
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; sandbox allow-scripts";

export default defineFacet((host) => {
	host.serve(Results, (_params, self) => {
		const { value: runtime } = self.registry(ServerRuntime);
		const board = self.writable<Board>({ results: [], running: null, failures: [] });
		const runner = self.open(
			async () => {
				const opened = await Runner.open({
					dir: join(runtime.dataDir, "server", "hc.studies"),
					command: [process.execPath, pluginFile("run.mjs")],
					env: { ...process.env, HOME: runtime.home, PI_ROAM_DATA: runtime.dataDir },
					windowDays: WINDOW_DAYS,
					studies: STUDIES,
					timeoutMs: TIMEOUT_MS,
					changed: (next) => board.set(next),
				});
				board.set(opened.board());
				return opened;
			},
			(opened) => opened.close(),
		);
		return {
			board: self.derive([board], ([now]) => now),
			run: async (pick) => {
				if (!runner.value.run(pick)) throw invalid("args", "studies: another study is running", { message: messages.message("busy") });
				return null;
			},
			page: async ({ pick, until }) => (await runner.value.page(pick, until)) ?? null,
		};
	});
	host.serve(
		Studies,
		(_params, _principal, _admitted, self) => {
			const results = self.get(Results, {});
			return {
				board: results.board,
				run: (pick, ctx) => results.run(pick, ctx),
				frame: async ({ study, window, until }, ctx) => {
					const { principal } = ctx;
					if (principal?.kind !== "person" || principal.signIn === undefined) throw forbidden("studies: a frame needs a person's sign-in", { message: messages.message("noSignIn") });
					const signIns = await ctx.get(SignIns, {});
					return { url: (await signIns.urlToken({ signIn: principal.signIn, path: `${FRAME_PATH}/${study}/${window}/${until}` }, ctx)).url };
				},
				keep: async ({ study, window, until, workspace, name }, ctx) => {
					const html = await results.page({ pick: { study, window }, until }, ctx);
					if (html === null) throw invalid("args", "studies: the result is gone", { message: messages.message("gone") });
					// Held as the caller: the place decides whether they may make a report there.
					const place = await ctx.get(Workspace, { workspace });
					if (place.makeThing === undefined) throw forbidden("studies: no make in this place", { message: messages.message("noPlace") });
					const { thing } = await place.makeThing({ kind: WidgetKind.name, name, input: { html } }, ctx);
					return { thing };
				},
			};
		},
		{ admit: admitOwner },
	);
	contribute(host, studiesPlugin.id("frames"), (self) => {
		self.contribute(Http, {
			csp: { "frame-src": ["'self'"] },
			routes: { [`GET ${FRAME_PATH}/:study/:window/:until`]: { handler: framed } },
		});
	});
});

/** A result's page for an owner; anyone else gets 403. */
async function framed(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const { study, window } = request.params;
	const until = Number(request.params.until);
	const pick = { study, window };
	if (checkValue(Pick, pick) !== undefined || checkValue(EpochMs, until) !== undefined) return { kind: "error", status: 400 };
	try {
		(await ctx.get(Studies, {})).release();
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") return { kind: "error", status: 403 };
		throw error;
	}
	const page = await (await ctx.get(Results, {})).page({ pick: pick as { study: Study; window: Window }, until: until as EpochMs }, ctx).catch((error: unknown) => {
		// The reader left while the page was read: nobody waits for the answer.
		if (ctx.abortSignal?.aborted) return null;
		throw error;
	});
	if (page === null) return { kind: "error", status: 404 };
	const ancestors = request.framer === undefined ? "'self'" : `'self' ${request.framer}`;
	return {
		kind: "html",
		body: page,
		headers: {
			"Content-Security-Policy": `${FRAME_CSP}; frame-ancestors ${ancestors}`,
			...(request.framer === undefined ? { "X-Frame-Options": "SAMEORIGIN" } : {}),
		},
	};
}
