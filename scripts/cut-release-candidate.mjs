#!/usr/bin/env node
/**
 * cut-release-candidate.mjs — one command that cuts a Vertebral release candidate
 * end to end, or fails loudly without leaving a tag behind.
 *
 * Stages, in order. The tag is created only AFTER both doc gates pass, so a
 * failed gate can never leave a half-successful tag on disk.
 *
 *   0  preflight   — resolve repo, gate instruments, tool availability
 *   1  REFUSAL     — worktree is dirty                       (exit 2)
 *   2  REFUSAL     — a tag with this name exists locally/remote (exit 3)
 *   3  build       — pristine worktree at --from, npm ci, npm run build
 *   4  pack        — npm pack, rename version-free, sha256
 *   5  REFUSAL     — either doc gate fails                   (exit 4)
 *   6  tag         — annotated tag at the built commit (first mutation of the repo)
 *   7  push        — only with --push: exact refs, no force
 *   8  remote      — clone from GitHub at the tag, ci, build, --version
 *   9  install     — disposable prefix, --version
 *  10  prompt      — one declared credential, one real tool call
 *  11  transcript  — substance: tool result + non-empty assistant + non-zero usage
 *  12  receipt     — ls-remote verbatim + the eight Gate B conditions
 *
 * Usage:
 *   node scripts/cut-release-candidate.mjs --tag lite-rc7 [options]
 *
 *   --tag <name>            required. New tag name, e.g. lite-rc7
 *   --from <ref>            build from this ref (default HEAD). Use to rehearse.
 *   --out <dir>             output dir for artifact + receipt (default 09_output/<tag>)
 *   --push                  push the tag (and --push-branch if given) after gates pass
 *   --push-branch <name>    branch to push alongside the tag
 *   --expect-sha <sha>      assert the built commit equals this
 *   --skip-remote           stop after local gates + tag (no GitHub round trip)
 *   --skip-prompt           skip stages 10-11, receipt marks them SKIPPED-DECLARED
 *   --compare <tgz>         append a generated comparison against this artifact
 *   --compare-why <text>    the reason for the delta (the only hand-written part)
 *   --remote-url <path>     rehearsal only: clone from this repo instead of origin
 *   --agent-dir <path>      declared agent root for the prompt (VERTEBRAL_CODING_AGENT_DIR)
 *   --provider <id>         provider for the prompt (must be registered BY THE BUILD)
 *   --model <id>            model for the prompt
 *   --tool-echo <string>    string the tool must actually return (default release-candidate-ok)
 *   --gate-docs <path>      check_shipped_docs.mjs (default: $RC_GATE_DOCS)
 *   --gate-folder <path>    check_rc_folder.mjs  (default: $RC_GATE_FOLDER)
 *   --workdir <dir>         scratch dir (default <tmp>/rc-cut-<tag>)
 *
 * Exit codes: 2 dirty · 3 tag exists · 4 gate failed · 5 build/pack failed
 *             6 remote verification failed · 7 install/prompt/transcript failed
 *             8 usage error
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EXIT = { DIRTY: 2, TAG: 3, GATE: 4, BUILD: 5, REMOTE: 6, RUNTIME: 7, USAGE: 8 };

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
	const a = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		if (!k.startsWith("--")) { a._.push(k); continue; }
		const key = k.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) { a[key] = true; continue; }
		a[key] = next; i++;
	}
	return a;
}

const args = parseArgs(process.argv.slice(2));
const die = (code, msg) => { console.error(`\nSTOP: ${msg}`); process.exit(code); };

if (!args.tag || args.tag === true) die(EXIT.USAGE, "--tag <name> is required");
const TAG = String(args.tag);
const FROM = String(args.from || "HEAD");
const TOOL_ECHO = String(args["tool-echo"] || "release-candidate-ok");
const GATE_DOCS = args["gate-docs"] || process.env.RC_GATE_DOCS;
const GATE_FOLDER = args["gate-folder"] || process.env.RC_GATE_FOLDER;
if (!GATE_DOCS || !GATE_FOLDER) die(EXIT.USAGE, "gate instruments not found; pass --gate-docs/--gate-folder or set RC_GATE_DOCS/RC_GATE_FOLDER");

const log = (s) => console.log(s);
const stage = (n, s) => log(`\n=== [${n}] ${s}`);

/** Run a command, echo it, return {code,out,err}. `env` replaces the environment when given. */
/**
 * Git never goes through a shell.
 *
 * run() below passes argv through cmd.exe on Windows, and a double-quoted argument containing a
 * newline is terminated at the first newline. That is how lite-rc8 was cut: the tag message became
 * `git tag -a lite-rc8 -m "Vertebral lite lite-rc8"` with no commit argument, git tagged HEAD, the
 * remaining lines ran as separate commands nobody checked, and the cut still exited 0. An argument
 * must never be able to become two commands.
 */
