// Read committed durable conversation messages for session-list metadata without opening a writer host.

import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	type ContextView,
	type ConversationId,
	createSession,
	type Session,
	type Storage,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import type { DurableLocation } from "../session-manager.ts";

const require = createRequire(import.meta.url);
const durableContextModule = fileURLToPath(new URL("../../../../durable/dist/harness/context.js", import.meta.url));

type ReadContext = (
	session: Session,
	storage: Storage,
	conversationId: ConversationId,
	context: Context,
) => Promise<ContextView>;

// The durable package has this primitive internally but does not expose its module as a public subpath. The runtime
// implementation is stable and the package build is a required prerequisite for coding-agent, so load that exact
// read-only primitive from the package's built files rather than duplicating context selection here.
const readContext = (require(durableContextModule) as { readContext: ReadContext }).readContext;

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
		return existsSync(claims) && readdirSync(claims).length > 0;
	} catch {
		return true;
	}
}

/** Read one durable transcript for resume metadata, returning undefined on any unavailable or unsafe read. */
export async function readDurableResumeInfo(
	sessionFile: string,
	location: DurableLocation,
	signal?: AbortSignal,
): Promise<DurableResumeInfo | undefined> {
	signal?.throwIfAborted();
	const directory = join(dirname(dirname(sessionFile)), "durable", location.storageId);
	if (!existsSync(directory) || hasLiveWriter(directory)) return undefined;

	let storage: Storage | undefined;
	let session: Session | undefined;
	try {
		storage = await openNodeJsonlStorage(directory, BACKGROUND_CONTEXT, { readOnly: true });
		session = createSession(storage);
		const view = await readContext(session, storage, location.active, BACKGROUND_CONTEXT);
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
