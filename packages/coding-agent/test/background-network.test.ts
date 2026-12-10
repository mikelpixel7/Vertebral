import { afterEach, describe, expect, test, vi } from "vitest";
import { isBackgroundNetworkEnabled, startStartupNetworkChecks } from "../src/core/background-network.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { Settings } from "../src/core/settings-schema.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { checkForNewPiVersion } from "../src/utils/version-check.ts";

type BackgroundNetworkPolicyContext = {
	options: { offline?: boolean; online?: boolean };
	settingsManager: SettingsManager;
};

const backgroundNetworkPolicyOf = (
	InteractiveMode.prototype as unknown as {
		backgroundNetworkPolicy(this: BackgroundNetworkPolicyContext): {
			offline: boolean;
			online: boolean;
			allowBackgroundNetwork: boolean;
		};
	}
).backgroundNetworkPolicy;

function policyFor(
	settings: Partial<Settings>,
	options: { offline?: boolean; online?: boolean } = {},
): { offline: boolean; online: boolean; allowBackgroundNetwork: boolean } {
	const settingsManager = SettingsManager.inMemory(settings);
	return {
		offline: options.offline === true,
		online: options.online === true,
		allowBackgroundNetwork: settingsManager.getAllowBackgroundNetwork(),
	};
}

function stubChecks() {
	return {
		refreshModelCatalogs: vi.fn(async () => {}),
		checkForNewPiVersion: vi.fn(async () => {}),
		checkForPackageUpdates: vi.fn(async () => {}),
	};
}

const OTHER_ENV = {} satisfies NodeJS.ProcessEnv;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("startup background network policy", () => {
	test("is disabled by default, so startup performs no network calls", () => {
		const settingsManager = SettingsManager.inMemory({});
		expect(settingsManager.getAllowBackgroundNetwork()).toBe(false);

		const checks = stubChecks();
		const started = startStartupNetworkChecks(
			{ offline: false, online: false, allowBackgroundNetwork: settingsManager.getAllowBackgroundNetwork() },
			checks,
			OTHER_ENV,
		);

		expect(started).toBe(false);
		expect(checks.refreshModelCatalogs).not.toHaveBeenCalled();
		expect(checks.checkForNewPiVersion).not.toHaveBeenCalled();
		expect(checks.checkForPackageUpdates).not.toHaveBeenCalled();
	});

	test("allowBackgroundNetwork:true enables all three checks", () => {
		const policy = policyFor({ allowBackgroundNetwork: true });
		expect(policy.allowBackgroundNetwork).toBe(true);

		const checks = stubChecks();
		expect(startStartupNetworkChecks(policy, checks, OTHER_ENV)).toBe(true);
		expect(checks.refreshModelCatalogs).toHaveBeenCalledTimes(1);
		expect(checks.checkForNewPiVersion).toHaveBeenCalledTimes(1);
		expect(checks.checkForPackageUpdates).toHaveBeenCalledTimes(1);
	});

	test("--online enables the checks without touching settings", () => {
		const settingsManager = SettingsManager.inMemory({});
		const policy = policyFor({}, { online: true });
		expect(policy.allowBackgroundNetwork).toBe(false);

		const checks = stubChecks();
		expect(startStartupNetworkChecks(policy, checks, OTHER_ENV)).toBe(true);
		expect(checks.checkForNewPiVersion).toHaveBeenCalledTimes(1);
		// --online is per session: nothing was persisted.
		expect(settingsManager.getAllowBackgroundNetwork()).toBe(false);
	});

	test("--offline wins over --online and over the setting", () => {
		const policy = policyFor({ allowBackgroundNetwork: true }, { offline: true, online: true });
		const checks = stubChecks();
		expect(startStartupNetworkChecks(policy, checks, OTHER_ENV)).toBe(false);
		expect(checks.refreshModelCatalogs).not.toHaveBeenCalled();
		expect(checks.checkForNewPiVersion).not.toHaveBeenCalled();
		expect(checks.checkForPackageUpdates).not.toHaveBeenCalled();
	});

	test.each(["1", "true", "TRUE", "yes"])("PI_OFFLINE=%s suppresses every startup request", (value) => {
		const policy = policyFor({ allowBackgroundNetwork: true }, { online: true });
		expect(isBackgroundNetworkEnabled(policy, { PI_OFFLINE: value })).toBe(false);

		const checks = stubChecks();
		expect(startStartupNetworkChecks(policy, checks, { PI_OFFLINE: value })).toBe(false);
		expect(checks.checkForNewPiVersion).not.toHaveBeenCalled();
	});

	test("PI_OFFLINE=0 is not offline", () => {
		expect(isBackgroundNetworkEnabled(policyFor({ allowBackgroundNetwork: true }), { PI_OFFLINE: "0" })).toBe(true);
	});

	test("the real version check only reaches pi.dev when enabled", async () => {
		// The suite runs with PI_OFFLINE=1; clear it so the real version check can run.
		vi.stubEnv("PI_OFFLINE", "");
		vi.stubEnv("PI_SKIP_VERSION_CHECK", "");
		const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({ ok: false, status: 404 }));
		vi.stubGlobal("fetch", fetchSpy);

		startStartupNetworkChecks(policyFor({}), { ...stubChecks(), checkForNewPiVersion: async () => {} }, OTHER_ENV);
		expect(fetchSpy).not.toHaveBeenCalled();

		startStartupNetworkChecks(
			policyFor({ allowBackgroundNetwork: true }),
			{
				...stubChecks(),
				checkForNewPiVersion: async () => {
					await checkForNewPiVersion("0.0.0");
				},
			},
			OTHER_ENV,
		);
		await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());
		expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("https://pi.dev/api/latest-version");
	});
});

describe("InteractiveMode.backgroundNetworkPolicy", () => {
	test("reads the global setting and the session flags", () => {
		const settingsManager = SettingsManager.inMemory({});
		const context: BackgroundNetworkPolicyContext = { options: {}, settingsManager };

		expect(backgroundNetworkPolicyOf.call(context)).toEqual({
			offline: false,
			online: false,
			allowBackgroundNetwork: false,
		});

		expect(backgroundNetworkPolicyOf.call({ options: { online: true }, settingsManager })).toEqual({
			offline: false,
			online: true,
			allowBackgroundNetwork: false,
		});

		expect(
			backgroundNetworkPolicyOf.call({
				options: { offline: true },
				settingsManager: SettingsManager.inMemory({ allowBackgroundNetwork: true }),
			}),
		).toEqual({ offline: true, online: false, allowBackgroundNetwork: true });
	});

	test("persists the setting globally", () => {
		const settingsManager = SettingsManager.inMemory({});
		settingsManager.setAllowBackgroundNetwork(true);
		expect(settingsManager.getAllowBackgroundNetwork()).toBe(true);
		settingsManager.setAllowBackgroundNetwork(false);
		expect(settingsManager.getAllowBackgroundNetwork()).toBe(false);
	});
});
