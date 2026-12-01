import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { ContextEditableContent, SessionEntry, SessionManager, SessionTreeNode } from "../session-manager.ts";
import { type CompactionMetadata, readCompactionSummary } from "./compaction.ts";
import { projectEntryMessages } from "./events.ts";

export const TREE_LABEL_KIND = "coding-agent.tree-label";
export const CONTEXT_EDIT_ENTRY_KIND = "coding-agent.context-edit";

/** Durable IDs are scoped to their storage, not to the current index or mirror window. */
export function entryIds(storageId: string) {
	const prefix = `durable:${storageId}:`;
	return {
		format: (id: EntryId) => `${prefix}${id}`,
		parse(value: string): EntryId | undefined {
			if (!value.startsWith(prefix)) return undefined;
			const raw = value.slice(prefix.length);
			if (!/^[1-9]\d*$/.test(raw)) return undefined;
			const id = Number(raw);
			return Number.isSafeInteger(id) ? (id as EntryId) : undefined;
		},
	};
}

// The index owns this store in --no-session mode; individual harnesses still shut down normally.
class SessionMemoryStorage extends MemoryStorage {
	override async close(): Promise<void> {}
}
const memory = new WeakMap<SessionManager, { storageId: string; storage: SessionMemoryStorage }>();

export function sessionMemoryStorage(index: SessionManager, storageId: string): MemoryStorage {
	const current = memory.get(index);
	if (current?.storageId === storageId) return current.storage;
	if (index.getDurableLocation()) throw new Error(`Missing linked in-memory durable transcript: ${storageId}`);
	const storage = new SessionMemoryStorage();
	memory.set(index, { storageId, storage });
	return storage;
}

export function inheritSessionMemory(source: SessionManager, target: SessionManager): void {
	const current = memory.get(source);
	if (current) memory.set(target, current);
}

export async function scanHistory(conversation: Conversation, through?: EntryId): Promise<EntryRecord[]> {
	const entries: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries(
			{ order: "ascending", maxEntryId: through },
			100,
			cursor,
			BACKGROUND_CONTEXT,
		);
		entries.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return entries;
}

export async function exactEntry(conversation: Conversation, id: EntryId): Promise<EntryRecord | undefined> {
	return (await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
}

/** Project IDs for the existing RPC/TUI shapes, without persisting any compatibility entries. */
export function historyEntries(
	ids: ReturnType<typeof entryIds>,
	history: readonly EntryRecord[],
	metadata?: Readonly<Record<string, CompactionMetadata>>,
): SessionEntry[] {
	let parentId: string | null = null;
	return history.map((entry) => {
		const message = projectEntryMessages(entry)[0];
		const id = ids.format(entry.id);
		const base = { id, parentId, timestamp: new Date(message?.timestamp ?? 0).toISOString() };
		parentId = id;
		if (entry.kind === TREE_LABEL_KIND) {
			const data = entry.data as { targetId: string; label: string };
			return { ...base, type: "label", ...data };
		}
		if (entry.kind === CONTEXT_EDIT_ENTRY_KIND && entry.edits?.length) {
			const edit = entry.edits[0]!;
			if (edit.action === "omit") {
				return { ...base, type: "context_edit", targetId: ids.format(edit.target), replacement: null };
			}
			const replaced = edit.messages[0];
			if (
				replaced &&
				(replaced.role === "user" || replaced.role === "assistant" || replaced.role === "toolResult")
			) {
				return {
					...base,
					type: "context_edit",
					targetId: ids.format(edit.target),
					replacement: { content: replaced.content as ContextEditableContent },
				};
			}
		}
		const compaction = readCompactionSummary(entry);
		if (compaction && entry.head !== undefined) {
			return {
				...base,
				type: "compaction",
				summary: compaction.summary,
				firstKeptEntryId: ids.format(entry.head),
				tokensBefore: 0,
				...metadata?.[entry.id],
			};
		}
		if (message?.role === "custom") {
			return { ...base, ...message, type: "custom_message", timestamp: base.timestamp };
		}
		return message
			? { ...base, type: "message", message }
			: { ...base, type: "custom", customType: entry.kind, data: entry.data };
	});
}

export function historyTree(entries: readonly SessionEntry[]): SessionTreeNode[] {
	const nodes = new Map(entries.map((entry) => [entry.id, { entry, children: [] } as SessionTreeNode]));
	const roots: SessionTreeNode[] = [];
	for (const node of nodes.values()) {
		const { entry } = node;
		const parent = entry.parentId === null ? undefined : nodes.get(entry.parentId);
		if (parent) parent.children.push(node);
		else roots.push(node);
		if (entry.type === "label") {
			const target = nodes.get(entry.targetId);
			if (target) {
				target.label = entry.label;
				target.labelTimestamp = entry.timestamp;
			}
		}
	}
	return roots;
}
