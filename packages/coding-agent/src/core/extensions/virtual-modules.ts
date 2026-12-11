import * as bundledPiAgentCore from "@vertebral/pi-agent-core";
import * as bundledPiAiModels from "@vertebral/pi-ai/models";
import * as bundledPiAiOauth from "@vertebral/pi-ai/oauth";
import * as bundledPiAiProviders from "@vertebral/pi-ai/providers/all";
import * as bundledPiTui from "@vertebral/pi-tui";
import * as bundledTypebox from "typebox";
import * as bundledTypeboxCompile from "typebox/compile";
import * as bundledTypeboxValue from "typebox/value";
// This import is safe because loader.ts exports are not re-exported from index.ts.
// Extensions can therefore import from @vertebral/cli (or the legacy @vertebral/pi-coding-agent alias).
import * as bundledPiCodingAgent from "../../index.ts";
import * as bundledPiAiExtensionView from "./pi-ai-extension-view.ts";

/** Modules available to extensions in source and compiled binary runtimes. */
export const VIRTUAL_MODULES: Record<string, unknown> = {
	typebox: bundledTypebox,
	"typebox/compile": bundledTypeboxCompile,
	"typebox/value": bundledTypeboxValue,
	"@sinclair/typebox": bundledTypebox,
	"@sinclair/typebox/compile": bundledTypeboxCompile,
	"@sinclair/typebox/value": bundledTypeboxValue,
	"@vertebral/pi-agent-core": bundledPiAgentCore,
	"@vertebral/pi-tui": bundledPiTui,
	// Extensions resolve the pi-ai root to the compat entrypoint (a strict
	// superset of the core entrypoint) plus TypeBox's Type, Static and TSchema:
	// existing extensions using the old global API and pi-ai's former TypeBox
	// re-exports keep working.
	"@vertebral/pi-ai": bundledPiAiExtensionView,
	"@vertebral/pi-ai/compat": bundledPiAiExtensionView,
	"@vertebral/pi-ai/models": bundledPiAiModels,
	"@vertebral/pi-ai/oauth": bundledPiAiOauth,
	"@vertebral/pi-ai/providers/all": bundledPiAiProviders,
	"@vertebral/cli": bundledPiCodingAgent,
	"@vertebral/pi-coding-agent": bundledPiCodingAgent,
	// Legacy upstream specifiers. Extensions written against earendil-works/pi import
	// these names; they must keep resolving even though this workspace owns the
	// @vertebral scope now.
	"@earendil-works/pi-agent-core": bundledPiAgentCore,
	"@earendil-works/pi-tui": bundledPiTui,
	"@earendil-works/pi-ai": bundledPiAiExtensionView,
	"@earendil-works/pi-ai/compat": bundledPiAiExtensionView,
	"@earendil-works/pi-ai/models": bundledPiAiModels,
	"@earendil-works/pi-ai/oauth": bundledPiAiOauth,
	"@earendil-works/pi-ai/providers/all": bundledPiAiProviders,
	"@earendil-works/pi-coding-agent": bundledPiCodingAgent,
	"@mariozechner/pi-agent-core": bundledPiAgentCore,
	"@mariozechner/pi-tui": bundledPiTui,
	"@mariozechner/pi-ai": bundledPiAiExtensionView,
	"@mariozechner/pi-ai/compat": bundledPiAiExtensionView,
	"@mariozechner/pi-ai/models": bundledPiAiModels,
	"@mariozechner/pi-ai/oauth": bundledPiAiOauth,
	"@mariozechner/pi-ai/providers/all": bundledPiAiProviders,
	"@mariozechner/pi-coding-agent": bundledPiCodingAgent,
};
