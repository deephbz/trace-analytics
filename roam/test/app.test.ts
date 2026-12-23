// The app in a browser, on a desktop and a phone (skipped without PI_ROAM_BROWSER_TESTS=1 and CHROMIUM_BIN): the first
// open runs one study by itself, a stored result opens without a run, the choice is remembered, Keep makes a report and
// says where it is. Shots in `SHOTS` (`studies-<look>-*`).
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, DESKTOP, openPage, owner, PHONE, SHOTS } from "@earendil-works/pi-roam/v1/testing";
import { writeLogs } from "./logs.ts";

const REPOSITORY = resolve(import.meta.dirname, "../..");
const APP = "/?app=hc.studies.app";
const shows = (study: string) => `document.querySelector('[data-studies="${study}"] iframe') !== null`;

describe("the Studies app", { skip: BROWSER_SKIP }, () => {
	for (const [look, viewport] of [["desktop", DESKTOP], ["phone", PHONE]] as const)
		it(`on a ${look}: runs once, reopens at once, keeps a report`, async () => {
			const page = await openPage(
				{
					plugins: [REPOSITORY],
					as: async (server, ctx) => {
						await writeLogs(server.home);
						return owner(server, ctx);
					},
					viewport,
				},
				context,
			);
			const { browser } = page;
			const shot = async (name: string) => browser.screenshot(join(SHOTS, `studies-${look}-${name}.png`));
			const until = () => browser.evaluate(`document.querySelector("[data-studies-until]").dataset.studiesUntil`);
			const choose = async (name: string, option: string) => {
				if (viewport.phone) await browser.evaluate(`(() => { const s = document.querySelector('[data-studies-choice="${name}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, "${option}"); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
				else await browser.click(`[data-studies-option="${option}"]`);
			};
			try {
				await mkdir(SHOTS, { recursive: true });
				await page.open(APP);
				await browser.wait(shows("intervals/28d"));
				await new Promise((r) => setTimeout(r, 800));
				await shot("intervals");
				for (const study of ["speed", "cache-ttl", "compaction"]) {
					await choose("study", study);
					await browser.wait(shows(`${study}/28d`));
					await new Promise((r) => setTimeout(r, 800));
					await shot(study);
				}
				const first = await until();
				assert.equal(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"), true, "the page fits its width");

				// Another visit: the last pick, the stored result, no run.
				await page.open(APP);
				await browser.wait(shows("compaction/28d"));
				assert.equal(await until(), first);
				assert.equal(await browser.evaluate(`document.querySelector("[data-studies-status]") === null`), true);
				await browser.click("[data-studies-refresh]");
				await browser.wait(`document.querySelector("[data-studies-until]").dataset.studiesUntil !== "${first}"`);
				await browser.back();
				await browser.wait(`document.querySelector("[data-studies]") !== null`);

				await page.open(APP);
				await browser.wait(shows("compaction/28d"));
				await browser.click("[data-studies-keep]");
				await browser.wait(`document.querySelector("[data-studies-place]")?.value`);
				await shot("keep");
				await browser.click("[data-studies-keep-now]");
				await browser.wait(`document.querySelector("[data-studies-kept]") !== null`);
				await shot("kept");
				await browser.click("[data-studies-report]");
				await browser.wait(`document.querySelector("[data-html-widgets-view]") !== null`);
				await new Promise((r) => setTimeout(r, 1200));
				await shot("report");
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(page.server.errors, []);
			} finally {
				await page.close(context);
			}
		});
});
