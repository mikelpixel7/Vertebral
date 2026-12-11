import { getModel } from "../src/compat.ts";

/**
 * Single source of truth for the catalog model ids that `packages/ai` tests pin
 * to.
 *
 * Same contract as `packages/coding-agent/test/model-fixtures.ts`: ids live here,
 * never inline in a test, and `getModel()` type-checks them against the committed
 * catalogue so a retirement breaks compilation in this one file.
 *
 * The two fixture files are deliberately separate. `@earendil-works/pi-ai` must
 * not import coding-agent test code — that would invert the package dependency
 * and add an edge the repo's entry-graph and relative-import checks reject — so
 * each package carries its own compiler-anchored card.
 */

/**
 * General-purpose Anthropic fixture model: vision input, extended thinking,
 * prompt caching and tool use.
 */
export const TEST_ANTHROPIC_MODEL = "claude-sonnet-5-5";

/**
 * Anthropic model that still uses *budget-based* thinking
 * (`compat.forceAdaptiveThinking` is not set), i.e. the pre-adaptive
 * `thinking: { type: "enabled", budget_tokens }` path in
 * `src/api/anthropic-messages.ts`. The 4.5 generation is the last budget-based
 * family; 4.6+ and 5.x are adaptive.
 */
export const TEST_ANTHROPIC_BUDGET_THINKING_MODEL = "claude-opus-4-5";

/**
 * Anthropic model offering neither the `xhigh` nor the `max` thinking level,
 * used to assert the 4.5 generation does not get the extended levels.
 */
export const TEST_ANTHROPIC_NO_EXTENDED_LEVELS_MODEL = "claude-opus-4-5";

/**
 * OpenRouter Gemini flash-tier model. Must keep a ~1M context window and report
 * cache read/write costs — the total-tokens, context-overflow and cache-write
 * repro tests assert all three.
 */
export const TEST_OPENROUTER_GEMINI_FLASH_MODEL = "google/gemini-2.5-flash-lite";

/** Z.ai China Coding Plan model with vision input (`text` + `image`). */
export const TEST_ZAI_CODING_CN_VISION_MODEL = "glm-5.3-flash";

/** Baseten-hosted GLM model that is text-only. */
export const TEST_BASETEN_GLM_TEXT_MODEL = "zai-org/GLM-5.2";

/** Baseten-hosted GLM 5.3 fast variant, which is vision-capable. */
export const TEST_BASETEN_GLM_VISION_FAST_MODEL = "zai-org/GLM-5.3-Fast";

// Compile-time drift guards: each call fails type-checking if the id above is no
// longer in the committed catalogue, so a retirement surfaces here once.
export const testAnthropicModel = getModel("anthropic", TEST_ANTHROPIC_MODEL);
export const testAnthropicBudgetThinkingModel = getModel("anthropic", TEST_ANTHROPIC_BUDGET_THINKING_MODEL);
export const testAnthropicNoExtendedLevelsModel = getModel("anthropic", TEST_ANTHROPIC_NO_EXTENDED_LEVELS_MODEL);
export const testOpenRouterGeminiFlashModel = getModel("openrouter", TEST_OPENROUTER_GEMINI_FLASH_MODEL);
export const testZaiCodingCnVisionModel = getModel("zai-coding-cn", TEST_ZAI_CODING_CN_VISION_MODEL);
export const testBasetenGlmTextModel = getModel("baseten", TEST_BASETEN_GLM_TEXT_MODEL);
export const testBasetenGlmVisionFastModel = getModel("baseten", TEST_BASETEN_GLM_VISION_FAST_MODEL);
