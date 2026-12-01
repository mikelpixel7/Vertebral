#!/usr/bin/env node
/**
 * tag-names-commit.mjs — does the tag name the commit that produced the artifact?
 *
 * Usage:
 *   node scripts/tag-names-commit.mjs --repo <path> --tag <tag> --commit <sha> --where local
 *   node scripts/tag-names-commit.mjs --repo <path> --tag <tag> --commit <sha> --where remote
 *
 * `local` reads the tag object with rev-parse. `remote` reads origin with ls-remote, which is the only
 * reading that describes what a user actually gets.
 *
 * This exists because lite-rc8 passed eight conditions while its tag named the release-tool branch
 * instead of the commit the bytes were built from. No condition asserted the relationship between a
 * tag and a commit, so nothing could fail on it. One home for that rule, called by the release tool and
 * runnable on its own against a tag that is already published.
 *
 * Exit 0 = PASS, 1 = FAIL (with the two commits named), 2 = usage/IO.
 */

import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
	if (argv[i].startsWith("--")) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
}

const { repo, tag, commit } = opt;
const where = opt.where === "remote" ? "remote" : opt.where === "local" ? "local" : null;
if (!repo || !tag || !commit || !where) {
	console.error("usage: node scripts/tag-names-commit.mjs --repo <path> --tag <tag> --commit <sha> --where local|remote");
	process.exit(2);
}

const git = (args) => {
	const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", shell: false });
	return { code: r.status === null ? 1 : r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
};

let named = "";
let evidence = "";

if (where === "local") {
	const r = git(["rev-parse", `${tag}^{commit}`]);
	evidence = r.out || r.err.split("\n").pop();
	named = r.code === 0 ? r.out : "";
} else {
	const r = git(["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
	evidence = r.out || r.err.split("\n").pop();
	if (r.code !== 0) {
		console.log(`RESULT: FAIL — could not read ${tag} from origin: ${evidence.slice(0, 200)}`);
		process.exit(1);
	}
	const lines = r.out.split("\n").filter(Boolean);
	const peeled = lines.find((l) => l.endsWith(`${tag}^{}`));
	named = peeled ? peeled.split(/\s+/)[0] : "";
	evidence = lines.join("\n") || "(tag not on origin)";
}

const ok = named === commit;
console.log(`RESULT: ${ok ? "PASS" : "FAIL"} — ${where} tag ${tag} names ${named || "(nothing)"}, ` +
	`the artifact was built from ${commit}${ok ? "" : " — THE TAG DOES NOT NAME THE COMMIT THAT PRODUCED THE BYTES"}`);
console.log(`evidence: ${evidence.replace(/\n/g, " | ")}`);
process.exit(ok ? 0 : 1);
