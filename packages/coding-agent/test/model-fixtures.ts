import { getModel } from "@earendil-works/pi-ai/compat";

/**
 * Single source of truth for the catalog model ids that coding-agent test
 * fixtures pin to.
 *
 * Tests must not hardcode a catalog id. The catalogue in
 * `packages/ai/src/providers/data/` is regenerated from upstream and models are
 * retired regularly, so a hardcoded literal rots silently until `tsc` fails in
 * dozens of places at once. v1.8.1 shipped exactly that: 34 test sites still
 * asked for the retired `claude-sonnet-4-5`.
 *
 * `getModel()` is generic over the committed catalogue, so every constant here is
 * compiler-checked. When a model is retired this file alone stops compiling and
 * names the replacement to pick.
 */

/**
 * General-purpose Anthropic fixture model.
 *
 * Capabilities the coding-agent session tests depend on, and that a replacement
 * must keep: vision input (`text` + `image`), extended thinking, prompt caching
 * and tool use.
 */
export const TEST_ANTHROPIC_MODEL = "claude-sonnet-5-5";

/**
 * Compile-time drift guard.
 *
 * `getModel` only accepts ids present in the committed catalogue, so this call
 * fails type-checking the moment `TEST_ANTHROPIC_MODEL` names a retired model.
 * Kept as an exported const (instead of relying only on the call sites) so the
 * breakage is reported here, once, rather than at every fixture.
 */
export const testAnthropicModel = getModel("anthropic", TEST_ANTHROPIC_MODEL);
