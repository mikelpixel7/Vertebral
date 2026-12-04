import { APP_NAME } from "../config.ts";
import { describeDurableLockedError } from "../core/durable/storage-lock.ts";
import { configureHttpDispatcher } from "../core/http-dispatcher.ts";

/**
 * How the CLI answers a startup rejection, or undefined when Node's own crash is the answer.
 *
 * A session whose durable record another pi is writing cannot be opened, and that is a refusal a user can act on:
 * one line and exit 2, not an uncaught lock error with a stack trace. Every other startup failure keeps the default
 * uncaught-error path (stack trace, exit 1).
 */
export function describeStartupRefusal(error: unknown): { message: string; exitCode: number } | undefined {
	const locked = describeDurableLockedError(error);
	return locked === undefined ? undefined : { message: locked.message, exitCode: 2 };
}

export function setupCli(): void {
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
	process.emitWarning = (() => {}) as typeof process.emitWarning;

	// Configure undici before provider SDKs issue requests. Settings are applied
	// once SettingsManager has loaded global/project configuration.
	configureHttpDispatcher();

	// `pi --session <id>` and the startup picker open the runtime without a try/catch around it, so a refused open
	// arrives here as an unhandled rejection. Only that refusal is mapped; every other rejection is thrown back in the
	// next tick, so unrelated startup crashes still print their stack and exit 1 exactly as they did.
	process.on("unhandledRejection", (reason) => {
		const refusal = describeStartupRefusal(reason);
		if (refusal === undefined) {
			process.nextTick(() => {
				throw reason;
			});
			return;
		}
		console.error(refusal.message);
		process.exit(refusal.exitCode);
	});
}
