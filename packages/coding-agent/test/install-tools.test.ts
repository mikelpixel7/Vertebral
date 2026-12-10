import { describe, expect, test, vi } from "vitest";
import { parseInstallToolsList, runInstallTools } from "../src/cli/install-tools.ts";

describe("parseInstallToolsList", () => {
	test("accepts the known tools, trimmed and de-duplicated", () => {
		expect(parseInstallToolsList("rg, fd")).toEqual({ tools: ["rg", "fd"], invalid: [] });
		expect(parseInstallToolsList("fd,rg,fd")).toEqual({ tools: ["fd", "rg"], invalid: [] });
	});

	test("reports unknown names and ignores empty entries", () => {
		expect(parseInstallToolsList("rg,,bogus")).toEqual({ tools: ["rg"], invalid: ["bogus"] });
		expect(parseInstallToolsList("")).toEqual({ tools: [], invalid: [] });
	});
});

describe("runInstallTools", () => {
	test("is the explicit consent path: it asks ensureTool for the download", async () => {
		const ensure = vi.fn(async () => "/fake/bin/rg");
		const lines: string[] = [];

		const exitCode = await runInstallTools(["rg"], (line) => lines.push(line), ensure);

		expect(exitCode).toBe(0);
		expect(ensure).toHaveBeenCalledWith("rg", expect.any(Function), { allowDownload: true });
		expect(lines.join("\n")).toContain("ripgrep (rg) available at /fake/bin/rg");
	});

	test("reports a refusal (offline, unsupported platform, failed download) as a failure", async () => {
		const ensure = vi.fn(async (_tool: unknown, onStatus: (status: { type: string; message: string }) => void) => {
			onStatus({ type: "warning", message: "ripgrep not found. Offline mode enabled, skipping download." });
			return undefined;
		});
		const lines: string[] = [];

		const exitCode = await runInstallTools(["rg", "fd"], (line) => lines.push(line), ensure as never);

		expect(exitCode).toBe(1);
		expect(lines.join("\n")).toContain("Offline mode enabled, skipping download");
		expect(lines.join("\n")).toContain("Installed 0 of 2 tool(s)");
	});
});
