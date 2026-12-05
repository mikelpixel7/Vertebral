#!/usr/bin/env node
/**
 * R2 gate: a candidate is not cut until the packed artifact has been installed into a fresh prefix and started from
 * there.
 *
 * The test suite runs against the repository, where every relative path in `src/` resolves. A bundle that reaches for a
 * sibling package with `new URL("../../other-package/dist/...", import.meta.url)` passes all 3,284 tests and then throws
 * `Cannot find module` on the first command a user types. This script is the check that cannot be fooled by the repo:
 * pack, install into a directory that has nothing to do with the repository, run the installed binary.
 *
 * Usage:
 *   node packages/coding-agent/scripts/verify-packed-artifact.mjs [--out <dir>]
 *
 * Exit 0 only when the packed tarball installs into a fresh prefix and `<prefix>/pi --version` prints the package
 * version. Prints the tarball path, size, sha256, install prefix and the installed package list.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));

const outIndex = process.argv.indexOf("--out");
const outDir = outIndex === -1 ? mkdtempSync(join(tmpdir(), "pi-artifact-")) : resolve(process.argv[outIndex + 1]);

function run(command, args, options = {}) {
	return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

function fail(message) {
	console.error(`FAIL ${message}`);
	process.exit(1);
}

function newestMtime(directory) {
	let newest = 0;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs);
	}
	return newest;
}

// 0. Build. `dist/` is gitignored, so packing without a build ships whatever the last build left behind: an artifact
// that installs, starts and answers, and is not the code under review. Build from the repo root, then refuse to pack a
// bundle older than the sources it claims to contain - a silent no-op build must fail the gate, not pass it.
run("npm", ["run", "build:offline"], {
	cwd: resolve(packageDir, "..", ".."),
	shell: true,
	stdio: ["ignore", "inherit", "inherit"],
});
const bundleDir = join(packageDir, "dist");
if (!statSync(bundleDir).isDirectory()) fail(`build produced no ${bundleDir}`);
const newestSource = newestMtime(join(packageDir, "src"));
const newestBundle = newestMtime(bundleDir);
if (newestBundle < newestSource) {
	fail(
		`dist/ is older than src/ (bundle ${new Date(newestBundle).toISOString()} < source ${new Date(newestSource).toISOString()}): packing would ship stale code`,
	);
}

// 1. Pack. The tarball is the artifact; nothing else is installed below.
const packOutput = run("npm", ["pack", "--pack-destination", outDir], { cwd: packageDir, shell: true });
const tarballName = packOutput.trim().split("\n").pop().trim();
const tarball = join(outDir, tarballName);
if (!statSync(tarball).isFile()) fail(`npm pack did not produce ${tarball}`);

const bytes = statSync(tarball).size;
const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");

// 2. Fresh prefix that shares nothing with the repository.
const prefix = mkdtempSync(join(tmpdir(), "pi-prefix-"));
try {
	run("npm", ["install", "-g", "--ignore-scripts", "--prefix", prefix, tarball], { shell: true });

	const binary = process.platform === "win32" ? join(prefix, "pi.cmd") : join(prefix, "bin", "pi");
	const version = run(binary, ["--version"], { shell: process.platform === "win32" }).trim();
	const expected = packageJson.version;
	if (version !== expected) fail(`installed binary printed ${JSON.stringify(version)}, expected ${expected}`);

	const installed = run("npm", ["ls", "-g", "--prefix", prefix, "--depth", "0", "--json"], { shell: true });
	const installedNames = Object.keys(JSON.parse(installed).dependencies ?? {});

	// `@earendil-works/pi-durable` must resolve from the installed tree, not from a monorepo sibling.
	const durableDir = join(
		prefix,
		"node_modules",
		...packageJson.name.split("/"),
		"node_modules",
		"@earendil-works",
		"pi-durable",
	);
	let durableResolved = "absent";
	try {
		durableResolved = statSync(join(durableDir, "package.json")).isFile() ? "installed" : "absent";
	} catch {
		// reported below as absent
	}
	if (durableResolved !== "installed") fail(`@earendil-works/pi-durable is not installed at ${durableDir}`);

	console.log(`OK artifact ${tarball}`);
	console.log(`   bytes  ${bytes}`);
	console.log(`   sha256 ${sha256}`);
	console.log(`   prefix ${prefix}`);
	console.log(`   ${binary} --version -> ${version}`);
	console.log(`   packages ${installedNames.join(", ")}`);
	console.log(`   pi-durable ${durableResolved} at ${durableDir}`);
} finally {
	rmSync(prefix, { recursive: true, force: true });
}
