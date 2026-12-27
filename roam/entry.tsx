// The ways into the app: a Cmd/Ctrl+K command and a row in the Coding rail's header.
import type { FacetSelf } from "@earendil-works/pi-roam/v1";
import { type Command, command, homePath, MonitoringIcon, navigate, pageHold, useCommand, useLinkHref, useMessages } from "@earendil-works/pi-roam/v1/web";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { messages } from "./messages.ts";
import { StudiesApp, studiesPlugin } from "./plugin.ts";
import css from "./rail-row.module.css";

const OpenStudies: Command = { id: studiesPlugin.id("open"), title: messages.message("open"), icon: MonitoringIcon };

function CommandHold() {
	useCommand(OpenStudies, () => navigate(homePath([], StudiesApp)));
	return null;
}

function RailRow() {
	const { t } = useMessages(messages);
	return (
		<a className={css.row} data-studies-open="" href={useLinkHref()(homePath([], StudiesApp))}>
			<MonitoringIcon /> {t("app")}
		</a>
	);
}

export function entries(self: FacetSelf): void {
	command(self, OpenStudies);
	pageHold(self, CommandHold);
	self.contribute(CodingRailSections, [{ slot: "header", part: studiesPlugin.id("open-app"), order: 6, component: RailRow }]);
}
