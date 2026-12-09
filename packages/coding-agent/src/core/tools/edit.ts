import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { splitBom } from "../../utils/text.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	type Edit,
	generateEditDiff,
	normalizeToLF,
} from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { type EditRenderState, editRenderers } from "./renderers/edit.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({
			description:
				"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
		}),
		newText: Type.String({ description: "Replacement text for this targeted edit." }),
	},
	{},
);

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		edits: Type.Array(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	},
	{},
);

export const editToolSystemPromptContribution = {
	snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
	guidelines: [
		"Use edit for targeted changes. Batch changes to one file in a single call.",
		"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
	],
} as const;

export type EditToolInput = Static<typeof editSchema>;
type LegacyEditToolInput = EditToolInput & {
	oldText?: unknown;
	newText?: unknown;
};

type SingleEditInput = { oldText: string; newText: string };

function isSingleEditInput(value: unknown): value is SingleEditInput {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}

	const edit = value as Record<string, unknown>;
	return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/**
	 * Write raw bytes, so content the caller did not ask to change keeps its exact bytes.
	 * When omitted, files that are not valid UTF-8 are refused instead of being re-encoded.
	 */
	writeFileBuffer?: (absolutePath: string, content: Buffer) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	writeFileBuffer: (path, content) => fsWriteFile(path, content),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

export interface EditToolOptions {
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object") {
		return input as EditToolInput;
	}

	const args = input as Record<string, unknown>;

	// Some models (Opus 4.6, GLM-5.1) send edits as a JSON string instead of an array.
	// Others send a single edit object instead of a one-element edits array.
	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) {
				args.edits = parsed;
			} else if (isSingleEditInput(parsed)) {
				args.edits = [parsed];
			}
		} catch {}
	} else if (isSingleEditInput(args.edits)) {
		args.edits = [args.edits];
	}

	const legacy = args as LegacyEditToolInput;
	if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") {
		return args as EditToolInput;
	}

	const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
	edits.push({ oldText: legacy.oldText, newText: legacy.newText });
	const { oldText: _oldText, newText: _newText, ...rest } = legacy;
	return { ...rest, edits } as EditToolInput;
}

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	return { path: input.path, edits: input.edits };
}

/**
 * Splice edits into a file that is not valid UTF-8 by matching raw bytes, so every byte the caller did
 * not target is written back unchanged. Matching is exact and unique: a fuzzy or ambiguous match would
 * mean guessing which bytes to rewrite, so those cases refuse instead of writing.
 */
