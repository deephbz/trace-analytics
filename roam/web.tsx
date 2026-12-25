import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, MonitoringIcon } from "@earendil-works/pi-roam/v1/web";
import { StudiesScreen } from "./app.tsx";
import { entries } from "./entry.tsx";
import { messages } from "./messages.ts";
import { StudiesApp } from "./plugin.ts";
import { studiesRoute } from "./route.ts";

export default defineFacet((_host, self) => {
	appView(self, { id: StudiesApp, title: messages.message("app"), icon: MonitoringIcon, component: StudiesScreen, route: studiesRoute });
	entries(self);
	self.contribute(Translations, messages.translations);
});
