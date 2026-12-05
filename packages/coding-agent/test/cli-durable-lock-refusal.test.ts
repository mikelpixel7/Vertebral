// `pi --session <id>` opens the runtime outside any try/catch, so a record another pi holds must be answered by the
// CLI itself: one line on stderr and exit 2, never an uncaught lock error with a stack. Every other startup failure
// keeps the default crash (stack trace, exit 1).

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeStartupRefusal } from "../src/cli/setup.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

const PACKAGE_ROOT = new URL("../", import.meta.url).href;

function runCliEntry(source: string): { status: number | null; stderr: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-cli-refusal-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const script = join(dir, "entry.mjs");
	writeFileSync(script, source);
	const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 120_000 });
	return { status: result.status, stderr: result.stderr };
}

describe("CLI startup refusal for a locked durable record", () => {
	it("prints one line and exits 2 for a locked record", () => {
		const { status, stderr } = runCliEntry(`
			const root = ${JSON.stringify(PACKAGE_ROOT)};
			const { setupCli } = await import(root + "src/cli/setup.ts");
			const { DurableStorageLockedError } = await import(root + "src/core/durable/storage-lock.ts");
			setupCli();
			Promise.reject(new DurableStorageLockedError("/records/abc", 5660, "/records/abc/.writers/5660-claim"));
		`);

		expect(status).toBe(2);
		expect(stderr.trim()).toBe(
			"That session is open in another Vertebral (PID 5660). Quit it there, or --resume once it exits.",
		);
		expect(stderr).not.toContain("DurableStorageLockedError");
	});

	it("keeps the default crash for every other startup failure", () => {
		const { status, stderr } = runCliEntry(`
			const root = ${JSON.stringify(PACKAGE_ROOT)};
			const { setupCli } = await import(root + "src/cli/setup.ts");
			setupCli();
			Promise.reject(new Error("unrelated startup failure"));
		`);

		expect(status).toBe(1);
		expect(stderr).toContain("unrelated startup failure");
		expect(stderr).toContain("at ");
	});

	it("maps only lock errors", () => {
		expect(describeStartupRefusal(new Error("Durable storage is locked: /records/abc"))).toBeUndefined();
		expect(describeStartupRefusal(undefined)).toBeUndefined();
	});
});
