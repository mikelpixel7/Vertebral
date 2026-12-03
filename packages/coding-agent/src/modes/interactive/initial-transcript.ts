// The entries a whole-transcript render draws when the session's conversation lives in the durable record.

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type SessionEntry, sessionEntryToContextMessages } from "../../core/session-manager.ts";

/**
 * Entries that render a session's whole conversation.
 *
 * `recordMessages` is the durable record's committed projection, passed whenever the record is the
 * transcript's home: message bodies live there alone, so the index's message lines are copies from
 * before the flip that would draw the conversation twice. Index entries that render no message keep
 * their place (cache-warming usage, extension custom entries), which is why they follow the record.
 *
 * Without record messages the index entries are returned untouched, so legacy sessions render exactly
 * as they did before durable transcripts existed.
 */
export function initialTranscriptEntries(
	indexEntries: SessionEntry[],
	recordMessages: readonly AgentMessage[] | undefined,
): SessionEntry[] {
	if (recordMessages === undefined || recordMessages.length === 0) return indexEntries;
	const presentation = indexEntries.filter((entry) => sessionEntryToContextMessages(entry).length === 0);
	return [...recordMessages.map(recordEntry), ...presentation];
}

/**
 * A record message in index-entry shape, so the transcript renderer draws it like an index message.
 * The id names the message's position in the record because the projection carries no durable entry
 * ids; the entry is never written back to the session index.
 */
function recordEntry(message: AgentMessage, index: number): SessionEntry {
	return {
		type: "message",
		id: `record:${index}`,
		parentId: null,
		timestamp: new Date(message.timestamp).toISOString(),
		message,
	};
}
