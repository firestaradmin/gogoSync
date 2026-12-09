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