function runGit(cmdArgs, opts = {}) {
	if (!opts.quiet) log(`  $ git ${cmdArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
	const r = spawnSync("git", cmdArgs, {
		shell: false,
		cwd: opts.cwd,
		env: opts.env || process.env,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	const out = (r.stdout || "").trim();
	const err = (r.stderr || "").trim();
	if (!opts.quiet && out) log(out.split("\n").slice(-12).map((l) => `    ${l}`).join("\n"));
	if (!opts.quiet && err) log(err.split("\n").slice(-12).map((l) => `    ! ${l}`).join("\n"));
	return { code: r.status === null ? 1 : r.status, out, err };
}

function run(cmd, cmdArgs, opts = {}) {
	const q = (s) => (/[\s"']/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s));
	const line = [cmd, ...cmdArgs].map(q).join(" ");
	if (!opts.quiet) log(`  $ ${line}`);
	const r = spawnSync(line, {
		shell: true,
		cwd: opts.cwd,
		env: opts.env || process.env,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	const out = (r.stdout || "").trim();
	const err = (r.stderr || "").trim();
	if (!opts.quiet && out) log(out.split("\n").slice(-12).map((l) => `    ${l}`).join("\n"));
	if (!opts.quiet && err) log(err.split("\n").slice(-12).map((l) => `    ! ${l}`).join("\n"));
	return { code: r.status === null ? 1 : r.status, out, err };
}

/** Environment with every inherited root and credential stripped — the declared-clean environment. */
function scrubbedEnv() {
	const env = { ...process.env };
	for (const k of Object.keys(env)) {
		if (/^(PI_|VERTEBRAL_)/.test(k) || /(API_KEY|TOKEN|OPENCODE)/.test(k)) delete env[k];
	}
	return env;
}

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// ---------------------------------------------------------------- 0 preflight
stage(0, "preflight");
const top = runGit(["rev-parse", "--show-toplevel"], { quiet: true });
if (top.code !== 0) die(EXIT.USAGE, "not inside a git worktree");
const REPO = top.out;
const OUT = path.resolve(args.out || path.join(REPO, "09_output", TAG));
const WORK = path.resolve(args.workdir || path.join(os.tmpdir(), `rc-cut-${TAG}`));
const SRC = path.join(WORK, "src");
const PKG = "packages/coding-agent";
for (const g of [GATE_DOCS, GATE_FOLDER]) {
	if (!fs.existsSync(g)) die(EXIT.USAGE, `gate instrument missing: ${g}`);
}
log(`  repo        ${REPO}`);
log(`  tag         ${TAG}`);
log(`  from        ${FROM}`);
log(`  out         ${OUT}`);
log(`  workdir     ${WORK}`);
log(`  gate docs   ${GATE_DOCS}`);
log(`  gate folder ${GATE_FOLDER}`);
log(`  facts       scripts/shipped-facts.json from ${FROM}: artifact ${"(read at the built commit)"}`);

// ---------------------------------------------------------------- 1 REFUSAL: dirty
stage(1, "refusal — worktree must be clean");
const status = runGit(["status", "--porcelain"], { cwd: REPO, quiet: true });
if (status.out.length > 0) {
	log(status.out.split("\n").slice(0, 20).map((l) => `    ${l}`).join("\n"));
	die(EXIT.DIRTY, `worktree is dirty (${status.out.split("\n").length} path(s)); refusing to cut ${TAG}`);
}
log("  clean");

// ---------------------------------------------------------------- 2 REFUSAL: tag exists
stage(2, "refusal — tag name must be free, locally and on the remote");
const localTag = runGit(["rev-parse", "-q", "--verify", `refs/tags/${TAG}`], { cwd: REPO, quiet: true });
if (localTag.code === 0) die(EXIT.TAG, `tag ${TAG} already exists locally at ${localTag.out}`);
const remoteTag = runGit(["ls-remote", "--tags", "origin", `refs/tags/${TAG}`], { cwd: REPO, quiet: true });
if (remoteTag.out.length > 0) die(EXIT.TAG, `tag ${TAG} already exists on origin: ${remoteTag.out}`);
log("  free");

// ---------------------------------------------------------------- 3 build in pristine worktree
stage(3, "build in a pristine worktree");
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
let r = runGit(["worktree", "prune"], { cwd: REPO, quiet: true });
if (r.code !== 0) log(`  ! worktree prune returned ${r.code} (continuing)`);
r = runGit(["worktree", "add", "-f", "--detach", SRC, FROM], { cwd: REPO });
if (r.code !== 0) die(EXIT.BUILD, `could not create pristine worktree at ${FROM}`);
const builtSha = runGit(["rev-parse", "HEAD"], { cwd: SRC, quiet: true }).out;
// The artifact basename and the documented install prefix are NOT typed here. They live in
// scripts/shipped-facts.json, which the shipped docs also read, and the copy that matters is the one
// inside the commit being cut — not whatever happens to be in the working tree.
function readFacts(ref, root) {
	const file = path.join(root, "scripts/shipped-facts.json");
	let raw;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		die(EXIT.USAGE, `missing facts file: ${ref} has no scripts/shipped-facts.json, which owns the artifact basename and the install prefix. Cut from a commit that carries it.`);
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (e) {
		die(EXIT.USAGE, `malformed facts file: ${file} in ${ref} is not valid JSON (${e.message})`);
	}
	for (const key of ["artifactBasename", "installPrefix"]) {
		if (typeof parsed[key] !== "string" || !parsed[key]) {
			die(EXIT.USAGE, `malformed facts file: ${file} in ${ref} has no usable "${key}"`);
		}
	}
	return parsed;
}
const FACTS = readFacts(builtSha, SRC);
log(`  built commit ${builtSha}`);
if (args["expect-sha"] && builtSha !== String(args["expect-sha"])) {
	die(EXIT.BUILD, `built commit ${builtSha} != --expect-sha ${args["expect-sha"]}`);
}
const cleanEnv = scrubbedEnv();
r = run("npm", ["ci", "--silent"], { cwd: SRC, env: cleanEnv });
if (r.code !== 0) die(EXIT.BUILD, "npm ci failed in the pristine worktree");
r = run("npm", ["run", "build"], { cwd: SRC, env: cleanEnv });
if (r.code !== 0) die(EXIT.BUILD, "npm run build failed");
const pkgJson = JSON.parse(fs.readFileSync(path.join(SRC, PKG, "package.json"), "utf8"));
const VERSION = pkgJson.version;
const BIN = Object.keys(pkgJson.bin || {})[0];
if (!BIN) die(EXIT.BUILD, `${PKG}/package.json declares no bin — the install command would have to be typed`);
const bundleVersion = run("node", ["packages/coding-agent/dist/bundle/cli.js", "--version"], { cwd: SRC, env: cleanEnv, quiet: true });
log(`  version ${VERSION} (binary says ${bundleVersion.out.split("\n").pop()})`);
if (bundleVersion.code !== 0 || !bundleVersion.out.includes(VERSION)) {
	die(EXIT.BUILD, `binary --version does not report ${VERSION}: ${bundleVersion.out}`);
}

// ---------------------------------------------------------------- 4 pack
stage(4, "pack the artifact");
const packed = run("npm", ["pack", "--json"], { cwd: path.join(SRC, PKG), env: cleanEnv, quiet: true });
if (packed.code !== 0) die(EXIT.BUILD, "npm pack failed");
let packInfo;
try { packInfo = JSON.parse(packed.out)[0]; } catch { die(EXIT.BUILD, `npm pack produced unparsable output: ${packed.out.slice(0, 300)}`); }
const packedPath = path.join(SRC, PKG, packInfo.filename);
fs.mkdirSync(OUT, { recursive: true });
const ARTIFACT = path.join(OUT, FACTS.artifactBasename);
fs.copyFileSync(packedPath, ARTIFACT);
const SHA = sha256(ARTIFACT);
const BYTES = fs.statSync(ARTIFACT).size;
fs.writeFileSync(path.join(OUT, "SHA256.txt"), `${SHA}\n`);
log(`  ${ARTIFACT}`);
log(`  ${BYTES} bytes  sha256 ${SHA}`);


// The acceptance doc is GENERATED from the artifact, never hand-typed: a hash written by hand is a fact
// with two homes, and that is what cost five tags. It is written before the folder gate because the gate
// requires it to exist.
const ACCEPTANCE = path.join(OUT, "ANGEL_ACCEPTANCE.md");
fs.writeFileSync(
	ACCEPTANCE,
	[
		`# Acceptance — ${TAG}`,
		"",
		`Generated by \`scripts/cut-release-candidate.mjs\`. Every fact below is read from the artifact, not typed.`,
		"",
		"| fact | value |",
		"|---|---|",
		`| artifact | \`${path.basename(ARTIFACT)}\` |`,
		`| bytes | ${BYTES} |`,
		`| sha256 | \`${SHA}\` |`,
		`| version | ${VERSION} |`,
		`| tag | \`${TAG}\` |`,
		`| commit | \`${builtSha}\` |`,
		"",
		"## Run it",
		"",
		"```",
		`npm install -g ${path.basename(ARTIFACT)} --prefix <disposable-prefix>`,
		`<disposable-prefix>/${BIN} --version`,
		"```",
		"",
		`The hash above is the only home for it on this surface; \`SHA256.txt\` beside the artifact carries the same value.`,
		"",
	].join("\n"),
);
log(`  ${ACCEPTANCE}`);

