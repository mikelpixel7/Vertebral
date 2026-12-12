// Runs p2's tests one file at a time, each bounded, and reports what each file did.
//
// A single `--test` invocation over all 251 files is not usable here: some files leave handles open after their tests
// finish, so the runner never exits, and one file's hang costs the whole run. Bounding every file separately turns a
// hang into a named line rather than a silent stall, and `--test-force-exit` lets a file that finished its tests exit
// even when something still holds the loop.
//
// Excluded files are printed with the reason they are excluded. The job may shrink for a documented reason; it may
// never shrink quietly.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const HERE = resolve(import.meta.dirname, "..");
const FLAGS = { timeout: 180, "test-timeout": 60000, tsv: "", only: "", redo: "", baseline: "", "write-baseline": "" };
for (const arg of process.argv.slice(2)) {
	const [key, ...rest] = arg.replace(/^--/, "").split("=");
	if (!(key in FLAGS)) throw new Error(`unknown flag --${key}`);
	FLAGS[key] = rest.join("=");
}
const wallTimeout = Number(FLAGS.timeout) * 1000;
const testTimeout = Number(FLAGS["test-timeout"]);

/** Known-failing files, one per line, `#` for comments: path, then optionally a tab and the class or reason. */
const baseline = new Map(
	FLAGS.baseline
		? readFileSync(FLAGS.baseline, "utf8")
				.split("\n")
				.map((line) => line.trimEnd())
				.filter((line) => line && !line.startsWith("#"))
				.map((line) => line.split("\t"))
				.map(([file, reason]) => [file, reason ?? ""])
		: [],
);

/** Files whose failure is a documented property of this host or of a service they need, not of the code under test. */
const EXCLUDED = new Map([
	[
		"test/p2/radius.test.ts",
		"live Relay: needs the external relay service, hangs at both revisions on this host (09_output/VERIFICATION_2026-12-12)",
	],
	[
		"test/p2/voice.test.ts",
		".tsx loader: ERR_UNKNOWN_FILE_EXTENSION on src/runtime/web.tsx, pre-existing and separate from these tests",
	],
]);

/** With --redo=<tsv>, only the files that did not come out OK in that run. */
const redo = FLAGS.redo
	? new Set(
			readFileSync(FLAGS.redo, "utf8")
				.split("\n")
				.filter((line) => line && !line.startsWith("DONE"))
				.map((line) => line.split("\t"))
				.filter(([, status]) => status !== "OK")
				.map(([file]) => file),
		)
	: null;

const files = readdirSync(join(HERE, "test/p2"))
	.filter((name) => name.endsWith(".test.ts"))
	.map((name) => `test/p2/${name}`)
	.filter((file) => !FLAGS.only || file.includes(FLAGS.only))
	.filter((file) => !redo || redo.has(file))
	.sort();

const rows = [];
for (const file of files) {
	const reason = EXCLUDED.get(file);
	if (reason) {
		rows.push({ file, status: "SKIP", wall: 0, pass: 0, fail: 0, reason });
		continue;
	}
	const started = Date.now();
	const run = spawnSync(
		process.execPath,
		[
			"--import",
			"./src/source.ts",
			"--test",
			"--test-concurrency=1",
			`--test-timeout=${testTimeout}`,
			"--test-force-exit",
			file,
		],
		{ cwd: HERE, encoding: "utf8", timeout: wallTimeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 },
	);
	const wall = Date.now() - started;
	const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
	const count = (label) => Number(new RegExp(`^\\u2139 ${label} (\\d+)`, "m").exec(output)?.[1] ?? 0);
	const killed = run.error?.code === "ETIMEDOUT" || run.signal === "SIGKILL";
	const status = killed ? "HANG" : run.status === 0 ? "OK" : "FAIL";
	rows.push({ file, status, wall, pass: count("pass"), fail: count("fail"), output: status === "OK" ? "" : output });
	process.stderr.write(`${status.padEnd(4)} ${file} ${Math.round(wall / 1000)}s\n`);
}

const tally = (status) => rows.filter((row) => row.status === status).length;
const failed = (row) => row.status === "FAIL" || row.status === "HANG";
// A known-failing file may keep failing until it is fixed; one that fails without being known is a regression, and that
// is the only thing this run is allowed to call fatal. A known failure that passes is worth saying out loud, not fatal.
const regressions = rows.filter((row) => failed(row) && !baseline.has(row.file));
const fixed = rows.filter((row) => row.status === "OK" && baseline.has(row.file));
const known = rows.filter((row) => failed(row) && baseline.has(row.file));
if (FLAGS.tsv) {
	const tsv = rows.map((row) => `${row.file}\t${row.status}\t${row.wall}\tn=p=${row.pass} f=${row.fail}`).join("\n");
	writeFileSync(FLAGS.tsv, `${tsv}\n`, "utf8");
}

const skipped = rows.filter((row) => row.status === "SKIP");
if (skipped.length) {
	process.stderr.write(`\nExcluded, with reasons:\n`);
	for (const row of skipped) process.stderr.write(`  ${row.file} — ${row.reason}\n`);
}

const bad = regressions;
for (const row of bad) {
	process.stderr.write(`\n=== ${row.status} ${row.file} (${Math.round(row.wall / 1000)}s) ===\n`);
	const lines = row.output.split("\n");
	const named = lines.filter((line) => /^\u2716|\berror\b|\bError\b/.test(line)).slice(0, 6);
	process.stderr.write(`${named.join("\n") || lines.slice(-6).join("\n")}\n`);
}

if (fixed.length) {
	process.stderr.write(`\nKnown-failing but passing now, so remove them from the baseline:\n`);
	for (const row of fixed) process.stderr.write(`  ${row.file}\n`);
}
if (FLAGS["write-baseline"]) {
	const lines = rows
		.filter((row) => failed(row))
		.map((row) => `${row.file}\t${row.status} n=p=${row.pass} f=${row.fail}`)
		.join("\n");
	writeFileSync(FLAGS["write-baseline"], `${lines}\n`, "utf8");
	process.stderr.write(`\nWrote ${rows.filter(failed).length} known-failing files to ${FLAGS["write-baseline"]}\n`);
}

process.stderr.write(
	`\n${rows.length} files: ${tally("OK")} OK, ${tally("FAIL")} FAIL, ${tally("HANG")} HANG, ${tally("SKIP")} SKIP` +
		` — ${known.length} known-failing, ${regressions.length} regression(s), ${fixed.length} fixed\n`,
);
process.exit(regressions.length ? 1 : 0);
