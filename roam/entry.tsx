// The ways into the app: a Cmd/Ctrl+K command and a button in the Coding rail's header.
import { IconButton, Tooltip } from "@earendil-works/elanor-react";
import type { FacetSelf } from "@earendil-works/pi-roam/v1";
import { type Command, command, homePath, MonitoringIcon, navigate, pageHold, useCommand, useLinkHref, useMessages } from "@earendil-works/pi-roam/v1/web";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { messages } from "./messages.ts";
import { StudiesApp, studiesPlugin } from "./plugin.ts";

const OpenStudies: Command = { id: studiesPlugin.id("open"), title: messages.message("open"), icon: MonitoringIcon };

function CommandHold() {
	useCommand(OpenStudies, () => navigate(homePath([], StudiesApp)));
	return null;
}

function RailButton() {
	const { t } = useMessages(messages);
	const href = useLinkHref()(homePath([], StudiesApp));
	return (
		<Tooltip.Root>
			<Tooltip.Trigger
				render={
					<IconButton
						aria-label={t("app")}
						density="compact"
						nativeButton={false}
						// A link, so that a modified click opens a new tab.
						render={<a data-studies-open="" href={href} role="link" type={undefined} />}
					/>
				}
			>
				<MonitoringIcon />
			</Tooltip.Trigger>
			<Tooltip.Portal>
				<Tooltip.Positioner side="bottom">
					<Tooltip.Popup>{t("app")}</Tooltip.Popup>
				</Tooltip.Positioner>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

export function entries(self: FacetSelf): void {
	command(self, OpenStudies);
	pageHold(self, CommandHold);
	self.contribute(CodingRailSections, [{ slot: "header", part: studiesPlugin.id("open-app"), order: 6, component: RailButton }]);
}
