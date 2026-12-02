import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { assistantMsg, userMsg } from "../../utilities.ts";
import { createHarness, getMessageText, type Harness, seedTwoTurns } from "../harness.ts";

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((promiseResolve) => {
		resolve = promiseResolve;
	});
	return { promise, resolve };
}

describe("issue #9178: tree navigation during manual compaction", () => {
	let harness: Harness | undefined;

	afterEach(() => harness?.cleanup());

	it("rejects navigation before the active leaf can change", async () => {
		const compactionStarted = createDeferred();
		const compactionReleased = createDeferred();

		harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await compactionReleased.promise;
						return {
							compaction: {
								summary: "summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});

		await harness.seedMessages([
			userMsg("first user"),
			assistantMsg("first assistant"),
			userMsg("second user"),
			assistantMsg("second assistant"),
		]);
		const { entries: seeded, leafId: originalLeafId } = await harness.session.getSessionEntries();
		const navigationTarget = seeded.find(
			(entry) => entry.type === "message" && getMessageText(entry.message) === "first assistant",
		);
		if (!navigationTarget || !originalLeafId) throw new Error("Missing seeded tree entries");

		const compactionPromise = harness.session.compact();
		await Promise.race([compactionStarted.promise, compactionPromise]);

		expect(harness.session.isCompacting).toBe(true);
		try {
			await expect(harness.session.navigateTree(navigationTarget.id, { summarize: false })).rejects.toThrow(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
			expect(await harness.session.getSessionLeafId()).toBe(originalLeafId);
		} finally {
			compactionReleased.resolve();
		}
		await compactionPromise;

		const { entries } = await harness.session.getSessionEntries();
		expect(entries.at(-1)).toMatchObject({
			type: "compaction",
			parentId: originalLeafId,
		});
		expect((await harness.session.getMessages()).map(getMessageText)).toContain("second assistant");
	});

	it("rejects a second navigation while the first is waiting", async () => {
		const navigationStarted = createDeferred();
		const navigationReleased = createDeferred();
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", async () => {
						navigationStarted.resolve();
						await navigationReleased.promise;
					});
				},
			],
		});

		harness.setResponses([fauxAssistantMessage("first assistant"), fauxAssistantMessage("second assistant")]);
		const {
			firstUserId: secondTargetId,
			firstAssistantId: firstTargetId,
			leafId: originalLeafId,
		} = await seedTwoTurns(harness.session, "first user", "second user");

		const firstNavigation = harness.session.navigateTree(firstTargetId, { summarize: false });
		await Promise.race([navigationStarted.promise, firstNavigation]);

		const secondNavigation = harness.session.navigateTree(secondTargetId, { summarize: false });
		// Observe rejection while the durable leaf is read; assert it below after unblocking the hook.
		void secondNavigation.catch(() => {});
		try {
			expect(await harness.session.getSessionLeafId()).toBe(originalLeafId);
		} finally {
			navigationReleased.resolve();
			await firstNavigation;
		}

		await expect(secondNavigation).rejects.toThrow(
			"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
		);
		expect(await harness.session.getSessionLeafId()).toBe(firstTargetId);
	});
});
