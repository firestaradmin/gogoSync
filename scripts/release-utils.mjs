import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const readVersion = () => JSON.parse(readFileSync("package.json", "utf8")).version;
export const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
export const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();

export function previousRelease(repository, currentTag) {
  const releases = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${repository}/releases?per_page=100`)).flat();
  const tags = releases.filter((release) =>
    !release.draft && !release.prerelease && release.tag_name !== currentTag &&
    /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(release.tag_name));
  return tags.find(({ tag_name: tag }) => {
    try {
      git("merge-base", "--is-ancestor", tag, currentTag || "HEAD");
      return true;
    } catch (error) {
      if (error.status === 1) return false;
      throw error;
    }
  })?.tag_name;
}

export function changesSince(tag, head = "HEAD") {
  return git("log", "--no-merges", "--format=%s%x1f%b%x1e", tag ? `${tag}..${head}` : head)
    .split("\x1e").map((entry) => entry.trim()).filter(Boolean)
    .map((entry) => {
      const [title, body] = entry.split("\x1f");
      return { title, body };
    });
}
