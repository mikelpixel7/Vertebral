import { Agent, type AgentOptions } from "@earendil-works/pi-agent-core";
import { AgentSession, type AgentSessionConfig, markRuntimeStreamFunction } from "../../src/core/agent-session.ts";
import type { DurableHost } from "../../src/core/durable/host.ts";

// AgentSession still requires an Agent for settings and standalone summary streams.
// Fail fast if a fixture accidentally falls back to its legacy run loop.
class NonRunningAgent extends Agent {
	override async prompt(): Promise<never> {
		throw new Error("Durable fixture attempted to prompt the legacy Agent");
	}

	override async continue(): Promise<never> {
		throw new Error("Durable fixture attempted to continue the legacy Agent");
	}
}

/** Construct a session whose only run and transcript owner is the supplied durable host. */
export function createDurableAgentSession(
	config: Omit<AgentSessionConfig, "agent" | "durable"> & { durable: DurableHost },
	summaryStream?: AgentOptions["streamFn"],
) {
	const runtimeStream = config.modelRuntime.streamSimple.bind(config.modelRuntime);
	markRuntimeStreamFunction(runtimeStream, config.modelRuntime);
	return new AgentSession({ ...config, agent: new NonRunningAgent({ streamFn: summaryStream ?? runtimeStream }) });
}
