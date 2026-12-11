#!/usr/bin/env node
/**
 * Detects drift between the committed model catalogue and the code that consumes it.
 *
 * Default (offline, no writes, no network - safe for `npm run check`):
 *   1. every committed `src/providers/data/*.json` shard still matches its recorded
 *      sha256 in `.manifest.json` (catches a hand-edited catalogue)
 *   2. the manifest's `structureHash` still describes those shards
 *   3. the generated provider shards and `src/models.generated.ts` aggregator still
 *      agree with the data directory (catches a half-finished regeneration)
 *   4. `packages/ai`'s `build` script does not run a network catalogue generator
 *      (the v1.8.1 regression: `build` ran `generate-models`, so every build rewrote
 *      25 tracked catalogue files)
 *
 * `--regenerate` (opt-in, requires network): regenerates the catalogue into a temp
 * directory and reports whether the model content would change. It never touches the
 * working tree.
 *
 * Why the default mode does not regenerate: `catalog/generate.ts` stamps
 * `new Date().toISOString()` into `.manifest.json`, so regeneration can never be
 * byte-reproducible, and `loadCatalogSources()` fetches models.dev, OpenRouter, the
 * Vercel AI Gateway, NVIDIA NIM and the Radius gateway. A gate that depends on
 * upstream availability fails for reasons unrelated to the commit.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const aiRoot = join(repoRoot, "packages", "ai");
const dataDir = join(aiRoot, "src", "providers", "data");
const providersDir = join(aiRoot, "src", "providers");
const aggregatorPath = join(aiRoot, "src", "models.generated.ts");
const MANIFEST = ".manifest.json";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sortedRecord = (entries) =>
	Object.fromEntries(Array.from(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Provider ids, sorted, in the order the generated aggregator imports them. */
function providerIdsFromAggregator() {
	const source = readFileSync(aggregatorPath, "utf8");
	const pattern =
		/^import \{ [A-Z][A-Z0-9_]*_CLASSIFIER_MODELS, [A-Z][A-Z0-9_]*_IMAGE_MODELS, [A-Z][A-Z0-9_]*_MODELS \} from "\.\/providers\/([^"/]+)\.models\.ts";$/gm;
	return Array.from(source.matchAll(pattern), (m) => m[1]).sort();
}

/** `{ provider: { "type:id": api } }` derived from the committed shards. */
function structureFromShards(providerIds) {
	const structure = {};
	for (const providerId of providerIds) {
		const groups = JSON.parse(readFileSync(join(dataDir, `${providerId}.json`), "utf8"));
		const entries = {};
		for (const [api, group] of Object.entries(groups)) {
			for (const identity of Object.keys(group)) entries[identity] = api;
		}
		structure[providerId] = entries;
	}
	return structure;
}

function structureHash(structure) {
	const normalized = sortedRecord(
		Object.entries(structure).map(([provider, models]) => [provider, sortedRecord(Object.entries(models))]),
	);
	return sha256(JSON.stringify(normalized));
}

/** Flatten a committed shard to `Map<"type:id", entry>`. */
function flattenShard(providerId) {
	const groups = JSON.parse(readFileSync(join(dataDir, `${providerId}.json`), "utf8"));
	const flat = new Map();
	for (const group of Object.values(groups)) {
		for (const [identity, entry] of Object.entries(group)) flat.set(identity, entry);
	}
	return flat;
}

