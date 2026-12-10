/**
 * Startup background network policy.
 *
 * Vertebral makes no unprompted startup network requests. The new-version check, the
 * model-catalog refresh and the extension package-update check run only when the operator
 * opted in: `allowBackgroundNetwork: true` in settings.json, or `--online` for one session.
 *
 * `PI_OFFLINE` (or `--offline`) is the hard override: it suppresses every startup request
 * regardless of the setting, so an offline machine never reaches for the network.
 */

export interface BackgroundNetworkPolicy {
	/** `--offline` or a truthy PI_OFFLINE. Hard override, wins over every opt-in. */
	offline?: boolean;
	/** `--online`: enable for this session only. Never written to settings. */
	online?: boolean;
	/** Global setting `allowBackgroundNetwork`. */
	allowBackgroundNetwork?: boolean;
}

export interface StartupNetworkChecks {
	/** Refresh provider model catalogs from pi.dev. */
	refreshModelCatalogs: () => Promise<void>;
	/** Ask pi.dev for the latest Pi release. */
	checkForNewPiVersion: () => Promise<void>;
	/** Check extension packages for available updates. */
	checkForPackageUpdates: () => Promise<void>;
}

function isOfflineEnvSet(env: NodeJS.ProcessEnv): boolean {
	const value = env.PI_OFFLINE;
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

/** True only when startup network requests are explicitly permitted and not overridden offline. */
export function isBackgroundNetworkEnabled(
	policy: BackgroundNetworkPolicy,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (policy.offline === true || isOfflineEnvSet(env)) return false;
	return policy.online === true || policy.allowBackgroundNetwork === true;
}

/**
 * Fire-and-forget startup requests. No check runs at all when the policy disables them,
 * so a default installation performs zero startup fetches.
 *
 * Returns whether the checks were started, which lets callers skip the related UI wiring.
 */
export function startStartupNetworkChecks(
	policy: BackgroundNetworkPolicy,
	checks: StartupNetworkChecks,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!isBackgroundNetworkEnabled(policy, env)) return false;

	void checks.refreshModelCatalogs().catch(() => {});
	void checks.checkForNewPiVersion().catch(() => {});
	void checks.checkForPackageUpdates().catch(() => {});
	return true;
}
