import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";

const SRC_ROOT = join(import.meta.dirname, "..", "src");

function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			found.push(...sourceFiles(full));
		} else if (entry.endsWith(".ts")) {
			found.push(full);
		}
	}
	return found;
}

describe("P12: no analytics tracking identifier", () => {
	it("does not generate or store a tracking identifier when analytics is opted in", () => {
		const manager = SettingsManager.inMemory();

		manager.setEnableAnalytics(true);

		const settings = manager.getSettings();
		expect(settings.enableAnalytics).toBe(true);
		expect(settings.trackingId).toBeUndefined();
	});

	it("does not generate a tracking identifier when analytics is opted out", () => {
		const manager = SettingsManager.inMemory();

		manager.setEnableAnalytics(false);

		expect(manager.getSettings().trackingId).toBeUndefined();
	});

	it("preserves an existing settings file without adding a tracking identifier", () => {
		const manager = SettingsManager.inMemory({});

		manager.setEnableAnalytics(true);
		manager.setEnableAnalytics(false);
		manager.setEnableAnalytics(true);

		expect(manager.getSettings().trackingId).toBeUndefined();
	});
});

describe("P12: no phantom /privacy command", () => {
	it("never advertises a /privacy command that is not implemented", () => {
		const offenders = sourceFiles(SRC_ROOT)
			.filter((file) => readFileSync(file, "utf8").includes("/privacy"))
			.map((file) => file.slice(SRC_ROOT.length + 1));

		expect(offenders).toEqual([]);
	});
});
