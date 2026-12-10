/**
 * One-time migrations that run on startup.
 */

import chalk from "chalk";
import { randomBytes } from "crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "fs";
import { basename, dirname, join } from "path";
import { CONFIG_DIR_NAME, getAgentDir, getBinDir, getChangelogPath, getDocsPath } from "./config.ts";
import { migrateKeybindingsConfig } from "./core/keybindings.ts";
import { stripBom } from "./utils/text.ts";

/**
 * Where to send the user for the extensions migration. Both files ship inside the installed package,
 * so the hint is always correct, never a 404 and never a network request.
 */
export function getMigrationDocsHint(): { guide: string; docs: string } {
	return {
		guide: getChangelogPath(),
		docs: join(getDocsPath(), "extensions.md"),
	};
}

function writeFileAtomicSync(targetPath: string, content: string, mode: number): void {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	const tempPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		const fd = openSync(tempPath, "wx", mode);
		try {
			writeFileSync(fd, content, "utf-8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tempPath, targetPath);
	} catch (err) {
		try {
			rmSync(tempPath, { force: true });
		} catch {
			// Best-effort cleanup of temp file
		}
		throw err;
	}
}

/**
 * Migrate legacy oauth.json and settings.json apiKeys to auth.json.
 *
 * @returns Array of provider names that were migrated
 */
export function migrateAuthToAuthJson(): string[] {
	const agentDir = getAgentDir();
	const authPath = join(agentDir, "auth.json");
	const oauthPath = join(agentDir, "oauth.json");
	const settingsPath = join(agentDir, "settings.json");

	// Skip if auth.json already exists as a file; do not treat a directory at authPath as migrated.
	if (existsSync(authPath)) {
		try {
			if (!statSync(authPath).isDirectory()) {
				return [];
			}
		} catch {
			return [];
		}
	}

	const migrated: Record<string, unknown> = {};
	const providers: string[] = [];
	let hasOauthToRename = false;
	let settingsWithoutApiKeys: Record<string, unknown> | undefined;

	// Collect oauth.json credentials in memory without mutating the source file
	if (existsSync(oauthPath)) {
		try {
			const oauth = JSON.parse(stripBom(readFileSync(oauthPath, "utf-8"))) as unknown;
			if (typeof oauth !== "object" || oauth === null || Array.isArray(oauth)) {
				throw new Error("Expected a JSON object");
			}
			for (const [provider, cred] of Object.entries(oauth)) {
				if (typeof cred !== "object" || cred === null || Array.isArray(cred)) {
					throw new Error(`Invalid credential entry for provider "${provider}"`);
				}
				migrated[provider] = { type: "oauth", ...(cred as Record<string, unknown>) };
				providers.push(provider);
			}
			hasOauthToRename = true;
		} catch (err) {
			console.warn(
				chalk.yellow(
					`Warning: Could not read credentials from ${oauthPath}: ${err instanceof Error ? err.message : err}`,
				),
			);
		}
	}

	// Collect settings.json apiKeys in memory without mutating settings.json
	if (existsSync(settingsPath)) {
		try {
			const content = readFileSync(settingsPath, "utf-8");
			const settings = JSON.parse(stripBom(content)) as unknown;
			if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
				throw new Error("Expected a JSON object");
			}
			const settingsRecord = settings as Record<string, unknown>;
			if (
				settingsRecord.apiKeys !== undefined &&
				(typeof settingsRecord.apiKeys !== "object" ||
					settingsRecord.apiKeys === null ||
					Array.isArray(settingsRecord.apiKeys))
			) {
				throw new Error("Expected settings.apiKeys to be an object");
			}
			if (settingsRecord.apiKeys && typeof settingsRecord.apiKeys === "object") {
				for (const [provider, key] of Object.entries(settingsRecord.apiKeys)) {
					if (!migrated[provider] && typeof key === "string") {
						migrated[provider] = { type: "api_key", key };
						providers.push(provider);
					}
				}
				const updatedSettings = { ...settingsRecord };
				delete updatedSettings.apiKeys;
				settingsWithoutApiKeys = updatedSettings;
			}
		} catch (err) {
			console.warn(
				chalk.yellow(
					`Warning: Could not read credentials from ${settingsPath}: ${err instanceof Error ? err.message : err}`,
				),
			);
		}
	}

	if (Object.keys(migrated).length === 0) {
		return [];
	}

	// Write auth.json atomically and verify it parses with all migrated providers before touching sources
	try {
		writeFileAtomicSync(authPath, JSON.stringify(migrated, null, 2), 0o600);
		const verifiedRaw = readFileSync(authPath, "utf-8");
		const verified = JSON.parse(stripBom(verifiedRaw)) as unknown;
		if (typeof verified !== "object" || verified === null || Array.isArray(verified)) {
			throw new Error("auth.json verification failed: expected a JSON object");
		}
		for (const provider of providers) {
			if (!Object.hasOwn(verified, provider)) {
				throw new Error(`auth.json verification failed: missing migrated provider "${provider}"`);
			}
		}
	} catch (err) {
		console.error(
			chalk.red(`Error: Could not migrate credentials to ${authPath}: ${err instanceof Error ? err.message : err}`),
		);
		return [];
	}

	// Only after auth.json is verified on disk, archive oauth.json and strip apiKeys from settings.json
	if (hasOauthToRename) {
		try {
			renameSync(oauthPath, `${oauthPath}.migrated`);
		} catch (err) {
			console.warn(
				chalk.yellow(
					`Warning: Migrated credentials to ${authPath}, but could not rename ${oauthPath}: ${err instanceof Error ? err.message : err}`,
				),
			);
		}
	}

	if (settingsWithoutApiKeys !== undefined) {
		try {
			let settingsMode = 0o600;
			try {
				settingsMode = statSync(settingsPath).mode & 0o777;
			} catch {
				// Fall back to 0o600 if mode cannot be read
			}
			writeFileAtomicSync(settingsPath, JSON.stringify(settingsWithoutApiKeys, null, 2), settingsMode);
		} catch (err) {
			console.warn(
				chalk.yellow(
					`Warning: Migrated credentials to ${authPath}, but could not remove apiKeys from ${settingsPath}: ${err instanceof Error ? err.message : err}`,
				),
			);
		}
	}

	return providers;
}

