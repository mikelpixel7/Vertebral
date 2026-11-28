// Exclusive writer claims for local JSONL storage. Each claim has a unique name, so reclaiming a dead
// writer can never unlink a claim that a competing opener has just acquired.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

export class DurableStorageLockedError extends Error {
	constructor(directory: string, pid: number, claim: string) {
		super(
			`Durable storage is locked: ${directory} (PID ${pid}). If the owner is confirmed dead, remove claim ${claim}`,
		);
		this.name = "DurableStorageLockedError";
	}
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
			try {
				process.kill(pid, 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") {
					await rm(join(claims, name), { recursive: true, force: true });
					continue;
				}
				if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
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
