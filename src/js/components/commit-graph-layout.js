// Commits must be topologically ordered: every child precedes its parents.
// A lane names the commit its open edge is waiting to reach.
export function layoutCommitGraph(commits) {
  const present = new Set(commits.map(commit => commit.hash));
  const lanes = [];
  let width = 1;
  const rows = commits.map((commit, index) => {
    let lane = lanes.indexOf(commit.hash);
    const incoming = lanes.slice();
    if (lane < 0) {
      lane = lanes.indexOf(null);
      if (lane < 0) lane = lanes.length;
      lanes[lane] = commit.hash;
    }
    lanes[lane] = null;
    const edges = [];
    for (const parent of new Set(commit.parents || [])) {
      let target = lanes.indexOf(parent);
      if (target < 0) {
        target = lanes.indexOf(null);
        if (target < 0) target = lanes.length;
        lanes[target] = parent;
      }
      edges.push({ from: lane, to: target, parent });
    }
    width = Math.max(width, incoming.length, lanes.length);
    return { commit, lane, incoming, outgoing: lanes.slice(), edges, index };
  });
  return { rows, width, unresolved: lanes.filter(hash => hash && !present.has(hash)) };
}

/**
 * 推导当前已加载提交中尚未推送到目标远端的提交集合，用于虚线圈与「未推送」徽章展示。
 */
export function computeUnpushedHashes(commits = [], status = null) {
  const unpushed = new Set();
  const ahead = Number(status?.ahead) || 0;
  const head = status?.head;
  if (!ahead || !head || !commits.length) return unpushed;

  const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
  if (!byHash.has(head)) return unpushed;

  const remoteHead = status?.remoteHead;
  const pushed = new Set();
  if (remoteHead && byHash.has(remoteHead)) {
    const queue = [remoteHead];
    while (queue.length) {
      const hash = queue.shift();
      if (pushed.has(hash)) continue;
      pushed.add(hash);
      const item = byHash.get(hash);
      if (item?.parents) {
        for (const parent of item.parents) {
          if (byHash.has(parent) && !pushed.has(parent)) queue.push(parent);
        }
      }
    }
  }

  const queue = [head];
  const visited = new Set();
  while (queue.length) {
    const hash = queue.shift();
    if (visited.has(hash) || pushed.has(hash)) continue;
    visited.add(hash);
    unpushed.add(hash);
    if (!pushed.size && unpushed.size >= ahead) break;
    const item = byHash.get(hash);
    if (item?.parents) {
      for (const parent of item.parents) {
        if (byHash.has(parent) && !visited.has(parent) && !pushed.has(parent)) {
          queue.push(parent);
        }
      }
    }
  }
  return unpushed;
}
