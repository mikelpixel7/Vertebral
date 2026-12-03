import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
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

it("reads durable resume metadata from the record without attributing it to a fork", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-resume-reader-"));
	const sessionsDir = join(cwd, "sessions");
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));

	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });

	const manager = SessionManager.create(cwd, sessionsDir);
	const sessionFile = manager.getSessionFile()!;
	const session = (
		await createAgentSession({
			cwd,
			agentDir: cwd,
			model: faux.getModel(),
			modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: manager,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
		})
	).session;
	cleanups.push(() => closeSession(session));

	const marker = "P33_RECORD_ONLY_MARKER_7f3c9a";
	const prompt = `user prompt ${marker}`;
	faux.setResponses([fauxAssistantMessage(`assistant reply ${marker}`)]);
	await session.prompt(prompt);
	await session.waitForIdle();
	const durableMessages = await session.getMessages();
	manager.setDurableLocation({
		storageId: manager.getSessionId(),
		active: ROOT_CONVERSATION_ID,
		branches: [ROOT_CONVERSATION_ID],
	});
	await closeSession(session);
	cleanups.pop();

	const jsonl = readFileSync(sessionFile, "utf8");
	expect(jsonl).toContain("durableLocation");
	expect(jsonl).toContain("coding-agent.durable-transcript");
	expect(jsonl).not.toContain(marker);
	expect(existsSync(join(cwd, "durable", manager.getSessionId()))).toBe(true);

	const legacy = SessionManager.create(cwd, sessionsDir);
	legacy.appendMessage({ role: "user", content: "legacy prompt", timestamp: 1 });
	legacy.appendMessage(fauxAssistantMessage("legacy reply"));
	const legacyFile = legacy.getSessionFile()!;

	const fork = SessionManager.forkFrom(sessionFile, cwd, sessionsDir, { id: "p33-fork" });
	const forkFile = fork.getSessionFile()!;

	const sessions = await SessionManager.list(cwd, sessionsDir);
	const durableInfo = sessions.find(({ path }) => path === sessionFile);
	const legacyInfo = sessions.find(({ path }) => path === legacyFile);
	const forkInfo = sessions.find(({ path }) => path === forkFile);

	expect(durableInfo).toBeDefined();
	expect(durableInfo?.messageCount).toBe(durableMessages.length);
	expect(durableInfo?.messageCount).toBeGreaterThan(0);
	expect(durableInfo?.firstMessage).toBe(prompt);
	expect(durableInfo?.firstMessage).not.toBe("(no messages)");
	expect(durableInfo?.allMessagesText).toContain(marker);

	expect(legacyInfo).toMatchObject({
		messageCount: 2,
		firstMessage: "legacy prompt",
		allMessagesText: "legacy prompt legacy reply",
	});

	// This fork is genuinely empty, not a second occurrence of the bug this file exists to catch. `forkFrom`
	// writes a fresh header with NO `durableLocation` and copies the source's entries verbatim, so the only
	// link in the fork's file names the PARENT's session id; `hasDurableTranscript()` refuses a link that is
	// not the session's own, so the fork takes the legacy path and reports what it actually holds: nothing.
	// The moment this fork runs, `openDurable` resolves `storageId = location?.storageId ?? sessionId` with no
	// inherited location, so it gets its OWN durable directory and its own link, and this row stops being empty.
	// The case where a fork shares the parent's directory is an in-session conversation branch
	// (`agent-session.ts` `setDurableLocation({ storageId: previous?.storageId ?? ..., active: child.id })`),
	// which writes no new session file: its row is the session's row and reads `location.active`, so it is
	// covered by the record read rather than frozen here.
	expect(forkInfo).toBeDefined();
	expect(forkInfo?.messageCount).not.toBe(durableInfo?.messageCount);
	expect(forkInfo?.firstMessage).toBe("(no messages)");
	expect(forkInfo?.allMessagesText).not.toContain(marker);

	// The fork's file already exists when its own link is written, so `setDurableLocation` used to append the link and
	// never persist the header it had just mutated: the location lived in memory only and the fork's index was the one
	// header that could not say where its record was. On disk, not in the manager.
	const forkLocation = {
		storageId: "p33-fork",
		active: ROOT_CONVERSATION_ID,
		branches: [ROOT_CONVERSATION_ID],
		directory: join(cwd, "durable", "p33-fork"),
	};
	fork.setDurableLocation(forkLocation);
	const forkHeader = JSON.parse(readFileSync(forkFile, "utf8").split("\n")[0]!);
	expect(forkHeader.durableLocation).toEqual(forkLocation);
	expect(readFileSync(forkFile, "utf8")).toContain("coding-agent.durable-transcript");
});

// A record with no `.writers` directory has no writer. This is the shape a record takes when its writer was killed
// and the claim was reclaimed (or removed by hand), and also the shape of every record written before the lock made
// the directory on open. Treating the absence of the directory as "a writer might be here" hides the session with
// `(no messages) 0` forever, which is the symptom this file exists to prevent.
it("reads a record whose writer claim directory does not exist", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-resume-reader-nowriters-"));
	const sessionsDir = join(cwd, "sessions");
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));

	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });

	const manager = SessionManager.create(cwd, sessionsDir);
	const sessionFile = manager.getSessionFile()!;
	const session = (
		await createAgentSession({
			cwd,
			agentDir: cwd,
			model: faux.getModel(),
			modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: manager,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
		})
	).session;
	cleanups.push(() => closeSession(session));

	const marker = "NO_WRITERS_DIR_MARKER_1f7d";
	const prompt = `user prompt ${marker}`;
	faux.setResponses([fauxAssistantMessage(`assistant reply ${marker}`)]);
	await session.prompt(prompt);
	await session.waitForIdle();
	manager.setDurableLocation({
		storageId: manager.getSessionId(),
		active: ROOT_CONVERSATION_ID,
		branches: [ROOT_CONVERSATION_ID],
	});
	await closeSession(session);
	cleanups.pop();

	const record = join(cwd, "durable", manager.getSessionId());
	expect(existsSync(record)).toBe(true);
	rmSync(join(record, ".writers"), { recursive: true, force: true });

	const sessions = await SessionManager.list(cwd, sessionsDir);
	const info = sessions.find(({ path }) => path === sessionFile);

	expect(info).toBeDefined();
	expect(info?.messageCount).toBeGreaterThan(0);
	expect(info?.firstMessage).toBe(prompt);
	expect(info?.firstMessage).not.toBe("(no messages)");
	expect(info?.allMessagesText).toContain(marker);
});
