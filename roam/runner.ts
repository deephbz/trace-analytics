// The results on disk and the one run that may be going. It knows nothing of Pi Roam: folders, a process and a clock.
//
//   <dir>/<study>_<window>_<until>/report.html   a result; the newest per study and window is the one shown
//   <dir>/.run-<n>/                              a run at work: its output and its temporary files
//
// A result appears by one rename, after its run ended well. A run that fails, is killed or is cut off by the server's
// end leaves only its own folder, which goes at its end or at the next start.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { constants, setPriority } from "node:os";
import { join } from "node:path";
import type { Board, Pick, Result, Study, Window } from "./contract.ts";

const DAY_MS = 86_400_000;
const PAGE = "report.html";
const RUN = ".run-";
/** Enough for the end of an error, never a log. */
const ERROR_CHARS = 2_000;

export type RunnerOptions = {
	readonly dir: string;
	/** The program and arguments that come before the study's own. */
	readonly command: readonly [string, ...string[]];
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly windowDays: Readonly<Record<Window, number>>;
	readonly studies: readonly Study[];
	readonly timeoutMs: number;
	readonly changed: (board: Board) => void;
	readonly now?: () => number;
};

const key = ({ study, window }: Pick) => `${study}_${window}`;

export class Runner {
	readonly #o: RunnerOptions;
	readonly #now: () => number;
	#results = new Map<string, Result>();
	#failures = new Map<string, Board["failures"][number]>();
	#running: { readonly pick: Pick; readonly startedAt: number; readonly done: Promise<void> } | undefined;
	#child: ChildProcess | undefined;
	#closed = false;

	private constructor(options: RunnerOptions) {
		this.#o = options;
		this.#now = options.now ?? Date.now;
	}

	/** Reads what is on disk: the newest result per pick; unfinished runs and older results are removed. */
	static async open(options: RunnerOptions): Promise<Runner> {
		const runner = new Runner(options);
		await mkdir(options.dir, { recursive: true, mode: 0o700 });
		for (const name of await readdir(options.dir)) {
			const [study, window, until] = name.split("_");
			const known = options.studies.find((s) => s === study);
			const page = join(options.dir, name, PAGE);
			const file = known && window !== undefined && Object.hasOwn(options.windowDays, window) && /^\d+$/.test(until ?? "") ? await stat(page).catch(() => undefined) : undefined;
			if (!known || !file) {
				if (name.startsWith(RUN)) await rm(join(options.dir, name), { recursive: true, force: true });
				continue;
			}
			await runner.#publish({ study: known, window: window as Window, until: Number(until) as Result["until"], bytes: file.size });
		}
		return runner;
	}

	board(): Board {
		const running = this.#running;
		return {
			results: [...this.#results.values()],
			running: running ? { ...running.pick, startedAt: running.startedAt as Result["until"] } : null,
			failures: [...this.#failures.values()],
		};
	}

	/** Starts a run, or joins the same one. Answers `false` when another is at work. */
	run(pick: Pick): boolean {
		if (this.#closed) return false;
		if (this.#running) return key(this.#running.pick) === key(pick);
		this.#failures.delete(key(pick));
		// The work starts in a later turn, so `#running` is set before anything can end it.
		const done = Promise.resolve().then(() => this.#work(pick));
		this.#running = { pick, startedAt: this.#now(), done };
		this.#tell();
		return true;
	}

	/** The page of exactly this result; `undefined` once a newer one took its place. */
	async page(pick: Pick, until: number): Promise<string | undefined> {
		if (this.#results.get(key(pick))?.until !== until) return undefined;
		return readFile(join(this.#o.dir, `${key(pick)}_${until}`, PAGE), "utf8").catch((error) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
	}

	/** Settles when no run is at work. */
	async idle(): Promise<void> {
		await this.#running?.done;
	}

	/** Kills a run and waits for its end; nothing is told after it. */
	async close(): Promise<void> {
		this.#closed = true;
		this.#kill();
		await this.idle();
	}

	#tell(): void {
		if (!this.#closed) this.#o.changed(this.board());
	}

	async #work(pick: Pick): Promise<void> {
		let staging: string | undefined;
		try {
			const until = this.#now();
			staging = await mkdtemp(join(this.#o.dir, RUN));
			const since = until - this.#o.windowDays[pick.window] * DAY_MS;
			await this.#spawn([pick.study, new Date(since).toISOString(), new Date(until).toISOString(), "--no-open", "--out", join(staging, "out")], staging);
			const { size } = await stat(join(staging, "out", PAGE));
			await rename(join(staging, "out"), join(this.#o.dir, `${key(pick)}_${until}`));
			await this.#publish({ ...pick, until: until as Result["until"], bytes: size });
		} catch (error) {
			this.#failures.set(key(pick), { ...pick, at: this.#now() as Result["until"], text: error instanceof Error ? error.message : String(error) });
		} finally {
			if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
			this.#running = undefined;
			this.#tell();
		}
	}

	/** Takes a result as its pick's newest and removes the one it replaces, or itself when it is the older one. */
	async #publish(result: Result): Promise<void> {
		const before = this.#results.get(key(result));
		const older = before && before.until > result.until ? result : before;
		if (older !== result) this.#results.set(key(result), result);
		if (older) await rm(join(this.#o.dir, `${key(older)}_${older.until}`), { recursive: true, force: true });
	}

	#spawn(args: readonly string[], tmp: string): Promise<void> {
		if (this.#closed) return Promise.reject(Error("The server stopped the run."));
		const [program, ...first] = this.#o.command;
		return new Promise((resolve, reject) => {
			// A group of its own, so that a kill takes the programs the study started with it. Its temporary files (copies
			// of session stores) live in the run's folder and go with it, however it ends.
			const child = spawn(program, [...first, ...args], { env: { ...this.#o.env, TMPDIR: tmp }, cwd: tmp, detached: true, stdio: ["pipe", "ignore", "pipe"] });
			this.#child = child;
			let errors = "";
			let late = false;
			const timer = setTimeout(() => {
				late = true;
				this.#kill();
			}, this.#o.timeoutMs);
			child.stdin?.on("error", () => {});
			child.stderr?.setEncoding("utf8").on("data", (text: string) => {
				errors = (errors + text).slice(-ERROR_CHARS);
			});
			// A spawn that failed has no `close`; one that ran has: `close` is the end of the process and its output.
			child.on("error", (error) => end(error));
			child.on("close", (code, signal) => {
				if (late) end(Error(`Stopped after ${Math.round(this.#o.timeoutMs / 60_000)} minutes.`));
				else if (this.#closed) end(Error("The server stopped the run."));
				else if (code === 0) end();
				else end(Error(reasonIn(errors) ?? `The study ended with ${signal ?? `code ${code}`}.`));
			});
			if (child.pid !== undefined) {
				try {
					setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
				} catch {
					// Gone already, or not allowed: it runs at the server's priority.
				}
			}
			const end = (error?: Error) => {
				clearTimeout(timer);
				this.#child = undefined;
				if (error) reject(error);
				else resolve();
			};
		});
	}

	#kill(): void {
		const pid = this.#child?.pid;
		if (pid === undefined) return;
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Gone already.
		}
	}
}

/** The line of a crash that says why, without its stack. */
function reasonIn(stderr: string): string | undefined {
	const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
	return lines.findLast((line) => /^\w*Error\b.*: /.test(line)) ?? lines.findLast((line) => !line.startsWith("at ") && !/^Node\.js v/.test(line));
}
