/**
 * Coherence probe for `ConversationMirror` (packet P3, §1.3 invariant M1).
 *
 * Captures the mirror's view synchronously, then checks it against durable reads. Call at a write boundary with
 * no subsequent writes to the same conversation allowed to race the reference reads.
 */

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	AgentDoc,
	type CommitPublication,
	type ConversationId,
	type ConversationView,
	type ConversationWindow,
	type Harness,
	InboxDoc,
	type JsonObject,
	LiveDoc,
	type Observer,
	ProviderDoc,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { expect } from "vitest";

const MOUNTED_DOCS = [AgentDoc, LiveDoc, InboxDoc, ProviderDoc, UsageDoc] as const;
const MOUNTED_DOC_KINDS: ReadonlySet<string> = new Set(MOUNTED_DOCS.map((token) => token.definition.kind));

const NOOP_OBSERVER: Observer<ConversationView> = {
	advance() {},
	end() {},
};

/** Synchronous mirror surface; coherence checks read only `view`. */
export interface MirrorReadable {
	readonly view: ConversationView;
	readonly revision: number;
}

/** Independent commit counter backed by `Session.observeCommits()`. */
export interface ConversationCommitCounter {
	/** Stored commits affecting this conversation's mounted view (its entries or mounted keyless docs). */
	readonly count: number;
	/** Every stored commit observed on the Session regardless of conversation or document kind. */
	readonly totalCommits: number;
	/** Detach from `Session.observeCommits()`. Idempotent. */
	detach(): void;
}

export interface MirrorProbeTarget {
	readonly harness: Harness;
	readonly conversationId: ConversationId;
	readonly mirror: MirrorReadable;
	/** Kept for caller compatibility; stored commit counts are not a coherence check. */
	readonly commits?: ConversationCommitCounter;
}

export interface MirrorProbeOptions {
	readonly context?: Context;
	readonly window?: ConversationWindow;
}

/** Returns whether a stored commit publication touches `conversationId`'s mounted `ConversationView`. */
function touchesConversationView(publication: CommitPublication, conversationId: ConversationId): boolean {
	for (const change of publication.changes) {
		if (change.type === "entry" && change.value.conversationId === conversationId) {
			return true;
		}
		if (
			change.type === "document" &&
			change.conversationId === conversationId &&
			change.record.key === undefined &&
			MOUNTED_DOC_KINDS.has(change.record.kind)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Attach an independent `Session.observeCommits()` counter for `conversationId`.
 *
 * Use for persistence checks, not as a count of mirror advances: deferred changes are adopted before storage.
 */
export function attachConversationCommitCounter(
	harness: Harness,
	conversationId: ConversationId,
): ConversationCommitCounter {
	let viewCommits = 0;
	let totalCommits = 0;
	const observation = harness.observeCommits({
		advance(publication) {
			totalCommits += 1;
			if (touchesConversationView(publication, conversationId)) {
				viewCommits += 1;
			}
		},
		end() {},
	});
	return {
		get count(): number {
			return viewCommits;
		},
		get totalCommits(): number {
			return totalCommits;
		},
		detach(): void {
			observation.detach();
		},
	};
}

/**
 * Compare the captured mirror against session-adopted state, not storage truth: document snapshots
 * (including deferred changes), the Session's conversation record, and a fresh transcript window.
 * U1: In-place mutation of a shared document leaf survives; synthetic today because no production path mutates in place.
 * U2: Entries outside the compared window are not compared.
 */
export async function assertMirrorCurrent(target: MirrorProbeTarget, options?: MirrorProbeOptions): Promise<void> {
	const { harness, conversationId, mirror } = target;
	const captured = mirror.view;
	const context = options?.context ?? BACKGROUND_CONTEXT;
	const [snapshots, conversation, entries] = await Promise.all([
		Promise.all(MOUNTED_DOCS.map((token) => harness.snapshot<JsonObject>(token, conversationId, context))),
		harness.commit((tx) => tx.conversation(conversationId), context),
		readFreshEntries(harness, conversationId, context, options?.window),
	]);
	const docs: Record<string, JsonObject> = {};
	for (const [index, token] of MOUNTED_DOCS.entries()) {
		const value = snapshots[index];
		if (value !== undefined) docs[token.definition.kind] = value;
	}
	expect(captured.docs, "mirror documents differ from document snapshots").toStrictEqual(docs);
	expect(captured.conversation, "mirror conversation differs from durable record").toStrictEqual(conversation);
	// A long-lived window may hold up to `max` entries while a fresh attachment loads the newest `min`.
	const suffix = entries.length === 0 ? captured.entries : captured.entries.slice(-entries.length);
	expect(suffix, "mirror entries differ from durable transcript").toStrictEqual(entries);
}

async function readFreshEntries(
	harness: Harness,
	conversationId: ConversationId,
	context: Context,
	window?: ConversationWindow,
): Promise<ConversationView["entries"]> {
	// The attachment re-scans entries, but reuses mounted docs and record; do not use either as a reference.
	const fresh = await harness.observeConversation(conversationId, NOOP_OBSERVER, context, window);
	try {
		return fresh.value.entries;
	} finally {
		fresh.detach();
	}
}
