import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationView,
	type ConversationWatch,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	type WatchEnd,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ConversationMirror, MirrorEnded, type MirrorUpdate } from "../src/core/durable/mirror.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { assertMirrorCurrent, attachConversationCommitCounter, type MirrorReadable } from "./utilities/mirror-probe.ts";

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

/**
 * Deliberate negative control (assertion d): a test-only mirror fed by `Conversation.watch()`.
 *
 * `Conversation.watch()` delivers changes through an asynchronous serialized listener (`(call, ctx) => Promise<void>`)
 * that folds intervening commits while the listener awaits (`packages/chord/src/watch.ts`).
 *
 * `onBeforeApply` lets the test exercise both:
 * - an async watch listener (e.g. awaiting `conversation.agent(ctx)` — realistic async work that `observeConversation`
 *   forbids and `watch()` is specifically designed to allow), and
 * - a zero-await watch listener (updates synchronously inside `Watch.#drain()`'s microtask).
 */
class WatchFedMirror implements MirrorReadable {
	#view: ConversationView;
	#revision = 0;
	readonly #watch: ConversationWatch;

	private constructor(watch: ConversationWatch, onBeforeApply?: () => Promise<void>) {
		this.#watch = watch;
		this.#view = watch.value;
		watch.start(async (call) => {
			if (call.kind === "value") {
				if (onBeforeApply !== undefined) {
					await onBeforeApply();
				}
				this.#view = call.value;
				this.#revision += 1;
			}
		});
	}

	static async attach(conversation: Conversation, onBeforeApply?: () => Promise<void>): Promise<WatchFedMirror> {
		const watch = await conversation.watch(BACKGROUND_CONTEXT);
		return new WatchFedMirror(watch, onBeforeApply);
	}

	get view(): ConversationView {
		return this.#view;
	}

	get revision(): number {
		return this.#revision;
	}

	stop(): Promise<WatchEnd> {
		return this.#watch.stop();
	}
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

	it("(d) negative control: a Conversation.watch()-fed mirror fails assertion (a) over 20 rapid configures", async () => {
		const total = 20;

		// Part 1: Async watch listener (awaits a real durable `readOnLine` read `conversation.entries(...)`, zero
		// timers/sleeps). Exercises Conversation.watch()'s async serialized + folding contract and proves
		// `assertMirrorCurrent` catches one-commit staleness (both stale docs and lagging revision) immediately on
		// write resolution.
		{
			const fixture = await openFixture();
			const commits = attachConversationCommitCounter(fixture.harness, fixture.conversation.id);
			const watchMirror = await WatchFedMirror.attach(fixture.conversation, async () => {
				await fixture.conversation.entries({}, 1, undefined, BACKGROUND_CONTEXT);
			});
			const realMirror = await ConversationMirror.attach(
				fixture.harness,
				fixture.conversation.id,
				BACKGROUND_CONTEXT,
			);

			const watchTarget = {
				harness: fixture.harness,
				conversationId: fixture.conversation.id,
				mirror: watchMirror,
				commits,
			};
			const realTarget = {
				harness: fixture.harness,
				conversationId: fixture.conversation.id,
				mirror: realMirror,
				commits,
			};

			let watchFailures = 0;
			let watchDocStale = 0;
			let watchRevisionStale = 0;
			let realFailures = 0;

			try {
				for (let index = 0; index < total; index += 1) {
					const expected = `rapid-${index}`;
					await fixture.conversation.configure({ instructions: expected }, BACKGROUND_CONTEXT);

					// Inspect synchronously in the resolution microtask before any await.
					if (watchMirror.view.docs["pi.agent"]?.instructions !== expected) watchDocStale += 1;
					if (watchMirror.revision !== commits.count) watchRevisionStale += 1;

					try {
						await assertMirrorCurrent(watchTarget);
					} catch {
						watchFailures += 1;
					}
					try {
						await assertMirrorCurrent(realTarget);
					} catch {
						realFailures += 1;
					}
				}

				// Real synchronous mirror must pass all 20/20.
				expect(realFailures).toBe(0);
				// Negative control MUST fail assertion (a) at least once (both docs and revision staleness observed).
				expect(watchFailures).toBe(total);
				expect(watchDocStale).toBe(total);
				expect(watchRevisionStale).toBe(total);
			} finally {
				realMirror.detach();
				await watchMirror.stop();
				commits.detach();
				await fixture.close();
			}
		}

		// Part 2: Zero-await watch listener (updates synchronously inside Watch.#drain()'s microtask).
		// Documents exact microtask ordering in durable:
		// - At `observeCommits()` (M1, before Watch.#drain()'s M2), zero-await watch is stale 20/20 while
		//   ConversationMirror (updated synchronously at adoption T0) is current 20/20.
		// - By `await configure()` resolution (M7), Watch.#drain() (M2) has already run because Writer.#publish
		//   calls part.publish() before part.settle.resolve(), so a zero-await watch catches up before M7.
		{
			const fixture = await openFixture();
			const watchMirror = await WatchFedMirror.attach(fixture.conversation);
			const realMirror = await ConversationMirror.attach(
				fixture.harness,
				fixture.conversation.id,
				BACKGROUND_CONTEXT,
			);

			let staleAtObserveCommitsWatch = 0;
			let staleAtObserveCommitsReal = 0;
			let staleAfterConfigureWatch = 0;
			let latestExpected: string | undefined;

			const commitObs = fixture.harness.observeCommits({
				advance() {
					if (latestExpected === undefined) return;
					if (watchMirror.view.docs["pi.agent"]?.instructions !== latestExpected) {
						staleAtObserveCommitsWatch += 1;
					}
					if (realMirror.agent?.instructions !== latestExpected) {
						staleAtObserveCommitsReal += 1;
					}
				},
				end() {},
			});

			try {
				for (let index = 0; index < total; index += 1) {
					latestExpected = `zero-await-${index}`;
					await fixture.conversation.configure({ instructions: latestExpected }, BACKGROUND_CONTEXT);
					if (watchMirror.view.docs["pi.agent"]?.instructions !== latestExpected) {
						staleAfterConfigureWatch += 1;
					}
				}

				expect(staleAtObserveCommitsReal).toBe(0);
				expect(staleAtObserveCommitsWatch).toBe(total);
				expect(staleAfterConfigureWatch).toBe(0);
			} finally {
				commitObs.detach();
				realMirror.detach();
				await watchMirror.stop();
				await fixture.close();
			}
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
