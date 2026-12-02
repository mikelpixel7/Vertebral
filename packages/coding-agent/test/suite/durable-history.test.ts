import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, onTestFinished } from "vitest";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function user(content: string) {
	return { role: "user", content, timestamp: 0 } as const;
}

async function reopenFork(harness: Harness, index: SessionManager) {
	harness.session.dispose();
	await harness.session.waitForDisposed();
	const { session } = await createAgentSession({
		cwd: harness.tempDir,
		agentDir: harness.tempDir,
		model: harness.getModel(),
		resourceLoader: createTestResourceLoader(),
		sessionManager: index,
	});
	onTestFinished(async () => {
		session.dispose();
		await session.waitForDisposed();
	});
	return session;
}

describe("durable history IDs", () => {
	it("navigates to another indexed branch but forks only visible entries, including past the mirror window", async () => {
		const harness = await createHarness();
		onTestFinished(() => harness.cleanup());
		const { session, tempDir } = harness;
		await harness.seedMessages(Array.from({ length: 108 }, (_, i) => user(`prompt ${i}`)));
		const selections = await session.getUserMessagesForForking();
		expect(selections).toHaveLength(108);
		const original = await session.getSessionEntries();
		expect(session.messages.some((message) => getMessageText(message) === "prompt 2")).toBe(false);

		const id = selections[107]!.entryId;
		await session.navigateTree(selections[105]!.entryId);
		expect(await session.getSessionLeafId()).toBe(selections[104]!.entryId);
		const forkIndex = SessionManager.inMemory(tempDir);
		await expect(session.forkDurableHistory(id, "before", forkIndex)).rejects.toThrow(
			`Invalid entry ID for forking: ${id}`,
		);
		await expect(session.forkDurableHistory(id, "at", forkIndex)).rejects.toThrow(
			`Invalid entry ID for forking: ${id}`,
		);
		expect(forkIndex.getDurableLocation()).toBeUndefined();
		expect(await session.navigateTree(id)).toEqual({
			cancelled: false,
			editorText: "prompt 107",
			summaryEntry: undefined,
		});
		expect(await session.getSessionLeafId()).toBe(selections[106]!.entryId);

		const olderId = selections[2]!.entryId;
		expect(await session.forkDurableHistory(olderId, "before", forkIndex)).toBe("prompt 2");
		const reopened = await reopenFork(harness, forkIndex);
		expect(await reopened.getSessionEntries()).toEqual({
			entries: original.entries.slice(0, 2),
			leafId: selections[1]!.entryId,
		});
		await expect(reopened.navigateTree(id)).rejects.toThrow(`Entry ${id} not found`);
	});

	it("reopens an intentionally empty fork before the first durable record", async () => {
		const harness = await createHarness();
		onTestFinished(() => harness.cleanup());
		await harness.seedMessages([user("root prompt")]);
		const { session, tempDir } = harness;
		const id = (await session.getUserMessagesForForking())[0]!.entryId;
		const index = SessionManager.inMemory(tempDir);
		expect(await session.forkDurableHistory(id, "before", index)).toBe("root prompt");
		expect(index.getDurableLocation()?.active).toBeDefined();
		const reopened = await reopenFork(harness, index);
		expect(await reopened.getSessionEntries()).toEqual({ entries: [], leafId: null });
		expect(reopened.messages).toEqual([]);
	});

	it("rejects before-fork on a compaction marker that contributes a model-facing user message", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => ({
						entries: [{ type: "compaction", summary: "handoff", firstKeptEntryId: null }],
					}));
				},
			],
		});
		onTestFinished(() => harness.cleanup());
		harness.setResponses([fauxAssistantMessage("reply")]);
		const { session, tempDir } = harness;
		await session.prompt("actual user prompt");
		await session.waitForIdle();
		const original = await session.getSessionEntries();
		const marker = original.entries.find(({ type }) => type === "compaction");
		if (!marker) throw new Error("Expected a durable compaction marker");
		const index = SessionManager.inMemory(tempDir);
		await expect(session.forkDurableHistory(marker.id, "before", index)).rejects.toThrow(
			`Invalid entry ID for forking: ${marker.id}`,
		);
		expect(index.getDurableLocation()).toBeUndefined();
		expect(await session.getSessionEntries()).toEqual(original);
	});
});
