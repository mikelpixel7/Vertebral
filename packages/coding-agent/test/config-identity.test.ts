import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR, getAgentDir, readAppEnv, VERSION } from "../src/config.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const sourceDir = fileURLToPath(new URL("../src", import.meta.url));

function normalise(path: string): string {
	return path.replaceAll("\\", "/");
}

describe("config identity", () => {
	it("puts the agent directory under .vertebral-cli", () => {
		const previous = process.env[ENV_AGENT_DIR];
		const previousLegacy = process.env.PI_CODING_AGENT_DIR;
		delete process.env[ENV_AGENT_DIR];
		delete process.env.PI_CODING_AGENT_DIR;
		try {
			expect(normalise(getAgentDir())).toBe(`${normalise(homedir())}/.vertebral-cli/agent`);
		} finally {
			if (previous === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = previous;
			if (previousLegacy === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousLegacy;
		}
	});

	it("never uses the pi or vertebral directory names", () => {
		expect(CONFIG_DIR_NAME).toBe(".vertebral-cli");
		expect([".pi", ".vertebral"]).not.toContain(CONFIG_DIR_NAME);
	});

	it("ships a vertebral binary that reports the package version", () => {
		const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8")) as {
			bin?: Record<string, string>;
			piConfig?: { name?: string; configDir?: string };
			version?: string;
		};
		expect(Object.keys(pkg.bin ?? {})).toContain("vertebral");
		expect(pkg.bin?.vertebral).toBe("dist/bundle/cli.js");
		expect(pkg.piConfig).toEqual({ name: "vertebral", configDir: ".vertebral-cli" });
		expect(APP_NAME).toBe("vertebral");
		expect(VERSION).toBe(pkg.version);
	});

	it("keeps the pre-rename environment variables working", () => {
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join("legacy", "agent");
		try {
			expect(readAppEnv(ENV_AGENT_DIR)).toBe(join("legacy", "agent"));
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});
});

/**
 * Guards the rename as a CLASS rather than an instance: a user must never be told that config, credentials,
 * sessions or the binary live at a .pi path the application does not use.
 */
const DANGEROUS_DOT_PI_PATTERNS = [/~\/\.pi\b/, /\.pi\/agent/, /"\.pi"/];
const ALLOWED_DOT_PI_LITERALS = [".pi-update-incomplete"];

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) return sourceFiles(full);
		return full.endsWith(".ts") ? [full] : [];
	});
}

describe("user-visible strings", () => {
	it("never mention a .pi config path", () => {
		const offenders: string[] = [];
		for (const file of sourceFiles(sourceDir)) {
			const lines = readFileSync(file, "utf-8").split("\n");
			lines.forEach((line, index) => {
				const code = line.replace(/^\s*(\/\/|\*|\/\*).*/, "");
				if (!code.trim()) return;
				if (ALLOWED_DOT_PI_LITERALS.some((allowed) => code.includes(allowed))) return;
				if (DANGEROUS_DOT_PI_PATTERNS.some((pattern) => pattern.test(code))) {
					offenders.push(`${file.replace(packageDir, "")}:${index + 1}: ${code.trim().slice(0, 90)}`);
				}
			});
		}
		expect(offenders).toEqual([]);
	});
});