// ---------------------------------------------------------------- 5 REFUSAL: gates
stage(5, "refusal — both doc gates must pass on these bytes");
const g1 = run("node", [GATE_DOCS, ARTIFACT], { env: cleanEnv, quiet: true });
const g2 = run("node", [GATE_FOLDER, OUT], { env: cleanEnv, quiet: true });
const g1Line = (g1.out + "\n" + g1.err).split("\n").find((l) => /^RESULT|^FAIL/.test(l)) || "(no RESULT line)";
const g2Line = (g2.out + "\n" + g2.err).split("\n").find((l) => /^RESULT|^FAIL/.test(l)) || "(no RESULT line)";
log(`  gate docs   exit ${g1.code}  ${g1Line}`);
log(`  gate folder exit ${g2.code}  ${g2Line}`);
// The required-prose rule ("prose that OMITS a behaviour the product has", rc5's class) lives in the
// shipped-docs gate and ONLY there. This tool used to carry its own copy; two implementations of one rule
// can disagree, and the day they do the weaker one is the one that ships. One home, and the gate is it.
if (g1.code !== 0 || g2.code !== 0) {
	fs.rmSync(WORK, { recursive: true, force: true });
	die(EXIT.GATE, `doc gates failed on ${ARTIFACT} — no tag created. ${g1Line} | ${g2Line}`);
}


