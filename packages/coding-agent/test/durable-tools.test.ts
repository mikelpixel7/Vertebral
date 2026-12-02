import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import * as durableHost from "../src/core/durable/host.ts";
import { type DurableHost, openDurableHost } from "../src/core/durable/host.ts";
import { defineTool } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const fixture = "pi read fixture\nsecond line\n";
const directories: string[] = [];
const hosts: DurableHost[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function setup() {
	const cwd = await mkdtemp(join(tmpdir(), "pi-durable-tools-"));
	directories.push(cwd);
	await writeFile(join(cwd, "fixture.txt"), fixture);
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	return { cwd, faux, modelRuntime, model: faux.getModel() };
}

async function openHost() {
	const setupResult = await setup();
	const host = await openDurableHost({ ...setupResult, storage: new MemoryStorage() });
	if (!host) throw new Error("expected a durable host");
	hosts.push(host);
	return { ...setupResult, conversation: host.conversation };
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args, { id: "call-p2" }), { stopReason: "toolUse" });
const done = fauxAssistantMessage("done");

async function toolResult(conversation: Conversation, name: string) {
	const submission = await conversation.submit({ type: "input", content: `Run ${name}.` }, ctx);
	expect((await submission.wait(ctx)).status).toBe("done");
	const { messages } = await conversation.context(ctx);
	const result = messages.find((message) => message.role === "toolResult" && message.toolName === name);
	if (!result || result.role !== "toolResult") throw new Error(`No committed result for ${name}`);
	expect(result.isError).toBe(false);
	return result.content;
}

/** The sleep can be dead but not yet reaped on Linux; a zombie is not running. */
async function isRunning(pid: number): Promise<boolean> {
	try {
		process.kill(pid, 0);
		if (process.platform === "linux") {
			const stat = await readFile(`/proc/${pid}/stat`, "utf8");
			return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
		}
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH" || code === "ENOENT") return false;
		throw error;
	}
}

