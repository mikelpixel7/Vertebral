// A session whose durable record a live writer holds must stay in the resume list with a marker naming the holder and
// the preview and count the record already holds. A claim whose pid is dead must behave exactly as it did before.

import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SessionInfo } from "../src/core/session-manager.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import {
	createFinishedDurableSession,
	dropWriterClaim,
	type FinishedDurableSession,
	LIVE_WRITER_PROMPT,
	loadSessionInfo,
	removeFinishedDurableSession,
	startForeignLiveProcess,
} from "./utilities/durable-live-writer.ts";

let finished: FinishedDurableSession | undefined;
let foreign: { pid: number; stop: () => void } | undefined;

afterEach(() => {
	if (finished) removeFinishedDurableSession(finished);
	finished = undefined;
	foreign?.stop();
	foreign = undefined;
});

beforeAll(() => {
	// The session selector reads the global theme and keybindings singletons.
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

async function renderSelectorRow(info: SessionInfo): Promise<string> {
	const keybindings = new KeybindingsManager();
	const selector = new SessionSelectorComponent(
		async () => [info],
		async () => [],
		() => {},
		() => {},
		() => {},
		() => {},
		{ keybindings },
	);
	// The list loads in the constructor's loadScope(); one macrotask turn settles it.
	await new Promise<void>((resolve) => setImmediate(resolve));
	return stripAnsi(selector.render(200).join("\n"));
}

describe("a durable session with a live writer", () => {
	it("stays listed with an in-use marker, the record's preview and count", async () => {
		finished = await createFinishedDurableSession();
		// A different process that is alive: a claim from another pi, not this process's own.
		foreign = await startForeignLiveProcess();
		dropWriterClaim(finished.recordDirectory, foreign.pid);

		const info = await loadSessionInfo(finished);
		expect(info).toBeDefined();

		expect(info.inUse).toEqual({ pid: foreign.pid });
		expect(info.messageCount).toBe(finished.messageCount);
		expect(info.firstMessage).toBe(LIVE_WRITER_PROMPT);
		expect(info.firstMessage).not.toBe("(no messages)");
		expect(info.allMessagesText).toContain("LIVE_WRITER_MARKER_4d2b");

		const row = await renderSelectorRow(info);
		expect(row).toContain(`[in use · PID ${foreign.pid}]`);
		expect(row).toContain(`${finished.messageCount} `);
	});

	it("leaves a claim this process holds alone, so a clone is not locked out of its own record", async () => {
		finished = await createFinishedDurableSession();
		// An RPC session clone opens a second session over the same record inside this process: the earlier claim has
		// this process's pid, and a live owner is never a stranger.
		dropWriterClaim(finished.recordDirectory, process.pid);

		const info = await loadSessionInfo(finished);
		expect(info.inUse).toBeUndefined();
		expect(info.messageCount).toBe(finished.messageCount);
		expect(info.firstMessage).toBe(LIVE_WRITER_PROMPT);

		const row = await renderSelectorRow(info);
		expect(row).not.toContain("[in use · PID");
	});
});

describe("a durable session whose writer claim is stale", () => {
	it("keeps no marker, its real preview and count, and adds no row text", async () => {
		finished = await createFinishedDurableSession();
		// A pid no process can hold: the claim is stale and must be ignored exactly as before.
		dropWriterClaim(finished.recordDirectory, 999_999);

		const info = await loadSessionInfo(finished);
		expect(info).toBeDefined();

		expect(info.inUse).toBeUndefined();
		expect(info.messageCount).toBe(finished.messageCount);
		expect(info.firstMessage).toBe(LIVE_WRITER_PROMPT);

		const row = await renderSelectorRow(info);
		expect(row).not.toContain("[in use · PID");
		expect(row).toContain(LIVE_WRITER_PROMPT);
	});
});

describe("selecting a session another pi is writing", () => {
	it("refuses in the picker with one line and leaves the list open", async () => {
		finished = await createFinishedDurableSession();
		foreign = await startForeignLiveProcess();
		dropWriterClaim(finished.recordDirectory, foreign.pid);
		const info = await loadSessionInfo(finished);
		expect(info.inUse).toEqual({ pid: foreign.pid });

		const selected: string[] = [];
		const keybindings = new KeybindingsManager();
		const selector = new SessionSelectorComponent(
			async () => [info],
			async () => [],
			(path) => selected.push(path),
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await new Promise<void>((resolve) => setImmediate(resolve));

		selector.getSessionList().handleInput("\r");

		expect(selected).toEqual([]);
		const screen = stripAnsi(selector.render(200).join("\n"));
		expect(screen).toContain(
			`That session is open in another Vertebral (PID ${foreign.pid}). Quit it there, or --resume once it exits.`,
		);
		expect(screen).toContain("[in use · PID");
	});
});