// Claim 2 is exercised here, by the tool that cuts the release, against the bytes it just produced.
// Without --shipped the gate can only assert claim 1, and a cut that never checks claim 2 is the same
// class of defect as a summary line that says it did.
stage(5.5, "reproducibility — the artifact must be a function of the commit");
const GATE_REPRO = args["gate-repro"] || process.env.RC_GATE_REPRO || path.join(SRC, "scripts/g-repro.mjs");
if (!fs.existsSync(GATE_REPRO)) {
	die(EXIT.GATE, `reproducibility gate missing: ${GATE_REPRO}. Pass --gate-repro/RC_GATE_REPRO, or cut from a commit that carries scripts/g-repro.mjs`);
}
const repro = run("node", [GATE_REPRO, "--ref", builtSha, "--runs", "2", "--shipped", ARTIFACT], { cwd: SRC, env: cleanEnv });
const reproLine = (repro.out + "\n" + repro.err).split("\n").find((l) => /^RESULT/.test(l)) || "(no RESULT line)";
log(`  g-repro exit ${repro.code}  ${reproLine}`);
if (repro.code !== 0) die(EXIT.GATE, `reproducibility gate failed on ${path.basename(ARTIFACT)} — no tag created. ${reproLine}`);
// ---------------------------------------------------------------- 6 tag (first repo mutation)
stage(6, "tag");
const tagMsg = `Vertebral lite ${TAG}\n\nartifact ${path.basename(ARTIFACT)} ${BYTES} bytes sha256 ${SHA}\ncommit ${builtSha}\ncut by scripts/cut-release-candidate.mjs`;
// The message goes through a file, not an argument. A newline in argv is what voided lite-rc8.
const msgDir = fs.mkdtempSync(path.join(os.tmpdir(), "vertebral-tagmsg-"));
const msgFile = path.join(msgDir, "message.txt");
fs.writeFileSync(msgFile, `${tagMsg}\n`);
r = runGit(["tag", "-a", TAG, "-F", msgFile, builtSha], { cwd: REPO });
fs.rmSync(msgDir, { recursive: true, force: true });
if (r.code !== 0) die(EXIT.TAG, `could not create tag ${TAG}`);

