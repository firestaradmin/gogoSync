import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const SCAN_DIRS = ["src", "tests"];
const TEST_FILE_RE = /\.test\.m?js$/;

function collectTests(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  entries.sort();
  for (const name of entries) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectTests(full, out);
    } else if (TEST_FILE_RE.test(name)) {
      out.push(relative(ROOT, full));
    }
  }
  return out;
}

const files = SCAN_DIRS.flatMap((dir) => collectTests(join(ROOT, dir)));
if (!files.length) {
  console.error("No test files found under src/ or tests/.");
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});

process.exit(result.status ?? 1);
