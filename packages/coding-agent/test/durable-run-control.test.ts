import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { defineTool } from "../src/core/extensions/types.ts";
import * as outputGuard from "../src/core/output-guard.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { createDurableSession } from "./utilities/durable-session.ts";
import { assertMirrorCurrent } from "./utilities/mirror-probe.ts";

it("starts on admission, reports ordered mirror events, and waits for durable idle", async () => {
	const target = await createDurableSession({ codemode: false, tools: [], faux: { tokenSize: { min: 1, max: 1 } } });
	const gate = Promise.withResolvers<void>();
	const { session, faux, mirror } = target;
	const events: string[] = [];
	const transitions: boolean[] = [];
	faux.setResponses([
		async () => {
			await gate.promise;
			return fauxAssistantMessage("0123456789".repeat(10));
		},
	]);
	session.subscribe(
		(event) => {
			events.push(event.type);
			if (event.type === "conversation_update") transitions.push(session.isStreaming);
		},
		{ conversationUpdates: true },
	);
	try {
		expect(await session.prompt("hi")).toBe("started");
		expect(session.isStreaming).toBe(true);
		await assertMirrorCurrent(target);
		gate.resolve();
		await session.waitForIdle();
		expect(session.isStreaming).toBe(false);
		// Deferred generation advances are adopted individually but may be persisted together.
		// A stored-commit counter isn't a revision oracle for that path.
		await assertMirrorCurrent({ ...target, commits: undefined });
		expect(events.filter((type) => type === "agent_start" || type === "agent_end")).toEqual([
			"agent_start",
			"agent_end",
		]);
		expect(transitions.at(0)).toBe(true);
		expect(transitions.at(-1)).toBe(false);
		expect(transitions).toHaveLength(mirror.revision);
		expect(faux.state.callCount).toBe(1);
		console.log(`post-P5 message_update: ${events.filter((type) => type === "message_update").length}`);
	} finally {
		gate.resolve();
		await target.dispose();
	}
});

it("shows steering and follow-up immediately and withdraws their committed submission IDs", async () => {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const target = await createDurableSession({ codemode: false, tools: [] });
	const { session, faux, conversation } = target;
	faux.setResponses([
		async () => {
			entered.resolve();
			await gate.promise;
			return fauxAssistantMessage("ok");
		},
	]);
	try {
		expect(await session.prompt("hi")).toBe("started");
		await assertMirrorCurrent(target);
		// Wait for durable request preparation before testing the queue admission fence.
		await entered.promise;
		// Starting generation can itself adopt a deferred live commit. Continue to compare the
		// synchronously captured view, but not its revision against the storage-only counter.
		const running = { ...target, commits: undefined };
		await expect(session.prompt("reject this")).rejects.toThrow("already processing");
		expect(await session.steer("steer this")).toBe("queued");
		expect(session.getSteeringMessages()).toEqual(["steer this"]);
		await assertMirrorCurrent(running);
		expect(await session.followUp("follow up")).toBe("queued");
		expect(session.getFollowUpMessages()).toEqual(["follow up"]);
		expect(session.pendingMessageCount).toBe(2);
		await assertMirrorCurrent(running);
		const ids = target.mirror.inbox?.items.map((item) => item.id) ?? [];
		expect(await session.clearQueue()).toEqual({ steering: ["steer this"], followUp: ["follow up"] });
		expect(session.pendingMessageCount).toBe(0);
		await assertMirrorCurrent(running);
		for (const id of ids) {
			const submission = await target.harness.submission(id, ctx);
			expect(await submission?.status(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
		}
		await session.sendCustomMessage(
			{ customType: "fixture", content: "a write", display: true },
			{ triggerTurn: false },
		);
		await assertMirrorCurrent(running);
		gate.resolve();
		await conversation.waitForIdle(ctx);
		expect(await session.getMessages()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "user", content: [{ type: "text", text: "a write" }] }),
			]),
		);
	} finally {
		gate.resolve();
		await target.dispose();
	}
});

it("aborts a running tool and the signal passed to an extension command", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	let commandSignal: AbortSignal | undefined;
	const blocked = defineTool({
		name: "blocked_fixture",
		label: "Blocked fixture",
		description: "Wait for cancellation",
		parameters: Type.Object({}),
		async execute(_id, _args, signal) {
			if (!signal) throw new Error("missing tool signal");
			entered.resolve(signal);
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			return { content: [], details: undefined };
		},
	});
	const target = await createDurableSession({
		tools: [blocked],
		extensions: [
			(pi) => {
				pi.registerCommand("capture-signal", {
					handler: async (_args, command) => {
						commandSignal = command.signal;
					},
				});
			},
		],
	});
	const { session, faux } = target;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall(blocked.name, {}, { id: "tool-abort-fixture" }), { stopReason: "toolUse" }),
	]);
	try {
		await session.bindExtensions({});
		expect(await session.prompt("hi")).toBe("started");
		await assertMirrorCurrent(target);
		const toolSignal = await entered.promise;
		expect(await session.prompt("/capture-signal")).toBe("handled");
		expect(commandSignal?.aborted).toBe(false);
		await session.abort();
		expect(session.isIdle).toBe(true);
		expect(commandSignal?.aborted).toBe(true);
		expect(toolSignal.aborted).toBe(true);
		await assertMirrorCurrent({ ...target, commits: undefined });
	} finally {
		await target.dispose();
	}
});

it("runs print-mode.ts against the faux model and prints its answer with exit 0", async () => {
	const target = await createDurableSession();
	const { session, faux } = target;
	const cwd = session.sessionManager.getCwd();
	const runtime = new AgentSessionRuntime(
		session,
		{
			cwd,
			agentDir: cwd,
			modelRuntime: session.modelRuntime,
			settingsManager: session.settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("unexpected runtime replacement");
		},
	);
	faux.setResponses([fauxAssistantMessage("ok")]);
	const stdout = vi.spyOn(outputGuard, "writeRawStdout");
	try {
		expect(await runPrintMode(runtime, { mode: "text", initialMessage: "say ok" })).toBe(0);
		expect(stdout).toHaveBeenCalledWith("ok\n");
	} finally {
		stdout.mockRestore();
		target.commits.detach();
		await target.close();
	}
});