function checkOffline() {
	const manifestPath = join(dataDir, MANIFEST);
	if (!existsSync(manifestPath)) {
		return [`missing ${MANIFEST} in packages/ai/src/providers/data`];
	}
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const failures = [];

	const actualFiles = readdirSync(dataDir)
		.filter((entry) => entry.endsWith(".json") && entry !== MANIFEST)
		.sort();
	const manifestFiles = Object.keys(manifest.files ?? {}).sort();
	const missing = manifestFiles.filter((file) => !actualFiles.includes(file));
	const extra = actualFiles.filter((file) => !manifestFiles.includes(file));
	if (missing.length > 0) failures.push(`catalogue files missing: ${missing.join(", ")}`);
	if (extra.length > 0) failures.push(`catalogue files not in manifest: ${extra.join(", ")}`);

	// 1. shard bytes must match the manifest hashes.
	for (const file of actualFiles) {
		const recorded = manifest.files?.[file];
		if (recorded === undefined) continue;
		if (sha256(readFileSync(join(dataDir, file), "utf8")) !== recorded) {
			failures.push(`${file} was modified after generation (sha256 mismatch with ${MANIFEST})`);
		}
	}

	// 2. structure hash must describe the shards.
	const providerIds = providerIdsFromAggregator();
	const actualStructureHash = structureHash(structureFromShards(providerIds));
	if (manifest.structureHash !== actualStructureHash) {
		failures.push(
			`${MANIFEST} structureHash does not describe the committed shards (manifest ${manifest.structureHash}, actual ${actualStructureHash})`,
		);
	}

	// 3. generated shards and aggregator must agree with the data directory.
	const shardFiles = readdirSync(providersDir)
		.filter((entry) => entry.endsWith(".models.ts"))
		.sort();
	const expectedShards = providerIds.map((id) => `${id}.models.ts`).sort();
	if (shardFiles.join(",") !== expectedShards.join(",")) {
		failures.push(
			`generated provider shards do not match the aggregator (aggregator: ${expectedShards.length}, on disk: ${shardFiles.length})`,
		);
	}
	const dataProviders = actualFiles.map((file) => file.replace(/\.json$/, "")).sort();
	if (dataProviders.join(",") !== providerIds.join(",")) {
		failures.push(
			`catalogue data providers do not match the aggregator (aggregator: ${providerIds.length}, data dir: ${dataProviders.length})`,
		);
	}

	// 4. `build` must not regenerate the catalogue from the network.
	const aiPackage = JSON.parse(readFileSync(join(aiRoot, "package.json"), "utf8"));
	const buildScript = aiPackage.scripts?.build ?? "";
	if (/generate-models|hydrate-model-data|generate-model-catalog/.test(buildScript)) {
		failures.push(
			`packages/ai "build" runs a network catalogue generator (${JSON.stringify(buildScript)}); it must map to build:offline so builds never rewrite tracked catalogue files`,
		);
	}

	return failures;
}

function checkRegenerate() {
	const outDir = mkdtempSync(join(tmpdir(), "model-data-drift-"));
	try {
		console.log("Regenerating catalogue from upstream (network required)...");
		const result = spawnSync(
			process.execPath,
			["catalog/generate.ts", "--strict", "--json-only", "--json-output", outDir],
			{ cwd: aiRoot, stdio: "inherit" },
		);
		if (result.status !== 0) {
			console.error("Regeneration failed; cannot evaluate drift.");
			process.exitCode = 2;
			return;
		}

		const generatedIds = JSON.parse(readFileSync(join(outDir, "providers.json"), "utf8"));
		const committedIds = providerIdsFromAggregator();
		const failures = [];

		for (const id of committedIds.filter((value) => !generatedIds.includes(value))) {
			failures.push(`${id}.json would be removed (no longer generated)`);
		}
		for (const id of generatedIds.filter((value) => !committedIds.includes(value))) {
			failures.push(`${id}.json would be added (newly generated)`);
		}

		// Compare model content, ignoring JSON key order and the manifest timestamp.
		const canonical = (entries) =>
			JSON.stringify(Array.from(entries.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
		for (const id of committedIds.filter((value) => generatedIds.includes(value))) {
			const generated = new Map(
				JSON.parse(readFileSync(join(outDir, "providers", `${id}.all.json`), "utf8")).map((entry) => [
					`${entry.type}:${entry.id}`,
					entry,
				]),
			);
			const committed = flattenShard(id);
			const added = [...generated.keys()].filter((key) => !committed.has(key));
			const removed = [...committed.keys()].filter((key) => !generated.has(key));
			const changed = [...generated.keys()].filter(
				(key) =>
					committed.has(key) &&
					canonical(new Map([[key, generated.get(key)]])) !== canonical(new Map([[key, committed.get(key)]])),
			);
			if (added.length > 0 || removed.length > 0 || changed.length > 0) {
				const detail = [
					added.length > 0 ? `added: ${added.slice(0, 4).join(", ")}` : "",
					removed.length > 0 ? `removed: ${removed.slice(0, 4).join(", ")}` : "",
				]
					.filter(Boolean)
					.join("; ");
				failures.push(
					`${id}.json: ${added.length} added, ${removed.length} removed, ${changed.length} changed${detail ? ` (${detail})` : ""}`,
				);
			}
		}

		if (failures.length === 0) {
			console.log("No model content drift: regenerating would not change the tracked catalogue.");
			return;
		}
		console.error(`Model content drift detected in ${failures.length} provider file(s):`);
		for (const failure of failures) console.error(`  - ${failure}`);
		console.error(
			"\nAdvisory only: upstream catalogue changes are expected. Regenerate deliberately with " +
				"`npm run generate:models` and review the diff; do not wire this mode into `npm run check`.",
		);
		process.exitCode = 1;
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}

if (process.argv.includes("--regenerate")) {
	checkRegenerate();
} else {
	const failures = checkOffline();
	if (failures.length > 0) {
		console.error("Model catalogue drift detected:");
		for (const failure of failures) console.error(`  - ${failure}`);
		process.exitCode = 1;
	} else {
		console.log("Model catalogue is consistent (manifest hashes, structure, generated bindings, build script).");
	}
}
