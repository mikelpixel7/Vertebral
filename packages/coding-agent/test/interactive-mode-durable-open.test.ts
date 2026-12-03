import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { assistantMsg, createTestResourceLoader, userMsg } from "./utilities.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

/** The parts of InteractiveMode that the initial transcript render touches. */
type ChatView = {
	session: AgentSession | { hasDurableHistory: boolean; messages: AgentMessage[] };
	sessionManager: SessionManager;
	chatContainer: Container;
};

function createChatView(session: ChatView["session"], sessionManager: SessionManager): ChatView {
	// Prototype-backed so every render helper is the real one; only the fields it reads are faked.
	const view = Object.create(InteractiveMode.prototype) as ChatView & Record<string, unknown>;
	const fields: Record<string, unknown> = {
		session,
		sessionManager,
		chatContainer: new Container(),
		editor: { addToHistory: vi.fn() },
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
		ui: { requestRender: vi.fn() },
		footer: { invalidate: vi.fn() },
		pendingTools: new Map(),
		toolOutputExpanded: false,
		outputPad: 0,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "",
		updateEditorBorderColor: vi.fn(),
		renderProjectTrustWarningIfNeeded: vi.fn(),
		showStatus: vi.fn(),
		getMarkdownTransformers: () => [],
	};
	// `session` is a class getter, so the fake fields are defined rather than assigned.
	for (const [key, value] of Object.entries(fields)) {
		Object.defineProperty(view, key, { value, writable: true, configurable: true });
	}
	return view;
}

/** What the user sees in the chat after the session's transcript is drawn (R7). */
function renderOpenChat(view: ChatView): string {
	const renderInitialMessages = Reflect.get(InteractiveMode.prototype, "renderInitialMessages") as (
		this: ChatView,
	) => void;
	renderInitialMessages.call(view);
	return stripAnsi(view.chatContainer.render(120).join("\n"));
}

async function createFauxRuntime() {
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	return { faux, modelRuntime };
}

describe("InteractiveMode transcript for a durable session", () => {
	it("draws the record's conversation when a linked session is reopened", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-open-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const { faux, modelRuntime } = await createFauxRuntime();
		const question = "Which exact text did you write into proof.txt?";
		const answer = "accept-run-7";

		const created = SessionManager.create(cwd, join(cwd, "sessions"));
		const sessionFile = created.getSessionFile()!;
		const live = (
			await createAgentSession({
				cwd,
				agentDir: cwd,
				model: faux.getModel(),
				modelRuntime,
				resourceLoader: createTestResourceLoader(),
				sessionManager: created,
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			})
		).session;
		faux.setResponses([fauxAssistantMessage(answer)]);
		await live.prompt(question);
		await live.waitForIdle();
		const storageId = created.getDurableLocation()!.storageId;
		live.dispose();
		await live.waitForDisposed();
		// The claim belongs to this process, which is still alive, so a second writer is refused; drop it the
		// way a dead writer's claim gets reclaimed so this read sees what a fresh process sees.
		rmSync(join(cwd, "durable", storageId, ".writers"), { recursive: true, force: true });

		const reopened = SessionManager.open(sessionFile);
		const resumed = (
			await createAgentSession({
				cwd,
				agentDir: cwd,
				model: faux.getModel(),
				modelRuntime,
				resourceLoader: createTestResourceLoader(),
				sessionManager: reopened,
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			})
		).session;
		cleanups.push(async () => {
			resumed.dispose();
			await resumed.waitForDisposed();
		});

		// The defect's precondition: the conversation lives only in the durable record.
		expect(reopened.getEntries().filter((entry) => entry.type === "message")).toHaveLength(0);
		expect(resumed.hasDurableHistory).toBe(true);

		initTheme("dark");
		const output = renderOpenChat(createChatView(resumed, reopened));
		expect(output).toContain(question);
		expect(output).toContain(answer);
		expect(output.indexOf(question)).toBeLessThan(output.indexOf(answer));
	});

	it("draws a legacy session's index messages unchanged", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(userMsg("legacy question"));
		sessionManager.appendMessage(assistantMsg("legacy answer"));

		initTheme("dark");
		const output = renderOpenChat(createChatView({ hasDurableHistory: false, messages: [] }, sessionManager));
		expect(output).toContain("legacy question");
		expect(output).toContain("legacy answer");
		expect(output.indexOf("legacy question")).toBeLessThan(output.indexOf("legacy answer"));
	});

	it("draws the record once when the index still holds pre-flip message lines", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(userMsg("flipped question"));
		sessionManager.appendMessage(assistantMsg("flipped answer"));

		initTheme("dark");
		const output = renderOpenChat(
			createChatView(
				{ hasDurableHistory: true, messages: [userMsg("flipped question"), assistantMsg("flipped answer")] },
				sessionManager,
			),
		);
		expect(output.match(/flipped question/g)).toHaveLength(1);
		expect(output.match(/flipped answer/g)).toHaveLength(1);
	});
});
