// Run from the repository root. Optionally benchmark a committed version:
// node scripts/benchmark-offline-progress.mjs --ref=cffb508
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';

const ref = process.argv[2]?.match(/^--ref=([^\s]+)$/)?.[1];
if (process.argv.length > 3 || (process.argv[2] && !ref)) {
  throw new Error('Usage: node scripts/benchmark-offline-progress.mjs [--ref=COMMIT]');
}
const modulePath = 'static/js/library-views.js';
const source = ref
  ? execFileSync('git', ['show', `${ref}:${modulePath}`], { encoding: 'utf8' })
  : readFileSync(modulePath, 'utf8');
const first = source.indexOf('function offlinePlaylistLabel(');
const last = source.indexOf('async function renderPlaylists(', first);
assert.ok(first >= 0 && last > first, 'Offline controls not found');
const controls = new vm.Script(source.slice(first, last), { filename: modulePath });

function measure(count) {
  const tracks = Array.from({ length: count }, (_, index) => ({ id: index + 1 }));
  const saved = new Set();
  let markerVisits = 0;
  let rowQueries = 0;
  let statusScans = 0;
  let listener;
  let job = null;
  const rows = tracks.map(({ id }) => ({
    dataset: { trackId: String(id) },
    marked: false,
    classList: {
      toggle(_, force) {
        markerVisits++;
        rows[id - 1].marked = force;
      },
    },
  }));
  const view = { querySelectorAll: () => { rowQueries++; return rows; } };
  const button = { textContent: '', isConnected: true, addEventListener() {} };
  const offline = {
    has: id => saved.has(Number(id)),
    job: () => job,
    status(collection) {
      statusScans++;
      const downloaded = collection.tracks.filter(track => this.has(track.id)).length;
      return { total: count, downloaded, missing: count - downloaded, saved: true, synced: true };
    },
    onChange(callback) { listener = callback; return () => {}; },
  };
  const sandbox = vm.createContext({ window: { VelvetOffline: offline } });
  controls.runInContext(sandbox);
  sandbox.attachOfflineControls({
    vc: view, button, collection: { id: 1, tracks },
    rowSelector: '.track-item', labelFor: sandbox.offlinePlaylistLabel,
  });
  job = { playlistId: 1, done: 0, total: count };
  listener(job);
  markerVisits = rowQueries = statusScans = 0;
  const durations = [];
  for (const { id } of tracks) {
    saved.add(id);
    job.done++;
    const start = performance.now();
    listener(job, id);
    durations.push(performance.now() - start);
  }
  assert.equal(button.textContent, `${count}/${count}`);
  assert.ok(rows.every(row => row.marked));
  const totals = { markerVisits, rowQueries, statusScans };
  listener(null);
  assert.equal(button.textContent, 'Saved');
  durations.sort((a, b) => a - b);
  return {
    tracks: count,
    ...totals,
    totalMs: +durations.reduce((a, b) => a + b, 0).toFixed(2),
    p95Ms: +durations[Math.ceil(0.95 * count) - 1].toFixed(3),
    maxMs: +durations.at(-1).toFixed(3),
  };
}

console.log(`Offline progress callback benchmark (${ref || 'working tree'})`);
console.table([100, 1000, 5000].map(measure));
