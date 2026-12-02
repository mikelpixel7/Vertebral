import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { openDurableHost } from "../src/core/durable/host.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestResourceLoader } from "./utilities.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function closeSession(session: { dispose(): void; waitForDisposed(): Promise<void> }): Promise<void> {
	session.dispose();
	await session.waitForDisposed();
}

async function createRuntime() {
	const faux = fauxProvider({
		models: [
			{ id: "small", reasoning: true },
			{ id: "large", reasoning: true },
		],
	});
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({ faux: { type: "api_key", key: "test" } }),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	modelRuntime.registerVirtualModel({
		provider: "router",
		id: "auto",
		name: "Auto",
		thinkingLevels: ["low", "high"],
		route: () => ({ model: modelRuntime.getModel("faux", "large")!, thinkingLevel: "high" }),
	});
	await modelRuntime.refresh({ allowNetwork: false });
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	return { faux, modelRuntime, virtual: modelRuntime.getModel("router", "auto")! };
}

async function createRecordedSession(
	options: { selectedVirtual?: boolean; resumeVirtual?: boolean; resumeLarge?: boolean } = {},
) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-resume-model-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const sessionsDir = join(cwd, "sessions");
	const { faux, modelRuntime, virtual } = await createRuntime();
	const large = faux.getModel("large")!;
	const selectedModel = options.selectedVirtual ? virtual : large;
	const resumeModel = options.resumeVirtual ? virtual : faux.getModel(options.resumeLarge ? "large" : "small")!;
	const settings = SettingsManager.inMemory({
		compaction: { enabled: false },
		defaultProvider: large.provider,
		defaultModel: "small",
		defaultThinkingLevel: "low",
	});
	const manager = SessionManager.create(cwd, sessionsDir);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		model: selectedModel,
		thinkingLevel: "high",
		modelRuntime,
		resourceLoader: createTestResourceLoader(),
		sessionManager: manager,
		settingsManager: settings,
	});
	faux.setResponses([fauxAssistantMessage("recorded response")]);
	await session.prompt("record this model");
	await session.waitForIdle();
	const sessionFile = manager.getSessionFile()!;
	await closeSession(session);
	const durableOnly = readFileSync(sessionFile, "utf8")
		.trim()
		.split("\n")
		.filter((line) => {
			const entry = JSON.parse(line) as { type?: string; customType?: string };
			return entry.type === "session" || entry.customType === "coding-agent.durable-transcript";
		})
		.join("\n");
	writeFileSync(sessionFile, `${durableOnly}\n`);
	const probe = await openDurableHost({
		modelRuntime,
		settingsManager: settings,
		cwd,
		storageDirectory: join(cwd, "durable", manager.getSessionId()),
		transcript: { kind: "linked" },
	});
	await probe.conversation.configure(
		{
			model: { provider: resumeModel.provider, modelId: resumeModel.id },
			thinkingLevel: options.resumeVirtual ? "high" : "low",
		},
		BACKGROUND_CONTEXT,
	);
	await probe.close();
	return { cwd, sessionsDir, sessionFile, modelRuntime, settings };
}

describe("durable resume model state", () => {
	it("restores the model used by the durable record when no model is explicit", async () => {
		const recorded = await createRecordedSession();
		const manager = SessionManager.open(recorded.sessionFile, recorded.sessionsDir);
		const { session } = await createAgentSession({
			cwd: recorded.cwd,
			agentDir: recorded.cwd,
			modelRuntime: recorded.modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: manager,
			settingsManager: recorded.settings,
		});
		cleanups.push(() => closeSession(session));

		expect(session.model).toMatchObject({ provider: "faux", id: "large" });
	});

	it("restores the thinking level used by the durable record when no level is explicit", async () => {
		const recorded = await createRecordedSession();
		const manager = SessionManager.open(recorded.sessionFile, recorded.sessionsDir);
		const { session } = await createAgentSession({
			cwd: recorded.cwd,
			agentDir: recorded.cwd,
			modelRuntime: recorded.modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: manager,
			settingsManager: recorded.settings,
		});
		cleanups.push(() => closeSession(session));

		expect(session.thinkingLevel).toBe("high");
	});

	it("restores a virtual selection instead of the physical responder", async () => {
		const recorded = await createRecordedSession({ selectedVirtual: true, resumeVirtual: true });
		const manager = SessionManager.open(recorded.sessionFile, recorded.sessionsDir);
		const { session } = await createAgentSession({
			cwd: recorded.cwd,
			agentDir: recorded.cwd,
			modelRuntime: recorded.modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: manager,
			settingsManager: recorded.settings,
		});
		cleanups.push(() => closeSession(session));

		expect(session.model).toMatchObject({ provider: "router", id: "auto" });
		expect(session.routedModel?.model).toMatchObject({ provider: "faux", id: "large" });
	});

	it("keeps an explicit model over the durable record", async () => {
		const recorded = await createRecordedSession({ resumeLarge: true });
		const manager = SessionManager.open(recorded.sessionFile, recorded.sessionsDir);
		const { session } = await createAgentSession({
			cwd: recorded.cwd,
			agentDir: recorded.cwd,
			model: recorded.modelRuntime.getModel("faux", "small"),
			modelRuntime: recorded.modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: manager,
			settingsManager: recorded.settings,
		});
		cleanups.push(() => closeSession(session));

		expect(session.model).toMatchObject({ provider: "faux", id: "small" });
	});

	it("keeps the fallback message when the recorded model is unavailable", async () => {
		const recorded = await createRecordedSession();
		const manager = SessionManager.open(recorded.sessionFile, recorded.sessionsDir);
		const probe = await openDurableHost({
			modelRuntime: recorded.modelRuntime,
			settingsManager: recorded.settings,
			cwd: recorded.cwd,
			storageDirectory: join(recorded.cwd, "durable", manager.getSessionId()),
			transcript: { kind: "linked" },
		});
		await probe.conversation.commit(async (tx) => {
			await tx.appendEntry(AssistantEntry, probe.conversation.id, {
				model: [{ ...fauxAssistantMessage("unknown"), provider: "gone", model: "missing" }],
			});
		}, BACKGROUND_CONTEXT);
		await probe.close();

		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: recorded.cwd,
			agentDir: recorded.cwd,
			modelRuntime: recorded.modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: manager,
			settingsManager: recorded.settings,
		});

		cleanups.push(() => closeSession(session));
		expect(modelFallbackMessage).toContain("Could not restore model gone/missing");
	});
});
