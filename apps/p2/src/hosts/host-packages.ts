// The host packages of p2's facets: the modules a facet shares with its host as instances, by specifier. Apart from
// plugins.ts (the server's plugin component, which builds with esbuild) so the worker entry imports only these: a
// worker loads neither esbuild nor the server's API.
import * as piAi from "@vertebral/pi-ai";
import * as anthropicMessages from "@vertebral/pi-ai/api/anthropic-messages.lazy";
import * as googleGenerativeAi from "@vertebral/pi-ai/api/google-generative-ai.lazy";
import * as openaiCompletions from "@vertebral/pi-ai/api/openai-completions.lazy";
import * as openaiResponses from "@vertebral/pi-ai/api/openai-responses.lazy";
import * as piAiModels from "@vertebral/pi-ai/models";
import * as allProviders from "@vertebral/pi-ai/providers/all";
import * as fauxProvider from "@vertebral/pi-ai/providers/faux";
import * as radiusProvider from "@vertebral/pi-ai/providers/radius";
import * as radiusConfig from "@vertebral/pi-ai/providers/radius-config";
import * as piCodemode from "@vertebral/pi-codemode";
import * as piDurable from "@vertebral/pi-durable";
import * as durableCodemode from "@vertebral/pi-durable/codemode";
import * as durableEnv from "@vertebral/pi-durable/env";
import * as durableEnvNode from "@vertebral/pi-durable/env/node";
import * as durableImagesFit from "@vertebral/pi-durable/images/fit";
import * as durableToolSearch from "@vertebral/pi-durable/tool-search";
import * as durableTools from "@vertebral/pi-durable/tools";
import * as piEnv from "@vertebral/pi-env";
import * as piMcp from "@vertebral/pi-mcp";
import * as piMcpOauth from "@vertebral/pi-mcp/oauth";
import * as piSchema from "@vertebral/pi-schema";
import * as schemaFormats from "@vertebral/pi-schema/formats";
import * as piTui from "@vertebral/pi-tui";
import * as ws from "ws";
import * as yaml from "yaml";
import * as api from "../api/v1/index.ts";
import * as apiNode from "../api/v1/node.ts";
import * as apiWorker from "../api/v1/worker.ts";

/** The packages a facet shares with its host as instances (never bundled into a plugin's script), by specifier. */
export const SHARED_PACKAGES = {
	"@vertebral/pi-ai": piAi,
	"@vertebral/pi-ai/api/anthropic-messages.lazy": anthropicMessages,
	"@vertebral/pi-ai/api/google-generative-ai.lazy": googleGenerativeAi,
	"@vertebral/pi-ai/api/openai-completions.lazy": openaiCompletions,
	"@vertebral/pi-ai/api/openai-responses.lazy": openaiResponses,
	"@vertebral/pi-ai/models": piAiModels,
	"@vertebral/pi-ai/providers/all": allProviders,
	"@vertebral/pi-ai/providers/faux": fauxProvider,
	"@vertebral/pi-ai/providers/radius": radiusProvider,
	"@vertebral/pi-ai/providers/radius-config": radiusConfig,
	"@vertebral/pi-codemode": piCodemode,
	"@vertebral/pi-durable": piDurable,
	"@vertebral/pi-durable/codemode": durableCodemode,
	"@vertebral/pi-durable/env": durableEnv,
	"@vertebral/pi-durable/env/node": durableEnvNode,
	"@vertebral/pi-durable/tool-search": durableToolSearch,
	"@vertebral/pi-durable/tools": durableTools,
	"@vertebral/pi-env": piEnv,
	"@vertebral/pi-mcp": piMcp,
	"@vertebral/pi-mcp/oauth": piMcpOauth,
	"@vertebral/pi-schema": piSchema,
	"@vertebral/pi-schema/formats": schemaFormats,
	ws,
	yaml,
};

/**
 * The host packages of worker facets (pi-tui too: file completion ranks as pi-tui's autocomplete does; Durable's image
 * fitting, with the worker's processor `WorkerParts.images`).
 */
export const WORKER_PACKAGES = {
	"@p2/app/v1": api,
	"@p2/app/v1/node": apiNode,
	"@p2/app/v1/worker": apiWorker,
	"@vertebral/pi-durable/images/fit": durableImagesFit,
	"@vertebral/pi-tui": piTui,
	...SHARED_PACKAGES,
};
