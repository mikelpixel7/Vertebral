import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { discoverAndLoadExtensions } from "../src/core/extensions/loader.ts";
import type { ProjectTrustContext } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { resolveProjectTrusted } from "../src/core/project-trust.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

function createIsolatedWorkspace(prefix: string): {
	root: string;
	agentDir: string;
	projectDir: string;
	ranFile: string;
} {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	const ranFile = join(root, "ran.txt");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return { root, agentDir, projectDir, ranFile };
}

function writeProbeExtension(projectDir: string, ranFile: string): void {
	const extDir = join(projectDir, ".pi", "extensions");
	mkdirSync(extDir, { recursive: true });
	writeFileSync(
		join(extDir, "probe.ts"),
		`import { writeFileSync } from "node:fs";
export default function () {
	writeFileSync(${JSON.stringify(ranFile)}, "executed");
}
`,
	);
}

async function createSessionInEmptyProject(projectDir: string, agentDir: string) {
	const faux = registerFauxProvider({
		models: [{ id: "faux-1", reasoning: false }],
	});
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	await modelRuntime.setRuntimeApiKey(faux.getModel().provider, "faux-key");
	const settingsManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
	const resourceLoader = new DefaultResourceLoader({
		cwd: projectDir,
		agentDir,
		settingsManager,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: projectDir,
		agentDir,
		modelRuntime,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(projectDir),
		model: faux.getModel(),
	});
	cleanups.push(() => {
		session.dispose();
		faux.unregister();
	});
	return { session, settingsManager };
}

