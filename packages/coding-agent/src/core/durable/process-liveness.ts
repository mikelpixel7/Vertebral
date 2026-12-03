// Process liveness for writer claims. A claim says "a writer holds this record"; the only question anyone asks of it
// is whether that writer still exists, and getting that wrong in either direction is expensive: a false "live" hides
// a finished session from --resume forever, a false "dead" lets two writers into one record.
import { execFileSync } from "node:child_process";

/** Whether `pid` names a live process on this host. Unverifiable answers count as live. */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	if (process.platform !== "win32") {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			// ESRCH: no such process. Anything else (EPERM) means it exists and we may not signal it.
			return (error as NodeJS.ErrnoException).code !== "ESRCH";
		}
	}
	// process.kill(pid, 0) is not an existence test on Windows: it reports EPERM for processes this account may not
	// open, and it has been observed to succeed for an exited pid whose process object has not been reaped yet. That
	// is how a killed writer pinned its session to "(no messages) 0" - the reader saw a live claim for a dead process
	// and refused to read a complete record. tasklist reads the actual process table instead.
	try {
		const output = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], {
			encoding: "utf8",
			windowsHide: true,
			timeout: 5_000,
		});
		// Rows are `"image.exe","<pid>","Console","1","12,345 K"`. A missing pid produces an informational line
		// instead, whose wording is localized, so match the pid column positively rather than looking for "no tasks".
		return output.includes(`,"${pid}",`);
	} catch {
		// tasklist absent, refused, or timed out: we cannot tell, so we must not evict a writer that may be real.
		return true;
	}
}
