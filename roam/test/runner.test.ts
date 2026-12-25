// The run and the results on disk, against a stand-in for the study program: what a failure, a kill, a hang and a
// restart leave behind.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type Board, type Pick, STUDIES, WINDOW_DAYS } from "../contract.ts";
import { Runner, type RunnerOptions } from "../runner.ts";

const pick: Pick = { study: "speed", window: "7d" };
/** What the stand-in does is in MODE: `ok` writes a page, `crash` throws, `hang` starts a child and never ends. */
const PROGRAM = `
import { mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
const [study, since, until] = process.argv.slice(2), out = process.argv.at(-1), mode = process.env.MODE;
writeFileSync(join(process.env.TMPDIR, "temporary"), "x");
if (mode === "crash") { mkdirSync(out); writeFileSync(join(out, "report.html"), "half"); throw new TypeError("no logs here"); }
if (mode === "hang") { const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]); writeFileSync(process.env.PIDS, process.pid + " " + child.pid); await new Promise((r) => setInterval(() => {}, 1000)); }
mkdirSync(out); writeFileSync(join(out, "report.html"), [study, since, until].join(" "));
`;

let root: string;
let now: number;
let boards: Board[];
let open: Runner[];
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "studies-")));
	await writeFile(join(root, "study.mjs"), PROGRAM);
	now = Date.UTC(2026, 0, 31);
	boards = [];
	open = [];
});
afterEach(async () => {
	for (const runner of open) await runner.close();
	await rm(root, { recursive: true, force: true });
});

const dir = () => join(root, "results");
async function runner(mode: string, options: Partial<RunnerOptions> = {}): Promise<Runner> {
	const env = { ...process.env, MODE: mode, PIDS: join(root, "pids") };
	const made = await Runner.open({ dir: dir(), command: [process.execPath, join(root, "study.mjs")], env, windowDays: WINDOW_DAYS, studies: STUDIES, timeoutMs: 60_000, changed: (board) => boards.push(board), now: () => now, ...options });
	open.push(made);
	return made;
}
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
/** The hanging program's and its child's process ids, once both run. */
async function pids(): Promise<number[]> {
	for (;;) {
		const text = await readFile(join(root, "pids"), "utf8").catch(() => "");
		if (/^\d+ \d+$/.test(text)) return text.split(" ").map(Number);
		await new Promise((r) => setTimeout(r, 20));
	}
}
async function dead(ids: number[]): Promise<void> {
	for (let i = 0; i < 100 && ids.some(alive); i++) await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(ids.filter(alive), [], "no process is left");
}

describe("a run", () => {
	it("asks for the window's exact days and publishes one result, with nothing else left", async () => {
		const r = await runner("ok");
		assert.equal(r.run(pick), true);
		assert.deepEqual(r.board().running && { study: r.board().running?.study, window: r.board().running?.window }, pick);
		await r.idle();
		const { results, running, failures } = r.board();
		assert.equal(running, null);
		assert.deepEqual(failures, []);
		assert.equal(results.length, 1);
		assert.equal(await r.page(pick, now), "speed 2026-01-24T00:00:00.000Z 2026-01-31T00:00:00.000Z");
		assert.deepEqual(await readdir(dir()), [`speed_7d_${now}`]);
	});

	it("joins the same pick and refuses another while one is at work", async () => {
		const r = await runner("ok");
		assert.equal(r.run(pick), true);
		assert.equal(r.run({ ...pick }), true);
		assert.equal(r.run({ ...pick, window: "28d" }), false);
		await r.idle();
		assert.equal(boards.length, 2, "one start and one end: the second ask started nothing");
	});

	it("replaces the result before it, whose address then answers nothing", async () => {
		const r = await runner("ok");
		r.run(pick);
		await r.idle();
		const before = now;
		now += 1000;
		r.run(pick);
		await r.idle();
		assert.equal(await r.page(pick, before), undefined);
		assert.deepEqual(await readdir(dir()), [`speed_7d_${now}`]);
	});
});

describe("a run that fails", () => {
	it("keeps the result before it, says why, and leaves no half result; the next run clears it", async () => {
		const good = await runner("ok");
		good.run(pick);
		await good.idle();
		const until = now;
		const bad = await runner("crash");
		now += 1000;
		bad.run(pick);
		await bad.idle();
		assert.match(bad.board().failures[0]?.text ?? "", /^TypeError: no logs here$/);
		assert.equal(bad.board().results[0]?.until, until);
		assert.match((await bad.page(pick, until)) ?? "", /^speed /);
		assert.deepEqual(await readdir(dir()), [`speed_7d_${until}`]);
		bad.run(pick);
		assert.deepEqual(bad.board().failures, []);
	});

	it("is killed at its time limit with everything it started", async () => {
		const r = await runner("hang", { timeoutMs: 1500 });
		r.run(pick);
		const ids = await pids();
		await r.idle();
		assert.match(r.board().failures[0]?.text ?? "", /^Stopped after/);
		await dead(ids);
		assert.deepEqual(await readdir(dir()), []);
	});

	it("says so when the program cannot start", async () => {
		const r = await runner("ok", { command: [join(root, "absent")] });
		r.run(pick);
		await r.idle();
		assert.match(r.board().failures[0]?.text ?? "", /ENOENT/);
	});
});

describe("the server's end", () => {
	it("kills the run, waits for it, and tells nothing after it", async () => {
		const r = await runner("hang");
		r.run(pick);
		const ids = await pids();
		const told = boards.length;
		await r.close();
		await dead(ids);
		assert.equal(boards.length, told);
		assert.deepEqual(await readdir(dir()), []);
		assert.equal(r.run(pick), false);
	});

	it("a start removes unfinished runs and older results, and leaves files it does not know", async () => {
		for (const [name, page] of [["speed_7d_1000", "old"], ["speed_7d_2000", "new"], [".run-abc", "half"]] as const) {
			await mkdir(join(dir(), name), { recursive: true });
			await writeFile(join(dir(), name, "report.html"), page);
		}
		await writeFile(join(dir(), "notes.txt"), "mine");
		const r = await runner("ok");
		assert.deepEqual(r.board().results.map((x) => x.until), [2000]);
		assert.equal(await r.page(pick, 2000), "new");
		assert.deepEqual((await readdir(dir())).sort(), ["notes.txt", "speed_7d_2000"]);
	});
});

// Fails if the study outlives a server that crashed: run.mjs must end with its input.
it("run.mjs ends when its server is gone", async () => {
	const { spawn } = await import("node:child_process");
	const child = spawn(process.execPath, [join(import.meta.dirname, "../run.mjs"), "speed", "--serve", "--no-open"], { env: { ...process.env, HOME: root, PI_ROAM_DATA: join(root, "none") }, stdio: ["pipe", "pipe", "inherit"] });
	await new Promise((r) => child.stdout.once("data", r)); // the live view is up: only the input keeps it from ending
	child.stdin.end();
	const code = await new Promise((r) => child.on("close", r));
	assert.equal(code, 1);
});
