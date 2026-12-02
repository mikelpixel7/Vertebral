import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestResourceLoader } from "./utilities.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "pi-single-store-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	const file = manager.getSessionFile()!;
	const directory = join(cwd, "durable", manager.getSessionId());
	const close = async (session: AgentSession) => {
		session.dispose();
		await session.waitForDisposed();
	};
	const open = async (sessionManager = SessionManager.open(file)) => {
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: faux.getModel(),
			modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			tools: ["snapshot_echo"],
			customTools: [
				{
					name: "snapshot_echo",
					label: "Snapshot echo",
					description: "Echo a fixed string",
					parameters: obj({}),
					execute: async () => ({ content: [{ type: "text", text: "echo result" }], details: {} }),
				},
			],
		});
		cleanups.push(() => close(session));
		return session;
	};
	const entries = async () => {
		const ctx = BACKGROUND_CONTEXT;
		const storage = await openNodeJsonlStorage(directory, ctx);
		try {
			return (await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 100, undefined, ctx)).items;
		} finally {
			await storage.close(ctx);
		}
	};
	const requests: TranscriptContext["messages"][] = [];
	const capture =
		(response: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
		(context) => {
			requests.push(structuredClone(context.messages));
			return response;
		};
	return { faux, manager, file, directory, open, close, entries, requests, capture };
}

function snapshot(name: string, data: unknown): void {
	const output = process.env.PI_SINGLE_STORE_EVIDENCE_DIR;
	if (!output) return;
	mkdirSync(output, { recursive: true });
	writeFileSync(join(output, name), `${JSON.stringify(data, null, 2)}\n`);
}

it("writes no parallel model transcript and sends the durable prefix on every tool and follow-up request", async () => {
	const { faux, manager, file, open, close, entries, requests, capture } = await fixture();
	const session = await open(manager);
	const legacyAppend = vi.spyOn(manager, "appendMessage");
	const legacyCustomAppend = vi.spyOn(manager, "appendCustomMessageEntry");
	const call = fauxToolCall("snapshot_echo", {}, { id: "call_single_store_1" });
	faux.setResponses([
		capture(fauxAssistantMessage(call, { stopReason: "toolUse" })),
		capture(fauxAssistantMessage("tool turn done")),
		capture(fauxAssistantMessage("follow-up done")),
	]);
	await session.prompt("Call snapshot_echo.");
	await session.waitForIdle();
	await session.prompt("Follow-up question.");
	await session.waitForIdle();

	expect(legacyAppend).not.toHaveBeenCalled();
	expect(legacyCustomAppend).not.toHaveBeenCalled();
	expect(SessionManager.open(file).buildSessionContext().messages).toEqual([]);
	const durable = await session.getMessages();
	expect(session.messages).toEqual(durable);
	expect(durable.map(({ role }) => role)).toEqual([
		"system",
		"user",
		"assistant",
		"toolResult",
		"assistant",
		"user",
		"assistant",
	]);
	expect(durable[2]).toMatchObject({ content: [call] });
	expect(durable[3]).toMatchObject({
		toolCallId: call.id,
		content: [{ type: "text", text: "echo result" }],
		isError: false,
	});
	expect(requests).toEqual([durable.slice(0, 2), durable.slice(0, 4), durable.slice(0, 6)]);
	await close(session);
	const committed = await entries();
	expect(committed.flatMap((entry) => entry.model?.filter(({ role }) => role === "toolResult") ?? [])).toEqual([
		durable[3],
	]);
	const reopened = await open();
	expect(await reopened.getMessages()).toEqual(durable);
	snapshot("provider-and-durable.json", {
		legacyAppendRoles: legacyAppend.mock.calls.map(([message]) => message.role),
		requests,
		durable,
		entryIds: committed.map(({ id }) => id),
	});
});

it("imports the legacy active history once and sends it to the provider after reopening", async () => {
	const { faux, manager, file, directory, open, close, entries, requests, capture } = await fixture();
	manager.appendMessage({ role: "user", content: "legacy question", timestamp: 1 });
	manager.appendMessage({ role: "system", content: "legacy system", timestamp: 2 });
	manager.appendMessage(fauxAssistantMessage("legacy answer"));
	manager.appendCustomMessageEntry("legacy-note", "legacy context", true, { origin: "jsonl" });
	manager.appendMessage({
		role: "bashExecution",
		command: "hidden",
		output: "not for model",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		excludeFromContext: true,
		timestamp: 3,
	});

	expect(existsSync(directory)).toBe(false);
	const first = await open();
	const imported = first.messages;
	expect(imported.map(({ role }) => role)).toEqual(["system", "user", "assistant", "custom", "bashExecution"]);
	expect(imported[3]).toMatchObject({
		customType: "legacy-note",
		content: "legacy context",
		details: { origin: "jsonl" },
	});
	expect(await first.getMessages()).toEqual(convertToLlm(imported));
	await close(first);
	const before = await entries();
	expect(before).toHaveLength(imported.length);

	const second = await open();
	expect(second.messages).toEqual(imported);
	await close(second);
	const after = await entries();
	expect(after).toEqual(before);

	const continued = await open();
	faux.setResponses([capture(fauxAssistantMessage("new answer"))]);
	await continued.prompt("new question");
	await continued.waitForIdle();
	expect(requests).toHaveLength(1);
	expect(requests[0].slice(0, 1)).toEqual(convertToLlm(imported).slice(0, 1));
	// Durable can add a system section patch for this run. The history before that patch is unchanged.
	expect(requests[0].filter(({ role }) => role !== "system").slice(0, 3)).toEqual(convertToLlm(imported).slice(1));
	expect(requests[0]).toEqual((await continued.getMessages()).slice(0, -1));
	expect(SessionManager.open(file).buildSessionContext().messages).toEqual(manager.buildSessionContext().messages);
	snapshot("legacy-import.json", { firstOpen: before, secondOpen: after, requests });
});

it("never merges a stale legacy transcript into an existing unlinked durable root", async () => {
	const { faux, manager, file, open, close, entries } = await fixture();
	const first = await open(manager);
	faux.setResponses([fauxAssistantMessage("durable response")]);
	await first.prompt("durable question");
	await first.waitForIdle();
	const expected = await first.getMessages();
	await close(first);
	const before = await entries();
	// Simulate the previous version: existing durable root and a parallel JSONL transcript, but no link.
	const [header] = readFileSync(file, "utf8").split("\n");
	writeFileSync(file, `${header}\n`);
	SessionManager.open(file).appendMessage({ role: "user", content: "stale duplicate", timestamp: 1 });
	const reopened = await open();
	expect(await reopened.getMessages()).toEqual(expected);
	await close(reopened);
	expect(await entries()).toEqual(before);
});

it("fails loudly rather than replacing a linked durable transcript that is missing", async () => {
	const { manager, directory, open, close } = await fixture();
	manager.appendMessage({ role: "user", content: "legacy question", timestamp: 1 });
	await close(await open());
	rmSync(directory, { recursive: true });
	await expect(open()).rejects.toThrow("Missing linked durable transcript");
});
