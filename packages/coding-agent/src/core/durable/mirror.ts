/**
 * Synchronous host-side mirror of one durable conversation (packet P3).
 *
 * Fed by `Harness.observeConversation()`, whose `advance` runs synchronously inside durable's commit adoption
 * before the committing call resolves. Holds only one immutable `ConversationView` reference delivered by durable,
 * a monotonic revision counter, and an end reason once the observation terminates. Performs no writes, computes no
 * derived state, and caches nothing beyond durable's own view window.
 */

import type { Context } from "@earendil-works/chord/context";
import type { Op } from "@earendil-works/chord/delta";
import {
	AgentDoc,
	type AgentState,
	type ConversationId,
	type ConversationRecord,
	type ConversationView,
	type ConversationWindow,
	type EntryId,
	type EntryRecord,
	type Harness,
	InboxDoc,
	type InboxState,
	type JsonObject,
	LiveDoc,
	type LiveState,
	type Observation,
	ProviderDoc,
	type ProviderState,
	UsageDoc,
	type UsageState,
	type WatchCall,
	type WatchEnd,
} from "@earendil-works/pi-durable";

const STOPPED: WatchEnd = { kind: "stopped" };

/**
 * Thrown by every data getter and `subscribe()` on `ConversationMirror` once the underlying observation has ended
 * (Session closed, Session failed, observer detached, or listener threw). Prevents callers from silently reading a
 * frozen stale view.
 */
export class MirrorEnded extends Error {
	readonly reason: WatchEnd;

	constructor(reason: WatchEnd) {
		super(`ConversationMirror has ended (${reason.kind})`);
		this.name = "MirrorEnded";
		this.reason = reason;
	}
}

export interface ConversationMirrorOptions {
	readonly window?: ConversationWindow;
}

/** One synchronous advance delivered to `ConversationMirror.subscribe()` listeners. */
export interface MirrorUpdate {
	readonly previous: ConversationView | undefined;
	readonly current: ConversationView;
	readonly ops: readonly Op[];
	readonly revision: number;
}

export type MirrorListener = (update: MirrorUpdate) => void;

/**
 * Synchronous read-only mirror of one conversation's committed `ConversationView`.
 *
 * Every getter reads from a single immutable `ConversationView` reference swapped atomically in `advance()`, so no
 * getter can observe a torn state across documents or entries.
 */
export class ConversationMirror {
	readonly conversationId: ConversationId;
	#observation: Observation<ConversationView> | undefined;
	#view: ConversationView | undefined;
	#revision = 0;
	#endReason: WatchEnd | undefined;
	readonly #listeners = new Set<MirrorListener>();

	private constructor(conversationId: ConversationId) {
		this.conversationId = conversationId;
	}

	/** Attach a synchronous mirror to `conversationId` on `harness` via `Harness.observeConversation()`. */
	static async attach(
		harness: Harness,
		conversationId: ConversationId,
		context: Context,
		options?: ConversationMirrorOptions,
	): Promise<ConversationMirror> {
		const mirror = new ConversationMirror(conversationId);
		const obs = await harness.observeConversation(
			conversationId,
			{
				advance(call) {
					mirror.#advance(call);
				},
				end(reason) {
					mirror.#end(reason);
				},
			},
			context,
			options?.window,
		);
		mirror.#bind(obs);
		return mirror;
	}

	/** Whether this mirror has ended and can no longer be read. Never throws. */
	get ended(): boolean {
		return this.#endReason !== undefined;
	}

	/** Why this mirror ended, or `undefined` while live. Never throws. */
	get endReason(): WatchEnd | undefined {
		return this.#endReason;
	}

	/** Number of advances applied since attachment. Throws `MirrorEnded` once ended. */
	get revision(): number {
		this.#assertOpen();
		return this.#revision;
	}

	/** The latest immutable `ConversationView` delivered by durable. Throws `MirrorEnded` once ended. */
	get view(): ConversationView {
		return this.#requireView();
	}

