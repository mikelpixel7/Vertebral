import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { migrateAuthToAuthJson } from "../src/migrations.ts";

const fsHook = vi.hoisted(() => ({
	failAuthWrite: false,
}));

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const shouldFailTarget = (target: fs.PathOrFileDescriptor): boolean =>
		fsHook.failAuthWrite &&
		typeof target === "string" &&
		(path.basename(target) === "auth.json" || path.basename(target).startsWith(".auth.json."));

	return {
		...actual,
		writeFileSync(
			file: fs.PathOrFileDescriptor,
			data: string | NodeJS.ArrayBufferView,
			options?: fs.WriteFileOptions,
		) {
			if (shouldFailTarget(file)) {
				const err = Object.assign(new Error("EACCES: permission denied, open auth.json"), { code: "EACCES" });
				throw err;
			}
			return actual.writeFileSync(file, data, options);
		},
		renameSync(oldPath: fs.PathLike, newPath: fs.PathLike) {
			if (fsHook.failAuthWrite && typeof newPath === "string" && path.basename(newPath) === "auth.json") {
				const err = Object.assign(new Error("EACCES: permission denied, rename to auth.json"), { code: "EACCES" });
				throw err;
			}
			return actual.renameSync(oldPath, newPath);
		},
	};
});

describe("auth migration crash safety", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		fsHook.failAuthWrite = false;
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
		vi.restoreAllMocks();
	});

	function createAgentDir(): string {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auth-migration-test-"));
		tempDirs.push(agentDir);
		return agentDir;
	}

	function withAgentDir<T>(agentDir: string, fn: () => T): T {
		const previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		try {
			return fn();
		} finally {
			if (previousAgentDir === undefined) {
				delete process.env[ENV_AGENT_DIR];
			} else {
				process.env[ENV_AGENT_DIR] = previousAgentDir;
			}
		}
	}

	function listTempFiles(dir: string): string[] {
		return fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"));
	}

	it("preserves settings.json apiKeys and oauth.json untouched when auth.json creation fails", () => {
		const agentDir = createAgentDir();
		const settingsPath = path.join(agentDir, "settings.json");
		const oauthPath = path.join(agentDir, "oauth.json");
		const authPath = path.join(agentDir, "auth.json");

		const settingsRaw = Buffer.from(
			JSON.stringify({ theme: "dark", apiKeys: { anthropic: "sk-secret" } }, null, 2),
			"utf-8",
		);
		const oauthRaw = Buffer.from(
			JSON.stringify({ openai: { access: "acc-1", refresh: "ref-1", expires: 123456 } }, null, 2),
			"utf-8",
		);
		fs.writeFileSync(settingsPath, settingsRaw);
		fs.writeFileSync(oauthPath, oauthRaw);

		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(settingsPath, past, past);
		fs.utimesSync(oauthPath, past, past);
		const settingsMtimeBefore = fs.statSync(settingsPath).mtimeMs;
		const oauthMtimeBefore = fs.statSync(oauthPath).mtimeMs;

		// Pre-create auth.json as a directory so writing/renaming auth.json fails
		fs.mkdirSync(authPath);

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const migrated = withAgentDir(agentDir, () => migrateAuthToAuthJson());

		expect(migrated).toEqual([]);
		expect(warnSpy.mock.calls.length + errorSpy.mock.calls.length).toBeGreaterThan(0);

		// settings.json on disk still has apiKeys.anthropic === "sk-secret" and exact bytes + mtime
		expect(fs.existsSync(settingsPath)).toBe(true);
		const settingsAfterBytes = fs.readFileSync(settingsPath);
		expect(Buffer.compare(settingsAfterBytes, settingsRaw)).toBe(0);
		expect(JSON.parse(settingsAfterBytes.toString("utf-8")).apiKeys.anthropic).toBe("sk-secret");
		expect(fs.statSync(settingsPath).mtimeMs).toBe(settingsMtimeBefore);

		// oauth.json is still at its original path with exact bytes + mtime and no .migrated file
		expect(fs.existsSync(oauthPath)).toBe(true);
		expect(fs.existsSync(`${oauthPath}.migrated`)).toBe(false);
		expect(Buffer.compare(fs.readFileSync(oauthPath), oauthRaw)).toBe(0);
		expect(fs.statSync(oauthPath).mtimeMs).toBe(oauthMtimeBefore);

		// No temp files left behind
		expect(listTempFiles(agentDir)).toEqual([]);
	});

	it("preserves settings.json apiKeys and oauth.json untouched when writing new auth.json throws EACCES", () => {
		const agentDir = createAgentDir();
		const settingsPath = path.join(agentDir, "settings.json");
		const oauthPath = path.join(agentDir, "oauth.json");
		const authPath = path.join(agentDir, "auth.json");

		const settingsRaw = Buffer.from(
			JSON.stringify({ theme: "dark", apiKeys: { anthropic: "sk-secret" } }, null, 2),
			"utf-8",
		);
		const oauthRaw = Buffer.from(
			JSON.stringify({ openai: { access: "acc-1", refresh: "ref-1", expires: 123456 } }, null, 2),
			"utf-8",
		);
		fs.writeFileSync(settingsPath, settingsRaw);
		fs.writeFileSync(oauthPath, oauthRaw);

		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(settingsPath, past, past);
		fs.utimesSync(oauthPath, past, past);
		const settingsMtimeBefore = fs.statSync(settingsPath).mtimeMs;
		const oauthMtimeBefore = fs.statSync(oauthPath).mtimeMs;

		fsHook.failAuthWrite = true;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const migrated = withAgentDir(agentDir, () => migrateAuthToAuthJson());

		expect(migrated).toEqual([]);
		expect(errorSpy).toHaveBeenCalled();
		expect(fs.existsSync(authPath)).toBe(false);

		// settings.json and oauth.json must remain untouched (raw bytes + mtime)
		const settingsAfterBytes = fs.readFileSync(settingsPath);
		expect(Buffer.compare(settingsAfterBytes, settingsRaw)).toBe(0);
		expect(JSON.parse(settingsAfterBytes.toString("utf-8")).apiKeys.anthropic).toBe("sk-secret");
		expect(fs.statSync(settingsPath).mtimeMs).toBe(settingsMtimeBefore);

		expect(fs.existsSync(oauthPath)).toBe(true);
		expect(fs.existsSync(`${oauthPath}.migrated`)).toBe(false);
		expect(Buffer.compare(fs.readFileSync(oauthPath), oauthRaw)).toBe(0);
		expect(fs.statSync(oauthPath).mtimeMs).toBe(oauthMtimeBefore);

		expect(listTempFiles(agentDir)).toEqual([]);
	});

	it("writes auth.json atomically and cleans up sources only after verification", () => {
		const agentDir = createAgentDir();
		const settingsPath = path.join(agentDir, "settings.json");
		const oauthPath = path.join(agentDir, "oauth.json");
		const authPath = path.join(agentDir, "auth.json");

		fs.writeFileSync(
			settingsPath,
			JSON.stringify({ theme: "dark", apiKeys: { anthropic: "sk-secret" } }, null, 2),
			"utf-8",
		);
		fs.writeFileSync(
			oauthPath,
			JSON.stringify({ openai: { access: "acc-1", refresh: "ref-1", expires: 123456 } }, null, 2),
			"utf-8",
		);

		const migrated = withAgentDir(agentDir, () => migrateAuthToAuthJson());

		expect(migrated).toEqual(["openai", "anthropic"]);
		expect(fs.existsSync(authPath)).toBe(true);
		const auth = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, unknown>;
		expect(auth).toEqual({
			openai: { type: "oauth", access: "acc-1", refresh: "ref-1", expires: 123456 },
			anthropic: { type: "api_key", key: "sk-secret" },
		});
		if (process.platform !== "win32") {
			expect(fs.statSync(authPath).mode & 0o777).toBe(0o600);
		}

		// Source cleanup happened after auth.json succeeded
		expect(fs.existsSync(oauthPath)).toBe(false);
		expect(fs.existsSync(`${oauthPath}.migrated`)).toBe(true);
		const updatedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
		expect(updatedSettings.apiKeys).toBeUndefined();
		expect(updatedSettings.theme).toBe("dark");
		expect(listTempFiles(agentDir)).toEqual([]);
	});

	it("surfaces warnings on malformed source files without mutating them or losing valid keys", () => {
		const agentDir = createAgentDir();
		const settingsPath = path.join(agentDir, "settings.json");
		const oauthPath = path.join(agentDir, "oauth.json");
		const authPath = path.join(agentDir, "auth.json");

		const malformedOauth = Buffer.from("{not-valid-json", "utf-8");
		fs.writeFileSync(oauthPath, malformedOauth);
		fs.writeFileSync(settingsPath, JSON.stringify({ apiKeys: { anthropic: "sk-secret" } }, null, 2), "utf-8");

		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(oauthPath, past, past);
		const oauthMtimeBefore = fs.statSync(oauthPath).mtimeMs;

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const migrated = withAgentDir(agentDir, () => migrateAuthToAuthJson());

		expect(migrated).toEqual(["anthropic"]);
		expect(warnSpy).toHaveBeenCalled();
		expect(Buffer.compare(fs.readFileSync(oauthPath), malformedOauth)).toBe(0);
		expect(fs.statSync(oauthPath).mtimeMs).toBe(oauthMtimeBefore);
		expect(fs.existsSync(`${oauthPath}.migrated`)).toBe(false);

		const auth = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, unknown>;
		expect(auth).toEqual({ anthropic: { type: "api_key", key: "sk-secret" } });
		expect(listTempFiles(agentDir)).toEqual([]);
	});

	it("surfaces a non-fatal warning if source cleanup fails after auth.json succeeds", () => {
		const agentDir = createAgentDir();
		const settingsPath = path.join(agentDir, "settings.json");
		const oauthPath = path.join(agentDir, "oauth.json");
		const authPath = path.join(agentDir, "auth.json");

		fs.writeFileSync(settingsPath, JSON.stringify({ apiKeys: { anthropic: "sk-secret" } }, null, 2), "utf-8");
		fs.writeFileSync(
			oauthPath,
			JSON.stringify({ openai: { access: "acc-1", refresh: "ref-1", expires: 123456 } }, null, 2),
			"utf-8",
		);
		// Pre-create oauth.json.migrated as a directory so renaming oauth.json fails
		fs.mkdirSync(`${oauthPath}.migrated`);

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const migrated = withAgentDir(agentDir, () => migrateAuthToAuthJson());

		expect(migrated).toEqual(["openai", "anthropic"]);
		expect(warnSpy).toHaveBeenCalled();
		expect(fs.existsSync(authPath)).toBe(true);
		const auth = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, unknown>;
		expect(auth).toEqual({
			openai: { type: "oauth", access: "acc-1", refresh: "ref-1", expires: 123456 },
			anthropic: { type: "api_key", key: "sk-secret" },
		});
		expect(fs.existsSync(oauthPath)).toBe(true);
		expect(listTempFiles(agentDir)).toEqual([]);
	});
});
