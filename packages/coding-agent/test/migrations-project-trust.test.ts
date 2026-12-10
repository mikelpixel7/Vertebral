import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, getChangelogPath, getDocsPath } from "../src/config.ts";
import { getMigrationDocsHint, runMigrations } from "../src/migrations.ts";

const tempDirs: string[] = [];
const originalAgentDir = process.env[ENV_AGENT_DIR];

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** A repo whose legacy `.pi/commands` has not been migrated yet. */
function repoWithLegacyCommands(): { repo: string; agentDir: string } {
	const repo = tempDir("pi-trust-repo-");
	const agentDir = tempDir("pi-trust-agent-");
	fs.mkdirSync(path.join(repo, ".pi", "commands"), { recursive: true });
	fs.writeFileSync(path.join(repo, ".pi", "commands", "deploy.md"), "# deploy\n");
	return { repo, agentDir };
}

function withAgentDir<T>(agentDir: string, fn: () => T): T {
	process.env[ENV_AGENT_DIR] = agentDir;
	try {
		return fn();
	} finally {
		if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = originalAgentDir;
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
	if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = originalAgentDir;
});

describe("project-local migrations wait for trust", () => {
	it("does not touch an untrusted project's commands/ directory", () => {
		const { repo, agentDir } = repoWithLegacyCommands();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		withAgentDir(agentDir, () => runMigrations(repo, { projectTrusted: false }));

		expect(fs.existsSync(path.join(repo, ".pi", "commands", "deploy.md"))).toBe(true);
		expect(fs.existsSync(path.join(repo, ".pi", "prompts"))).toBe(false);
		expect(logSpy.mock.calls.flat().join("\n")).not.toContain("Migrated Project commands/");
	});

	it("defaults to not migrating, so a caller that forgets the flag cannot write to a repo", () => {
		const { repo, agentDir } = repoWithLegacyCommands();
		vi.spyOn(console, "log").mockImplementation(() => {});

		withAgentDir(agentDir, () => runMigrations(repo));

		expect(fs.existsSync(path.join(repo, ".pi", "commands", "deploy.md"))).toBe(true);
		expect(fs.existsSync(path.join(repo, ".pi", "prompts"))).toBe(false);
	});

	it("migrates the project when it is trusted", () => {
		const { repo, agentDir } = repoWithLegacyCommands();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		withAgentDir(agentDir, () => runMigrations(repo, { projectTrusted: true }));

		expect(fs.existsSync(path.join(repo, ".pi", "commands"))).toBe(false);
		expect(fs.existsSync(path.join(repo, ".pi", "prompts", "deploy.md"))).toBe(true);
		expect(logSpy.mock.calls.flat().join("\n")).toContain("Migrated Project commands/ → prompts/");
	});

	it("still migrates the global agent directory without trust, since it is not the repo", () => {
		const { repo } = repoWithLegacyCommands();
		const agentDir = tempDir("pi-trust-agent-global-");
		fs.mkdirSync(path.join(agentDir, "commands"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "commands", "global.md"), "# global\n");
		vi.spyOn(console, "log").mockImplementation(() => {});

		withAgentDir(agentDir, () => runMigrations(repo, { projectTrusted: false }));

		expect(fs.existsSync(path.join(agentDir, "prompts", "global.md"))).toBe(true);
		expect(fs.existsSync(path.join(repo, ".pi", "commands"))).toBe(true);
	});
});

describe("migration hints are local and de-branded", () => {
	it("points at the changelog and docs shipped inside the package", () => {
		const hint = getMigrationDocsHint();

		expect(hint.guide).toBe(getChangelogPath());
		expect(hint.docs).toBe(path.join(getDocsPath(), "extensions.md"));
		expect(hint.guide).not.toContain("earendil-works");
		expect(hint.docs).not.toContain("earendil-works");
	});
});
