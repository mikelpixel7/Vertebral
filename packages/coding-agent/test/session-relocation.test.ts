import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";

const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "vertebral-relocation-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Persistence is proven by relocation, not by recall. Recall can be served from
 * memory; only a transcript that survives moving the whole directory and opening
 * it from a different working directory proves the conversation came from disk.
 */
describe("session persistence survives relocation", () => {
	it("reads the conversation back after the agent directory moves and the cwd changes", () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		const sessionsDir = join(agentDir, "sessions", "--project--");
		const first = SessionManager.create(join(root, "workA"), sessionsDir);

		first.appendMessage({ role: "user", content: [{ type: "text", text: "the codeword is PAPAYA-9" }] } as never);
		first.appendMessage({ role: "assistant", content: [{ type: "text", text: "noted" }] } as never);
		const sessionFile = first.getSessionFile();
		expect(sessionFile).toBeDefined();
		expect(existsSync(sessionFile!)).toBe(true);

		const movedAgentDir = join(root, "moved-agent");
		renameSync(agentDir, movedAgentDir);
		const movedDir = join(movedAgentDir, "sessions", "--project--");
		const movedFile = join(movedDir, readdirSync(movedDir)[0]);
		expect(existsSync(movedFile)).toBe(true);

		const reopened = SessionManager.open(movedFile, movedDir, join(root, "workB"));
		const text = JSON.stringify(reopened.getBranch());
		expect(text).toContain("PAPAYA-9");
		expect(text).toContain("noted");
		expect(reopened.getCwd()).toBe(join(root, "workB"));
	});
});
