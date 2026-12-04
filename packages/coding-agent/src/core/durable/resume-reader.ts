// Read committed durable conversation messages for session-list metadata without opening a writer host.

import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createSession, readSessionContext, type Session, type Storage } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import type { DurableLocation, SessionManager } from "../session-manager.ts";
import { isProcessAlive } from "./process-liveness.ts";
import { DurableStorageLockedError } from "./storage-lock.ts";

export interface DurableResumeInfo {
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	lastActivityTime?: number;
}

/** What a reader learned about one record. `unreadable` is an unknown, not an absence: the caller keeps its own data. */
export type DurableResumeReadResult =
	| { status: "ok"; info: DurableResumeInfo }
	| { status: "locked"; pid: number; info?: DurableResumeInfo }
	| { status: "unreadable" };

/** The live claim found in a record's `.writers` directory. */
export interface LiveWriter {
	pid: number;
	claim: string;
}

function extractMessageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function getMessageTimestamp(message: Message): number | undefined {
	const timestamp = (message as { timestamp?: number }).timestamp;
	return typeof timestamp === "number" ? timestamp : undefined;
}

/**
 * The record directory a session's durable storage lives in, when it can be found: the writer's own answer from the
 * index header, then the agent directory, then the layouts tests and older runs produce.
 */
export function resolveDurableRecordDirectory(
	sessionFile: string,
	storageId: string,
	location: DurableLocation | undefined,
	durableRoot?: string,
): string | undefined {
	// Durable storage sits under the agent directory, which a session file path does not reliably reveal: a
	// custom --session-dir moves the index, not the record, and tests build agent-dirless layouts. Probe the
	// layouts that occur and use the first one that holds this session.
	// A writer that knew the record directory records it in the index header, and that answer survives everything the
	// guesses below cannot: a different agent directory, a different environment, a session directory that moved.
	const roots = [
		...(location?.directory === undefined ? [] : [dirname(location.directory)]),
		...(durableRoot === undefined ? [] : [durableRoot]),
		join(dirname(dirname(sessionFile)), "durable"),
		join(dirname(dirname(dirname(sessionFile))), "durable"),
	];
	return roots.map((root) => join(root, storageId)).find((candidate) => existsSync(candidate));
}

/**
 * A live writer claim in the record directory, or undefined when every claim is stale or absent.
 *
 * A claim whose process is gone is stale: a session that ended - cleanly or by being killed - must not be blocked or
 * hidden forever because its writer never released. Liveness is decided by `isProcessAlive`, which on Windows reads
 * the process table instead of trusting `process.kill`. A directory that cannot be listed answers undefined: no
 * writer can be named, and the writer lock still decides when the record is actually opened.
 */
export function findLiveDurableWriter(recordDirectory: string): LiveWriter | undefined {
	const claims = join(recordDirectory, ".writers");
	let names: string[];
	try {
		names = readdirSync(claims);
	} catch {
		// No `.writers` directory at all means no writer. That is the shape of a clean release, of a record whose stale
		// claim directory was removed by hand, and of every record written before the lock created the directory. The
		// absence of the directory is not evidence of a writer, and treating it as one hides completed sessions. Any
		// other listing failure names no writer either: the row keeps its index numbers and the lock still decides.
		return undefined;
	}
	for (const name of names) {
		// A claim is `<pid>-<uuid>`.
		const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		// A claim this process holds is not another pi: a clone, a second handle or an earlier session over the same
		// record must neither be marked in use nor refuse the open that this process is already entitled to.
		if (pid === process.pid) continue;
		if (!isProcessAlive(pid)) continue;
		return { pid, claim: join(claims, name) };
	}
	return undefined;
}

/**
 * Throw `DurableStorageLockedError` when a live writer holds this session's record.
 *
 * Called before a session switch tears the current session down, so a refusal leaves the running session intact. The
 * opener's own lock is still the authority: a writer that starts between this check and the open is refused there.
 */
