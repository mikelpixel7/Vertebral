import { fauxAssistantMessage, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const COPILOT_413 = 'github-copilot API error (413): {"message":"failed to parse request","code":""}';
const REQUEST_LIMIT = 32 * 1024 * 1024;
const RECENT_PROMPT = "Continue the task using the recent notes.";

async function seedImageHistory(harness: Harness, imageData: string): Promise<void> {
	const timestamp = Date.now() - 10_000;
	const model = harness.getModel();
	const identity = { provider: model.provider, api: model.api, model: model.id };
	await harness.seedMessages([
		{ role: "user", content: "Review the old images", timestamp },
		{
			...fauxAssistantMessage(fauxToolCall("read", { path: "old-images" }, { id: "read-images" }), {
				stopReason: "toolUse",
				timestamp,
			}),
			...identity,
		},
		{
			role: "toolResult",
			toolCallId: "read-images",
			toolName: "read",
			content: Array.from(
				{ length: 89 },
				(): ImageContent => ({ type: "image", mimeType: "image/png", data: imageData }),
			),
			isError: false,
			timestamp,
		},
		{ ...fauxAssistantMessage("Finished reviewing the old images", { timestamp }), ...identity },
		// The old images sit outside the default 20k-token retained tail.
		{ role: "user", content: `Recent task notes: ${"x".repeat(80_000)}`, timestamp },
		{ ...fauxAssistantMessage("Ready to continue", { timestamp }), ...identity },
	]);
}

describe("Copilot request-size overflow recovery", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("compacts an image-heavy history and retries after the real 413", async () => {
		const harness = await createHarness({
			provider: "github-copilot",
			models: [{ id: "faux-copilot", contextWindow: 1_000_000 }],
		});
		harnesses.push(harness);
		// Synthetic base64 only; no image decoding or network calls are involved.
		await seedImageHistory(harness, "A".repeat(384 * 1024));
		harness.setResponses([
			(context) => {
				expect(Buffer.byteLength(JSON.stringify(context))).toBeGreaterThan(REQUEST_LIMIT);
				// Throwing produces the zero-usage error seen in the affected session.
				throw new Error(COPILOT_413);
			},
			// The overflow recovery summarization runs on the compacted, image-free context.
			() => fauxAssistantMessage("The old images have been reviewed. Continue with the recent task."),
			(context) => {
				// The retried request no longer carries the images, so it stays under the byte limit.
				expect(JSON.stringify(context)).not.toContain('"type":"image"');
				expect(context.messages.map(getMessageText).join("\n")).toContain("The old images have been reviewed.");
				return fauxAssistantMessage("Continued after compaction");
			},
		]);

		await harness.session.prompt(RECENT_PROMPT);
		await harness.session.waitForIdle();

		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("compaction_start")).toEqual([{ type: "compaction_start", reason: "overflow" }]);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: true,
		});
		// The session continued to a final answer instead of dying on the 413.
		expect(await harness.session.getLastAssistantText()).toBe("Continued after compaction");
	});
});
