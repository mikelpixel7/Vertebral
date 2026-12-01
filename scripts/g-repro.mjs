#!/usr/bin/env node
/**
 * G-REPRO — the reproducibility gate. Condition 9, in waiting.
 *
 * It asserts the thing a tag claims: "these bytes are that commit". Two claims, both mechanical:
 *
 *   1. Building the same commit twice, from clean trees, yields the SAME sha256.
 *   2. The shipped artifact's sha256 equals a fresh build's.
 *
 * It cannot pass by accident. On the tree as of 2026-12-01 it FAILS, which is why it is not yet
 * an active condition: a gate that has never been red is not evidence (see the B3 lesson — the old
 * transcript check passed a spawn-failure transcript for a whole day).
 *
 * Usage:
 *   node scripts/g-repro.mjs --ref <commit> [--runs 2] [--shipped <path-to.tgz>]
 *
 * Exit: 0 = every claim that was checked passed (claim 1 always, claim 2 only with --shipped);
 *       1 = not reproducible (or shipped mismatch);
 *       2 = usage/setup error.
 *
 * WHY IT EXISTS: three builds of f81269f60 produced 5,672,633 / 5,671,862 / 5,671,660 bytes with
 * 1,391 / 1,386 / 1,386 model ids. catalog/generate.ts:150 stages inside src/providers and
 * :171/:178 readdirSync that same directory, so a tree that has been built once feeds its own
 * leftovers back into the catalogue. The artifact is a function of the tree, not of the commit.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
	const i = argv.indexOf(`--${name}`);
	return i === -1 ? fallback : argv[i + 1];
};
const REF = arg("ref");
const RUNS = Number(arg("runs", "2"));
const SHIPPED = arg("shipped", null);
if (!REF) {
	console.error("usage: node scripts/g-repro.mjs --ref <commit> [--runs 2] [--shipped <tgz>]");
	process.exit(2);
}
if (!Number.isInteger(RUNS) || RUNS < 2) {
	console.error(`--runs must be an integer >= 2 (got ${RUNS}); one build cannot show reproducibility`);
	process.exit(2);
}

/** Declared-clean environment: no inherited agent roots, no credentials. */
const cleanEnv = () => {
	const env = { ...process.env };
	for (const k of Object.keys(env)) {
		if (/^(PI_|VERTEBRAL_)/.test(k) || /(API_KEY|TOKEN|OPENCODE)/.test(k)) delete env[k];
	}
	return env;
};

function run(cmd, args, cwd, quiet = true) {
	const q = (s) => (/[\s"']/.test(String(s)) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s));
	const line = [cmd, ...args].map(q).join(" ");
	const r = spawnSync(line, { cwd, env: cleanEnv(), encoding: "utf8", shell: true, maxBuffer: 64 * 1024 * 1024 });
	if (!quiet) console.log(`  $ ${line}`);
	if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
	if (r.status !== 0) {
		console.error(`  ! ${line} exited ${r.status}`);
		console.error((r.stderr || r.stdout || "").split("\n").slice(-8).join("\n"));
		process.exit(2);
	}
	return (r.stdout || "").trim();
}

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const repo = run("git", ["rev-parse", "--show-toplevel"], process.cwd());
const built = run("git", ["rev-parse", REF], repo);
console.log(`G-REPRO — reproducibility of a commit`);
console.log(`  ref    ${REF} -> ${built}`);
console.log(`  runs   ${RUNS}`);
console.log(`  shipped ${SHIPPED ?? "(not supplied — claim 2 not checked)"}`);
console.log("");

const results = [];
for (let i = 1; i <= RUNS; i++) {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), `grepro-${i}-`));
	const src = path.join(work, "src");
	try {
		console.log(`[run ${i}] clean tree at ${built}`);
		run("git", ["worktree", "prune"], repo);
		run("git", ["worktree", "add", "-f", "--detach", src, built], repo);
		const dirty = run("git", ["status", "--porcelain"], src);
		if (dirty) {
			console.error(`  ! tree is not clean after checkout:\n${dirty.split("\n").slice(0, 10).join("\n")}`);
			process.exit(2);
		}
		run("npm", ["ci", "--silent"], src);
		run("npm", ["run", "build"], src);
		const packInfo = JSON.parse(run("npm", ["pack", "--json"], path.join(src, "packages/coding-agent")))[0];
		const tgz = path.join(src, "packages/coding-agent", packInfo.filename);
		const sha = sha256(tgz);
		const bytes = fs.statSync(tgz).size;
		console.log(`  sha256 ${sha}  ${bytes} bytes`);
		results.push({ run: i, sha, bytes });
	} finally {
		run("git", ["worktree", "remove", "--force", src], repo);
		fs.rmSync(work, { recursive: true, force: true });
		run("git", ["worktree", "prune"], repo);
	}
}

const shas = [...new Set(results.map((r) => r.sha))];
console.log("");
console.log("| run | bytes | sha256 |");
console.log("|---|---|---|");
for (const r of results) console.log(`| ${r.run} | ${r.bytes} | \`${r.sha}\` |`);
console.log("");

const reproOk = shas.length === 1;
console.log(`REPRODUCIBLE: ${reproOk ? "PASS" : "FAIL"} — ${shas.length} distinct artifact hash(es) from commit ${built.slice(0, 9)}`);

let shippedOk = "NOT-CHECKED";
if (SHIPPED) {
	const shippedSha = sha256(SHIPPED);
	const match = shas.length === 1 && shas[0] === shippedSha;
	shippedOk = match ? "PASS" : "FAIL";
	console.log(
		`SHIPPED_MATCH: ${shippedOk} — shipped ${shippedSha.slice(0, 16)}… vs fresh build ${shas.map((s) => `${s.slice(0, 16)}…`).join(", ")}`,
	);
}

const failed = !reproOk || shippedOk === "FAIL";
const summary = failed
	? "\nRESULT: FAIL — the artifact is a function of the tree, not of the commit. A tag cannot assert these bytes."
	: SHIPPED
		? "\nRESULT: PASS — claim 1 and claim 2: the same commit produced the same bytes, and they are the shipped bytes."
		: "\nRESULT: PASS — claim 1 only: the same commit produced the same bytes. Claim 2 (the shipped artifact equals a fresh build) NOT CHECKED — no --shipped was supplied.";
console.log(summary);
process.exit(failed ? 1 : 0);