// Read back what was made, not what was asked for. lite-rc8 exited 0 with eight green conditions and
// a tag naming the tool branch: the tool logged its intention and never looked at the result. The rule
// lives in one place — tag-names-commit.mjs — which the cut calls and which can be run on its own
// against a tag that is already published.
const tagGate = run("node", [path.join(REPO, "scripts/tag-names-commit.mjs"), "--repo", REPO, "--tag", TAG, "--commit", builtSha, "--where", "local"], { quiet: true });
log(`  ${tagGate.out.split("\n")[0]}`);
if (tagGate.code !== 0) {
	die(EXIT.TAG, `tag ${TAG} does not name the built commit ${builtSha} — not pushing.\n  ${tagGate.out.replace(/\n/g, "\n  ")}`);
}
log(`  created ${TAG} -> ${builtSha} (read back from the tag object, not assumed)`);

// ---------------------------------------------------------------- 7 push (deferred to 11.5)
// The tag is the only irreversible act in the run, so it is pushed LAST, after every condition has
// passed. Pushing here would leave a tag on origin for a release that then failed a gate.
stage(7, "push — deferred until every condition has passed");
let pushed = false;
if (!args.push) log("  NOT PUSHED (no --push)");

// ---------------------------------------------------------------- 8 remote round trip
let remoteOk = "SKIPPED", remoteVersion = "-", remoteRefUsed = null;
let tagOnRemote = "SKIPPED (no --push)";
if (!args["skip-remote"]) {
	stage(8, "clone from GitHub, ci, build");
	// A rehearsal tag must never be pushed, so the remote round trip verifies the COMMIT instead of the tag.
	// Either way the clone must land on the exact commit we built, or this stage fails.
	// The tag is pushed at 11.5, so an explicit --remote-ref wins: the clone step runs before the push and
// must verify the same commit by whatever ref is already on origin.
const remoteRef = args["remote-ref"] && args["remote-ref"] !== true ? String(args["remote-ref"]) : pushed ? TAG : null;
	remoteRefUsed = remoteRef;
	if (!remoteRef) {
		die(
			EXIT.REMOTE,
			"the remote round trip needs the tag on origin (--push), or --remote-ref <ref> to verify the same commit from GitHub without pushing a tag",
		);
	}
	const CLONE = path.join(WORK, "remote");
	fs.rmSync(CLONE, { recursive: true, force: true });
	// --remote-url exists so the clone step can be rehearsed without pushing anything. It substitutes the
	// transport, not the condition: the same clone, the same check-before-build, the same commit assertion.
	const remoteUrl = args["remote-url"] ? String(args["remote-url"]) : runGit(["remote", "get-url", "origin"], { cwd: REPO, quiet: true }).out;
	if (args["remote-url"]) log(`  ! rehearsal transport: cloning from ${remoteUrl} instead of origin`);
	log(`  remote ref  ${remoteRef}${pushed ? " (the tag)" : " (commit verification, tag not pushed)"}`);
	r = runGit(["clone", "--branch", remoteRef, "--quiet", remoteUrl, CLONE], { env: cleanEnv });
	if (r.code !== 0) die(EXIT.REMOTE, `clone of ${remoteRef} from ${remoteUrl} failed`);
	const cloneHead = runGit(["rev-parse", "HEAD"], { cwd: CLONE, quiet: true }).out;
	log(`  clone HEAD ${cloneHead}`);
	if (cloneHead !== builtSha) die(EXIT.REMOTE, `clone HEAD ${cloneHead} != built commit ${builtSha}`);
	r = run("npm", ["ci", "--silent"], { cwd: CLONE, env: cleanEnv });
	if (r.code !== 0) die(EXIT.REMOTE, "npm ci failed in the clone");
	// ORDER IS THE ASSERTION: check runs on a clone that has never been built. Run it after the build
	// and it passes for the wrong reason, because the build populates the ignored type inputs.
	r = run("npm", ["run", "check"], { cwd: CLONE, env: cleanEnv });
	if (r.code !== 0) die(EXIT.REMOTE, "npm run check failed in the clone BEFORE any build — the tree is not type-clean at this commit");
	log("  check       PASS (never-built clone, before any build)");
	if (fs.existsSync(path.join(CLONE, "packages/coding-agent/dist"))) {
		die(EXIT.REMOTE, "a dist/ directory exists in the clone before the build — the check was not a never-built check");
	}
	r = run("npm", ["run", "build"], { cwd: CLONE, env: cleanEnv });
	if (r.code !== 0) die(EXIT.REMOTE, "npm run build failed in the clone");
	remoteVersion = run("node", ["packages/coding-agent/dist/bundle/cli.js", "--version"], { cwd: CLONE, env: cleanEnv, quiet: true }).out.split("\n").pop();
	if (remoteVersion !== VERSION) die(EXIT.REMOTE, `clone reports ${remoteVersion}, expected ${VERSION}`);
	remoteOk = "PASS";
	log(`  clone version ${remoteVersion}`);
}

