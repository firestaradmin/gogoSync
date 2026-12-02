import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { changesSince, gh, previousRelease, readVersion, versionPattern } from "./release-utils.mjs";

const version = readVersion();
const tag = `v${version}`;
const repository = process.env.GITHUB_REPOSITORY;
if (!repository || !versionPattern.test(version) || process.env.GITHUB_REF_NAME !== tag) {
  throw new Error("Release tag must match package.json.");
}

const releaseDirectory = "src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis";
const installers = readdirSync(releaseDirectory).filter((file) => file.endsWith("-setup.exe"));
if (installers.length !== 1) throw new Error("Expected one NSIS installer.");
const installer = join(releaseDirectory, installers[0]);
const signature = readFileSync(`${installer}.sig`, "utf8").trim();
if (!signature) throw new Error("Missing installer signature.");

const releases = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${repository}/releases?per_page=100`)).flat();
const existing = releases.find((release) => release.tag_name === tag);
if (existing && !existing.draft) {
  const assets = new Set(existing.assets.map(({ name }) => name));
  if (![basename(installer), `${basename(installer)}.sig`, "latest.json"].every((name) => assets.has(name))) {
    throw new Error("Published release is missing required assets.");
  }
  console.log(`${tag} is already published.`);
  process.exit(0);
}

const baseline = previousRelease(repository, tag);
const curated = `.release-notes/${tag}.md`;
const groups = new Map([["feat", ["新增", []]], ["fix", ["修复", []]], ["other", ["改进", []]]]);
for (const { title } of changesSince(baseline, tag)) {
  const match = /^(\w+)(?:\([^)]*\))?!?:\s*(.+)$/.exec(title);
  const [, type = "other", text = title] = match ?? [];
  groups.get(groups.has(type) ? type : "other")[1].push(text);
}
const generated = [...groups.values()].filter(([, entries]) => entries.length)
  .map(([heading, entries]) => `## ${heading}\n\n${[...new Set(entries)].map((line) => `- ${line}`).join("\n")}`)
  .join("\n\n");
const notes = existsSync(curated) ? readFileSync(curated, "utf8").trim() : generated;
const comparison = baseline ? `\n\n[查看完整变更](https://github.com/${repository}/compare/${baseline}...${tag})` : "";
const temp = mkdtempSync(join(tmpdir(), "tauri-release-"));
try {
  const body = join(temp, "notes.md");
  const manifest = join(temp, "latest.json");
  writeFileSync(body, notes + comparison + "\n");
  if (!existing) gh("release", "create", tag, "--repo", repository, "--draft", "--verify-tag", "--title", tag, "--notes-file", body);
  gh("release", "upload", tag, installer, `${installer}.sig`, "--repo", repository, "--clobber");
  const info = JSON.parse(gh("release", "view", tag, "--repo", repository, "--json", "assets"));
  const asset = info.assets.find(({ name }) => name === basename(installer));
  if (!asset || !info.assets.some(({ name }) => name === `${basename(installer)}.sig`)) {
    throw new Error("Release is missing the installer or its signature.");
  }
  // Draft asset URLs use a temporary tag that disappears when the release is published.
  const downloadUrl = `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(asset.name)}`;
  writeFileSync(manifest, JSON.stringify({
    version, notes, pub_date: new Date().toISOString(),
    platforms: { "windows-x86_64": { signature, url: downloadUrl } },
  }, null, 2) + "\n");
  gh("release", "upload", tag, manifest, "--repo", repository, "--clobber");
  gh("release", "edit", tag, "--repo", repository, "--notes-file", body, "--draft=false", "--latest");
  console.log(gh("release", "view", tag, "--repo", repository, "--json", "url", "--jq", ".url"));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
