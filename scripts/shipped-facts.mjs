#!/usr/bin/env node
/**
 * Shipped-facts derivation: the single home for facts that appear in shipped docs.
 *
 * THE RULE (Lain, 2026-11-30): no hand-typed fact that has another home. rc2, rc3, rc4 and rc5 were all
 * the same failure — a fact written twice, once in prose and once where it is actually owned, with the
 * prose copy going stale silently. A hash in a document is a fact with two homes. A version in a
 * document is a fact with two homes. An install path in a document is a fact with two homes.
 *
 * So shipped docs do not TYPE these facts. They carry a generated block, and this script is the only
 * thing that writes it:
 *
 *   <!-- BEGIN GENERATED:install -->   ... regenerated, never edited by hand ...   <!-- END GENERATED:install -->
 *
 * Facts are READ from where they are owned:
 *   - package name, version, bin name ....... packages/coding-agent/package.json
 *   - APP_NAME / CONFIG_DIR_NAME ........... the source constant that the runtime itself uses
 *   - artifact basename, install prefix .... scripts/shipped-facts.json (one home, shared with the release tool)
 *
 * The sha256 and byte count are NOT here and must never be: they live only in SHA256.txt beside the
 * artifact, because an artifact cannot contain its own hash.
 *
 * Usage:
 *   node scripts/shipped-facts.mjs --write             regenerate the blocks in the shipped docs
 *   node scripts/shipped-facts.mjs --check <tarball>   verify a packed artifact (this is the gate)
 *
 * Exit: 0 = derived facts are consistent; 1 = a hand-typed fact or a stale block was found.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PKG_DIR = join(ROOT, "packages/coding-agent");
const DOCS = ["README.md", "docs/quickstart.md", "docs/sessions.md", "docs/limitations.md", "docs/providers.md", "docs/models.md"];
const BEGIN = (id) => `<!-- BEGIN GENERATED:${id} -->`;
const END = (id) => `<!-- END GENERATED:${id} -->`;

// ------------------------------------------------------------------ fact sources
function readConstants(pkgJson) {
	const c = pkgJson.piConfig;
	if (!c || !c.name || !c.configDir) {
		throw new Error("package.json has no piConfig.name/piConfig.configDir — the identity constants have no home to read");
	}
	return { appName: c.name, configDir: c.configDir };
}

function readFactsFile() {
	const path = join(ROOT, "scripts/shipped-facts.json");
	let raw;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		throw new Error(
			`missing facts file: ${path} owns the artifact basename and install prefix. Restore it, or the shipped docs have no home to read.`,
		);
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (e) {
		throw new Error(`malformed facts file: ${path} is not valid JSON (${e.message})`);
	}
	for (const key of ["artifactBasename", "installPrefix"]) {
		if (typeof parsed[key] !== "string" || !parsed[key]) {
			throw new Error(`malformed facts file: ${path} has no usable "${key}"`);
		}
	}
	return parsed;
}

function facts(pkgJson) {
	const c = readConstants(pkgJson);
	const f = readFactsFile();
	const binName = Object.keys(pkgJson.bin || {})[0];
	if (!binName) throw new Error("package.json declares no bin — cannot derive the command name");
	return {
		appName: c.appName,
		configDir: c.configDir,
		binName,
		version: pkgJson.version,
		artifactBasename: f.artifactBasename,
		installPrefix: f.installPrefix,
	};
}

/** The generated blocks. Every value below is interpolated from a fact source; none is typed here. */
function renderBlock(id, F) {
	if (id === "install") {
		return [
			"```",
			`npm install -g ./${F.artifactBasename} --prefix ${F.installPrefix}`,
			`${F.installPrefix}\\${F.binName}.cmd --version`,
			"```",
			"",
			`\`--version\` prints \`${F.version}\`. The tarball's hash and byte count are in \`SHA256.txt\` beside it — they are not repeated in this document, because an artifact cannot contain its own hash.`,
		].join("\n");
	}
	if (id === "identity") {
		return [
			`- command: \`${F.binName}\``,
			`- configuration directory: \`%USERPROFILE%\\${F.configDir}\` on Windows (\`~/${F.configDir}\` elsewhere)`,
			`- version: \`${F.version}\``,
		].join("\n");
	}
	throw new Error(`unknown generated block id: ${id}`);
}

// ------------------------------------------------------------------ writer
function writeBlocks() {
	const pkgJson = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
	const F = facts(pkgJson);
	let changed = 0;
	for (const rel of DOCS) {
		const p = join(PKG_DIR, rel);
		if (!existsSync(p)) continue;
		let text = readFileSync(p, "utf8");
		for (const id of ["install", "identity"]) {
			const b = BEGIN(id);
			const e = END(id);
			const start = text.indexOf(b);
			if (start === -1) continue;
			const end = text.indexOf(e, start);
			if (end === -1) throw new Error(`${rel}: ${b} without ${e}`);
			const next = `${b}\n${renderBlock(id, F)}\n${e}`;
			const current = text.slice(start, end + e.length);
			if (current !== next) {
				text = text.slice(0, start) + next + text.slice(end + e.length);
				changed++;
			}
		}
		writeFileSync(p, text);
	}
	console.log(`regenerated ${changed} block(s) from ${F.appName} ${F.version} (bin ${F.binName}, config ${F.configDir}, artifact ${F.artifactBasename}, prefix ${F.installPrefix})`);
}