export function assertDurableSessionUnlocked(sessionManager: SessionManager, durableRoot?: string): void {
	const sessionFile = sessionManager.getSessionFile();
	if (sessionFile === undefined) return;
	const location = sessionManager.getDurableLocation();
	// The opener locks `<agentDir>/durable/<storageId>` for every session, linked or not: a legacy index whose own
	// storage id happens to be held by a live writer fails the open too, so the check must not require the link.
	const storageId = location?.storageId ?? sessionManager.getSessionId();
	const directory = resolveDurableRecordDirectory(sessionFile, storageId, location, durableRoot);
	if (directory === undefined) return;
	const writer = findLiveDurableWriter(directory);
	if (writer === undefined) return;
	throw new DurableStorageLockedError(directory, writer.pid, writer.claim);
}

/** Read one record's committed messages without taking the writer lock. Returns undefined when the read fails. */
async function readRecordInfo(
	directory: string,
	location: DurableLocation,
	signal?: AbortSignal,
): Promise<DurableResumeInfo | undefined> {
	let storage: Storage | undefined;
	let session: Session | undefined;
	try {
		// `readOnly` opens no writer claim and writes nothing, so this read is safe while another process is writing.
		storage = await openNodeJsonlStorage(directory, BACKGROUND_CONTEXT, { readOnly: true });
		session = createSession(storage);
		const view = await readSessionContext(session, storage, location.active, BACKGROUND_CONTEXT);
		signal?.throwIfAborted();

		let firstMessage = "";
		const allMessages: string[] = [];
		let lastActivityTime: number | undefined;
		for (const message of view.messages) {
			const timestamp = getMessageTimestamp(message);
			if ((message.role === "user" || message.role === "assistant") && timestamp !== undefined) {
				lastActivityTime = Math.max(lastActivityTime ?? 0, timestamp);
			}
			if (message.role !== "user" && message.role !== "assistant") continue;
			const text = extractMessageText(message);
			if (!text) continue;
			allMessages.push(text);
			if (!firstMessage && message.role === "user") firstMessage = text;
		}
		return {
			messageCount: view.messages.length,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.join(" "),
			lastActivityTime,
		};
	} catch (error) {
		signal?.throwIfAborted();
		if (process.env.PI_DEBUG_RESUME) {
			console.error(
				`[resume-reader] ${directory} active=${String(location.active)}: ${(error as Error)?.message ?? String(error)}`,
			);
		}
		return undefined;
	} finally {
		if (session) {
			await session.close(BACKGROUND_CONTEXT).catch(() => {});
		} else if (storage) {
			await storage.close(BACKGROUND_CONTEXT).catch(() => {});
		}
	}
}

/**
 * Read one durable transcript for resume metadata.
 *
 * A record held by a live writer is still read, without its lock: the row must stay visible with the truth the record
 * holds, and a failed preview read costs the preview only - the result stays `locked`, never `unreadable`.
 */
export async function readDurableResumeInfo(
	sessionFile: string,
	location: DurableLocation,
	signal?: AbortSignal,
	/** The agent's `durable/` root. Durable storage lives under the agent directory, never under the session
	 * directory, so a custom `--session-dir` breaks any guess derived from `sessionFile`. */
	durableRoot?: string,
): Promise<DurableResumeReadResult> {
	signal?.throwIfAborted();
	const directory = resolveDurableRecordDirectory(sessionFile, location.storageId, location, durableRoot);
	if (directory === undefined) {
		if (process.env.PI_DEBUG_RESUME) {
			console.error(`[resume-reader] no record for ${location.storageId} (session ${sessionFile})`);
		}
		return { status: "unreadable" };
	}

	const writer = findLiveDurableWriter(directory);
	if (writer !== undefined) {
		if (process.env.PI_DEBUG_RESUME) console.error(`[resume-reader] live writer claim at ${directory}`);
		const info = await readRecordInfo(directory, location, signal);
		return info === undefined ? { status: "locked", pid: writer.pid } : { status: "locked", pid: writer.pid, info };
	}

	const info = await readRecordInfo(directory, location, signal);
	return info === undefined ? { status: "unreadable" } : { status: "ok", info };
}