describe("durable pi tool registrations (P2)", () => {
	it("(a) commits the pi read tool's exact file text", async () => {
		const { conversation, faux } = await openHost();
		faux.setResponses([call("read", { path: "fixture.txt" }), done]);
		expect(await toolResult(conversation, "read")).toEqual([{ type: "text", text: fixture }]);
	});

	it("(b) returns the same file text to a durable codemode script", async () => {
		const { conversation, faux } = await openHost();
		faux.setResponses([call("codemode", { code: 'text(await tools.read({ path: "fixture.txt" }));' }), done]);
		const result = await toolResult(conversation, "codemode");
		// Codemode prepends its script status; the output block must contain the exact nested return value.
		expect(result.slice(1)).toEqual([{ type: "text", text: fixture }]);
	});

	it("(c) runs the pi edit tool and changes the bytes on disk", async () => {
		const { conversation, cwd, faux } = await openHost();
		faux.setResponses([
			call("edit", { path: "fixture.txt", edits: [{ oldText: "second line", newText: "edited line" }] }),
			done,
		]);
		await toolResult(conversation, "edit");
		expect(await readFile(join(cwd, "fixture.txt"))).toEqual(Buffer.from("pi read fixture\nedited line\n"));
	});

	it("(d) resolves all platform-appropriate pi tools as callable", async () => {
		const { conversation } = await openHost();
		const names = ["read", "bash", "edit", "write", "find", "grep", "ls"];
		const { callable } = await conversation.agent(ctx);
		const registered = callable.map(({ name }) => name);
		expect(registered).toEqual(expect.arrayContaining(names));
		expect(registered.includes("powershell")).toBe(process.platform === "win32");
	});

	// Windows process-tree termination does not kill the grandchild sleep.exe; reproduces without Durable via bash.exe + taskkill /F /T; tracked as ALT-VERT-011 (see 09_output/P2/ESCALATIONS.md).
	it.skipIf(process.platform === "win32")(
		"(e) aborts a live bash sleep 30 process within two seconds",
		async () => {
			const { conversation, cwd, faux } = await openHost();
			const pidFile = join(cwd, "sleep.pid");
			// On Windows $! is an MSYS PID, and winpid can still name its pre-exec process. Wait for sleep.exe.
			const publishPid =
				process.platform === "win32"
					? 'for ((attempt=0; attempt<50; attempt++)); do case "$(cat "/proc/$sleeper/winexename")" in *sleep.exe) cat "/proc/$sleeper/winpid"; break;; esac; sleep 0.02; done'
					: 'printf "%s\\n" "$sleeper"';
			faux.setResponses([
				call("bash", { command: `sleep 30 & sleeper=$!; ${publishPid} > sleep.pid; wait "$sleeper"` }),
			]);
			const submission = await conversation.submit({ type: "input", content: "Start the sleep fixture." }, ctx);
			const pid = await vi.waitFor(
				async () => {
					const text = await readFile(pidFile, "utf8");
					if (!/^\d+\r?\n$/.test(text)) throw new Error(`Waiting for the sleeper's PID: ${JSON.stringify(text)}`);
					const parsed = Number(text);
					expect(parsed).toBeGreaterThan(1);
					expect(await isRunning(parsed)).toBe(true);
					return parsed;
				},
				{ timeout: 5000, interval: 10 },
			);
			const start = performance.now();
			let elapsed = 0;
			const abort = conversation.abort(ctx);
			try {
				await Promise.all([
					abort,
					vi.waitFor(
						async () => {
							expect(await isRunning(pid)).toBe(false);
							elapsed = performance.now() - start;
						},
						{ timeout: 2000, interval: 10 },
					),
				]);
				expect(elapsed).toBeLessThan(2000);
				expect((await submission.wait(ctx)).status).toBe("unanswered");
				process.stdout.write(
					`P2 bash abort: sleep pid ${pid} stopped in ${elapsed.toFixed(1)} ms (limit 2000 ms)\n`,
				);
			} catch (error) {
				process.stdout.write(
					`P2 bash abort: sleep pid ${pid}, still running=${await isRunning(pid)} after ${(performance.now() - start).toFixed(1)} ms\n`,
				);
				throw error;
			} finally {
				if (await isRunning(pid)) process.kill(pid, "SIGKILL");
				await abort;
			}
		},
		10000,
	);

	it("adapts SDK and extension tools, routing an SDK tool's nested call through durable", async () => {
		const { cwd, faux, modelRuntime, model } = await setup();
		const extension = defineTool({
			name: "extension_read",
			label: "Extension read",
			description: "Test extension tool calling read",
			parameters: Type.Object({}),
			async execute(_id, _args, signal, _update, toolContext) {
				expect(signal).toBeDefined();
				expect(toolContext.signal).toBe(signal);
				expect(toolContext.cwd).toBe(cwd);
				expect(toolContext.tools.map(({ name }) => name)).toContain("read");
				const nested = await toolContext.executeTool("read", { path: "fixture.txt" });
				expect(nested.isError).toBe(false);
				expect(nested.toolCall.id).toBe("call-p2/1/1");
				return nested.result;
			},
		});
		const extensionsResult = await createTestExtensionsResult([(pi) => pi.registerTool(extension)], cwd);
		const sdkTool = defineTool({
			name: "sdk_read",
			label: "SDK read",
			description: "Test SDK tool calling an extension tool",
			parameters: Type.Object({}),
			async execute(_id, _args, _signal, _update, toolContext) {
				const nested = await toolContext.executeTool("extension_read", {});
				expect(nested.isError).toBe(false);
				return nested.result;
			},
		});
		// Observe the actual host the SDK opens; replace only the storage argument, not the registry or tooling.
		let host: DurableHost | undefined;
		const open = openDurableHost;
		const spy = vi.spyOn(durableHost, "openDurableHost").mockImplementation(async (options) => {
			host = await open({ ...options, storage: new MemoryStorage() });
			if (host) hosts.push(host);
			return host;
		});
		try {
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime,
				resourceLoader: createTestResourceLoader({ extensionsResult }),
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
				customTools: [sdkTool],
				excludeTools: ["bash"],
			});
			try {
				if (!host) throw new Error("SDK did not open a durable host");
				const { conversation } = host;
				const { callable } = await conversation.agent(ctx);
				expect(callable.map(({ name }) => name)).toEqual(
					expect.arrayContaining(["read", "sdk_read", "extension_read"]),
				);
				expect(callable.map(({ name }) => name)).not.toContain("bash");
				faux.setResponses([call("sdk_read", {}), done]);
				expect(await toolResult(conversation, "sdk_read")).toEqual([{ type: "text", text: fixture }]);
			} finally {
				session.dispose();
			}
		} finally {
			spy.mockRestore();
		}
	});
});
