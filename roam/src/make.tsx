// The provider's Make step: Auth's sign-in form over the plugin's flow; Make waits for a finished sign-in.
import type { InputOf } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { type MakeProps, useMakeState, useMessages } from "@earendil-works/pi-roam/v1/web";
import { SignInForm, SignInResume } from "@earendil-works/pi-roam/v1/web/auth";
import { useState } from "react";
import { AiCoreProvider } from "../contract.ts";
import { messages } from "../messages.ts";

/** The flow the form signs in with: the kind's own. */
const FLOW = flowOf(AiCoreProvider);

/** See the file's head. */
export function AiCoreMake({ onState, blocked }: MakeProps<InputOf<typeof AiCoreProvider>>) {
	const { t } = useMessages(messages);
	const [done, setDone] = useState<AttemptId | undefined>(undefined);
	useMakeState(
		onState,
		() =>
			done === undefined
				? { kind: "missing", line: t("finishSignIn") }
				: { kind: "ready", input: { attempt: done } },
		[done, t],
	);
	return (
		<div data-aicore-make={blocked ? "blocked" : ""} inert={blocked}>
			<SignInResume value="started-here">
				<SignInForm
					flow={FLOW}
					name={t("kindTitle")}
					onDone={setDone}
					onUndone={() => setDone(undefined)}
					press="choices"
				/>
			</SignInResume>
		</div>
	);
}
