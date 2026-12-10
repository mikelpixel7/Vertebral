import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	getInitialSystemMessage,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import {
	Container,
	Editor,
	getKeybindings,
	setKeybindings,
	stripTerminalSequences,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import {
	type BugReportBundle,
	bugReportArchiveFileName,
	generateBugReportSummary,
	redactJsonValue,
	redactUrl,
} from "../src/core/bug-report.ts";
import { uploadBugReport } from "../src/core/bug-report-upload.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import { reportBug } from "../src/modes/interactive/bug-report.ts";
import { ExtensionEditorComponent } from "../src/modes/interactive/components/extension-editor.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));
afterEach(() => vi.restoreAllMocks());

describe("bug report prompt", () => {
	it("preserves line breaks in pasted descriptions", async () => {
		const previousKeybindings = getKeybindings();
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		try {
			const ui = new TuiMainScreen(new VirtualTerminal());
			const editorContainer = new Container();
			const editor = new Editor(ui, getEditorTheme());
			const session = {
				model: undefined,
				settingsManager: { getExternalEditorCommand: () => "nano" },
			} as unknown as AgentSession;
			const showStatus = vi.fn();

			const report = reportBug({
				session,
				ui,
				editorContainer,
				editor,
				keybindings,
				showStatus,
				showError: vi.fn(),
			});

			const descriptionEditor = editorContainer.children[0];
			expect(descriptionEditor).toBeInstanceOf(ExtensionEditorComponent);
			if (!(descriptionEditor instanceof ExtensionEditorComponent)) throw new Error("Missing description editor");
			descriptionEditor.handleInput("\x1b[200~Request failed\r\n  ↳ pi exiting...\r\nstack trace\x1b[201~");
			descriptionEditor.handleInput("\r");
			expect(editorContainer.children[0]).toBe(editor);

			await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
			const transcriptSelector = editorContainer.children[0];
			if (!(transcriptSelector instanceof ExtensionSelectorComponent))
				throw new Error("Missing transcript selector");
			expect(transcriptSelector.render(120).join("\n")).toContain("Include the session transcript?");
			transcriptSelector.handleInput("j");
			transcriptSelector.handleInput("\r");
			expect(editorContainer.children[0]).toBe(editor);

			await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
			const summarySelector = editorContainer.children[0];
			if (!(summarySelector instanceof ExtensionSelectorComponent)) throw new Error("Missing summary selector");
			expect(summarySelector.render(120).join("\n")).toContain("Attach a summary written by");
			summarySelector.handleInput("j");
			summarySelector.handleInput("\r");
			expect(editorContainer.children[0]).toBe(editor);

			await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
			const deliverySelector = editorContainer.children[0];
			if (!(deliverySelector instanceof ExtensionSelectorComponent)) throw new Error("Missing delivery selector");
			const deliveryLines = deliverySelector.render(120).map(stripTerminalSequences);
			expect(deliveryLines.some((line) => line.includes("Description: Request failed"))).toBe(true);
			expect(deliveryLines.some((line) => line.includes("↳ pi exiting..."))).toBe(true);
			expect(deliveryLines.some((line) => line.includes("stack trace"))).toBe(true);

			deliverySelector.handleInput("j");
			deliverySelector.handleInput("j");
			deliverySelector.handleInput("\r");
			await report;
			expect(showStatus).toHaveBeenCalledWith("Bug report cancelled");
		} finally {
			setKeybindings(previousKeybindings);
		}
	});

	it("uses Vertebral branding and disables remote upload by default", async () => {
		const previousEndpoint = process.env.VERTEBRAL_BUG_REPORT_URL;
		delete process.env.VERTEBRAL_BUG_REPORT_URL;
		const previousKeybindings = getKeybindings();
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		try {
			const ui = new TuiMainScreen(new VirtualTerminal());
			const editorContainer = new Container();
			const editor = new Editor(ui, getEditorTheme());
			const session = {
				model: undefined,
				settingsManager: { getExternalEditorCommand: () => "nano" },
			} as unknown as AgentSession;
			const showStatus = vi.fn();

			const report = reportBug({
				session,
				ui,
				editorContainer,
				editor,
				keybindings,
				showStatus,
				showError: vi.fn(),
			});

			const descriptionEditor = editorContainer.children[0];
			if (!(descriptionEditor instanceof ExtensionEditorComponent)) throw new Error("Missing description editor");
			const disclaimerText = stripTerminalSequences(descriptionEditor.render(120).join("\n"));
			expect(disclaimerText).not.toContain("Pi developers");
			expect(disclaimerText).not.toContain("Earendil");
			expect(disclaimerText).not.toContain("radius.pi.dev");
			expect(disclaimerText).toContain("Vertebral");

			descriptionEditor.handleInput("broken");
			descriptionEditor.handleInput("\r");

			await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
			const transcriptSelector = editorContainer.children[0];
			if (!(transcriptSelector instanceof ExtensionSelectorComponent)) {
				throw new Error("Missing transcript selector");
			}
			// Select "Yes, include the transcript"
			transcriptSelector.handleInput("\r");

			await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
			const deliverySelector = editorContainer.children[0];
			if (!(deliverySelector instanceof ExtensionSelectorComponent)) throw new Error("Missing delivery selector");
			const deliveryText = stripTerminalSequences(deliverySelector.render(120).join("\n"));
			expect(deliveryText).not.toContain("Pi developers");
			expect(deliveryText).not.toContain("Earendil");
			expect(deliveryText).not.toContain("radius.pi.dev");
			expect(deliveryText).not.toContain("Upload Report");
			expect(deliveryText).toContain("Export as Zip");
			expect(deliveryText).toContain("Remote upload is disabled");

			// Cancel on delivery selector (index 1 of ["Export as Zip", "Cancel"])
			deliverySelector.handleInput("j");
			deliverySelector.handleInput("\r");
			await report;

			expect(showStatus).toHaveBeenCalledWith("Bug report cancelled");
			expect(fetchSpy).not.toHaveBeenCalled();

			const bugCommand = BUILTIN_SLASH_COMMANDS.find((command) => command.name === "bug");
			expect(bugCommand?.description).toContain("Vertebral");
			expect(bugCommand?.description).not.toContain("Pi developers");
			expect(bugCommand?.description).not.toContain("Earendil");

			expect(bugReportArchiveFileName("abc")).toBe("vertebral-bug-report-abc.zip");

			let capturedSystemPrompt = "";
			const controller = new AbortController();
			const fakeModel: Model<Api> = {
				id: "faux-1",
				name: "Faux Model",
				api: "faux",
				provider: "faux",
				baseUrl: "http://localhost:0",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_000,
				maxTokens: 4096,
			};
			await generateBugReportSummary({
				messages: [],
				model: fakeModel,
				signal: controller.signal,
				streamFn: (_model, context) => {
					const systemMessage = getInitialSystemMessage(context.messages);
					capturedSystemPrompt = systemMessage ? getSystemMessageText(systemMessage) : "";
					const stream = createAssistantMessageEventStream();
					stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("Summary output") });
					return stream;
				},
			});
			expect(capturedSystemPrompt).toContain("Vertebral");
			expect(capturedSystemPrompt).not.toMatch(/\bpi\b/i);
			expect(capturedSystemPrompt).not.toMatch(/pi developers/i);
		} finally {
			setKeybindings(previousKeybindings);
			if (previousEndpoint === undefined) delete process.env.VERTEBRAL_BUG_REPORT_URL;
			else process.env.VERTEBRAL_BUG_REPORT_URL = previousEndpoint;
		}
	});

	it("rejects uploadBugReport without calling fetch when no endpoint is configured", async () => {
		const previousEndpoint = process.env.VERTEBRAL_BUG_REPORT_URL;
		delete process.env.VERTEBRAL_BUG_REPORT_URL;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ ok: true, bug_report: { id: "should-not-upload" } }), { status: 200 }),
			);

		try {
			const bundle = {
				metadata: { id: "rep-0" },
				diagnostics: { schemaVersion: 1 },
			} as unknown as BugReportBundle;
			await expect(uploadBugReport(bundle)).rejects.toThrow(/disabled|endpoint/i);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			if (previousEndpoint === undefined) delete process.env.VERTEBRAL_BUG_REPORT_URL;
			else process.env.VERTEBRAL_BUG_REPORT_URL = previousEndpoint;
		}
	});

	it("requires explicit confirmation with exact destination URL when VERTEBRAL_BUG_REPORT_URL is set", async () => {
		const previousEndpoint = process.env.VERTEBRAL_BUG_REPORT_URL;
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const previousOffline = process.env.PI_OFFLINE;
		process.env.VERTEBRAL_BUG_REPORT_URL = "https://bugs.vertebral.example";
		process.env.PI_CODING_AGENT_DIR = "/nonexistent-bug-report-test-agent-dir";
		delete process.env.PI_OFFLINE;
		const previousKeybindings = getKeybindings();
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ ok: true, bug_report: { id: "rep-123" } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		const makeSession = () =>
			({
				sessionId: "session-1",
				model: undefined,
				thinkingLevel: "off",
				state: { tools: [] },
				getSystemPrompt: async () => "system prompt",
				getMessages: async () => [],
				resourceLoader: { getExtensions: () => ({ extensions: [], errors: [] }) },
				settingsManager: {
					getExternalEditorCommand: () => "nano",
					getGlobalSettings: () => ({}),
					getProjectSettings: () => ({}),
				},
				modelRuntime: {
					getProvider: () => undefined,
					getRegisteredProviderIds: () => [],
				},
				sessionManager: {
					getCwd: () => "/tmp",
					getSessionId: () => "session-1",
					getEntries: () => [],
					getBranch: () => [],
					appendCustomEntry: vi.fn(),
				},
			}) as unknown as AgentSession;

		try {
			// First run: pick Upload Report, then accept default "Cancel" on confirmation dialog.
			{
				const ui = new TuiMainScreen(new VirtualTerminal());
				const editorContainer = new Container();
				const editor = new Editor(ui, getEditorTheme());
				const showStatus = vi.fn();

				const report = reportBug({
					session: makeSession(),
					ui,
					editorContainer,
					editor,
					keybindings,
					showStatus,
					showError: vi.fn(),
				});

				(editorContainer.children[0] as ExtensionEditorComponent).handleInput("\r");
				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				(editorContainer.children[0] as ExtensionSelectorComponent).handleInput("\r");
				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				const deliverySelector = editorContainer.children[0] as ExtensionSelectorComponent;
				expect(stripTerminalSequences(deliverySelector.render(120).join("\n"))).toContain(
					"https://bugs.vertebral.example/v1/bug-reports",
				);
				// Select "Upload Report" (index 1 of ["Export as Zip", "Upload Report", "Cancel"])
				deliverySelector.handleInput("j");
				deliverySelector.handleInput("\r");

				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				const confirmSelector = editorContainer.children[0] as ExtensionSelectorComponent;
				const confirmText = stripTerminalSequences(confirmSelector.render(120).join("\n"));
				expect(confirmText).toContain("Confirm bug report upload");
				expect(confirmText).toContain("https://bugs.vertebral.example/v1/bug-reports");
				expect(confirmText).toContain("transcript");
				// Default selection is "Cancel"
				confirmSelector.handleInput("\r");
				await report;
				expect(showStatus).toHaveBeenCalledWith("Bug report cancelled");
				expect(fetchSpy).not.toHaveBeenCalled();
			}

			// Second run: explicitly select "Confirm upload".
			{
				const ui = new TuiMainScreen(new VirtualTerminal());
				const editorContainer = new Container();
				const editor = new Editor(ui, getEditorTheme());
				const showStatus = vi.fn();
				const showError = vi.fn();
				const session = makeSession();

				const report = reportBug({
					session,
					ui,
					editorContainer,
					editor,
					keybindings,
					showStatus,
					showError,
				});

				(editorContainer.children[0] as ExtensionEditorComponent).handleInput("\r");
				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				(editorContainer.children[0] as ExtensionSelectorComponent).handleInput("\r");
				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				const deliverySelector = editorContainer.children[0] as ExtensionSelectorComponent;
				deliverySelector.handleInput("j");
				deliverySelector.handleInput("\r");

				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				const confirmSelector = editorContainer.children[0] as ExtensionSelectorComponent;
				confirmSelector.handleInput("j");
				confirmSelector.handleInput("\r");
				await report;

				expect(showError).not.toHaveBeenCalled();
				expect(fetchSpy).toHaveBeenCalledTimes(1);
				const [requestUrl, requestInit] = fetchSpy.mock.calls[0] ?? [];
				expect(requestUrl).toBe("https://bugs.vertebral.example/v1/bug-reports");
				expect((requestInit as RequestInit | undefined)?.headers).toBeUndefined();
				expect(showStatus).toHaveBeenCalledWith("Bug report uploaded. Report ID: rep-123");
			}
		} finally {
			setKeybindings(previousKeybindings);
			if (previousEndpoint === undefined) delete process.env.VERTEBRAL_BUG_REPORT_URL;
			else process.env.VERTEBRAL_BUG_REPORT_URL = previousEndpoint;
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (previousOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = previousOffline;
		}
	});
});

describe("bug report redaction", () => {
	it("removes URL credentials and secret query parameters", () => {
		expect(redactUrl("https://user:pass@proxy.example.com:8080/")).toBe("https://proxy.example.com:8080/");
		expect(redactUrl("git:https://pat@github.com/org/repo")).toBe("git:https://github.com/org/repo");
		expect(redactUrl("https://api.example/v1?api-key=abc&model=x")).toBe(
			"https://api.example/v1?api-key=%3Credacted%3E&model=x",
		);
	});

	it("redacts nested secret values without hiding token counts", () => {
		expect(
			redactJsonValue({
				apiKey: "sk-123",
				headers: { Authorization: "Bearer x", "X-Trace": "1" },
				compaction: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
				baseUrl: "https://me:secret@example.com/",
			}),
		).toEqual({
			apiKey: "<redacted>",
			headers: { Authorization: "<redacted>", "X-Trace": "1" },
			compaction: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
			baseUrl: "https://example.com/",
		});
	});
});
