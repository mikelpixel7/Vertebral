// Read committed durable conversation messages for session-list metadata without opening a writer host.

import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	createSession,
	readSessionContext,
	type Session,
	type Storage,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import type { DurableLocation } from "../session-manager.ts";

export interface DurableResumeInfo {
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	lastActivityTime?: number;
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

function hasLiveWriter(directory: string): boolean {
	const claims = join(directory, ".writers");
	try {
		for (const name of readdirSync(claims)) {
			// A claim is `<pid>-<uuid>`. A claim whose process is gone is stale: a session that ended must not be
			// hidden from the picker forever because its writer never got to release. A claim that cannot be
			// signalled (EPERM) belongs to a live process we do not own, so it still counts as live.
			const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(name);
			if (!match) continue;
			try {
				process.kill(Number(match[1]), 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
			}
			return true;
		}
		return false;
	} catch {
		return true;
	}
}

/** Read one durable transcript for resume metadata, returning undefined on any unavailable or unsafe read. */
export async function readDurableResumeInfo(
	sessionFile: string,
	location: DurableLocation,
	signal?: AbortSignal,
	/** The agent's `durable/` root. Durable storage lives under the agent directory, never under the session
	 * directory, so a custom `--session-dir` breaks any guess derived from `sessionFile`. */
	durableRoot?: string,
): Promise<DurableResumeInfo | undefined> {
	signal?.throwIfAborted();
	// Durable storage sits under the agent directory, which a session file path does not reliably reveal: a
	// custom --session-dir moves the index, not the record, and tests build agent-dirless layouts. Probe the
	// layouts that occur and use the first one that holds this session.
	const roots = [
		...(durableRoot === undefined ? [] : [durableRoot]),
		join(dirname(dirname(sessionFile)), "durable"),
		join(dirname(dirname(dirname(sessionFile))), "durable"),
	];
	const directory = roots.map((root) => join(root, location.storageId)).find((candidate) => existsSync(candidate));
	if (directory === undefined || hasLiveWriter(directory)) return undefined;

	let storage: Storage | undefined;
	let session: Session | undefined;
	try {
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
	} catch {
		signal?.throwIfAborted();
		return undefined;
	} finally {
		if (session) {
			await session.close(BACKGROUND_CONTEXT).catch(() => {});
		} else if (storage) {
			await storage.close(BACKGROUND_CONTEXT).catch(() => {});
		}
	}
}
