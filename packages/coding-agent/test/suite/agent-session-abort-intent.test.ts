import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("AgentSession abort intent", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("derives aborted settlement from an abort after the answer", async () => {
		const ended = deferred();
		const release = deferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", async () => {
						ended.resolve();
						await release.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("answer already committed")]);

		const prompt = harness.session.prompt("start");
		await ended.promise;
		const abort = harness.session.abort();
		release.resolve();
		await Promise.all([prompt, abort]);

		expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
	});

	it("derives aborted settlement from an abort during post-run compaction", async () => {
		const compactionStarted = deferred();
		const release = deferred();
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 40_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 150 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await release.promise;
						return {
							compaction: {
								summary: "post-run compaction",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("z".repeat(152_000))]);

		const prompt = harness.session.prompt("start");
		await compactionStarted.promise;
		const abort = harness.session.abort();
		release.resolve();
		await Promise.all([prompt, abort]);
		await harness.session.waitForIdle();

		expect(harness.eventsOfType("compaction_start").at(-1)?.reason).toBe("threshold");
		expect(harness.eventsOfType("compaction_end").at(-1)?.aborted).toBe(true);
		expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
	});
});