// ------------------------------------------------------------------ checker (the gate)
function check(target) {
	// Accepts a packed artifact OR a package directory. Directory mode exists so the gate can be
	// mutated and re-run in seconds without a six-minute build — a gate you cannot afford to test is
	// a gate that gets trusted untested.
	let pkg;
	if (target.endsWith(".tgz")) {
		const dir = mkdtempSync(join(tmpdir(), "factsgate-"));
		const slash = (p) => p.replace(/\\/g, "/");
		execFileSync("tar", ["--force-local", "-xzf", target, "-C", slash(dir)], { stdio: "pipe" });
		pkg = join(dir, "package");
	} else {
		pkg = resolve(target);
	}
	const pkgJson = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
	const F = facts(pkgJson);
	const problems = [];

	const walk = (p) => {
		if (!existsSync(p)) return [];
		const out = [];
		for (const n of readdirSync(p)) {
			const full = join(p, n);
			if (statSync(full).isDirectory()) out.push(...walk(full));
			else out.push(full);
		}
		return out;
	};
	const surface = [join(pkg, "README.md"), ...walk(join(pkg, "docs")).filter((f) => f.endsWith(".md"))].filter(existsSync);

	// Rules. Each one is a fact that must not have a second home on the shipped surface.
	const RULES = [
		{
			name: "sha256 in prose (must live only in SHA256.txt)",
			re: /\b[0-9a-f]{64}\b/g,
			why: "an artifact cannot contain its own hash; the copy in prose is the copy that goes stale",
		},
		{
			name: "artifact byte count in prose (must live only in SHA256.txt)",
			re: /\b\d{1,3}(?:,\d{3})+\s*bytes\b|\b\d{7,9}\s*bytes\b/g,
			why: "byte count is derived from the artifact at pack time",
		},
		{
			name: "artifact filename typed in prose",
			re: /[\w.@-]+\.tgz\b/gi,
			why: "the artifact basename is owned by scripts/shipped-facts.json",
		},
		{
			name: "package version typed in prose",
			re: new RegExp(`\\b${F.version.replace(/\./g, "\\.")}\\b`, "g"),
			why: "the version is owned by packages/coding-agent/package.json",
		},
	];

	for (const file of surface) {
		const rel = relative(pkg, file);
		const text = readFileSync(file, "utf8");
		// Generated blocks are exempt by construction: their content is compared, not scanned.
		let stripped = text;
		for (const id of ["install", "identity"]) {
			const b = BEGIN(id);
			const e = END(id);
			let i = stripped.indexOf(b);
			while (i !== -1) {
				const j = stripped.indexOf(e, i);
				if (j === -1) {
					problems.push(`${rel}: ${b} without ${e}`);
					break;
				}
				const expected = renderBlock(id, F);
				const actual = stripped.slice(i + b.length, j).trim();
				if (actual !== expected.trim()) {
					problems.push(`${rel}: generated block "${id}" is STALE — regenerate with --write`);
				}
				stripped = stripped.slice(0, i) + stripped.slice(j + e.length);
				i = stripped.indexOf(b);
			}
		}
		const lines = stripped.split("\n");
		lines.forEach((line, idx) => {
			for (const rule of RULES) {
				rule.re.lastIndex = 0;
				const hits = line.match(rule.re);
				if (!hits) continue;
				for (const h of hits) {
					problems.push(`${rel}:${idx + 1} ${rule.name}: "${h}" — ${rule.why}`);
				}
			}
		});
	}

	console.log(`target: ${target}`);	console.log(`surface: ${surface.length} file(s)`);
	console.log(`facts: ${F.appName} ${F.version} · bin ${F.binName} · config ${F.configDir} · artifact ${F.artifactBasename} · prefix ${F.installPrefix}`);
	console.log(`  [${problems.length === 0 ? "PASS" : "FAIL"}] hand-typed facts with another home: ${problems.length}`);
	for (const p of problems.slice(0, 20)) console.log(`    ${p}`);
	if (problems.length > 20) console.log(`    … ${problems.length - 20} more`);
	console.log(
		problems.length === 0
			? "\nRESULT: PASS — every derivable fact is generated, and every generated block matches its source"
			: `\nRESULT: FAIL — ${problems.length} hand-typed fact(s) or stale block(s) on the shipped surface`,
	);
	process.exit(problems.length === 0 ? 0 : 1);
}

// ------------------------------------------------------------------ main
// A missing or malformed input is a refusal with a name, not a stack trace: this gate is run by
// someone trying to decide whether an artifact may ship, and a crash tells them nothing.
function refuse(e) {
	console.error(`
RESULT: FAIL — ${e instanceof Error ? e.message : String(e)}`);
	process.exit(1);
}

const argv = process.argv.slice(2);
if (argv[0] === "--write") {
	try {
		writeBlocks();
	} catch (e) {
		refuse(e);
	}
} else if (argv[0] === "--check" && argv[1]) {
	try {
		check(argv[1]);
	} catch (e) {
		refuse(e);
	}
} else {
	console.error("usage: node scripts/shipped-facts.mjs --write | --check <tarball.tgz|dir>");
	process.exit(2);
}
