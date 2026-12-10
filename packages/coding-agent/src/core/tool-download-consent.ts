import {
	ensureTool,
	getDownloadableToolNames,
	getToolDisplayName,
	getToolPath,
	type ToolName,
	type ToolStatus,
} from "../utils/tools-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";

export interface ToolDownloadConsentResult {
	/** Tools that were missing when the consent check ran. */
	missing: ToolName[];
	/** Whether the answer allowed the download. */
	granted: boolean;
	/** Whether the answer was persisted to settings. Escaping the prompt persists nothing. */
	persisted: boolean;
}

export interface ToolDownloadConsentOptions {
	settingsManager: SettingsManager;
	/** Startup yes/no selector. `undefined` means the operator dismissed the prompt. */
	select: (prompt: string, options: Array<{ label: string; value: boolean }>) => Promise<boolean | undefined>;
	/** Status sink for the download itself. */
	onStatus?: (status: ToolStatus) => void;
	/** Test seams. */
	getToolPath?: (tool: ToolName) => string | null;
	ensure?: typeof ensureTool;
}

export const NO_TOOL_DOWNLOAD_CONSENT: ToolDownloadConsentResult = {
	missing: [],
	granted: false,
	persisted: false,
};

/**
 * Ask once, at interactive startup, whether missing search binaries may be downloaded, and
 * remember the answer globally. Runs before the TUI exists, so the question cannot deadlock a
 * tool that is waiting on the UI. `allowToolDownloads` is global-only: a project settings file
 * must not be able to trigger downloads.
 *
 * - Already answered (true or false): no prompt, no download here.
 * - Missing tool and no answer yet: prompt; download on yes, persist the answer.
 * - Prompt dismissed: persist nothing, so the next interactive start asks again.
 */
export async function ensureToolDownloadConsent(
	options: ToolDownloadConsentOptions,
): Promise<ToolDownloadConsentResult> {
	const { settingsManager } = options;
	if (settingsManager.getAllowToolDownloads() !== undefined) {
		return NO_TOOL_DOWNLOAD_CONSENT;
	}

	const lookup = options.getToolPath ?? getToolPath;
	const missing = getDownloadableToolNames().filter((tool) => !lookup(tool));
	if (missing.length === 0) {
		return NO_TOOL_DOWNLOAD_CONSENT;
	}

	const names = missing.map((tool) => getToolDisplayName(tool)).join(" and ");
	const granted = await options.select(`${names} not found. The default grep/find tools need them. Download now?`, [
		{ label: "Download", value: true },
		{ label: "Skip", value: false },
	]);
	if (granted === undefined) {
		return { missing, granted: false, persisted: false };
	}

	settingsManager.setAllowToolDownloads(granted);
	if (!granted) {
		return { missing, granted: false, persisted: true };
	}

	const run = options.ensure ?? ensureTool;
	for (const tool of missing) {
		await run(tool, options.onStatus, { allowDownload: true });
	}
	return { missing, granted: true, persisted: true };
}
