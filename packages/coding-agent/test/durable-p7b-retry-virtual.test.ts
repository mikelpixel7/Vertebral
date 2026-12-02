// Behavioural proofs for P7b durable retry and virtual-model routing (proofs 1-5 + printed retried turn event ordering).
import {
	fauxAssistantMessage,
	fauxProvider,
	type Model,
	type Provider,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

describe("P7b durable retry and virtual-model routing (behavioural proofs)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("proof 1: retries failing provider calls up to configured maxRetries, emits attempt+error events, and prints retried turn event order", async () => {
		const retryOrder: string[] = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "message_start" || event.type === "message_end") {
				retryOrder.push(`${event.type}:${event.message.role}`);
			} else if (event.type === "agent_end") {
				retryOrder.push(`agent_end:willRetry=${event.willRetry}`);
			} else if (event.type === "auto_retry_start") {
				retryOrder.push(`auto_retry_start:attempt=${event.attempt}:error=${event.errorMessage}`);
			} else if (event.type === "auto_retry_end") {
				retryOrder.push(`auto_retry_end:success=${event.success}:attempt=${event.attempt}`);
			} else if (event.type !== "conversation_update" && event.type !== "message_update") {
				retryOrder.push(event.type);
			}
		});

		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error_1" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error_2" }),
			fauxAssistantMessage("recovered on third call"),
		]);

		await harness.session.prompt("retry until success");
		await harness.session.waitForIdle();

		console.log("P7B_RETRIED_TURN_EVENT_ORDER:", JSON.stringify(retryOrder));

		// 1 initial attempt + 2 retries = 3 provider calls.
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([
			{ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: "overloaded_error_1" },
			{ type: "auto_retry_start", attempt: 2, maxAttempts: 2, delayMs: 2, errorMessage: "overloaded_error_2" },
		]);
		expect(harness.eventsOfType("auto_retry_end")).toEqual([{ type: "auto_retry_end", success: true, attempt: 2 }]);
		expect(harness.session.isRetrying).toBe(false);

		// Also verify exhaustion reaches 1 + maxRetries calls and emits failure.
		const exhausted = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		harnesses.push(exhausted);
		exhausted.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_1" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_2" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_3" }),
		]);

		await exhausted.session.prompt("exhaust retries");
		await exhausted.session.waitForIdle();

		expect(exhausted.faux.state.callCount).toBe(3);
		expect(exhausted.eventsOfType("auto_retry_start").map((e) => [e.attempt, e.errorMessage])).toEqual([
			[1, "overloaded_1"],
			[2, "overloaded_2"],
		]);
		expect(exhausted.eventsOfType("auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: false, attempt: 2, finalError: "overloaded_3" },
		]);
	});

	it("proof 2: agent_end.willRetry is true on retryable failures and false on the final attempt", async () => {
		const recovered = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(recovered);
		recovered.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);

		await recovered.session.prompt("recover");
		await recovered.session.waitForIdle();

		expect(recovered.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, false]);

		const exhausted = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		harnesses.push(exhausted);
		exhausted.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		]);

		await exhausted.session.prompt("exhaust");
		await exhausted.session.waitForIdle();

		expect(exhausted.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, true, false]);
	});

	it("proof 3: abortRetry stops the retry loop and callCount stops growing", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 60 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("must not be called"),
			fauxAssistantMessage("must not be called either"),
		]);

		const sawRetryStart = new Promise<void>((resolve) => {
			const unsub = harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start") {
					unsub();
					resolve();
				}
			});
		});

		await harness.session.prompt("abort during retry sleep");
		await sawRetryStart;
		harness.session.abortRetry();

		expect(harness.session.isRetrying).toBe(false);
		expect(harness.eventsOfType("auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" },
		]);

		// Wait past the configured retry delay to prove durable's sleeping task does not fire a second attempt.
		await harness.session.waitForIdle();
		await new Promise((resolve) => setTimeout(resolve, 90));
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("proof 4: virtual-model routing sends the routed physical model id in the provider request body, including after a mid-session model change", async () => {
		const observedProviderModels: string[] = [];
		const observedPayloadModels: string[] = [];
		const observedReasons: string[] = [];

		const backing = fauxProvider({
			provider: "backing",
			models: [
				{ id: "fallback-direct", reasoning: true },
				{ id: "routed-alpha", reasoning: true },
				{ id: "routed-beta", reasoning: true },
			],
		});
		backing.setResponses([fauxAssistantMessage("alpha answer"), fauxAssistantMessage("beta answer")]);

		// Wrap backing provider so every provider call builds a request payload carrying `model.id` and invokes `onPayload`.
		const inspectingProvider: Provider = {
			...backing.provider,
			streamSimple: (model: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions) => {
				observedProviderModels.push(`${model.provider}/${model.id}`);
				const payload = { model: model.id, messages: context.messages };
				void options?.onPayload?.(payload, model);
				return backing.provider.streamSimple(model, context, options);
			},
		};

		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerProvider(inspectingProvider);
					pi.registerVirtualModel({
						provider: "router",
						id: "auto-v1",
						name: "Auto V1",
						thinkingLevels: ["low", "high"],
						route(request, ctx) {
							observedReasons.push(request.reason);
							const targetId = request.reason === "direct" ? "fallback-direct" : "routed-alpha";
							return { model: ctx.modelRegistry.find("backing", targetId)!, thinkingLevel: "high" };
						},
					});
					pi.registerVirtualModel({
						provider: "router",
						id: "auto-v2",
						name: "Auto V2",
						thinkingLevels: ["low", "high"],
						route(request, ctx) {
							observedReasons.push(request.reason);
							const targetId = request.reason === "direct" ? "fallback-direct" : "routed-beta";
							return { model: ctx.modelRegistry.find("backing", targetId)!, thinkingLevel: "low" };
						},
					});
					pi.on("before_provider_request", (event) => {
						const body = event.payload as { model?: string };
						if (body.model) observedPayloadModels.push(body.model);
					});
				},
			],
		});
		harnesses.push(harness);

		const runtime = harness.session.modelRuntime;
		await runtime.refresh({ allowNetwork: false });

		await harness.session.setModel(runtime.getModel("router", "auto-v1")!);
		await harness.session.prompt("first turn on v1");
		await harness.session.waitForIdle();

		// Mid-session model change to a different virtual model routing to a different physical model.
		await harness.session.setModel(runtime.getModel("router", "auto-v2")!);
		await harness.session.prompt("second turn on v2");
		await harness.session.waitForIdle();

		expect(observedReasons).toEqual(["user", "user"]);
		expect(observedProviderModels).toEqual(["backing/routed-alpha", "backing/routed-beta"]);
		expect(observedPayloadModels).toEqual(["routed-alpha", "routed-beta"]);
		expect(harness.session.model).toMatchObject({ provider: "router", id: "auto-v2" });
	});

	it("proof 5: no retry events fire on a non-retryable error", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
			fauxAssistantMessage("must not be called"),
		]);

		await harness.session.prompt("non-retryable");
		await harness.session.waitForIdle();

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		expect(harness.eventsOfType("auto_retry_end")).toEqual([]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([false]);
	});
});
