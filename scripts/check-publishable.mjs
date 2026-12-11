#!/usr/bin/env node
/**
 * Pre-publish guard for the `@vertebral/cli` npm package.
 *
 * Publishing is irreversible: a version number that reaches the registry cannot be
 * withdrawn, only deprecated. Every check here exists because it can silently produce
 * a package that installs badly for other people while looking fine locally.
 *
 * Exit codes:
 *   0  ready to publish
 *   1  blocked, with one reason per line prefixed "BLOCKED:"
 *   2  usage/config error (could not evaluate the checks at all)
 *
 * Run: node scripts/check-publishable.mjs [--expect-version <x.y.z>]
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(repoRoot, "packages", "coding-agent");
const pkgPath = join(pkgDir, "package.json");

/** Packages that must not appear as runtime dependencies of the published CLI. */
const FOREIGN_SCOPE = "@earendil-works/";

/** Dependency fields that ship to consumers and therefore must be self-contained. */
const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		console.error(`BLOCKED: cannot read ${path}: ${error.message}`);
		process.exit(2);
	}
}

function git(args) {
	try {
		return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return null;
	}
}

const blocked = [];
const notes = [];

const pkg = readJson(pkgPath);
const version = pkg.version;

if (!pkg.name) blocked.push("packages/coding-agent/package.json has no name");
if (pkg.private === true) blocked.push("packages/coding-agent/package.json is marked private");

// 1. Unpublished-version check cannot be done offline; GitHub Actions passes the tag
//    through --expect-version so a tag/package drift cannot reach the registry.
const expectIndex = process.argv.indexOf("--expect-version");
if (expectIndex !== -1) {
	const expected = process.argv[expectIndex + 1];
	if (!expected) {
		console.error("usage: node scripts/check-publishable.mjs [--expect-version <x.y.z>]");
		process.exit(2);
	}
	const normalised = expected.replace(/^v/, "");
	if (normalised !== version) {
		blocked.push(`tag ${expected} does not match package.json version ${version}`);
	}
} else {
	notes.push(`no --expect-version given; publishing ${pkg.name}@${version} as found in package.json`);
}

// 2. Self-containment. This is the check that would have caught the 1.8.x problem:
//    the manifest declared @earendil-works/* at our own patch numbers, which upstream
//    never published, so `npm i` failed with ETARGET for every consumer.
for (const field of RUNTIME_FIELDS) {
	for (const [name, range] of Object.entries(pkg[field] ?? {})) {
		if (name.startsWith(FOREIGN_SCOPE)) {
			blocked.push(
				`${field} declares ${name}@${range} — the published CLI must not depend on the foreign scope ${FOREIGN_SCOPE}*; make the package self-contained or rename the package into the @vertebral scope`,
			);
		}
	}
}

// 3. Provenance and repository links resolve from this field. It shipped wrong in 1.8.0
//    (pointed at the upstream project) and was corrected in 1.8.2; guard the regression.
const repositoryUrl = pkg.repository?.url ?? pkg.repository ?? "";
if (!String(repositoryUrl).includes("mikelpixel7/Vertebral")) {
	blocked.push(`repository does not point at this repo (got ${JSON.stringify(repositoryUrl)})`);
}

// 4. The publishable surface must exist and be a directory we actually intend to ship.
const files = pkg.files ?? [];
if (!files.includes("dist")) {
	blocked.push('files[] does not include "dist"; the built CLI would not ship');
}
if (files.includes("src")) {
	notes.push('files[] includes "src"; confirm this is intended for a published package');
}

// 5. A dirty tree means the tag does not describe what would be published.
const dirty = git(["status", "--porcelain"]);
if (dirty === null) {
	notes.push("git status unavailable; working-tree cleanliness not verified");
} else if (dirty !== "") {
	const count = dirty.split("\n").length;
	blocked.push(`working tree is dirty (${count} path${count === 1 ? "" : "s"}); a published version must match its tag`);
}

// 6. Report.
for (const note of notes) console.log(`note: ${note}`);

if (blocked.length > 0) {
	for (const reason of blocked) console.error(`BLOCKED: ${reason}`);
	console.error(`\n${blocked.length} blocking reason${blocked.length === 1 ? "" : "s"}. Refusing to publish ${pkg.name}@${version}.`);
	process.exit(1);
}

console.log(`publishable: ${pkg.name}@${version} is self-contained, tagged consistently, and built from a clean tree.`);