/**
 * Migrate sessions from ~/.pi/agent/*.jsonl to proper session directories.
 *
 * Bug in v0.30.0: Sessions were saved to ~/.pi/agent/ instead of
 * ~/.pi/agent/sessions/<encoded-cwd>/. This migration moves them
 * to the correct location based on the cwd in their session header.
 *
 * See: https://github.com/earendil-works/pi-mono/issues/320
 */
export function migrateSessionsFromAgentRoot(): void {
	const agentDir = getAgentDir();

	// Find all .jsonl files directly in agentDir (not in subdirectories)
	let files: string[];
	try {
		files = readdirSync(agentDir)
			.filter((f) => f.endsWith(".jsonl"))
			.map((f) => join(agentDir, f));
	} catch {
		return;
	}

	if (files.length === 0) return;

	for (const file of files) {
		try {
			// Read first line to get session header
			const content = readFileSync(file, "utf8");
			const firstLine = content.split("\n")[0];
			if (!firstLine?.trim()) continue;

			const header = JSON.parse(firstLine);
			if (header.type !== "session" || !header.cwd) continue;

			const cwd: string = header.cwd;

			// Compute the correct session directory (same encoding as session-manager.ts)
			const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
			const correctDir = join(agentDir, "sessions", safePath);

			// Create directory if needed
			if (!existsSync(correctDir)) {
				mkdirSync(correctDir, { recursive: true });
			}

			// Move the file
			const fileName = file.split("/").pop() || file.split("\\").pop();
			const newPath = join(correctDir, fileName!);

			if (existsSync(newPath)) continue; // Skip if target exists

			renameSync(file, newPath);
		} catch {
			// Skip files that can't be migrated
		}
	}
}

/**
 * Migrate commands/ to prompts/ if needed.
 * Works for both regular directories and symlinks.
 */
function migrateCommandsToPrompts(baseDir: string, label: string): boolean {
	const commandsDir = join(baseDir, "commands");
	const promptsDir = join(baseDir, "prompts");

	if (existsSync(commandsDir) && !existsSync(promptsDir)) {
		try {
			renameSync(commandsDir, promptsDir);
			console.log(chalk.green(`Migrated ${label} commands/ → prompts/`));
			return true;
		} catch (err) {
			console.log(
				chalk.yellow(
					`Warning: Could not migrate ${label} commands/ to prompts/: ${err instanceof Error ? err.message : err}`,
				),
			);
		}
	}
	return false;
}

function migrateKeybindingsConfigFile(): void {
	const configPath = join(getAgentDir(), "keybindings.json");
	if (!existsSync(configPath)) return;

	try {
		const parsed = JSON.parse(stripBom(readFileSync(configPath, "utf-8"))) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return;
		}
		const { config, migrated } = migrateKeybindingsConfig(parsed as Record<string, unknown>);
		if (!migrated) return;
		writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
	} catch {
		// Ignore malformed files during migration
	}
}

/**
 * Move fd/rg binaries from tools/ to bin/ if they exist.
 */
