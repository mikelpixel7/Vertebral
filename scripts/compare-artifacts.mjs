#!/usr/bin/env node
/**
 * compare-artifacts.mjs — state the difference between two shipped tarballs.
 *
 * Usage: node scripts/compare-artifacts.mjs <this.tgz> <compared.tgz> [--why "reason"]
 *
 * A byte delta between two releases is a fact with two homes the moment someone types it into a
 * receipt. This reads both artifacts and prints the comparison; the reason is passed in, because that
 * is the only part a machine cannot derive.
 *
 * Prints markdown on stdout. Exit 1 if either artifact cannot be read.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const files = [];
let why = null;
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === "--why") {
		why = argv[++i] ?? null;
		continue;
	}
	files.push(argv[i]);
}

if (files.length !== 2) {
	console.error('usage: node scripts/compare-artifacts.mjs <this.tgz> <compared.tgz> [--why "reason"]');
	process.exit(2);
}

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** path -> size, from the tar listing. Sizes, not hashes: the tar is already a compressed stream. */
function listing(tgz) {
	const r = spawnSync("tar", ["--force-local", "-tzvf", tgz], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
	if (r.status !== 0) {
		console.error(`could not list ${tgz}: ${(r.stderr || "").slice(0, 300)}`);
		process.exit(1);
	}
	const map = new Map();
	for (const line of r.stdout.split("\n")) {
		const m = line.match(/^(\S+)\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/);
		if (m) map.set(m[3].trim(), Number(m[2]));
	}
	return map;
}

const [mine, theirs] = files.map((f) => path.resolve(f));
for (const f of [mine, theirs]) {
	if (!fs.existsSync(f)) {
		console.error(`missing artifact: ${f}`);
		process.exit(1);
	}
}

const newMap = listing(mine);
const oldMap = listing(theirs);
const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);

const newBytes = fs.statSync(mine).size;
const oldBytes = fs.statSync(theirs).size;
const delta = newBytes - oldBytes;
const sign = (n) => (n >= 0 ? "+" : "");

// A bundler derives a chunk name from its content, so pairing old names to new ones would invent a
// relationship the tool never had. What is actually true is the size multiset: how many files exist at
// each size on each side. A size present on both sides is matched and not reported; a size present on
// one side only is a real difference in content.
const countBySize = (m) => {
	const c = new Map();
	for (const size of m.values()) c.set(size, (c.get(size) || 0) + 1);
	return c;
};
const namesBySize = (m) => {
	const c = new Map();
	for (const [name, size] of m) {
		if (!c.has(size)) c.set(size, []);
		c.get(size).push(path.basename(name));
	}
	return c;
};

const oldSizes = countBySize(oldMap);
const newSizes = countBySize(newMap);
const oldNames = namesBySize(oldMap);
const newNames = namesBySize(newMap);

const label = (names) => (names.length > 1 ? `${names[0]} (+${names.length - 1} more)` : names[0]);
const rows = [];

for (const [size, count] of [...oldSizes].sort((a, b) => b[0] - a[0])) {
	const matched = Math.min(count, newSizes.get(size) || 0);
	if (matched === count) continue;
	rows.push(`| \`${label(oldNames.get(size).slice(0, count - matched))}\` | ${size.toLocaleString("en-US")} | — | — | gone |`);
}
for (const [size, count] of [...newSizes].sort((a, b) => b[0] - a[0])) {
	const matched = Math.min(count, oldSizes.get(size) || 0);
	if (matched === count) continue;
	rows.push(`| — | — | \`${label(newNames.get(size).slice(0, count - matched))}\` | ${size.toLocaleString("en-US")} | new |`);
}

const commonFiles = [...oldSizes].reduce((a, [size, count]) => a + Math.min(count, newSizes.get(size) || 0), 0);

const out = [
	"",
	`## Comparison with \`${path.basename(theirs)}\``,
	"",
	"| | this artifact | compared artifact |",
	"|---|---|---|",
	`| bytes | ${newBytes.toLocaleString("en-US")} | ${oldBytes.toLocaleString("en-US")} (${sign(delta)}${delta.toLocaleString("en-US")}) |`,
	`| sha256 | \`${sha256(mine)}\` | \`${sha256(theirs)}\` |`,
	`| files | ${newMap.size} | ${oldMap.size} |`,
	`| total unpacked | ${sum(newMap).toLocaleString("en-US")} | ${sum(oldMap).toLocaleString("en-US")} |`,
	"",
	...(rows.length
		? [
				`Files whose size exists on one side only — ${commonFiles} of ${newMap.size} files match a size on both sides.`,
				"A bundler renames a chunk when its content changes, so names are not comparable across builds; sizes are.",
				"",
				"| compared artifact | bytes | this artifact | bytes | state |",
				"|---|---|---|---|---|",
				...rows,
				"",
			]
		: ["No file differs in size; only names may have changed.", ""]),
	...(why ? [`**Why:** ${why}`, ""] : []),
].join("\n");

console.log(out);
