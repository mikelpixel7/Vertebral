import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getModel } from "@earendil-works/pi-ai/compat";
import { UserEntry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { JsonlStorage } from "@earendil-works/pi-durable/storage/jsonl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { openDurableHost } from "../src/core/durable/host.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

describe("openDurableHost JSONL fsync", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("opens JSONL storage with explicit { fsync: true } and flushes main.jsonl on commit", async () => {
		const storageDirectory = mkdtempSync(join(tmpdir(), "pi-durable-host-fsync-"));
		tempDirs.push(storageDirectory);

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(authStorage));

		const openSpy = vi.spyOn(JsonlStorage, "open");
		const originalFlushFile = NodeExecutionEnv.prototype.flushFile;
		const flushedFiles: string[] = [];
		vi.spyOn(NodeExecutionEnv.prototype, "flushFile").mockImplementation(async function (
			this: NodeExecutionEnv,
			filePath,
			ctx,
		) {
			flushedFiles.push(basename(filePath));
			return originalFlushFile.call(this, filePath, ctx);
		});

		const host = await openDurableHost({
			modelRuntime,
			model: getModel("anthropic", "claude-sonnet-4-6")!,
			thinkingLevel: "high",
			cwd: process.cwd(),
			storageDirectory,
		});

		try {
			expect(openSpy).toHaveBeenCalledWith(
				storageDirectory,
				expect.any(NodeExecutionEnv),
				BACKGROUND_CONTEXT,
				expect.objectContaining({ fsync: true }),
			);

			flushedFiles.length = 0;
			await host.conversation.commit(
				(tx) =>
					tx.appendEntry(UserEntry, host.conversation.id, {
						model: [{ role: "user", content: "hello", timestamp: Date.now() }],
					}),
				BACKGROUND_CONTEXT,
			);
			expect(flushedFiles).toContain("main.jsonl");
		} finally {
			await host.close();
		}
	});
});