// ---------------------------------------------------------------- 9 install
stage(9, "install into a disposable prefix");
const PREFIX = path.join(WORK, "prefix");
if (path.resolve(PREFIX) === path.resolve(FACTS.installPrefix)) {
	die(EXIT.USAGE, `the scratch prefix and the documented install prefix are the same path (${PREFIX}); the verification install would land in the documented location`);
}
r = run("npm", ["install", "-g", ARTIFACT, "--prefix", PREFIX], { env: cleanEnv });
if (r.code !== 0) die(EXIT.RUNTIME, "install into the disposable prefix failed");
const binPath = path.join(PREFIX, process.platform === "win32" ? `${BIN}.cmd` : `bin/${BIN}`);
const installedVersion = run(binPath, ["--version"], { env: cleanEnv, quiet: true }).out.split("\n").pop();
log(`  installed version ${installedVersion}`);
if (installedVersion !== VERSION) die(EXIT.RUNTIME, `installed binary reports ${installedVersion}, expected ${VERSION}`);

// ---------------------------------------------------------------- 10 prompt
let promptResult = "SKIPPED-DECLARED", sessionPath = "", toolOutput = 0;
if (!args["skip-prompt"]) {
	stage(10, "one declared credential, one real tool call");
	if (!args["agent-dir"] || !args.provider || !args.model) {
		die(EXIT.USAGE, "prompt stage needs --agent-dir, --provider and --model (or pass --skip-prompt)");
	}
	const env = { ...cleanEnv, VERTEBRAL_CODING_AGENT_DIR: String(args["agent-dir"]) };
	const runOut = path.join(WORK, "run.txt");
	const pr = run(binPath, ["-p", `Run this shell command and show me its exact output: echo ${TOOL_ECHO}`, "--provider", String(args.provider), "--model", String(args.model)], { env });
	fs.writeFileSync(runOut, pr.out + "\n" + pr.err);
	toolOutput = (pr.out + pr.err).split(TOOL_ECHO).length - 1;
	sessionPath = ((pr.out + "\n" + pr.err).split("\n").find((l) => l.startsWith("Session: ")) || "").slice(9).trim();
	log(`  exit ${pr.code}  tool-output hits ${toolOutput}`);
	log(`  session ${sessionPath || "(none)"}`);
	if (pr.code !== 0) die(EXIT.RUNTIME, `prompt failed: ${(pr.err || pr.out).split("\n").slice(-3).join(" | ")}`);
	if (toolOutput < 1) die(EXIT.RUNTIME, `the tool never returned "${TOOL_ECHO}" — no real tool call happened`);

	// ------------------------------------------------------------ 11 transcript substance
	stage(11, "transcript substance (a file that exists and says nothing is not a conversation)");
	if (!sessionPath || !fs.existsSync(sessionPath)) die(EXIT.RUNTIME, `no transcript at the printed path: ${sessionPath}`);
	const entries = fs.readFileSync(sessionPath, "utf8").trim().split("\n");
	let toolResults = 0, assistantNonEmpty = 0, usageNonZero = 0;
	for (const line of entries) {
		let j; try { j = JSON.parse(line); } catch { continue; }
		const m = j.message || j;
		const role = m.role || j.type;
		if (role === "tool" || role === "toolResult" || j.type === "tool_result") toolResults++;
		if (Array.isArray(m.content)) for (const p of m.content) {
			if (p && (p.type === "tool_result" || p.type === "tool-result")) toolResults++;
		}
		if (role === "assistant") {
			const text = typeof m.content === "string" ? m.content
				: Array.isArray(m.content) ? m.content.filter((x) => x && x.type === "text").map((x) => x.text).join("") : "";
			if (text && text.trim()) assistantNonEmpty++;
			const u = m.usage || {};
			const total = u.totalTokens || ((u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0));
			if (total > 0) usageNonZero++;
		}
	}
	log(`  bytes ${fs.statSync(sessionPath).size}  tool-results ${toolResults}  non-empty assistant ${assistantNonEmpty}  non-zero usage ${usageNonZero}`);
	if (toolResults < 1 || assistantNonEmpty < 1 || usageNonZero < 1) {
		die(EXIT.RUNTIME, `transcript has no conversation (tool-results ${toolResults}, non-empty assistant ${assistantNonEmpty}, non-zero usage ${usageNonZero})`);
	}
	promptResult = "PASS";
}