function migrateToolsToBin(): void {
	const agentDir = getAgentDir();
	const toolsDir = join(agentDir, "tools");
	const binDir = getBinDir();

	if (!existsSync(toolsDir)) return;

	const binaries = ["fd", "rg", "fd.exe", "rg.exe"];
	let movedAny = false;

	for (const bin of binaries) {
		const oldPath = join(toolsDir, bin);
		const newPath = join(binDir, bin);

		if (existsSync(oldPath)) {
			if (!existsSync(binDir)) {
				mkdirSync(binDir, { recursive: true });
			}
			if (!existsSync(newPath)) {
				try {
					renameSync(oldPath, newPath);
					movedAny = true;
				} catch {
					// Ignore errors
				}
			} else {
				// Target exists, just delete the old one
				try {
					rmSync?.(oldPath, { force: true });
				} catch {
					// Ignore
				}
			}
		}
	}

	if (movedAny) {
		console.log(chalk.green(`Migrated managed binaries tools/ → bin/`));
	}
}

/**
 * Check for deprecated hooks/ and tools/ directories.
 * Note: tools/ may contain fd/rg binaries extracted by pi, so only warn if it has other files.
 */
function checkDeprecatedExtensionDirs(baseDir: string, label: string): string[] {
	const hooksDir = join(baseDir, "hooks");
	const toolsDir = join(baseDir, "tools");
	const warnings: string[] = [];

	if (existsSync(hooksDir)) {
		warnings.push(`${label} hooks/ directory found. Hooks have been renamed to extensions.`);
	}

	if (existsSync(toolsDir)) {
		// Check if tools/ contains anything other than fd/rg (which are auto-extracted binaries)
		try {
			const entries = readdirSync(toolsDir);
			const customTools = entries.filter((e) => {
				const lower = e.toLowerCase();
				return (
					lower !== "fd" && lower !== "rg" && lower !== "fd.exe" && lower !== "rg.exe" && !e.startsWith(".") // Ignore .DS_Store and other hidden files
				);
			});
			if (customTools.length > 0) {
				warnings.push(
					`${label} tools/ directory contains custom tools. Custom tools have been merged into extensions.`,
				);
			}
		} catch {
			// Ignore read errors
		}
	}

	return warnings;
}

/**
 * Run extension system migrations (commands→prompts) and collect warnings about deprecated directories.
 */
function migrateExtensionSystem(cwd: string, projectTrusted: boolean): string[] {
	const agentDir = getAgentDir();
	const projectDir = join(cwd, CONFIG_DIR_NAME);

	// Global migrations are ours to make. Project migrations rename files inside the user's repository,
	// so they wait until the project is trusted: a clone must not be modified before consent.
	migrateCommandsToPrompts(agentDir, "Global");
	if (projectTrusted) {
		migrateCommandsToPrompts(projectDir, "Project");
	}

	// Check for deprecated directories
	const warnings = [
		...checkDeprecatedExtensionDirs(agentDir, "Global"),
		...checkDeprecatedExtensionDirs(projectDir, "Project"),
	];

	return warnings;
}

/**
 * Print deprecation warnings and wait for keypress.
 */
export async function showDeprecationWarnings(warnings: string[]): Promise<void> {
	if (warnings.length === 0) return;

	for (const warning of warnings) {
		console.log(chalk.yellow(`Warning: ${warning}`));
	}
	const { guide, docs } = getMigrationDocsHint();
	console.log(chalk.yellow(`\nMove your extensions to the extensions/ directory.`));
	console.log(chalk.yellow(`Migration guide: ${guide}`));
	console.log(chalk.yellow(`Documentation: ${docs}`));
	console.log(chalk.dim(`\nPress any key to continue...`));

	await new Promise<void>((resolve) => {
		process.stdin.setRawMode?.(true);
		process.stdin.resume();
		process.stdin.once("data", () => {
			process.stdin.setRawMode?.(false);
			process.stdin.pause();
			resolve();
		});
	});
	console.log();
}

/**
 * Run all migrations. Called once on startup.
 *
 * `projectTrusted` gates only the project-local part (renaming `<cwd>/<config>/commands` to
 * `prompts`). It defaults to false: skipping a cosmetic rename is recoverable, rewriting files
 * inside an untrusted clone is not.
 *
 * @returns Object with migration results and deprecation warnings
 */
export function runMigrations(
	cwd: string,
	options: { projectTrusted?: boolean } = {},
): {
	migratedAuthProviders: string[];
	deprecationWarnings: string[];
} {
	const migratedAuthProviders = migrateAuthToAuthJson();
	migrateSessionsFromAgentRoot();
	migrateToolsToBin();
	migrateKeybindingsConfigFile();
	const deprecationWarnings = migrateExtensionSystem(cwd, options.projectTrusted === true);
	return { migratedAuthProviders, deprecationWarnings };
}