	/** The conversation record from the mirrored view. Throws `MirrorEnded` once ended. */
	get conversation(): ConversationRecord {
		return this.#requireView().conversation;
	}

	/** Durable's bounded entries window from the mirrored view. Throws `MirrorEnded` once ended. */
	get entries(): readonly EntryRecord[] {
		return this.#requireView().entries;
	}

	/** Entry ID immediately preceding the mirrored entries window, if any. Throws `MirrorEnded` once ended. */
	get before(): EntryId | undefined {
		return this.#requireView().before;
	}

	/** All mounted built-in conversation documents keyed by kind. Throws `MirrorEnded` once ended. */
	get docs(): Readonly<Record<string, JsonObject>> {
		return this.#requireView().docs;
	}

	/** Mounted `pi.agent` document from the mirrored view. Throws `MirrorEnded` once ended. */
	get agent(): Readonly<AgentState> | undefined {
		return this.#requireView().docs[AgentDoc.definition.kind] as Readonly<AgentState> | undefined;
	}

	/** Mounted `pi.live` document from the mirrored view. Throws `MirrorEnded` once ended. */
	get live(): Readonly<LiveState> | undefined {
		return this.#requireView().docs[LiveDoc.definition.kind] as Readonly<LiveState> | undefined;
	}

	/** Mounted `pi.inbox` document from the mirrored view. Throws `MirrorEnded` once ended. */
	get inbox(): Readonly<InboxState> | undefined {
		return this.#requireView().docs[InboxDoc.definition.kind] as Readonly<InboxState> | undefined;
	}

	/** Mounted `pi.provider` document from the mirrored view. Throws `MirrorEnded` once ended. */
	get provider(): Readonly<ProviderState> | undefined {
		return this.#requireView().docs[ProviderDoc.definition.kind] as Readonly<ProviderState> | undefined;
	}

	/** Mounted `pi.usage` document from the mirrored view. Throws `MirrorEnded` once ended. */
	get usage(): Readonly<UsageState> | undefined {
		return this.#requireView().docs[UsageDoc.definition.kind] as Readonly<UsageState> | undefined;
	}

	/**
	 * Register a synchronous listener invoked exactly once per `advance()`. Returns an idempotent unsubscribe
	 * function. Throws `MirrorEnded` if called after the mirror has ended.
	 */
	subscribe(listener: MirrorListener): () => void {
		this.#assertOpen();
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/** Detach from durable and transition this mirror to the ended state. Idempotent. */
	detach(): void {
		const obs = this.#observation;
		this.#observation = undefined;
		this.#end(STOPPED);
		obs?.detach();
	}

	#bind(obs: Observation<ConversationView>): void {
		if (this.#endReason !== undefined) {
			obs.detach();
			return;
		}
		this.#observation = obs;
		// An advance may arrive on the Session line before observeConversation() resolves; never regress past it.
		if (this.#view === undefined) {
			this.#view = obs.value;
		}
	}

	#advance(call: WatchCall<ConversationView>): void {
		if (this.#endReason !== undefined) return;
		switch (call.kind) {
			case "value": {
				const previous = this.#view;
				this.#view = call.value;
				this.#revision += 1;
				const update: MirrorUpdate = {
					previous,
					current: call.value,
					ops: call.ops,
					revision: this.#revision,
				};
				for (const listener of [...this.#listeners]) {
					listener(update);
				}
				return;
			}
			case "failed":
				this.#end({ kind: "failed", error: call.error });
				return;
		}
	}

	#end(reason: WatchEnd): void {
		if (this.#endReason !== undefined) return;
		this.#endReason = reason;
		this.#view = undefined;
		this.#observation = undefined;
		this.#listeners.clear();
	}

	#assertOpen(): void {
		if (this.#endReason !== undefined) {
			throw new MirrorEnded(this.#endReason);
		}
	}

	#requireView(): ConversationView {
		this.#assertOpen();
		const view = this.#view;
		if (view === undefined) {
			throw new Error("ConversationMirror is not attached yet");
		}
		return view;
	}
}
