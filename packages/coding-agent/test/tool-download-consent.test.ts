import { afterEach, describe, expect, test, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ensureToolDownloadConsent } from "../src/core/tool-download-consent.ts";
import type { ToolName } from "../src/utils/tools-manager.ts";

function harness(options: { missing?: ToolName[]; setting?: boolean; answer?: boolean } = {}) {
	const settingsManager = SettingsManager.inMemory(
		options.setting === undefined ? {} : { allowToolDownloads: options.setting },
	);
	const missing = options.missing ?? (["rg", "fd"] as ToolName[]);
	const select = vi.fn(async (_prompt: string, _choices: Array<{ label: string; value: boolean }>) => options.answer);
	const ensure = vi.fn(async () => "/fake/bin/tool");
	const setter = vi.spyOn(settingsManager, "setAllowToolDownloads");

	const result = ensureToolDownloadConsent({
		settingsManager,
		select,
		getToolPath: (tool) => (missing.includes(tool) ? null : `/usr/bin/${tool}`),
		ensure,
	});

	return { result, select, ensure, setter, settingsManager };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("ensureToolDownloadConsent", () => {
	test("asks nothing when the answer is already stored", async () => {
		const alreadyAllowed = harness({ setting: true, answer: true });
		await expect(alreadyAllowed.result).resolves.toMatchObject({ granted: false, persisted: false });
		expect(alreadyAllowed.select).not.toHaveBeenCalled();
		expect(alreadyAllowed.ensure).not.toHaveBeenCalled();

		const alreadyRefused = harness({ setting: false, answer: true });
		await alreadyRefused.result;
		expect(alreadyRefused.select).not.toHaveBeenCalled();
		expect(alreadyRefused.ensure).not.toHaveBeenCalled();
	});

	test("asks nothing when both binaries are present", async () => {
		const run = harness({ missing: [], answer: true });
		await expect(run.result).resolves.toMatchObject({ missing: [], granted: false });
		expect(run.select).not.toHaveBeenCalled();
	});

	test("downloads the missing tools once consent is granted, and remembers it", async () => {
		const run = harness({ missing: ["rg"], answer: true });
		await expect(run.result).resolves.toEqual({ missing: ["rg"], granted: true, persisted: true });
		expect(run.select).toHaveBeenCalledTimes(1);
		expect(run.setter).toHaveBeenCalledWith(true);
		expect(run.settingsManager.getAllowToolDownloads()).toBe(true);
		expect(run.ensure).toHaveBeenCalledTimes(1);
		expect(run.ensure).toHaveBeenCalledWith("rg", undefined, { allowDownload: true });
	});

	test("persists a refusal and downloads nothing", async () => {
		const run = harness({ answer: false });
		await expect(run.result).resolves.toEqual({ missing: ["rg", "fd"], granted: false, persisted: true });
		expect(run.setter).toHaveBeenCalledWith(false);
		expect(run.ensure).not.toHaveBeenCalled();
	});

	test("dismissing the prompt persists nothing so the next start asks again", async () => {
		const run = harness({ answer: undefined });
		await expect(run.result).resolves.toEqual({ missing: ["rg", "fd"], granted: false, persisted: false });
		expect(run.setter).not.toHaveBeenCalled();
		expect(run.settingsManager.getAllowToolDownloads()).toBeUndefined();
		expect(run.ensure).not.toHaveBeenCalled();
	});

	test("the prompt names the tools and the reason", async () => {
		const run = harness({ missing: ["rg"] });
		await run.result;
		const prompt = run.select.mock.calls[0]?.[0] ?? "";
		expect(prompt).toContain("ripgrep (rg)");
		expect(prompt).toContain("grep/find");
		expect(run.select.mock.calls[0]?.[1]).toEqual([
			{ label: "Download", value: true },
			{ label: "Skip", value: false },
		]);
	});
});

describe("allowToolDownloads setting", () => {
	test("is unset by default and stores a boolean once answered", () => {
		const settingsManager = SettingsManager.inMemory({});
		expect(settingsManager.getAllowToolDownloads()).toBeUndefined();

		settingsManager.setAllowToolDownloads(true);
		expect(settingsManager.getAllowToolDownloads()).toBe(true);

		settingsManager.setAllowToolDownloads(false);
		expect(settingsManager.getAllowToolDownloads()).toBe(false);
	});
});
