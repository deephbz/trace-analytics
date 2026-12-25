// What the page and the server share: the studies, their windows, and the one object behind the app. Only the Pi's
// owners hold it, because a study reads every session on the machine, whoever's it is.
import {
	arr,
	EpochMs,
	int,
	method,
	nul,
	obj,
	oneOf,
	Server,
	type Static,
	str,
	ThingId,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { studiesPlugin } from "./plugin.ts";

/** The command's studies, in the order the page offers them. */
export const STUDIES = ["intervals", "speed", "cache-ttl", "compaction"] as const;
/** How far back a result reads, in days. */
export const WINDOW_DAYS = { "7d": 7, "28d": 28, "3mo": 91 } as const;
export const WINDOWS = ["7d", "28d", "3mo"] as const;

export const Study = oneOf(...STUDIES);
export type Study = Static<typeof Study>;
export const Window = oneOf(...WINDOWS);
export type Window = Static<typeof Window>;

const PICK = { study: Study, window: Window };
/** One study over one window. */
export const Pick = obj(PICK);
export type Pick = Static<typeof Pick>;

/** A finished result: a window ending at `until`, its page `bytes` long. */
export const Result = obj({ ...PICK, until: EpochMs, bytes: int({ min: 0 }) });
export type Result = Static<typeof Result>;
export const Running = obj({ ...PICK, startedAt: EpochMs });
/** The last run of a pick, when it failed; the result before it stays. */
export const Failure = obj({ ...PICK, at: EpochMs, text: str() });

export const Board = obj({ results: arr(Result), running: union([Running, nul()]), failures: arr(Failure) });
export type Board = Static<typeof Board>;

/** A result by its pick and end: another run in between never swaps what a call is about. */
const ExactResult = obj({ ...PICK, until: EpochMs });

export const Studies = studiesPlugin.remote("studies", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { board: Board },
	methods: {
		/** Starts a run and answers at once; the board follows it. The same pick joins its run; another is refused. */
		run: method(Pick),
		/** An address for one load of a result's page. */
		frame: method(ExactResult, obj({ url: str() })),
		/** Makes a report of a result in `workspace`, with the caller's own right to make one there. */
		keep: method(obj({ ...PICK, until: EpochMs, workspace: WorkspaceId, name: str({ min: 1 }) }), obj({ thing: ThingId })),
	},
});

export const samePick = (a: Pick, b: Pick) => a.study === b.study && a.window === b.window;
