// Exclusive writer claims for local JSONL storage. Each claim has a unique name, so reclaiming a dead
// writer can never unlink a claim that a competing opener has just acquired.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { isProcessAlive } from "./process-liveness.ts";

export class DurableStorageLockedError extends Error {
	readonly directory: string;
	readonly pid: number;
	readonly claim: string;

	constructor(directory: string, pid: number, claim: string) {
		super(
			`Durable storage is locked: ${directory} (PID ${pid}). If the owner is confirmed dead, remove claim ${claim}`,
		);
		this.name = "DurableStorageLockedError";
		this.directory = directory;
		this.pid = pid;
		this.claim = claim;
	}
}

/**
 * The one user-facing line for a record held by another running pi, or undefined for every other failure.
 *
 * Callers decide the exit: the CLI writes the line and exits 2, the interactive picker returns to the list.
 */
/** The one sentence a refused open shows, naming the pid that holds the record. */
export function durableLockedMessage(pid: number): string {
	return `That session is open in another Vertebral (PID ${pid}). Quit it there, or --resume once it exits.`;
}

export function describeDurableLockedError(error: unknown): { message: string; pid: number } | undefined {
	if (!(error instanceof DurableStorageLockedError)) return undefined;
	return {
		message: durableLockedMessage(error.pid),
		pid: error.pid,
	};
}

/** Hold the directory's writer claim until storage has closed. No age timeout can evict a live writer. */
export async function lockDurableStorage(storageDirectory: string): Promise<() => Promise<void>> {
	const directory = resolve(storageDirectory);
	const claims = join(directory, ".writers");
	await mkdir(claims, { recursive: true });
	const owner = `${process.pid}-${randomUUID()}`;
	const claim = join(claims, owner);
	const release = () => rm(claim, { recursive: true, force: true });

	const check = async () => {
		for (const name of await readdir(claims)) {
			if (name === owner) continue;
			const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(name);
			if (!match) continue;
			const pid = Number(match[1]);
			// A claim this process already holds - an earlier session, an RPC clone over the same record, a second storage
			// handle - is never a stranger: this process cannot be locked out of its own storage. Comparing the claim name
			// alone is not enough, because each acquisition mints a new uuid.
			if (pid === process.pid) continue;
			if (!isProcessAlive(pid)) {
				// A dead writer's claim must not block the next opener, and must not survive: left in place it also hides
				// the finished session from the resume picker. Reclaim it the way a lock is reclaimed, by name, so a
				// competing opener that just acquired its own claim cannot lose it.
				await rm(join(claims, name), { recursive: true, force: true });
				continue;
			}
			throw new DurableStorageLockedError(directory, pid, join(claims, name));
		}
	};

	// A preflight avoids publishing a claim when a writer is already visible. The check after
	// publication is essential: if two contenders get this far together, both may refuse, but
	// neither can enter while the other retains its claim. A later open can retry.
	await check();
	await mkdir(claim);
	try {
		await writeFile(
			join(claim, "owner.json"),
			JSON.stringify({
				pid: process.pid,
				hostname: hostname(),
				startTime: new Date(Date.now() - process.uptime() * 1000).toISOString(),
			}),
		);
		await check();
	} catch (error) {
		await release();
		throw error;
	}
	return release;
}
