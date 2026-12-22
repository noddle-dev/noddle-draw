#!/usr/bin/env node
/** Checks for the editor's pure logic: failure impact and lenses (X-ray), the
 * ink-replay timeline, and the command palette's matcher. Run from web/ after
 * npm ci: `npm run check:logic`. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
const require = createRequire(new URL('../web/package.json', import.meta.url));
const {buildSync} = require('esbuild');
const src = (p) => fileURLToPath(new URL('../web/src/' + p, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'noddle-logic-check-'));

const node = (id, x, y, over = {}) => ({
  id, kind: 'rect', x, y, w: 100, h: 60, text: id, fill: '#fff', stroke: '#000', strokeWidth: 2, ...over,
});
const edge = (id, a, b, over = {}) => ({
  id, source: {kind: 'floating', nodeId: a}, target: {kind: 'floating', nodeId: b},
  routing: 'straight', stroke: '#000', strokeWidth: 2, endArrow: true, startArrow: false, animated: false, ...over,
});
const map = (list) => Object.fromEntries(list.map((o) => [o.id, o]));

try {
  buildSync({
    entryPoints: {
      impact: src('editor-core/diagram/impact.ts'),
      ink: src('editor-core/diagram/inkOrder.ts'),
      fuzzy: src('features/editor/fuzzy.ts'),
    },
    outdir: dir, bundle: true, format: 'esm', platform: 'node', outExtension: {'.js': '.mjs'}, logLevel: 'error',
  });
  const load = (n) => import(pathToFileURL(join(dir, n + '.mjs')).href);
  const {impactOf, impactEdges, lensGroups} = await load('impact');
  const {flowOrder, inkTimeline} = await load('ink');
  const {fuzzyMatch, highlightRuns} = await load('fuzzy');

  // --- impact: a → b → c, both readings of an arrow
  const nodes = map([node('a', 0, 0), node('b', 200, 0), node('c', 400, 0), node('d', 600, 0)]);
  const edges = [edge('ab', 'a', 'b'), edge('bc', 'b', 'c')];
  assert.deepEqual([...impactOf(nodes, edges, ['b'], 'downstream')], [['b', 0], ['c', 1]]);
  assert.deepEqual([...impactOf(nodes, edges, ['b'], 'callers')], [['b', 0], ['a', 1]]);
  assert.deepEqual([...impactEdges(edges, impactOf(nodes, edges, ['a'], 'downstream'), 'downstream')], ['ab', 'bc']);
  // a loop ends, a reversed head counts the way it is drawn
  assert.equal(impactOf(nodes, [...edges, edge('ca', 'c', 'a')], ['a'], 'downstream').size, 3);
  const reversed = [edge('r', 'a', 'b', {endArrow: false, startArrow: true})];
  assert.equal(impactOf(nodes, reversed, ['b'], 'downstream').get('a'), 1);
  // a failed frame takes what is inside it down too
  const framed = {...nodes, f: node('f', -20, -20, {w: 340, h: 120})};
  assert.equal(impactOf(framed, edges, ['f'], 'downstream').get('b'), 0);
  // lenses group case-insensitively, biggest group first
  const owned = map([node('a', 0, 0, {meta: {owner: 'Web'}}), node('b', 0, 0, {meta: {owner: 'web'}}), node('c', 0, 0, {meta: {owner: 'Data'}})]);
  assert.deepEqual(lensGroups(owned, 'owner').map((g) => [g.label, g.ids]), [['Web', ['a', 'b']], ['Data', ['c']]]);

  // --- replay: flow order, loops start at the shape read first, nothing lost
  assert.deepEqual(flowOrder(Object.values(nodes), edges), ['a', 'b', 'c', 'd']);
  assert.deepEqual(flowOrder(Object.values(nodes), [...edges, edge('ca', 'c', 'a')]), ['a', 'b', 'c', 'd']);
  const t = inkTimeline(framed, map(edges));
  assert.equal(t.nodes[0].id, 'f');
  assert.equal(t.nodes.length, 5);
  assert.ok(t.edges.every((e) => e.at + e.dur <= t.total) && Number.isFinite(t.total));
  assert.ok(Math.abs(inkTimeline(framed, map(edges), {speed: 2}).total - t.total / 2) < 1e-6);
  const many = map(Array.from({length: 200}, (_, i) => node('n' + i, (i % 20) * 150, Math.floor(i / 20) * 100)));
  assert.ok(inkTimeline(many, {}).total < 11000, 'a big page stays within the time budget');
  assert.ok(inkTimeline(many, {}, {reduced: true}).total <= 2000);
  assert.equal(inkTimeline({}, {}).nodes.length, 0);

  // --- palette matcher
  assert.ok(fuzzyMatch('exp', 'Export PNG').score > fuzzyMatch('exp', 'Open experiments').score);
  assert.deepEqual(fuzzyMatch('ep', 'Export PNG').hits, [0, 7]);
  assert.equal(fuzzyMatch('fraud', 'Fargate cluster dashboard'), null);
  assert.ok(fuzzyMatch('dark', 'Zen mode', 'dark focus'));
  assert.deepEqual(fuzzyMatch('', 'Anything'), {score: 0, hits: []});
  assert.deepEqual(highlightRuns('Zen', [0]), [{text: 'Z', on: true}, {text: 'en', on: false}]);
  console.log('PASS: impact, lenses, replay order and timing, palette matcher');
} finally {
  rmSync(dir, {recursive: true, force: true});
}
