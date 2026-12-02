import { execFileSync } from "node:child_process";
import { changesSince, gh, git, previousRelease, readVersion, versionPattern } from "./release-utils.mjs";

// Commit the feature changes before calling this command.
// Commit the resulting manifest changes before creating the tag.
const requested = process.argv[2]?.replace(/^v/, "");
if (process.argv.length > 3 || (requested !== undefined && !versionPattern.test(requested))) {
  throw new Error("Usage: npm run release:prepare -- [X.Y.Z]");
}
if (git("status", "--porcelain")) throw new Error("Commit changes before preparing a release.");
const repo = process.env.GITHUB_REPOSITORY || gh("repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner");
const baseline = previousRelease(repo);
let version = requested ?? readVersion();
if (baseline) {
  const previous = baseline.slice(1).split(".").map(Number);
  if (!requested) {
    const changes = changesSince(baseline);
    if (!changes.length) throw new Error("No commits since the previous release.");
    const [major, minor, patch] = previous;
    if (changes.some(({ title, body }) => /^\w+(?:\([^)]*\))?!:/.test(title) || /^BREAKING[ -]CHANGE:/m.test(body ?? ""))) {
      version = `${major + 1}.0.0`;
    } else if (changes.some(({ title }) => /^feat(?:\([^)]*\))?:/.test(title))) {
      version = `${major}.${minor + 1}.0`;
    } else {
      version = `${major}.${minor}.${patch + 1}`;
    }
  }
  const next = version.split(".").map(Number);
  const difference = next.map((value, index) => value - previous[index]).find((value) => value !== 0);
  if (!(difference > 0)) throw new Error(`Version must be newer than ${baseline}.`);
}
if (git("tag", "--list", `v${version}`)) throw new Error(`Tag v${version} already exists.`);
if (version !== readVersion()) {
  // npm_execpath is supplied by npm run and works without a shell on Windows.
  execFileSync(process.execPath, [process.env.npm_execpath, "version", version, "--no-git-tag-version"], { stdio: "inherit" });
}
console.log(`Prepared v${version}. Commit the version change, then tag the release commit.`);
