// The SAP AI Core provider on the page: made by signing in (`AiCoreMake`), its status line and Settings part.
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CloudIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { AiCoreProvider } from "./contract.ts";
import { messages } from "./messages.ts";
import { AiCoreMake } from "./src/make.tsx";
import { AiCoreSettings, AiCoreStatus, SETTINGS_READ, STATUS_READ } from "./src/settings.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, AiCoreProvider, {
		title: messages.message("kindTitle"),
		icon: CloudIcon,
		views: [],
		configuration: true,
		make: { component: AiCoreMake },
		status: { component: AiCoreStatus, read: STATUS_READ },
		settings: { component: AiCoreSettings, read: SETTINGS_READ },
	});
	self.contribute(Translations, messages.translations);
});
