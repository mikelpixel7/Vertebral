import { describe, expect, it } from "vitest";
import { APP_NAME, getSelfUpdateIdentityRefusal, PACKAGE_NAME } from "../src/config.ts";

/**
 * The guard exists for one asymmetry: `vertebral update` on a global install passes every other check
 * (managed by a global package manager, writable path, newer version available) and then runs
 * `npm install -g @earendil-works/pi-coding-agent@<version>`. That name belongs to another product, so
 * the install replaces the package directory this build runs from. The uninstall step is skipped
 * because the names match, which makes it a silent in-place overwrite that reports success.
 *
 * A refusal is only worth having if it fires on the real pair and stays quiet when the names agree.
 */
describe("self-update identity", () => {
	it("refuses when the build is not the package it would install, and names both", () => {
		const refusal = getSelfUpdateIdentityRefusal(PACKAGE_NAME);

		expect(refusal).toBeDefined();
		// Both names must be in the message: an operator has to see which two identities collided.
		expect(refusal).toContain(APP_NAME);
		expect(refusal).toContain(PACKAGE_NAME);
	});

	it("allows an install whose package name is its own name", () => {
		expect(getSelfUpdateIdentityRefusal(APP_NAME)).toBeUndefined();
	});

	it("reads the name out of a self-update target, not just a bare string", () => {
		const refusal = getSelfUpdateIdentityRefusal({ packageName: PACKAGE_NAME, installSpec: `${PACKAGE_NAME}@1.7.1` });

		expect(refusal).toBeDefined();
		expect(refusal).toContain(PACKAGE_NAME);
	});
});
