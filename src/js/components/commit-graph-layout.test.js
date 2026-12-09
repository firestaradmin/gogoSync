import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutCommitGraph } from './commit-graph-layout.js';

const c = (hash, ...parents) => ({ hash, parents });

test('fork and merge use actual parent edges and meet in the same lane', () => {
  const { rows, unresolved } = layoutCommitGraph([c('m', 'a', 'b'), c('a', 'root'), c('b', 'root'), c('root')]);
  assert.deepEqual(rows[0].edges.map(e => e.parent), ['a', 'b']);
  assert.notEqual(rows[0].edges[0].to, rows[0].edges[1].to);
  assert.equal(rows[1].edges[0].to, rows[2].edges[0].to);
  assert.equal(rows[3].lane, rows[2].edges[0].to);
  assert.deepEqual(unresolved, []);
});

test('independent tips and pagination do not invent edges', () => {
  const { rows, unresolved } = layoutCommitGraph([c('a', 'outside'), c('b', 'other')]);
  assert.deepEqual(rows.map(row => row.edges.map(edge => edge.parent)), [['outside'], ['other']]);
  assert.deepEqual(new Set(unresolved), new Set(['outside', 'other']));
  assert.equal(rows[1].incoming.includes('b'), false);
});

test('a root has no outgoing edge and duplicate parents do not duplicate lines', () => {
  const { rows } = layoutCommitGraph([c('a', 'b', 'b'), c('b')]);
  assert.equal(rows[0].edges.length, 1);
  assert.equal(rows[1].edges.length, 0);
});
