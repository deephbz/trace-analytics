// Invented pi logs for a test Pi's home: enough calls, waits, tools and compactions for each study to draw something.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MODELS = [
	["anthropic", "claude-opus-5-5", 5],
	["anthropic", "claude-sonnet-5", 3],
	["openai", "gpt-5.7", 2],
] as const;

/** Writes `sessions` sessions, the last one ended just now, one every 9 hours before it. */
export async function writeLogs(home: string, sessions = 24): Promise<void> {
	let seed = 11;
	const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
	const dir = join(home, ".pi", "agent", "sessions", "--example--");
	await mkdir(dir, { recursive: true });
	const now = Date.now() - 3_600_000;
	for (let s = 0; s < sessions; s++) {
		const [provider, model, price] = MODELS[s % MODELS.length]!;
		let t = now - s * 9 * 3_600_000;
		let parent: string | null = null;
		let context = 12_000;
		let n = 0;
		const lines: object[] = [{ type: "session", version: 3, id: `example-${s}`, timestamp: new Date(t).toISOString(), cwd: "/example" }];
		const add = (entry: object) => {
			const id = `e${n++}`;
			lines.push({ ...entry, id, parentId: parent, timestamp: new Date(t).toISOString() });
			parent = id;
		};
		for (let turn = 0; turn < 40; turn++) {
			add({ type: "message", message: { role: "user", content: "example" } });
			const start = t;
			const output = 200 + Math.round(random() * 1500);
			const ttft = 700 + random() * 1500;
			const stream = output * (12 + random() * 10);
			const cold = turn === 0 || random() < 0.1;
			const usage = { input: 40, cacheRead: cold ? 0 : context, cacheWrite: cold ? context : 900, output, reasoning: 0 };
			t += ttft + stream;
			add({
				type: "message",
				message: { role: "assistant", provider, model, timestamp: start, stopReason: "toolUse", content: [], usage: { ...usage, cost: { total: ((usage.cacheRead * 0.1 + usage.cacheWrite * 1.25 + 40 + output * 5) * price) / 1e6 } } },
			});
			add({
				type: "custom",
				customType: "tps",
				data: { model: { provider, modelId: model }, timing: { ttftMs: ttft, streamMs: stream, stallMs: 0, stallCount: 0, messageCount: 1 }, isPrimaryBranch: true },
			});
			t += 500 + random() * 8_000;
			add({ type: "message", message: { role: "toolResult", toolName: "bash", content: "done" } });
			context += 940 + output;
			if (turn % 18 === 17) {
				t += 30_000;
				add({ type: "compaction", tokensBefore: context, summary: "example", usage: { input: context, cacheRead: 0, cacheWrite: 0, output: 2_500 } });
				context = 15_000;
			}
			t += random() < 0.2 ? 900_000 : 20_000 * random();
		}
		await writeFile(join(dir, `example-${s}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	}
}
