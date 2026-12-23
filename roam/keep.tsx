// Keep: a dated copy of the shown result as an ordinary report in a place the person picks. The copy never changes and
// no longer depends on this app. The sheet says who will see it before the press, because a place can be shared.
import { Button, ButtonLink, Input, Stack, Text } from "@earendil-works/elanor-react";
import { RolePlaces, type RolePlaceRow, str, type ThingId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { WIDGET_BYTES_MAX, WidgetKind, WidgetView } from "@earendil-works/pi-roam/v1/html-widgets";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ErrorLine, plugin, SheetFrame, useAction, useHeld, useLinks, useMessages, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useMemo, useState } from "react";
import type { StudiesHeld } from "./app.tsx";
import type { Result } from "./contract.ts";
import { messages } from "./messages.ts";
import { studiesPlugin } from "./plugin.ts";
import styles from "./studies.module.css";

/** Every place where the caller may make a report. */
const PLACES = { under: "" as WorkspaceId, kind: "", containers: false, makes: WidgetKind.name, activity: false };
const LIST = ["list"] as const;
/** The place of the last Keep on this device. */
const LastPlace = plugin(studiesPlugin.name).pageSlot<string>("keep-place", { initial: "", stored: { version: 1, schema: str() } });

const labelOf = (row: RolePlaceRow) => row.path.map((step) => step.name).join(" / ") || row.name;

export function KeepSheet({ held, result, close }: { readonly held: StudiesHeld; readonly result: Result; readonly close: () => void }) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const action = useAction(held);
	const places = useHeld(RolePlaces, PLACES, LIST);
	const rows = places.kind === "ready" ? places.held.data.list.rows : undefined;
	// Projects and other lasting places; a session is where a report is made while working, by its agent.
	const choices = useMemo(() => rows?.filter((row) => row.kind !== SessionWorkspace.name).map((row) => ({ id: row.workspace, label: labelOf(row), depth: row.path.length })).sort((a, b) => a.depth - b.depth || a.label.localeCompare(b.label)), [rows]);
	const [last, remember] = usePageSlot(LastPlace);
	const [picked, setPicked] = useState<string>();
	const [name, setName] = useState(() => `${t(result.study)}, ${t(result.window)} to ${new Date(result.until).toLocaleDateString(undefined, { dateStyle: "medium" })}`);
	const [kept, setKept] = useState<{ readonly workspace: WorkspaceId; readonly thing: ThingId }>();
	const place = choices?.find((c) => c.id === picked) ?? choices?.find((c) => c.id === last) ?? choices?.[0];
	const tooBig = result.bytes > WIDGET_BYTES_MAX;
	const keep = async () => {
		if (!place) return;
		const { study, window, until } = result;
		const workspace = place.id;
		const answer = await action.run((ctx) => held.plain.keep({ study, window, until, workspace, name: name.trim() }, ctx));
		if (answer.kind !== "done") return;
		remember(workspace);
		setKept({ workspace, thing: answer.value.thing });
	};
	return (
		<SheetFrame title={t(kept ? "kept" : "keepTitle")} onClose={close}>
			{kept ? (
				<Stack gap="small">
					<Text data-studies-kept={kept.thing}>{name.trim()}</Text>
					{/* The view is named: a link made in an app otherwise stays in it. */}
					<ButtonLink data-studies-report="" hierarchy="primary" href={links.href({ kind: "thing", ...kept }, { kind: "view", view: WidgetView })}>
						{t("openReport")}
					</ButtonLink>
				</Stack>
			) : (
				<Stack gap="small">
					<label className={styles.field}>
						{t("name")}
						<Input className={styles.input} disabled={action.pending} value={name} onChange={(event) => setName(event.currentTarget.value)} />
					</label>
					<label className={styles.field}>
						{t("place")}
						<select className={styles.select} data-studies-place="" disabled={action.pending || !place} value={place?.id ?? ""} onChange={(event) => setPicked(event.currentTarget.value)}>
							{choices?.map((c) => (
								<option key={c.id} value={c.id}>
									{c.label}
								</option>
							))}
						</select>
					</label>
					{choices && !place ? <Text className={styles.muted}>{t("noPlace")}</Text> : null}
					<Text className={styles.muted}>{tooBig ? t("tooBig", (result.bytes / 1024 / 1024).toFixed(1)) : t("keepShows")}</Text>
					<Button data-studies-keep-now="" disabled={tooBig || !place || name.trim() === ""} hierarchy="primary" pending={action.pending} onClick={keep}>
						{t("keep")}
					</Button>
					<ErrorLine text={action.error} />
				</Stack>
			)}
		</SheetFrame>
	);
}
