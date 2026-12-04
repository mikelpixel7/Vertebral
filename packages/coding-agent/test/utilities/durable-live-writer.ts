// Shared setup for tests about a durable record another process holds: a real on-disk session plus writer claims.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { type SessionInfo, SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";

export const LIVE_WRITER_PROMPT = "user prompt LIVE_WRITER_MARKER_4d2b";
export const LIVE_WRITER_REPLY = "assistant reply LIVE_WRITER_MARKER_4d2b";

export interface FinishedDurableSession {
	cwd: string;
	sessionsDir: string;
	sessionFile: string;
	recordDirectory: string;
	messageCount: number;
}

/** A finished durable session, with its record directory, ready for a claim to be dropped into it. */
export async function createFinishedDurableSession(): Promise<FinishedDurableSession> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-live-writer-"));
	const sessionsDir = join(cwd, "sessions");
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

	try {
		faux.setResponses([fauxAssistantMessage(LIVE_WRITER_REPLY)]);
		await session.prompt(LIVE_WRITER_PROMPT);
		await session.waitForIdle();
		const messageCount = (await session.getMessages()).length;
		manager.setDurableLocation({
			storageId: manager.getSessionId(),
			active: ROOT_CONVERSATION_ID,
			branches: [ROOT_CONVERSATION_ID],
		});
		return {
			cwd,
			sessionsDir,
			sessionFile,
			recordDirectory: join(cwd, "durable", manager.getSessionId()),
			messageCount,
		};
	} finally {
		session.dispose();
		await session.waitForDisposed();
	}
}

/** Remove a finished session's directory tree. */
export function removeFinishedDurableSession(session: FinishedDurableSession): void {
	rmSync(session.cwd, { recursive: true, force: true });
}

/** Drop a writer claim the way `lockDurableStorage` does: `<record>/.writers/<pid>-<uuid>`. */
export function dropWriterClaim(recordDirectory: string, pid: number): void {
	const claims = join(recordDirectory, ".writers");
	mkdirSync(claims, { recursive: true });
	mkdirSync(join(claims, `${pid}-${randomUUID()}`));
}

/** The session's row in the resume list, found by its index path. */
export async function loadSessionInfo(session: FinishedDurableSession): Promise<SessionInfo> {
	const sessions = await SessionManager.list(session.cwd, session.sessionsDir);
	return sessions.find(({ path }) => path === session.sessionFile)!;
}

/**
 * A live process that is not this one, so a claim reads as another pi rather than as this process's own claim.
 * A claim this process holds is deliberately ignored by the reader and by the lock: a clone or a second handle over
 * the same record must never lock the owner out of its own storage.
 */
export async function startForeignLiveProcess(): Promise<{ pid: number; stop: () => void }> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
	const pid = child.pid;
	if (pid === undefined) throw new Error("failed to start a foreign process");
	await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
	return {
		pid,
		stop: () => {
			child.kill("SIGKILL");
		},
	};
}
