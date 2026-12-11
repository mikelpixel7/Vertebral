import { expect, it } from "vitest";
import { getBuiltinModel } from "../src/providers/all.ts";
import { TEST_ZAI_CODING_CN_VISION_MODEL } from "./model-fixtures.ts";

it("exposes a vision-capable GLM model on the China Coding Plan catalog", () => {
	// GLM-4.6V was retired from the China Coding Plan catalogue. GLM-5.3-Flash is the
	// current vision-capable entry and pins the same coding-plan baseUrl and `zai`
	// compat flags the old 4.6V fixture covered.
	const model = getBuiltinModel("zai-coding-cn", TEST_ZAI_CODING_CN_VISION_MODEL);

	expect(model).toMatchObject({
		id: TEST_ZAI_CODING_CN_VISION_MODEL,
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	expect(getBuiltinModel("zai", "glm-5.2").cost).toEqual({
		input: 1.4,
		output: 4.4,
		cacheRead: 0.26,
		cacheWrite: 0,
	});
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		expect(getBuiltinModel(provider, "glm-5.3").cost).toEqual({
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		});
	}
});

it("keeps zero costs for Coding Plan models without a matching API price", () => {
	const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	// The China Coding Plan no longer lists any `-highspeed` variant, so the previous
	// `for (provider of ["zai", "zai-coding-cn"])` loop cannot be kept as written. The
	// zero-cost rule stays covered on both high-speed models that still exist.
	expect(getBuiltinModel("zai", "glm-5.2-highspeed").cost).toEqual(zeroCost);
	expect(getBuiltinModel("zai", "glm-5.3-highspeed").cost).toEqual(zeroCost);
});
