/**
 * Coherence probe for `ConversationMirror` (packet P3, §1.3 invariant M1).
 *
 * Captures the mirror's state synchronously at the exact instant the probe is called (before any `await`), then
 * compares it against a fresh `Harness.observeConversation()` attachment and an optional independent
 * `Session.observeCommits()` counter. Never sleeps or yields before reading the mirror.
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
	LiveDoc,
	type Observer,
	ProviderDoc,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { expect } from "vitest";

const MOUNTED_DOC_KINDS: ReadonlySet<string> = new Set([
	AgentDoc.definition.kind,
	LiveDoc.definition.kind,
	InboxDoc.definition.kind,
	ProviderDoc.definition.kind,
	UsageDoc.definition.kind,
]);

const NOOP_OBSERVER: Observer<ConversationView> = {
	advance() {},
	end() {},
};

/** Minimal synchronous surface checked by `assertMirrorCurrent()`, implemented by `ConversationMirror` and controls. */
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
	/** Optional independent `Session.observeCommits()` counter attached before writes began. */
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
 * Attach right after `ConversationMirror.attach()` so its `count` starts at 0 alongside `mirror.revision`.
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
 * Assert invariant M1: immediately upon resolution of a durable write, the mirror's synchronously-read documents
 * and view match a fresh `Harness.observeConversation()` attachment, and (when provided) `mirror.revision` equals
 * the independent `Session.observeCommits()` count.
 */
export async function assertMirrorCurrent(target: MirrorProbeTarget, options?: MirrorProbeOptions): Promise<void> {
	// Capture mirror state and commit count synchronously BEFORE any await so an async feed cannot catch up.
	const capturedView = target.mirror.view;
	const capturedRevision = target.mirror.revision;
	const capturedCommits = target.commits?.count;

	const context = options?.context ?? BACKGROUND_CONTEXT;
	const fresh = await target.harness.observeConversation(
		target.conversationId,
		NOOP_OBSERVER,
		context,
		options?.window,
	);
	try {
		expect(capturedView.docs).toStrictEqual(fresh.value.docs);
		expect(capturedView.conversation).toStrictEqual(fresh.value.conversation);
		if (fresh.value.entries.length === 0) {
			expect(capturedView.entries).toStrictEqual([]);
		} else {
			// A long-lived window may hold up to `max` entries while a fresh attachment loads the newest `min`.
			expect(capturedView.entries.slice(-fresh.value.entries.length)).toStrictEqual(fresh.value.entries);
		}
		if (capturedCommits !== undefined) {
			expect(capturedRevision).toBe(capturedCommits);
		}
	} finally {
		fresh.detach();
	}
}