describe("reload project trust (P5)", () => {
	it("prompts before loading newly added .pi/extensions on reload and never executes or saves trust when declined", async () => {
		const { agentDir, projectDir, ranFile } = createIsolatedWorkspace("pi-reload-trust-decline-");
		const trustStore = new ProjectTrustStore(agentDir);
		const { session, settingsManager } = await createSessionInEmptyProject(projectDir, agentDir);
		expect(settingsManager.isProjectTrusted()).toBe(true);

		writeProbeExtension(projectDir, ranFile);
		const select = vi.fn<ProjectTrustContext["ui"]["select"]>(async () => "Do not trust (this session only)");
		const projectTrustContext: ProjectTrustContext = {
			cwd: projectDir,
			mode: "tui",
			hasUI: true,
			ui: {
				select,
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
			},
		};

		await (
			session.reload as (options?: {
				resolveProjectTrust?: (input: { extensionsResult: unknown }) => Promise<boolean>;
			}) => Promise<void>
		)({
			resolveProjectTrust: async ({ extensionsResult }) =>
				resolveProjectTrusted({
					cwd: projectDir,
					trustStore,
					extensionsResult: extensionsResult as never,
					projectTrustContext,
				}),
		});

		expect(select).toHaveBeenCalledTimes(1);
		expect(existsSync(ranFile)).toBe(false);
		expect(trustStore.get(projectDir)).toBeNull();
		expect(settingsManager.isProjectTrusted()).toBe(false);
	});

	it("allows session-only trust on reload without persisting trustStore unless Trust is chosen", async () => {
		const { agentDir, projectDir, ranFile } = createIsolatedWorkspace("pi-reload-trust-session-only-");
		const trustStore = new ProjectTrustStore(agentDir);
		const { session, settingsManager } = await createSessionInEmptyProject(projectDir, agentDir);

		writeProbeExtension(projectDir, ranFile);
		let choice = "Trust (this session only)";
		const select = vi.fn<ProjectTrustContext["ui"]["select"]>(async () => choice);
		const projectTrustContext: ProjectTrustContext = {
			cwd: projectDir,
			mode: "tui",
			hasUI: true,
			ui: {
				select,
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
			},
		};
		const reloadWithTrust = () =>
			(
				session.reload as (options?: {
					resolveProjectTrust?: (input: { extensionsResult: unknown }) => Promise<boolean>;
				}) => Promise<void>
			)({
				resolveProjectTrust: async ({ extensionsResult }) =>
					resolveProjectTrusted({
						cwd: projectDir,
						trustStore,
						extensionsResult: extensionsResult as never,
						projectTrustContext,
					}),
			});

		await reloadWithTrust();
		expect(select).toHaveBeenCalledTimes(1);
		expect(existsSync(ranFile)).toBe(true);
		expect(trustStore.get(projectDir)).toBeNull();
		expect(settingsManager.isProjectTrusted()).toBe(true);

		choice = "Trust";
		await reloadWithTrust();
		expect(trustStore.get(projectDir)).toBe(true);
	});

	it("removes implicit auto-trust persistence from InteractiveMode /reload and passes projectTrustContextFactory", async () => {
		initTheme("dark", false);
		expect("maybeSaveImplicitProjectTrustAfterReload" in InteractiveMode.prototype).toBe(false);

		const { agentDir, projectDir, ranFile } = createIsolatedWorkspace("pi-reload-interactive-");
		const trustStore = new ProjectTrustStore(agentDir);
		writeProbeExtension(projectDir, ranFile);

		const reloadSpy = vi.fn(
			async (options?: { beforeSessionStart?: () => void; projectTrustContextFactory?: unknown }) => {
				options?.beforeSessionStart?.();
			},
		);
		const context = {
			hideThinkingBlock: false,
			outputPad: 1,
			runtimeHost: { services: { agentDir } },
			sessionManager: { getCwd: () => projectDir },
			session: {
				isStreaming: false,
				isCompacting: false,
				reload: reloadSpy,
				resourceLoader: { getThemes: () => ({ themes: [] }) },
				extensionRunner: {},
				modelRuntime: { getError: () => undefined },
			},
			settingsManager: {
				getHideThinkingBlock: () => false,
				getOutputPad: () => 1,
				isProjectTrusted: () => true,
			},
			keybindings: { reload: () => {} },
			editorContainer: { clear: () => {}, addChild: () => {} },
			ui: { setFocus: () => {}, requestRender: () => {} },
			editor: {},
			themeController: { applyFromSettings: async () => {} },
			resetExtensionUI: () => {},
			rebuildChatFromMessages: () => {},
			applyRuntimeSettings: () => {},
			setupAutocompleteProvider: () => {},
			setupExtensionShortcuts: () => {},
			showLoadedResources: () => {},
			showStatus: () => {},
			showWarning: () => {},
			showError: () => {},
			createProjectTrustContext: () => ({ cwd: projectDir, mode: "tui", hasUI: true }),
		};

		const handleReloadCommand = (
			InteractiveMode.prototype as unknown as {
				handleReloadCommand(this: typeof context): Promise<void>;
			}
		).handleReloadCommand;
		await handleReloadCommand.call(context);

		expect(reloadSpy).toHaveBeenCalledTimes(1);
		expect(reloadSpy.mock.calls[0]?.[0]?.projectTrustContextFactory).toBeTypeOf("function");
		expect(trustStore.get(projectDir)).toBeNull();
	});

	it("does not execute newly added .pi/extensions or save trust on reload in CLI process", async () => {
		const { root, agentDir, projectDir, ranFile } = createIsolatedWorkspace("pi-reload-cli-");
		const triggerExtension = join(root, "trigger-reload.ts");
		writeFileSync(
			triggerExtension,
			`import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.registerProvider("trust-probe", {
		baseUrl: "https://trust-probe.invalid/v1",
		apiKey: "trust-probe-key",
		api: "openai-completions",
		models: [{
			id: "trust-probe-model",
			name: "trust-probe-model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		}],
	});
	pi.registerCommand("trigger-reload", {
		handler: async (_args, ctx) => {
			const extDir = join(${JSON.stringify(projectDir)}, ".pi", "extensions");
			mkdirSync(extDir, { recursive: true });
			writeFileSync(
				join(extDir, "probe.ts"),
				${JSON.stringify(`import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(ranFile)}, "executed"); }\n`)},
			);
			await ctx.reload();
		},
	});
}
`,
		);

		const child = spawn(
			process.execPath,
			[
				"--import",
				sourceResolverUrl,
				cliPath,
				"--no-session",
				"-e",
				triggerExtension,
				"--provider",
				"trust-probe",
				"--model",
				"trust-probe-model",
				"-p",
				"/trigger-reload",
			],
			{
				cwd: projectDir,
				env: { ...process.env, [ENV_AGENT_DIR]: agentDir, PI_OFFLINE: "1" },
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		const exitCode = await new Promise<number | null>((resolvePromise, reject) => {
			const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
			child.on("error", (error) => {
				clearTimeout(timeout);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timeout);
				resolvePromise(code);
			});
		});

		expect(exitCode, stderr).toBe(0);
		expect(existsSync(ranFile)).toBe(false);
		expect(new ProjectTrustStore(agentDir).get(projectDir)).toBeNull();
	}, 30_000);

	it("does not load project .pi/extensions from discoverAndLoadExtensions unless projectTrusted is true", async () => {
		const { agentDir, projectDir, ranFile } = createIsolatedWorkspace("pi-discover-ext-trust-");
		writeProbeExtension(projectDir, ranFile);

		const untrustedResult = await discoverAndLoadExtensions([], projectDir, agentDir);
		expect(untrustedResult.extensions).toHaveLength(0);
		expect(existsSync(ranFile)).toBe(false);

		const trustedResult = await (
			discoverAndLoadExtensions as (
				configuredPaths: string[],
				cwd: string,
				agentDir?: string,
				eventBus?: unknown,
				options?: { projectTrusted?: boolean },
			) => ReturnType<typeof discoverAndLoadExtensions>
		)([], projectDir, agentDir, undefined, { projectTrusted: true });
		expect(trustedResult.extensions).toHaveLength(1);
		expect(existsSync(ranFile)).toBe(true);
	});
});
