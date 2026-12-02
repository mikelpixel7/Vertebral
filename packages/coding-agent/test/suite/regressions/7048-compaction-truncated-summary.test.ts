import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

async function seedCompactableSession(harness: Harness): Promise<void> {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const now = Date.now();
	const user = {
		role: "user" as const,
		content: "message to compact",
		timestamp: now - 1000,
	};
	const model = harness.getModel();
	const assistant: AssistantMessage = {
		...fauxAssistantMessage("assistant response to compact", { timestamp: now - 500 }),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 100,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	await harness.seedMessages([user, assistant]);
}

describe("#7048 truncated compaction summaries", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("does not persist a length-limited summary", async () => {
		harness = await createHarness();
		await seedCompactableSession(harness);
		harness.setResponses([fauxAssistantMessage("partial summar", { stopReason: "length" })]);

		await expect(harness.session.compact()).rejects.toThrow("generation hit the token cap");
		const { entries } = await harness.session.getSessionEntries();
		expect(entries.filter((entry) => entry.type === "compaction")).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(1);
	});
});
