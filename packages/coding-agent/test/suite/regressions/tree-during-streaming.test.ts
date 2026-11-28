import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createHarness } from "../harness.ts";

describe("tree navigation during an active response", () => {
	it("rejects navigation without changing the active leaf", async () => {
		const harness = await createHarness();
		let navigationResult: unknown;
		let leafUnchanged = false;

		try {
			harness.setResponses([fauxAssistantMessage("first response")]);
			await harness.session.prompt("first");
			await harness.session.waitForIdle();
			const targetId = harness.session.activeLeafId;
			if (targetId === null) throw new Error("No durable leaf after the first response");

			// Navigate from inside the response factory, while the run is active.
			harness.setResponses([
				async () => {
					const activeLeafId = harness.session.activeLeafId;
					navigationResult = await harness.session
						.navigateTree(targetId, { summarize: false })
						.catch((error) => error);
					leafUnchanged =
						activeLeafId !== null && activeLeafId !== targetId && harness.session.activeLeafId === activeLeafId;
					return fauxAssistantMessage("response");
				},
			]);
			await harness.session.prompt("second");
			await harness.session.waitForIdle();

			expect(navigationResult).toEqual(
				new Error("Wait for the current response to finish before navigating the session tree."),
			);
			expect(leafUnchanged).toBe(true);
		} finally {
			harness.cleanup();
		}
	});
});