function applyEditsToBytes(buffer: Buffer, edits: Edit[], path: string): { written: Buffer; details: EditToolDetails } {
	const spans: { start: number; end: number; newBytes: Buffer }[] = [];

	for (let i = 0; i < edits.length; i++) {
		const edit = edits[i];
		if (edit.oldText.length === 0) {
			throw new Error(`edits[${i}] has empty oldText in ${path}. Provide the exact text to replace.`);
		}

		// Try the exact UTF-8 bytes of oldText, then the CRLF form, so a mixed-line-ending file is not guessed at.
		const candidates = [Buffer.from(edit.oldText, "utf-8")];
		if (edit.oldText.includes("\n")) {
			candidates.push(Buffer.from(edit.oldText.replace(/\n/g, "\r\n"), "utf-8"));
		}

		let start = -1;
		let matched: Buffer | undefined;
		for (const candidate of candidates) {
			const at = buffer.indexOf(candidate);
			if (at === -1) continue;
			if (buffer.indexOf(candidate, at + 1) !== -1) {
				throw new Error(
					`edits[${i}] matches more than one location in ${path} at the byte level. Include more context to make it unique.`,
				);
			}
			start = at;
			matched = candidate;
			break;
		}

		if (matched === undefined) {
			throw new Error(
				`Could not edit file: ${path} is not valid UTF-8 and edits[${i}] could not be matched against the raw bytes. Refusing to write, because a byte-level miss would corrupt the file.`,
			);
		}

		spans.push({ start, end: start + matched.length, newBytes: Buffer.from(edit.newText, "utf-8") });
	}

	spans.sort((a, b) => a.start - b.start);
	for (let i = 1; i < spans.length; i++) {
		if (spans[i - 1].end > spans[i].start) {
			throw new Error(`edits overlap in ${path}. Merge them into one edit or target disjoint regions.`);
		}
	}

	const parts: Buffer[] = [];
	let cursor = 0;
	for (const span of spans) {
		parts.push(buffer.subarray(cursor, span.start), span.newBytes);
		cursor = span.end;
	}
	parts.push(buffer.subarray(cursor));
	const written = Buffer.concat(parts);

	// The diff is for display only. latin1 maps one byte to one character, so these offsets are byte offsets
	// and the written file above is never derived from these strings.
	const replacements = spans.map((span) => ({
		matchIndex: span.start,
		matchLength: span.end - span.start,
		newText: span.newBytes.toString("latin1"),
	}));
	const details = generateEditDiff(path, buffer.toString("latin1"), written.toString("latin1"), replacements);

	return { written, details };
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	const ops = options?.operations ?? defaultEditOperations;
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		promptSnippet: editToolSystemPromptContribution.snippet,
		promptGuidelines: [...editToolSystemPromptContribution.guidelines],
		parameters: editSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderShell: "self",
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ExtensionContext) {
			const { path, edits } = validateEditInput(input);
			const absolutePath = resolveToCwd(path, ctx?.cwd || cwd);

			return withFileMutationQueue(absolutePath, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();

				// Check if file exists.
				try {
					await ops.access(absolutePath);
				} catch (error: unknown) {
					throwIfAborted();
					const errorMessage =
						error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
					throw new Error(`Could not edit file: ${path}. ${errorMessage}.`);
				}
				throwIfAborted();

				// Read the file.
				const buffer = await ops.readFile(absolutePath);
				throwIfAborted();

				// A file that is not valid UTF-8 cannot pass through a string without losing bytes: every invalid
				// sequence becomes U+FFFD on the way back out. Refuse or splice raw bytes; never rewrite silently.
				let isUtf8 = true;
				try {
					new TextDecoder("utf-8", { fatal: true }).decode(buffer);
				} catch {
					isUtf8 = false;
				}

				if (!isUtf8) {
					if (!ops.writeFileBuffer) {
						throw new Error(
							`Could not edit file: ${path} is not valid UTF-8 and custom edit operations do not support byte-preserving writes.`,
						);
					}

					const byteEdit = applyEditsToBytes(buffer, edits, path);
					await ops.writeFileBuffer(absolutePath, byteEdit.written);
					throwIfAborted();

					return {
						content: [
							{
								type: "text",
								text: `Successfully replaced ${edits.length} block(s) in ${path}.`,
							},
						],
						details: byteEdit.details,
					};
				}

				const rawContent = buffer.toString("utf-8");
				throwIfAborted();

				// Strip BOM before matching. The model will not include an invisible BOM in oldText.
				const { bom, text: content } = splitBom(rawContent);
				const normalizedContent = normalizeToLF(content);
				const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
					normalizedContent,
					edits,
					path,
				);
				// Diff before writing, so diff computation cannot fail after the write.
				const editDiff = generateEditDiff(path, baseContent, newContent, replacements);
				throwIfAborted();

				// Splice into the original text, so untouched lines keep their line endings. Without any CR
				// the original is the normalized text, and the normalized result is already final.
				const finalContent =
					bom + (content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
				if (ops.writeFileBuffer) {
					await ops.writeFileBuffer(absolutePath, Buffer.from(finalContent, "utf-8"));
				} else {
					await ops.writeFile(absolutePath, finalContent);
				}
				throwIfAborted();

				return {
					content: [
						{
							type: "text",
							text: `Successfully replaced ${edits.length} block(s) in ${path}.`,
						},
					],
					details: editDiff,
				};
			});
		},
		...editRenderers,
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): TypeBoxAgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
