import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	AgentDoc,
	type Conversation,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ConversationMirror, MirrorEnded, type MirrorUpdate } from "../src/core/durable/mirror.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { assertMirrorCurrent, attachConversationCommitCounter } from "./utilities/mirror-probe.ts";

const echoTool = defineTool({
	name: "echo",
	description: "Echo input text.",
	parameters: Type.Object({ text: Type.String() }),
	async execute(args) {
		return { output: [{ type: "text", text: args.text }] };
	},
});

const pingTool = defineTool({
	name: "ping",
	description: "Return pong.",
	parameters: Type.Object({}),
	async execute() {
		return { output: [{ type: "text", text: "pong" }] };
	},
});

const testExtension = defineExtension({
	name: "mirror-test-tools",
	tools: [echoTool, pingTool],
});

interface TestFixture {
	readonly harness: Harness;
	readonly conversation: Conversation;
	close(): Promise<void>;
}

async function openFixture(): Promise<TestFixture> {
	const authStorage = AuthStorage.inMemory();
	const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(authStorage));
	const registry = createRegistry();
	registry.install(testExtension);

	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models: modelRuntime,
			registry,
		},
		BACKGROUND_CONTEXT,
	);
	const conversation = await harness.root(BACKGROUND_CONTEXT, {
		agent: {
			model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
			thinkingLevel: "low",
		},
	});

	return {
		harness,
		conversation,
		async close(): Promise<void> {
			await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		},
	};
}

