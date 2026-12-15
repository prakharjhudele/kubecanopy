#!/usr/bin/env node
// Keeps the version written into build files in sync with a release tag.
// Usage: node scripts/release/set-version.mjs v0.1.0
//        node scripts/release/set-version.mjs 0.1.0
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const raw = (process.argv[2] ?? "").trim();
const version = raw.startsWith("v") ? raw.slice(1) : raw;
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

if (!semver.test(version)) {
  console.error("usage: node scripts/release/set-version.mjs v<major>.<minor>.<patch>[-prerelease]");
  process.exit(2);
}

function update(relativePath, transform) {
  const file = path.join(root, relativePath);
  const before = fs.readFileSync(file, "utf8");
  const after = transform(before);
  if (typeof after !== "string" || after === before) {
    console.log("unchanged " + relativePath);
    return;
  }
  fs.writeFileSync(file, after);
  console.log("updated " + relativePath + " -> " + version);
}

function replaceOrThrow(source, regex, replacement, label) {
  regex.lastIndex = 0;
  if (!regex.test(source)) throw new Error("version field not found in " + label);
  regex.lastIndex = 0;
  return source.replace(regex, replacement);
}

update("apps/desktop/src-tauri/tauri.conf.json", (source) =>
  replaceOrThrow(source, /("version"\s*:\s*)"[^"]+"/, '$1"' + version + '"', "tauri.conf.json"),
);

update("Cargo.toml", (source) =>
  replaceOrThrow(
    source,
    /(\[workspace\.package\][\s\S]*?^version = ")[^"]+(")/m,
    "$1" + version + "$2",
    "Cargo.toml [workspace.package]",
  ),
);

update("Cargo.lock", (source) => {
  const regex = /(\[\[package\]\]\r?\nname = "(?:srelens[^"]*|srectl)"\r?\nversion = ")[^"]+(")/g;
  let count = 0;
  const next = source.replace(regex, (_match, prefix, suffix) => {
    count += 1;
    return prefix + version + suffix;
  });
  if (count === 0) throw new Error("no srelens-* / srectl package entries found in Cargo.lock");
  return next;
});

update("freelens-ui/srelens-renderer/package.json", (source) =>
  replaceOrThrow(source, /("version"\s*:\s*)"[^"]+"/, '$1"' + version + '"', "freelens-ui/srelens-renderer/package.json"),
);
