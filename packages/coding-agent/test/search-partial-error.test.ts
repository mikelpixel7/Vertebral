import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	spawn: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawn: mocks.spawn,
}));

vi.mock("../src/utils/tools-manager.ts", () => ({
	ensureTool: async (tool: "rg" | "fd") => tool,
}));

import { createFindToolDefinition } from "../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";

interface FakeChildConfig {
	stdoutLines: string[];
	stderrLines: string[];
	exitCode: number;
}

function createFakeChild(config: FakeChildConfig): childProcess.ChildProcess {
	const emitter = new EventEmitter() as childProcess.ChildProcess & {
		stdout: PassThrough;
		stderr: PassThrough;
		killed: boolean;
		kill: () => boolean;
	};
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	emitter.stdout = stdout;
	emitter.stderr = stderr;
	emitter.killed = false;
	emitter.kill = () => {
		emitter.killed = true;
		return true;
	};

	setImmediate(() => {
		for (const line of config.stdoutLines) {
			stdout.write(`${line}\n`);
		}
		for (const line of config.stderrLines) {
			stderr.write(`${line}\n`);
		}
		stdout.end();
		stderr.end();
		setImmediate(() => {
			emitter.emit("close", config.exitCode, null);
		});
	});

	return emitter;
}

function getText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("grep and find partial error handling", () => {
	const searchRoot = mkdtempSync(join(tmpdir(), "pi-search-partial-"));

	beforeEach(() => {
		mocks.spawn.mockReset();
	});

	afterAll(() => {
		rmSync(searchRoot, { recursive: true, force: true });
	});

	it("grep preserves matches and warns when rg exits 2 after stderr error", async () => {
		const matchEvent = JSON.stringify({
			type: "match",
			data: {
				path: { text: "readable/hit.txt" },
				lines: { text: "needle\n" },
				line_number: 1,
			},
		});
		mocks.spawn.mockImplementationOnce(() =>
			createFakeChild({
				stdoutLines: [matchEvent],
				stderrLines: ["rg: blocked: Permission denied (os error 13)"],
				exitCode: 2,
			}),
		);

		const def = createGrepToolDefinition(searchRoot);
		const ctx = {} as Parameters<typeof def.execute>[4];
		const result = await def.execute("call-grep-partial", { pattern: "needle" }, undefined, undefined, ctx);

		expect(getText(result)).toBe(
			"readable/hit.txt:1: needle\n\n[Warning: search was incomplete; ripgrep reported errors (code 2): rg: blocked: Permission denied (os error 13)]",
		);
		expect(result.details).toEqual({
			incomplete: true,
			warning:
				"Warning: search was incomplete; ripgrep reported errors (code 2): rg: blocked: Permission denied (os error 13)",
		});
	});

	it("find preserves results and warns when fd exits 1 after stderr error", async () => {
		mocks.spawn.mockImplementationOnce(() =>
			createFakeChild({
				stdoutLines: ["readable/hit.txt"],
				stderrLines: ["[fd error]: blocked: Permission denied"],
				exitCode: 1,
			}),
		);

		const def = createFindToolDefinition(searchRoot);
		const ctx = {} as Parameters<typeof def.execute>[4];
		const result = await def.execute("call-find-partial", { pattern: "*.txt" }, undefined, undefined, ctx);

		expect(getText(result)).toBe(
			"readable/hit.txt\n\n[Warning: results may be incomplete; fd exited with code 1: [fd error]: blocked: Permission denied]",
		);
		expect(result.details).toEqual({
			incomplete: true,
			warning: "Warning: results may be incomplete; fd exited with code 1: [fd error]: blocked: Permission denied",
		});
	});

	it("find still rejects when fd exits 1 with zero results", async () => {
		mocks.spawn.mockImplementationOnce(() =>
			createFakeChild({
				stdoutLines: [],
				stderrLines: ["[fd error]: Permission denied"],
				exitCode: 1,
			}),
		);

		const def = createFindToolDefinition(searchRoot);
		const ctx = {} as Parameters<typeof def.execute>[4];
		await expect(
			def.execute("call-find-empty-error", { pattern: "*.txt" }, undefined, undefined, ctx),
		).rejects.toThrow("[fd error]: Permission denied");
	});
});
