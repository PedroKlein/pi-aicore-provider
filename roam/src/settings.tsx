// The provider on its Settings face: the status line under its name, and its Settings part: the resource group and AI
// API it signed in to, Sign in again (Manage), its models, when they were last listed with Refresh, and its prompt
// cache settings.
import { Stack, Text } from "@earendil-works/elanor-react";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	ErrorLine,
	RefreshIcon,
	RowList,
	type ThingSettingsProps,
	useAction,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm } from "@earendil-works/pi-roam/v1/web/auth";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { AiCoreProvider } from "../contract.ts";
import { messages } from "../messages.ts";

/** What the status line reads. */
export const STATUS_READ = ["info"] as const;

/** What the Settings part reads. */
export const SETTINGS_READ = ["info", "account", "models", "modelsRefreshedAt", "promptCache"] as const;

/** The flow Sign in again signs in with: the kind's own. */
const FLOW = flowOf(AiCoreProvider);

/** The status line: signed in, or Sign in again. */
export function AiCoreStatus({ held }: ThingSettingsProps<typeof AiCoreProvider, typeof STATUS_READ>) {
	const { t } = useMessages(messages);
	const { status } = held.data.info;
	return <Text data-aicore-status={status}>{t(status === "signedIn" ? "signedIn" : "signInNeeded")}</Text>;
}

/** The Settings part: see the file's head. */
export function AiCoreSettings({
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof AiCoreProvider, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const { info, account, models, modelsRefreshedAt: refreshed, promptCache } = held.data;
	const manage = readOnly ? undefined : held.can.manage;
	const refreshing = useAction(manage);
	const signingIn = useAction(manage);
	const refresh = manage?.refreshModels;
	const again = manage?.signInAgain;
	return (
		<Stack align="stretch" gap="small">
			<RowList data={{ "data-aicore-settings": "" }}>
				{account === null ? null : (
					<>
						<ValueRow label={t("resourceGroup")} value={account.resourceGroup} />
						<ValueRow label={t("apiHost")} value={account.apiHost} />
					</>
				)}
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refresh={
						refresh === undefined
							? undefined
							: { run: () => void refreshing.run((ctx) => refresh({}, ctx)), pending: refreshing.pending }
					}
					refreshedAt={refreshed}
				/>
			</RowList>
			<ErrorLine text={refreshing.error} />
			{info.catalog.kind === "failed" ? <Text data-aicore-catalog="failed">{info.catalog.details}</Text> : null}
			{again === undefined ? null : (
				<div data-aicore-sign-in-again="">
					<SignInForm
						flow={FLOW}
						Icon={RefreshIcon}
						label={t("signInAgain")}
						name={info.providerName}
						onDone={(attempt) => void signingIn.run((ctx) => again({ attempt }, ctx))}
						press="row"
					/>
					<ErrorLine text={signingIn.error} />
				</div>
			)}
			<PromptCacheSettings promptCache={promptCache} provider={thing} set={manage?.setPromptCache} />
		</Stack>
	);
}