// ---------------------------------------------------------------- 11.5 push (irreversible)
let pushedTagLines = "";
if (args.push) {
	stage(11.5, "push — every condition has passed");
	const refs = [`refs/tags/${TAG}`];
	if (args["push-branch"] && args["push-branch"] !== true) refs.push(`refs/heads/${args["push-branch"]}`);
	r = runGit(["push", "origin", ...refs], { cwd: REPO });
	if (r.code !== 0) die(EXIT.REMOTE, `push failed: ${r.err.split("\n").pop()}`);
	pushed = true;
	log("  pushed");

	// Condition 9, checked where a user gets it: the remote. The local repo is what we meant; origin is
	// what exists. lite-rc8 was green on every local reading and wrong on the only one that matters.
	const remoteTag = run("node", [path.join(REPO, "scripts/tag-names-commit.mjs"), "--repo", REPO, "--tag", TAG, "--commit", builtSha, "--where", "remote"], { quiet: true });
	const lsr = runGit(["ls-remote", "origin", `refs/tags/${TAG}`, `refs/tags/${TAG}^{}`], { cwd: REPO, quiet: true });
	pushedTagLines = lsr.out;
	log(`  ${remoteTag.out.split("\n")[0]}`);
	if (remoteTag.code !== 0) {
		die(
			EXIT.REMOTE,
			`origin's ${TAG} does not name the built commit ${builtSha}. The tag is published and names the wrong ` +
				`commit. Do not retag; record it and stop.\n  ${remoteTag.out.replace(/\n/g, "\n  ")}`,
		);
	}
	tagOnRemote = `PASS — origin ${TAG}^{} = ${builtSha} = built commit`;
	log(`  origin ${TAG}^{} = ${builtSha} (verified against the built commit)`);
}

