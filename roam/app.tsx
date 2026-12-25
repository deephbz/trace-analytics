// The app: pick a study and a window, read its result, refresh it, keep it. Opening a stored result starts nothing; a
// pick that has none starts its run by itself, once. A failed run is tried again only by a press.
import { Button, SegmentedControl, Text } from "@earendil-works/elanor-react";
import { type AppProps, ErrorLine, type Held, useAction, useHeld, useMessages, useNarrowViewport, usePageSlot, useSheet } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { type Pick, type Result, STUDIES, Studies, samePick, WINDOWS } from "./contract.ts";
import { KeepSheet } from "./keep.tsx";
import { messages } from "./messages.ts";
import { type Address, LastPick } from "./route.ts";
import styles from "./studies.module.css";

const READ = ["board"] as const;
export type StudiesHeld = Held<typeof Studies, typeof READ>;

export function StudiesScreen({ route }: AppProps<Address>) {
	const { t } = useMessages(messages);
	const hold = useHeld(Studies, {}, READ);
	const [last, remember] = usePageSlot(LastPick);
	const { value } = route;
	const pick = value === "last" ? last : value;
	const { study, window } = pick;
	// Only a pick of the address: at the start the stored one is not read yet, and its default must not replace it.
	const picked = value !== "last";
	useEffect(() => {
		if (picked) remember({ study, window });
	}, [picked, study, window, remember]);
	return (
		<main className={styles.app} data-studies={`${study}/${window}`}>
			{hold.kind === "ready" ? (
				<Shown held={hold.held} pick={pick} go={route.go} />
			) : (
				<Text className={styles.note}>{hold.kind === "loading" ? t("loading") : hold.kind === "unavailable" ? t("ownersOnly") : String(hold.error)}</Text>
			)}
		</main>
	);
}

function Shown({ held, pick, go }: { readonly held: StudiesHeld; readonly pick: Pick; readonly go: (pick: Pick) => void }) {
	const { t } = useMessages(messages);
	const { board } = held.data;
	const action = useAction(held);
	const sheet = useSheet();
	const { study, window } = pick;
	const result = board.results.find((r) => samePick(r, pick));
	const failure = board.failures.find((f) => samePick(f, pick));
	const { running } = board;
	const own = running !== null && samePick(running, pick);
	const start = !result && !failure && !running;
	const { overlap } = action;
	useEffect(() => {
		if (start) void overlap((ctx) => held.plain.run({ study, window }, ctx));
	}, [start, study, window, overlap, held.plain]);

	const status = own
		? t(result ? "refreshing" : "reading")
		: running && (failure || !result)
			? t("waiting", t(running.study), t(running.window))
			: undefined;
	return (
		<>
			<header className={styles.bar}>
				<Choice label={t("study")} name="study" options={STUDIES} words={(s) => t(s)} value={study} onChange={(next) => go({ study: next, window })} />
				<Choice label={t("window")} name="window" options={WINDOWS} words={(w) => t(w)} value={window} onChange={(next) => go({ study, window: next })} />
				<div className={styles.actions}>
					{result ? (
						<Text className={styles.until} data-studies-until={result.until}>
							{t("until", new Date(result.until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }))}
						</Text>
					) : null}
					{result || failure ? (
						<Button data-studies-refresh="" density="compact" disabled={running !== null && !own} hierarchy="secondary" pending={own || action.pending} onClick={() => action.run((ctx) => held.plain.run(pick, ctx))}>
							{t(failure && !result ? "tryAgain" : "refresh")}
						</Button>
					) : null}
					{result ? (
						<Button data-studies-keep="" density="compact" hierarchy="secondary" onClick={() => sheet.open("keep")}>
							{t("keep")}
						</Button>
					) : null}
				</div>
			</header>
			{status ? <Text className={styles.note} data-studies-status="" role="status">{status}</Text> : null}
			{failure && !own ? (
				<Text className={styles.note} data-studies-failure="" role="status">
					{t("failed", failure.text)}
				</Text>
			) : null}
			<ErrorLine text={action.error} />
			{result ? <Frame key={`${study}/${window}/${result.until}`} held={held} result={result} title={t(study)} /> : null}
			{sheet.isOpen("keep") && result ? <KeepSheet held={held} result={result} close={sheet.close} /> : null}
		</>
	);
}

/** One choice of a few: buttons side by side, or on a phone the system's own list. */
function Choice<V extends string>({ label, name, options, words, value, onChange }: { readonly label: string; readonly name: string; readonly options: readonly V[]; readonly words: (option: V) => string; readonly value: V; readonly onChange: (value: V) => void }) {
	const narrow = useNarrowViewport();
	const pick = (next: string | undefined) => {
		const known = options.find((option) => option === next);
		if (known !== undefined && known !== value) onChange(known);
	};
	if (narrow)
		return (
			<select aria-label={label} className={styles.select} data-studies-choice={name} value={value} onChange={(event) => pick(event.currentTarget.value)}>
				{options.map((option) => (
					<option key={option} value={option}>
						{words(option)}
					</option>
				))}
			</select>
		);
	return (
		<SegmentedControl.Root aria-label={label} data-studies-choice={name} density="compact" value={[value]} onValueChange={([next]) => pick(next)}>
			{options.map((option) => (
				<SegmentedControl.Item key={option} data-studies-option={option} value={option}>
					{words(option)}
				</SegmentedControl.Item>
			))}
		</SegmentedControl.Root>
	);
}

/** A result's page in a frame. Its address is good for one load, so a frame that loads again asks for another. */
function Frame({ held, result, title }: { readonly held: StudiesHeld; readonly result: Result; readonly title: string }) {
	const { study, window, until } = result;
	const { overlap } = useAction(held);
	const { plain } = held;
	const [load, setLoad] = useState<{ readonly url?: string; readonly error?: string }>({});
	const [asked, ask] = useState(0);
	const loads = useRef(0);
	useEffect(() => {
		let current = true;
		loads.current = 0;
		void overlap((ctx) => plain.frame({ study, window, until }, ctx)).then((answer) => {
			if (current) setLoad(answer.kind === "done" ? { url: answer.value.url } : { error: answer.error });
		});
		return () => {
			current = false;
		};
	}, [asked, study, window, until, overlap, plain]);
	if (load.error !== undefined) return <ErrorLine text={load.error} />;
	if (load.url === undefined) return <div className={styles.frame} />;
	return (
		<iframe
			className={styles.frame}
			data-studies-frame={until}
			key={load.url}
			sandbox="allow-scripts"
			src={load.url}
			title={title}
			onLoad={() => {
				loads.current += 1;
				if (loads.current > 1) ask((n) => n + 1);
			}}
		/>
	);
}
