// Nix's import-npm-lock reads a hash for every entry it can fetch, and the install lock points the
// internal packages at registry releases. Those tarballs cannot have a hash before their first
// publish, so evaluation fails with "attribute 'integrity' missing" no matter how correct the lock
// is. Every internal entry is replaced by nix/package.nix's packageSourceOverrides with a tarball
// built from this checkout, so the hash of such an entry is never used.
//
// This fills in a placeholder for exactly those entries and refuses to touch anything else: a
// third-party entry without an integrity is a real defect in the lock and should fail loudly.
//
// Usage: node patch-install-lock.mjs <path to package-lock.json>
import { readFileSync, writeFileSync } from "node:fs";

const INTERNAL_ENTRY = /^node_modules\/@vertebral\/[^/]+$/;
// The SRI of the empty string. It is a valid hash, never fetched.
const PLACEHOLDER = "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==";

const path = process.argv[2];
if (!path) {
	console.error("usage: node patch-install-lock.mjs <path to package-lock.json>");
	process.exit(2);
}

const lock = JSON.parse(readFileSync(path, "utf8"));
const patched = [];
const unexpected = [];

for (const [entryPath, entry] of Object.entries(lock.packages ?? {})) {
	if (!entry.resolved || entry.integrity) continue;
	if (INTERNAL_ENTRY.test(entryPath)) {
		entry.integrity = PLACEHOLDER;
		patched.push(entryPath);
	} else {
		unexpected.push(entryPath);
	}
}

if (unexpected.length > 0) {
	console.error(
		`install lock has ${unexpected.length} fetcheable entries without an integrity, and they are not internal packages:\n  ${unexpected.join("\n  ")}`,
	);
	process.exit(1);
}

writeFileSync(path, `${JSON.stringify(lock, null, "\t")}\n`);
console.log(`patched ${patched.length} internal entries: ${patched.join(", ")}`);
