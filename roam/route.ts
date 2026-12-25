// The app's address: `~<study>/<window>`, or nothing for the last one viewed on this device.
import { plugin, type RouteShape } from "@earendil-works/pi-roam/v1/web";
import { Pick, STUDIES, WINDOWS } from "./contract.ts";
import { studiesPlugin } from "./plugin.ts";

export type Address = Pick | "last";

export const studiesRoute: RouteShape<Address> = {
	parse(parts) {
		if (parts.length === 0) return { value: "last", inner: [] };
		const study = STUDIES.find((s) => parts[0] === `~${s}`);
		const window = WINDOWS.find((w) => parts[1] === w);
		return study && window && parts.length === 2 ? { value: { study, window }, inner: [] } : undefined;
	},
	format: (value) => (value === "last" ? [] : [`~${value.study}`, value.window]),
};

/** What this person viewed last on this device; the first time, where a month of session time went. */
export const LastPick = plugin(studiesPlugin.name).pageSlot<Pick>("last", {
	initial: { study: "intervals", window: "28d" },
	stored: { version: 1, schema: Pick },
});