describe("ConversationMirror and coherence probe (P3)", () => {
	it("(a) satisfies invariant M1 immediately after configure({model, thinkingLevel, tools}) and submit({type:'write'})", async () => {
		const fixture = await openFixture();
		const commits = attachConversationCommitCounter(fixture.harness, fixture.conversation.id);
		const mirror = await ConversationMirror.attach(fixture.harness, fixture.conversation.id, BACKGROUND_CONTEXT);
		const target = {
			harness: fixture.harness,
			conversationId: fixture.conversation.id,
			mirror,
			commits,
		};

		try {
			await assertMirrorCurrent(target);
			expect(mirror.revision).toBe(0);
			expect(mirror.agent?.model).toStrictEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
			expect(mirror.agent?.thinkingLevel).toBe("low");

			// 1. configure({ model })
			const nextModel = { provider: "openai", modelId: "gpt-5" };
			await fixture.conversation.configure({ model: nextModel }, BACKGROUND_CONTEXT);
			expect(mirror.agent?.model).toStrictEqual(nextModel);
			await assertMirrorCurrent(target);

			// 2. configure({ thinkingLevel })
			await fixture.conversation.configure({ thinkingLevel: "high" }, BACKGROUND_CONTEXT);
			expect(mirror.agent?.thinkingLevel).toBe("high");
			await assertMirrorCurrent(target);

			// 3. configure({ tools })
			await fixture.conversation.configure({ tools: [echoTool] }, BACKGROUND_CONTEXT);
			expect(mirror.agent?.tools).toStrictEqual(["echo"]);
			await assertMirrorCurrent(target);

			// 4. submit({ type: "write" })
			await fixture.conversation.submit(
				{
					type: "write",
					entry: { kind: "test.note", data: { text: "hello mirror" } },
				},
				BACKGROUND_CONTEXT,
			);
			expect(mirror.entries.at(-1)?.kind).toBe("test.note");
			expect(mirror.entries.at(-1)?.data).toStrictEqual({ text: "hello mirror" });
			await assertMirrorCurrent(target);

			expect(mirror.revision).toBe(4);
			expect(commits.count).toBe(4);
		} finally {
			mirror.detach();
			commits.detach();
			await fixture.close();
		}
	});

	it("(b) satisfies invariant M2: exactly one host notification per advance", async () => {
		const fixture = await openFixture();
		const commits = attachConversationCommitCounter(fixture.harness, fixture.conversation.id);
		const mirror = await ConversationMirror.attach(fixture.harness, fixture.conversation.id, BACKGROUND_CONTEXT);

		const updates: MirrorUpdate[] = [];
		const observedRevisionsInsideListener: number[] = [];
		const unsubscribe = mirror.subscribe((update) => {
			updates.push(update);
			// The mirror's view and revision must already match `update` synchronously inside the listener.
			expect(mirror.view).toBe(update.current);
			expect(mirror.revision).toBe(update.revision);
			observedRevisionsInsideListener.push(mirror.revision);
		});

		try {
			await fixture.conversation.configure(
				{ model: { provider: "anthropic", modelId: "claude-opus-4-5" } },
				BACKGROUND_CONTEXT,
			);
			await fixture.conversation.configure({ thinkingLevel: "medium" }, BACKGROUND_CONTEXT);
			// Configuring the exact same value produces no durable write, so 0 advances and 0 notifications.
			await fixture.conversation.configure({ thinkingLevel: "medium" }, BACKGROUND_CONTEXT);
			await fixture.conversation.configure({ tools: [echoTool, pingTool] }, BACKGROUND_CONTEXT);
			await fixture.conversation.submit(
				{ type: "write", entry: { kind: "test.marker", data: { step: 1 } } },
				BACKGROUND_CONTEXT,
			);

			expect(updates.length).toBe(mirror.revision);
			expect(mirror.revision).toBe(commits.count);
			expect(observedRevisionsInsideListener).toStrictEqual([1, 2, 3, 4]);

			// Unsubscribing stops further notifications while the mirror continues advancing.
			unsubscribe();
			await fixture.conversation.configure({ thinkingLevel: "low" }, BACKGROUND_CONTEXT);
			expect(mirror.revision).toBe(5);
			expect(updates.length).toBe(4);
		} finally {
			mirror.detach();
			commits.detach();
			await fixture.close();
		}
	});

	it("(c) throws MirrorEnded from every getter after harness.close(), detach(), or listener throw", async () => {
		const assertAllGettersThrowMirrorEnded = (mirror: ConversationMirror): void => {
			expect(mirror.ended).toBe(true);
			expect(mirror.endReason).toBeDefined();
			expect(() => mirror.revision).toThrow(MirrorEnded);
			expect(() => mirror.view).toThrow(MirrorEnded);
			expect(() => mirror.conversation).toThrow(MirrorEnded);
			expect(() => mirror.entries).toThrow(MirrorEnded);
			expect(() => mirror.before).toThrow(MirrorEnded);
			expect(() => mirror.docs).toThrow(MirrorEnded);
			expect(() => mirror.agent).toThrow(MirrorEnded);
			expect(() => mirror.live).toThrow(MirrorEnded);
			expect(() => mirror.inbox).toThrow(MirrorEnded);
			expect(() => mirror.provider).toThrow(MirrorEnded);
			expect(() => mirror.usage).toThrow(MirrorEnded);
			expect(() => mirror.subscribe(() => {})).toThrow(MirrorEnded);
		};

		// Case 1: harness.close()
		{
			const fixture = await openFixture();
			const mirror = await ConversationMirror.attach(fixture.harness, fixture.conversation.id, BACKGROUND_CONTEXT);
			expect(mirror.ended).toBe(false);
			expect(mirror.endReason).toBeUndefined();

			await fixture.harness.close(BACKGROUND_CONTEXT);
			assertAllGettersThrowMirrorEnded(mirror);
		}

		// Case 2: explicit detach()
		{
			const fixture = await openFixture();
			const mirror = await ConversationMirror.attach(fixture.harness, fixture.conversation.id, BACKGROUND_CONTEXT);
			try {
				mirror.detach();
				expect(mirror.endReason).toStrictEqual({ kind: "stopped" });
				assertAllGettersThrowMirrorEnded(mirror);
			} finally {
				await fixture.close();
			}
		}

		// Case 3: subscriber throws inside advance -> durable's guardObserver detaches and calls end(listener_error)
		{
			const fixture = await openFixture();
			const mirror = await ConversationMirror.attach(fixture.harness, fixture.conversation.id, BACKGROUND_CONTEXT);
			mirror.subscribe(() => {
				throw new Error("boom in subscriber");
			});
			try {
				await fixture.conversation.configure({ thinkingLevel: "high" }, BACKGROUND_CONTEXT);
				expect(mirror.endReason?.kind).toBe("listener_error");
				assertAllGettersThrowMirrorEnded(mirror);
			} finally {
				await fixture.close();
			}
		}
	});

	it("(d) rejects document-only drift shared by the mirror and a fresh attachment", async () => {
		const fixture = await openFixture();
		const { harness, conversation } = fixture;
		const conversationId = conversation.id;
		const mirror = await ConversationMirror.attach(harness, conversationId, BACKGROUND_CONTEXT);
		const target = { harness, conversationId, mirror };
		const kind = AgentDoc.definition.kind;
		try {
			const previousAgent = mirror.view.docs[kind];
			await conversation.configure({ instructions: "current" }, BACKGROUND_CONTEXT);
			await assertMirrorCurrent(target);

			// Replace just one binding in the mount, not the Session tracker's document value. Entries, record,
			// and revision are untouched. Both consumers of the mount now agree on the *wrong* document.
			const docs = mirror.view.docs;
			const currentAgent = docs[kind];
			expect(mirror.revision).toBe(1);
			expect(Reflect.set(docs, kind, previousAgent)).toBe(true);
			try {
				const fresh = await ConversationMirror.attach(harness, conversationId, BACKGROUND_CONTEXT);
				try {
					expect(fresh.docs).toBe(docs);
					expect(fresh.agent?.instructions).toBeUndefined();
					expect((await harness.snapshot(AgentDoc, conversationId, BACKGROUND_CONTEXT))?.instructions).toBe(
						"current",
					);
					await expect(assertMirrorCurrent(target)).rejects.toThrow(
						"mirror documents differ from document snapshots",
					);
				} finally {
					fresh.detach();
				}
			} finally {
				Reflect.set(docs, kind, currentAgent);
			}
			await assertMirrorCurrent(target);
		} finally {
			mirror.detach();
			await fixture.close();
		}
	});

	it("rejects a wrong conversation record even when both attachments agree", async () => {
		const fixture = await openFixture();
		const { harness, conversation } = fixture;
		const conversationId = conversation.id;
		const observe = harness.observeConversation.bind(harness);
		const wrongRecord = {
			id: (await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT)).id,
		};
		// The actual cached record is frozen. Inject the bad record through view attachments, not the record cache.
		const attachment = vi.spyOn(harness, "observeConversation").mockImplementation(async (...args) => {
			const observed = await observe(...args);
			return { ...observed, value: { ...observed.value, conversation: wrongRecord } };
		});
		try {
			const mirror = await ConversationMirror.attach(harness, conversationId, BACKGROUND_CONTEXT);
			const fresh = await ConversationMirror.attach(harness, conversationId, BACKGROUND_CONTEXT);
			try {
				expect(mirror.conversation).toBe(fresh.conversation);
				expect(mirror.conversation.id).not.toBe(conversationId);
				await expect(assertMirrorCurrent({ harness, conversationId, mirror })).rejects.toThrow(
					"mirror conversation differs from durable record",
				);
			} finally {
				fresh.detach();
				mirror.detach();
			}
		} finally {
			attachment.mockRestore();
			await fixture.close();
		}
	});

	it("distinguishes a zero-await watch at publication, not at configure resolution", async () => {
		const fixture = await openFixture();
		const { harness, conversation } = fixture;
		const mirror = await ConversationMirror.attach(harness, conversation.id, BACKGROUND_CONTEXT);
		const watch = await conversation.watch(BACKGROUND_CONTEXT);
		let watched = watch.value;
		watch.start(async (call) => {
			if (call.kind === "value") watched = call.value;
		});
		const kind = AgentDoc.definition.kind;
		const atPublication: (readonly [unknown, unknown])[] = [];
		const commits = harness.observeCommits({
			advance() {
				atPublication.push([mirror.agent?.instructions, watched.docs[kind]?.instructions]);
			},
			end() {},
		});
		try {
			await conversation.configure({ instructions: "configured" }, BACKGROUND_CONTEXT);
			expect(watched.docs[kind]?.instructions).toBe("configured");
			expect(atPublication).toStrictEqual([["configured", undefined]]);
		} finally {
			commits.detach();
			mirror.detach();
			await watch.stop();
			await fixture.close();
		}
	});

	it("accepts three deferred progress commits before any stored publication", async () => {
		const fixture = await openFixture();
		const { harness, conversation } = fixture;
		const conversationId = conversation.id;
		const mirror = await ConversationMirror.attach(harness, conversationId, BACKGROUND_CONTEXT);
		const commits = attachConversationCommitCounter(harness, conversationId);
		try {
			for (let attempt = 1; attempt <= 3; attempt += 1) {
				await harness.commit(
					async (tx) => {
						const live = await tx.doc(LiveDoc, conversationId);
						live.generation = { attempt };
					},
					BACKGROUND_CONTEXT,
					// Exclude deadline-driven flushing without waiting or faking timers.
					{ persistence: { kind: "deferred", withinMs: Infinity } },
				);
			}
			expect(mirror.live?.generation?.attempt).toBe(3);
			expect(mirror.revision).toBe(3);
			expect(commits.totalCommits).toBe(0);
			await assertMirrorCurrent({ harness, conversationId, mirror, commits });
			expect(commits.totalCommits).toBe(0);
		} finally {
			commits.detach();
			mirror.detach();
			await fixture.close();
		}
	});

	it("preserves durable's bounded entries window without storing history beyond it", async () => {
		const fixture = await openFixture();
		const window = { min: 2, max: 4 };
		const commits = attachConversationCommitCounter(fixture.harness, fixture.conversation.id);
		const mirror = await ConversationMirror.attach(fixture.harness, fixture.conversation.id, BACKGROUND_CONTEXT, {
			window,
		});
		const target = {
			harness: fixture.harness,
			conversationId: fixture.conversation.id,
			mirror,
			commits,
		};

		try {
			for (let index = 1; index <= 5; index += 1) {
				await fixture.conversation.submit(
					{ type: "write", entry: { kind: "test.entry", data: { index } } },
					BACKGROUND_CONTEXT,
				);
				await assertMirrorCurrent(target, { window });
			}

			// Past max (4), durable splices down to min (2) and records `before`.
			expect(mirror.entries.length).toBe(2);
			expect(mirror.entries.map((entry) => (entry.data as { index: number }).index)).toStrictEqual([4, 5]);
			expect(mirror.before).toBeDefined();
			expect(mirror.revision).toBe(5);
			expect(commits.count).toBe(5);
		} finally {
			mirror.detach();
			commits.detach();
			await fixture.close();
		}
	});
});
