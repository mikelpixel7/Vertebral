// The refusal for a record another pi holds is mapped in one place and raised before a session switch tears anything
// down, so the interactive picker can return to its list and `--session` can exit 2 with one line.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertDurableSessionUnlocked } from "../src/core/durable/resume-reader.ts";
import {
	DurableStorageLockedError,
	describeDurableLockedError,
	lockDurableStorage,
} from "../src/core/durable/storage-lock.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import {
	createFinishedDurableSession,
	dropWriterClaim,
	type FinishedDurableSession,
	removeFinishedDurableSession,
	startForeignLiveProcess,
} from "./utilities/durable-live-writer.ts";

const LOCKED_MESSAGE = (pid: number) =>
	`That session is open in another Vertebral (PID ${pid}). Quit it there, or --resume once it exits.`;

let finished: FinishedDurableSession | undefined;
let foreign: { pid: number; stop: () => void } | undefined;

afterEach(() => {
	if (finished) removeFinishedDurableSession(finished);
	finished = undefined;
	foreign?.stop();
	foreign = undefined;
});

describe("describeDurableLockedError", () => {
	it("names the pid and the way out for a lock error", () => {
		const error = new DurableStorageLockedError("/records/abc", 5660, "/records/abc/.writers/5660-claim");

		expect(describeDurableLockedError(error)).toEqual({ message: LOCKED_MESSAGE(5660), pid: 5660 });
	});

	it("leaves every unrelated failure on its own path", () => {
		expect(describeDurableLockedError(new Error("Durable storage is locked: /records/abc"))).toBeUndefined();
		expect(describeDurableLockedError("not an error")).toBeUndefined();
		expect(describeDurableLockedError(undefined)).toBeUndefined();
	});
});

describe("the interactive resume path", () => {
	it("returns the refusal to the picker instead of exiting the process", async () => {
		const locked = new DurableStorageLockedError("/records/abc", 5660, "/records/abc/.writers/5660-claim");
		// Prototype-backed so the real method runs; only what it touches is faked.
		const view = Object.create(InteractiveMode.prototype) as {
			handleResumeSession(
				sessionPath: string,
			): Promise<{ cancelled: boolean; locked?: { message: string; pid: number } }>;
			clearStatusIndicator: () => void;
			showStatus: (message: string) => void;
			handleFatalRuntimeError: (prefix: string, error: unknown) => Promise<never>;
			runtimeHost: { switchSession: () => Promise<{ cancelled: boolean }> };
		};
		Object.assign(view, {
			clearStatusIndicator: vi.fn(),
			showStatus: vi.fn(),
			handleFatalRuntimeError: vi.fn(async () => {
				throw new Error("a locked record must not take the fatal path");
			}),
			runtimeHost: { switchSession: vi.fn(async () => Promise.reject(locked)) },
		});

		const result = await view.handleResumeSession("/records/session.jsonl");

		expect(result).toEqual({ cancelled: true, locked: { message: LOCKED_MESSAGE(5660), pid: 5660 } });
		expect(view.handleFatalRuntimeError).not.toHaveBeenCalled();
	});
});

describe("assertDurableSessionUnlocked", () => {
	it("refuses a record a live writer holds, before a switch can tear the running session down", async () => {
		finished = await createFinishedDurableSession();
		foreign = await startForeignLiveProcess();
		dropWriterClaim(finished.recordDirectory, foreign.pid);

		const manager = SessionManager.open(finished.sessionFile, finished.sessionsDir, finished.cwd);
		let thrown: unknown;
		try {
			assertDurableSessionUnlocked(manager, join(finished.cwd, "durable"));
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(DurableStorageLockedError);
		expect(describeDurableLockedError(thrown)?.message).toBe(LOCKED_MESSAGE(foreign.pid));
	});

	it("allows a record whose claim this process holds, so a clone is not locked out of its own record", async () => {
		const session = await createFinishedDurableSession();
		finished = session;
		dropWriterClaim(session.recordDirectory, process.pid);

		const manager = SessionManager.open(session.sessionFile, session.sessionsDir, session.cwd);
		expect(() => assertDurableSessionUnlocked(manager, join(session.cwd, "durable"))).not.toThrow();
	});

	it("allows a record whose claim is stale", async () => {
		const session = await createFinishedDurableSession();
		finished = session;
		dropWriterClaim(session.recordDirectory, 999_999);

		const manager = SessionManager.open(session.sessionFile, session.sessionsDir, session.cwd);
		expect(() => assertDurableSessionUnlocked(manager, join(session.cwd, "durable"))).not.toThrow();
	});

	it("allows a record no writer ever claimed", async () => {
		const session = await createFinishedDurableSession();
		finished = session;

		const manager = SessionManager.open(session.sessionFile, session.sessionsDir, session.cwd);
		expect(() => assertDurableSessionUnlocked(manager, join(session.cwd, "durable"))).not.toThrow();
	});
});

describe("locking a record this process already holds", () => {
	it("does not lock the process out of its own record", async () => {
		// An RPC session clone takes a second claim over the same record from the same process. A live owner is never a
		// stranger to itself: the second acquisition must succeed, and each release must stand on its own.
		const directory = mkdtempSync(join(tmpdir(), "pi-lock-self-"));
		const releaseFirst = await lockDurableStorage(directory);
		try {
			const releaseSecond = await lockDurableStorage(directory);
			await releaseSecond();
		} finally {
			await releaseFirst();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
