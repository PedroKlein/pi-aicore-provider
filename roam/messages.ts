// Every text a person reads.
import { aicorePlugin } from "./plugin.ts";

export const messages = aicorePlugin.messages({
	en: {
		kindTitle: "SAP AI Core",
		serviceKey: "Service key",
		finishSignIn: "Sign in with a service key first.",
		signedIn: "Signed in · service key",
		signInNeeded: "Sign in again",
		signInAgain: "Sign in again",
		resourceGroup: "Resource group",
		apiHost: "AI API",
		noAttempt: "A person signs in to SAP AI Core with a service key.",
		notSignedIn: "This provider has no service key yet. Sign in first.",
		keyRefused: "SAP AI Core refused the service key. Sign in again with a valid one.",
		refreshFailed: "SAP AI Core didn't list the models.",
		unreachable: "SAP AI Core didn't answer. Try again later.",
		noOrchestration: (group: string) => `Resource group ${group} runs no orchestration deployment now.`,
	},
});
