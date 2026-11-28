import { Agent } from "@earendil-works/pi-agent-core";
import { fauxProvider, type RegisterFauxProviderOptions } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { type DurableHostOptions, openDurableHost } from "../../src/core/durable/host.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { attachConversationCommitCounter } from "./mirror-probe.ts";

export async function createDurableSession(options?: {
	faux?: RegisterFauxProviderOptions;
	tools?: DurableHostOptions["toolDefinitions"];
	codemode?: boolean;
	extensions?: Parameters<typeof createTestExtensionsResult>[0];
}) {
	const faux = fauxProvider(options?.faux);
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const model = faux.getModel();
	const cwd = process.cwd();
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	const host = await openDurableHost({
		cwd,
		settingsManager,
		model,
		modelRuntime,
		storage: new MemoryStorage(),
		toolDefinitions: options?.tools,
		codemode: options?.codemode,
	});
	if (!host) throw Error("expected durable host");
	const session = new AgentSession({
		agent: new Agent({ streamFn: modelRuntime.streamSimple.bind(modelRuntime), initialState: { model } }),
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
		resourceLoader: createTestResourceLoader({
			extensionsResult: await createTestExtensionsResult(options?.extensions ?? []),
		}),
		cwd,
		modelRuntime,
		durable: host,
	});
	const conversationId = host.conversation.id;
	const commits = attachConversationCommitCounter(host.harness, conversationId);
	return {
		...host,
		conversationId,
		commits,
		session,
		model,
		faux,
		async dispose() {
			commits.detach();
			session.dispose();
			await host.close();
		},
	};
}
