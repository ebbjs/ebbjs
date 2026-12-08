#!/usr/bin/env node
/**
 * Runs the type check for every package that has one, and fails when a package
 * goes missing from the list it runs.
 *
 * The root `tsconfig.json` is a solution file — `files: []` plus `references` —
 * and `tsc --noEmit` does not imply build mode. Without `-b` the references are
 * ignored, the program is empty, and tsc exits 0 whatever the packages contain.
 * Build mode is not the answer either: it resolves sibling packages through the
 * built `dist`, so it needs `pnpm build` first, and `www` is not in the graph at
 * all. So this runs the packages by name, through the per-package
 * `tsconfig.typecheck.json` that maps siblings to their sources, which means it
 * works on a fresh checkout.
 *
 * Naming the packages is only better than the empty program if a shrinking list
 * is loud: a filter that selects nothing prints nothing and exits 0, which is
 * the original bug wearing a filter. `CHECKED` is therefore written out, and any
 * difference between it and the packages on disk fails before tsc runs.
 *
 * See issue #1044.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = "tsconfig.typecheck.json";

/** Every package this gate checks. Adding a package means adding it here. */
const CHECKED = [
  "cli",
  "client",
  "codemirror",
  "core",
  "react",
  "schema",
  "storage",
  "testing",
  "write",
];

/**
 * The server-side half of the workspace, typechecked by its own step in
 * `.github/workflows/ci.yml` so this gate stays a client-side one. Their
 * configs pass on a fresh checkout like these do.
 */
const CHECKED_BY_CI = ["functions-protocol", "functions-runtime", "runner", "server"];

/**
 * Checked nowhere, for now. `www` is an Astro site: it has no `typecheck`
 * script, its `tsconfig.json` extends `astro/tsconfigs/strict` and needs the
 * `.astro/types.d.ts` only `astro sync` writes, and `src/lib/og.ts` carries two
 * pre-existing errors. Until those are fixed its build — `vite build`, whose
 * `vite-plugin-checker` typechecks — is its only type coverage.
 */
const UNCHECKED = ["www"];

const packageDirs = readdirSync(join(ROOT, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => existsSync(join(ROOT, "packages", name, "package.json")));

const manifest = (name) =>
  JSON.parse(readFileSync(join(ROOT, "packages", name, "package.json"), "utf8"));

const failures = [];

for (const name of CHECKED) {
  if (!packageDirs.includes(name)) {
    failures.push(`packages/${name} is listed but does not exist`);
  }
}

for (const name of packageDirs) {
  if (CHECKED.includes(name) || CHECKED_BY_CI.includes(name) || UNCHECKED.includes(name)) continue;
  failures.push(`packages/${name} is checked nowhere — add it to CHECKED, or to UNCHECKED`);
}

for (const name of CHECKED) {
  const script = manifest(name).scripts?.typecheck;
  if (typeof script !== "string") {
    failures.push(`packages/${name} has no typecheck script`);
  } else if (!script.includes(CONFIG)) {
    failures.push(
      `packages/${name} typechecks with "${script}", which resolves siblings through a built dist`,
    );
  }
  if (!existsSync(join(ROOT, "packages", name, CONFIG))) {
    failures.push(`packages/${name}/${CONFIG} is missing`);
  }
}

if (failures.length > 0) {
  console.error("typecheck: the package list is wrong, so this check would prove nothing:\n");
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

/**
 * The smallest plausible program, per package, as the floor tsc's file count is
 * held against. Each is the include section of that package's tsconfig: a
 * package that typechecks only its own sources counts its own source files, one
 * that reaches sibling sources counts those too, and `testing` excludes
 * `src/test`. Rounding down leaves headroom for a test file moving between
 * `src` and `src/test` without a config change, which is common in `client`,
 * `storage`, and `write`.
 */
const FLOOR = {
  cli: 15,
  client: 120,
  codemirror: 5,
  core: 35,
  react: 15,
  schema: 30,
  storage: 70,
  testing: 5,
  write: 20,
};

/** Source files under `dir`, as a rough size for the package's `src`. */
const sourceFiles = (dir) => {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return total + sourceFiles(path);
    return total + (/\.tsx?$/.test(entry.name) ? 1 : 0);
  }, 0);
};

/**
 * The number of files tsc actually put in the program. `--listFilesOnly` asks
 * the config, not the directory, so a config that narrowed to nothing — the
 * original bug, one level down — is visible here as a zero.
 */
const programFiles = (name) => {
  const result = spawnSync("pnpm", ["exec", "tsc", "-p", CONFIG, "--listFilesOnly"], {
    cwd: join(ROOT, "packages", name),
    encoding: "utf8",
  });
  if (result.status !== 0) return null;
  return result.stdout.split("\n").filter((line) => line.includes(join("packages", name, "src")))
    .length;
};

console.log(`typecheck: checking ${CHECKED.length} packages\n`);

for (const name of CHECKED) {
  const files = programFiles(name);
  if (files === null) {
    failures.push(`packages/${name} could not be listed, so its program is unknown`);
  } else if (files < FLOOR[name]) {
    failures.push(
      `packages/${name} put ${files} files in its program, under its floor of ${FLOOR[name]}`,
    );
  } else {
    console.log(
      `  ${name} — ${files} files, ${sourceFiles(join(ROOT, "packages", name, "src"))} in src`,
    );
  }
}

if (failures.length > 0) {
  console.error(
    "\ntypecheck: a package checked less than it should, so this check proves little:\n",
  );
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

console.log("");
const filters = CHECKED.flatMap((name) => ["--filter", manifest(name).name]);
const result = spawnSync("pnpm", ["-r", ...filters, "run", "typecheck"], {
  cwd: ROOT,
  stdio: "inherit",
});

process.exit(result.status ?? 1);