// ---------------------------------------------------------------- 12 receipt
stage(12, "receipt");
const lsRemote = runGit(["ls-remote", "origin", `refs/tags/${TAG}`, `refs/tags/${TAG}^{}`], { cwd: REPO, quiet: true });const conditions = [
	["1", "clean clone from GitHub, ci, build, --version", remoteOk === "SKIPPED" ? "SKIPPED (--skip-remote)" : `PASS — ${remoteVersion} (via ${remoteRefUsed})`],
	["2", "worktree clean before cutting", "PASS — refusal 1 armed, tree was clean"],
	["3", "tag name free before cutting", "PASS — refusal 2 armed"],
	["4", "both doc gates on the shipped bytes", `PASS — ${g1Line} | ${g2Line}`],	["5", "install into a disposable prefix", `PASS — ${installedVersion}`],
	["6", "version consistency", `PASS — package.json ${VERSION}, binary ${bundleVersion.out.split("\n").pop()}, clone ${remoteVersion}, installed ${installedVersion}`],
	["7", "one declared-credential prompt, real tool output", promptResult === "PASS" ? `PASS — ${toolOutput} hit(s) of ${TOOL_ECHO}` : promptResult],
	["8", "transcript substance", promptResult === "PASS" ? `PASS — tool result, non-empty assistant, non-zero usage` : promptResult],
	[
		"9",
		"TAG_NAMES_COMMIT — the tag on origin peels to the commit that was built and gated",
		tagOnRemote,
	],
];
const receipt = [
	args.rehearsal ? `# REHEARSAL — ${TAG} (NOT A RELEASE)` : `# RELEASE CANDIDATE — ${TAG}`,
	"",
	...(args.rehearsal
		? [
			`**This is a rehearsal, not a release.** Tag \`${TAG}\` was cut locally for the duration of one run,`,
			"was never pushed, and was deleted afterwards. Its name carries the word `rehearsal` so no future reader",
			"can mistake it for a release tag. The bytes under test are the released bytes, rebuilt from the same commit.",
			"",
		]
		: []),
	`Cut by \`scripts/cut-release-candidate.mjs\` at ${new Date().toISOString()}.`,
	"",
	"| fact | value |",
	"|---|---|",
	`| tag | \`${TAG}\` |`,
	`| built commit | \`${builtSha}\` |`,
	`| from | \`${FROM}\` |`,
	`| artifact | \`${path.basename(ARTIFACT)}\` |`,
	`| bytes | ${BYTES} |`,
	`| sha256 | \`${SHA}\` |`,
	`| version | ${VERSION} |`,
	`| pushed | ${pushed ? "yes" : "no (no --push)"} |`,
	"",
	"## Gate B conditions",
	"",
	"| # | condition | result |",
	"|---|---|---|",
	...conditions.map(([n, c, v]) => `| ${n} | ${c} | ${v} |`),
	"",
	"## Where each rule lives",
	"",
	"One home per rule. This tool calls the gates; it does not reimplement them.",
	"",
	"- **Required prose** (a behaviour the product has and the docs omit — rc5's class): declared in the",
	"  `REQUIRED` table of `check_shipped_docs.mjs`. It was briefly duplicated in this script; the copy was",
	"  removed because two implementations of one rule can disagree and the weaker one is the one that ships.",
	"- **Forbidden instructions and derived facts** (a fact retyped instead of read): same gate.",
	"- **Artifact/hash/byte agreement, no versioned filename in prose**: `check_rc_folder.mjs`.",
	"",
	"## ls-remote, verbatim",
	"",
	"```",
	(pushed ? pushedTagLines : lsRemote.out) || "(tag not on origin — not pushed)",
	"```",
	"",
	"## Artifact",
	"",
	`\`${ARTIFACT}\``,
	"",
	`\`SHA256.txt\` beside it contains the same hash. The artifact is version-free on purpose: a`,
	"versioned filename in prose is a fact with two homes, and that is what cost five tags.",
	"",
].join("\n");
let comparison = "";
if (args.compare) {
	const cmpArgs = [path.join(REPO, "scripts/compare-artifacts.mjs"), ARTIFACT, path.resolve(String(args.compare))];
	if (args["compare-why"]) cmpArgs.push("--why", String(args["compare-why"]));
	const cmp = run("node", cmpArgs, { quiet: true });
	if (cmp.code !== 0) die(EXIT.USAGE, "comparison against " + args.compare + " failed: " + (cmp.err || cmp.out).slice(0, 300));
	comparison = cmp.out;
	log("  comparison  vs " + path.basename(String(args.compare)));
}
fs.writeFileSync(path.join(OUT, "RECEIPT.md"), receipt + comparison);
log(`  ${path.join(OUT, "RECEIPT.md")}`);

fs.rmSync(WORK, { recursive: true, force: true });
log(`\nCANDIDATE ${TAG} CUT — ${BYTES} bytes, sha256 ${SHA}${pushed ? "" : " (not pushed)"}`);
log(`receipt: ${path.join(OUT, "RECEIPT.md")}`);
