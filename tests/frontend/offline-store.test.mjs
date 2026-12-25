import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The offline manager is pure logic over an injected store, so it runs in a
// bare VM with an in-memory store. The IndexedDB adapter is exercised in the
// browser; nothing here may depend on window/indexedDB existing.
const source = readFileSync('static/js/offline-store.js', 'utf8');
const sandbox = vm.createContext({ Promise, Map, Set, Date, Error, Blob, Uint8Array, AbortController, console });
vm.runInContext(source, sandbox);
assert.equal(sandbox.VelvetOffline, undefined, 'No IndexedDB means no global instance');

function memoryStore() {
  const tracks = new Map();
  const chunks = new Map(); // `${id}:${index}` -> blob
  const playlists = new Map();
  const quotaError = () => { const e = new Error('full'); e.name = 'QuotaExceededError'; return e; };
  const store = {
    tracks, chunks, playlists, failChunk: null, maxChunkBytes: 0,
    async listTracks() { return [...tracks.values()]; },
    async putTrack(rec) { tracks.set(rec.id, rec); },
    async putChunk(rec) {
      if (store.failChunk?.(rec)) throw quotaError();
      store.maxChunkBytes = Math.max(store.maxChunkBytes, rec.blob.size);
      chunks.set(`${rec.id}:${rec.index}`, rec.blob);
    },
    async getTrackData(id) {
      const records = [...chunks.entries()].filter(([key]) => key.startsWith(`${id}:`))
        .map(([key, blob]) => ({ index: Number(key.split(':')[1]), blob }))
        .sort((a, b) => a.index - b.index);
      return [tracks.get(id) || null, records];
    },
    async markDamaged(record) {
      if (tracks.get(record.id)?.savedAt === record.savedAt) tracks.set(record.id, { ...record, damaged: true });
    },
    async deleteChunks(id) { [...chunks.keys()].filter(key => key.startsWith(`${id}:`)).forEach(key => chunks.delete(key)); },
    async listPlaylists() { return [...playlists.values()]; },
    async getPlaylist(id) { return playlists.get(id) || null; },
    async replaceManifest(id, replacement) {
      const previous = playlists.get(id);
      if (replacement) playlists.set(id, replacement);
      else playlists.delete(id);
      const referenced = new Set([...playlists.values()].flatMap(manifest => manifest.trackIds));
      const removed = (previous?.trackIds || []).filter(trackId => !referenced.has(trackId));
      for (const trackId of new Set(removed)) {
        tracks.delete(trackId);
        await store.deleteChunks(trackId);
      }
      return removed;
    },
  };
  return store;
}

const bytes = n => new Uint8Array(n);
// A body delivered in pieces, the way a ReadableStream reader yields it.
const body = (...sizes) => sizes.map(bytes);

function setup({ fetchTrack, sleeps = [] } = {}) {
  const store = memoryStore();
  const calls = [];
  const revoked = [];
  const urlBlobs = new Map();
  let urls = 0;
  const manager = sandbox.createOfflineManager({
    store,
    fetchTrack: fetchTrack || (async track => {
      calls.push(track.id);
      return { chunks: body(4, 6), contentLength: 10, minBytes: null, type: 'audio/flac' };
    }),
    createObjectURL: blob => { const url = `blob:velvet/${++urls}`; urlBlobs.set(url, blob); return url; },
    revokeObjectURL: url => revoked.push(url),
    sleep: async ms => { sleeps.push(ms); },
  });
  return { store, manager, calls, revoked, urlBlobs };
}

const playlist = (id, ids) => ({ id, name: `P${id}`, tracks: ids.map(t => ({ id: t, title: `T${t}` })) });

// Downloads every track and reports status.
{
  const { manager, calls } = setup();
  await manager.init();
  const result = await manager.download(playlist(1, [11, 22]));
  assert.equal(result.downloaded, 2);
  assert.equal(result.failed, 0);
  assert.ok(manager.has(11) && manager.has(22));
  assert.deepEqual({ ...manager.status(playlist(1, [11, 22])) },
    { total: 2, downloaded: 2, missing: 0, saved: true, synced: true });
  // Resume: a second run fetches nothing already stored.
  await manager.download(playlist(1, [11, 22, 33]));
  assert.deepEqual([...calls], [11, 22, 33]);
  assert.equal((await manager.getPlaylist(1)).tracks.length, 3, 'Manifest keeps the latest track list');
}

// Shared files do not imply that a collection is independently saved.
{
  const { store, manager, calls } = setup();
  await manager.download(playlist(1, [11, 22]));
  const album = playlist('album:1', [22, 11, 22]);
  assert.deepEqual({ ...manager.status(album) },
    { total: 3, downloaded: 3, missing: 0, saved: false, synced: false });
  const copy = await manager.download(album);
  assert.equal(copy.downloaded, 0);
  assert.deepEqual(calls, [11, 22]);
  assert.deepEqual([...((await manager.getPlaylist(album.id)).trackIds)], [22, 11, 22]);
  const reordered = playlist(album.id, [11, 22, 22]);
  assert.equal(manager.status(reordered).synced, false, 'Track order is part of the offline copy');
  await manager.download(reordered);
  await manager.remove(1);
  const reopened = sandbox.createOfflineManager({ store, fetchTrack: async () => { throw new Error('offline'); },
    createObjectURL: () => 'blob:reopened', revokeObjectURL() {} });
  assert.equal((await reopened.listPlaylists()).length, 0);
  assert.equal((await reopened.listAlbums()).length, 1);
  assert.equal(reopened.status(reordered).synced, true);
  assert.equal(reopened.status(reordered).downloaded, 3);
  assert.equal(await reopened.load(22), 'blob:reopened');
}

// Count all occurrences in progress while fetching a repeated track once.
{
  const { manager, calls } = setup();
  const progress = [];
  manager.onChange(job => { if (job) progress.push(job.done); });
  await manager.download(playlist(1, [11, 22, 11]));
  assert.deepEqual(calls, [11, 22]);
  assert.equal(progress.at(-1), 3);
}

// Verify the chunk sequence and size. A damaged track leaves both its
// referencing collections intact and is fetched again on the next download.
for (const corruption of ['missing', 'misnumbered', 'short']) {
  let calls = 0;
  const { store, manager, urlBlobs } = setup({ fetchTrack: async () => {
    calls++;
    return { chunks: body(4 * 1024 * 1024, 15), contentLength: 4 * 1024 * 1024 + 15 };
  } });
  const album = playlist('album:1', [11]);
  await manager.download(playlist(1, [11]));
  await manager.download(album);
  if (corruption === 'missing') store.chunks.delete('11:0');
  if (corruption === 'misnumbered') {
    store.chunks.set('11:2', store.chunks.get('11:1'));
    store.chunks.delete('11:1');
  }
  if (corruption === 'short') store.chunks.set('11:1', new Blob([bytes(2)]));
  assert.equal(await manager.load(11), '', corruption);
  assert.equal(manager.status(album).missing, 1);
  assert.equal(manager.status(album).saved, true);
  assert.equal(store.tracks.get(11).damaged, true);
  assert.equal(urlBlobs.size, 0);
  const reopened = sandbox.createOfflineManager({ store, fetchTrack: async () => { throw new Error('offline'); },
    createObjectURL: () => 'blob:reopened', revokeObjectURL() {} });
  await reopened.init();
  assert.equal(reopened.status(album).missing, 1, 'Damage stays visible after reopening');
  await manager.download(album);
  assert.equal(calls, 2);
  assert.ok(await manager.load(11));
  await manager.remove(album.id);
  assert.equal(manager.has(11), true, 'Repair serves all saved collections');
}

// Removing an in-progress copy stops its download before garbage collection.
// The other collection's reference keeps the already shared track alive.
{
  let trackStarted;
  const inFlight = new Promise(resolve => { trackStarted = resolve; });
  const { store, manager } = setup({ fetchTrack: async (track, signal) => {
    if (track.id === 11) return { chunks: body(10), contentLength: 10 };
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      trackStarted();
    });
  } });
  await manager.download(playlist(1, [11]));
  const job = manager.download(playlist('album:1', [11, 22]));
  await inFlight;
  await manager.remove('album:1');
  assert.equal((await job).stopped, 'paused');
  assert.equal(await manager.getPlaylist('album:1'), null);
  assert.ok(manager.has(11));
  assert.ok(!manager.has(22));
  assert.ok(![...store.chunks.keys()].some(key => key.startsWith('22:')));
}

// The body is written in bounded chunks and reassembled for playback.
{
  const { store, manager, urlBlobs } = setup({ fetchTrack: async () => ({
    chunks: body(3 * 1024 * 1024, 3 * 1024 * 1024, 3 * 1024 * 1024), contentLength: 9 * 1024 * 1024, type: 'audio/flac',
  }) });
  await manager.download(playlist(1, [11]));
  assert.ok(store.chunks.size >= 2, 'A large track is split into several chunks');
  assert.ok(store.maxChunkBytes <= 6 * 1024 * 1024, 'No chunk holds the whole file');
  const url = await manager.load(11);
  assert.equal(urlBlobs.get(url).size, 9 * 1024 * 1024);
  assert.equal(urlBlobs.get(url).type, 'audio/flac');
  assert.equal(await manager.usage(), 9 * 1024 * 1024);
}

// init() reloads what a previous session stored.
{
  const { store, manager } = setup();
  await manager.download(playlist(1, [11]));
  const again = sandbox.createOfflineManager({ store, fetchTrack: async () => { throw new Error('no'); },
    createObjectURL: () => 'blob:x', revokeObjectURL() {} });
  assert.equal(again.has(11), false);
  await again.init();
  assert.equal(again.has(11), true);
}

// Removing a playlist keeps tracks another offline playlist still uses.
{
  const { store, manager } = setup();
  await manager.download(playlist(1, [11, 22]));
  await manager.download(playlist(2, [22, 33]));
  await manager.remove(1);
  assert.equal(manager.has(11), false);
  assert.equal(manager.has(22), true);
  assert.equal(manager.has(33), true);
  assert.equal([...store.chunks.keys()].some(key => key.startsWith('11:')), false, 'Audio of removed tracks is deleted');
  assert.equal(await manager.getPlaylist(1), null);
  assert.equal((await manager.listPlaylists()).length, 1);
}

// Albums are saved under their own "album:<id>" key: they never show up as
// playlists, keep their page details, and share tracks with playlists.
{
  const { manager } = setup();
  const jobs = [];
  manager.onChange(job => jobs.push(job && job.playlistId));
  await manager.download(playlist(5, [11, 22]));
  await manager.download({ id: 'album:5', name: 'LP', info: { id: 5, title: 'LP', artist_name: 'X' },
    tracks: [{ id: 22, title: 'T22' }, { id: 33, title: 'T33' }] });
  assert.ok(jobs.includes('album:5'), 'Album jobs keep the string key');
  const album = await manager.getPlaylist('album:5');
  assert.equal(album.id, 'album:5');
  assert.equal(album.info.artist_name, 'X');
  assert.equal((await manager.getPlaylist(5)).name, 'P5', 'Playlist 5 and album 5 do not collide');
  assert.deepEqual((await manager.listPlaylists()).map(p => p.id), [5]);
  assert.deepEqual((await manager.listAlbums()).map(a => a.id), ['album:5']);
  await manager.remove('album:5');
  assert.equal(manager.has(33), false, 'Album-only tracks are freed');
  assert.equal(manager.has(22), true, 'Tracks a playlist still uses are kept');
  assert.equal(await manager.getPlaylist('album:5'), null);
  await manager.download(playlist(6, [44]));
  await manager.remove(5);
  assert.equal(manager.has(22), false);
}

// Re-downloading a playlist that lost tracks on the server frees them, unless
// another offline playlist still uses them.
{
  const { manager } = setup();
  await manager.download(playlist(1, [11, 22, 33]));
  await manager.download(playlist(2, [33]));
  await manager.download(playlist(1, [11]));
  assert.equal(manager.has(22), false);
  assert.equal(manager.has(33), true);
}

// A truncated response is never stored as complete, and leaves no chunks.
{
  const { store, manager } = setup({ fetchTrack: async () => ({ chunks: body(5), contentLength: 10, type: 'audio/flac' }) });
  const result = await manager.download(playlist(1, [11]));
  assert.equal(manager.has(11), false);
  assert.equal(result.failed, 1);
  assert.equal(store.chunks.size, 0);
}

// A transcoded stream has no Content-Length; minBytes guards it instead.
{
  const { manager } = setup({ fetchTrack: async track => ({
    chunks: body(track.id === 11 ? 50 : 100), contentLength: null, minBytes: 90, type: 'audio/wav',
  }) });
  const result = await manager.download(playlist(1, [11, 22]));
  assert.equal(manager.has(11), false, 'Short transcode is rejected');
  assert.equal(manager.has(22), true);
  assert.equal(result.failed, 1);
}

// A track failing three times is skipped; the rest still download.
{
  const attempts = new Map();
  const sleeps = [];
  const { manager } = setup({ sleeps, fetchTrack: async track => {
    attempts.set(track.id, (attempts.get(track.id) || 0) + 1);
    if (track.id === 11) throw new Error('boom');
    return { chunks: body(1), contentLength: null, type: 'audio/flac' };
  } });
  const result = await manager.download(playlist(1, [11, 22]));
  assert.equal(attempts.get(11), 3);
  assert.equal(result.failed, 1);
  assert.equal(result.downloaded, 1);
  assert.equal(manager.has(22), true);
  assert.deepEqual([...sleeps], [1000, 3000], 'Retries back off instead of firing back to back');
}

// pause() aborts the track in flight instead of waiting for it to finish,
// and an aborted track is neither retried nor counted as failed.
{
  let manager;
  const sleeps = [];
  let calls = 0;
  ({ manager } = setup({ sleeps, fetchTrack: (track, signal) => {
    calls++;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
      setTimeout(() => manager.pause(), 0);
    });
  } }));
  const result = await manager.download(playlist(1, [11, 22]));
  assert.equal(result.stopped, 'paused');
  assert.equal(result.failed, 0);
  assert.equal(calls, 1);
  assert.deepEqual([...sleeps], []);
  assert.equal(manager.has(11), false);
}

// A full disk while saving the playlist manifest reports quota, not a crash.
{
  const { store, manager } = setup();
  store.replaceManifest = async () => { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; };
  const result = await manager.download(playlist(1, [11]));
  assert.equal(result.stopped, 'quota');
  assert.equal(manager.job(), null);
}

// init() announces itself, so a page rendered before the index loaded refreshes.
{
  const { store, manager } = setup();
  await manager.download(playlist(1, [11]));
  const again = sandbox.createOfflineManager({ store, fetchTrack: async () => { throw new Error('no'); },
    createObjectURL: () => 'blob:x', revokeObjectURL() {} });
  const heard = [];
  again.onChange(job => heard.push(again.has(11) && job === null));
  await again.init();
  assert.deepEqual(heard, [true]);
}

// Downloads and damaged copies identify the affected track to progress listeners.
// Collection changes still ask the listener to refresh the index.
{
  const { store, manager } = setup();
  await manager.init();
  const changes = [];
  manager.onChange((job, id) => changes.push([job?.done ?? null, id]));
  await manager.download(playlist(1, [11, 22, 11]));
  assert.deepEqual(changes, [[0, null], [2, 11], [3, 22], [null, null]]);
  store.chunks.delete('11:0');
  await manager.load(11);
  assert.deepEqual(changes.at(-1), [null, 11]);
  await manager.remove(1);
  assert.deepEqual(changes.at(-1), [null, null]);
}

// The URL of the track that is playing is never revoked from under <audio>:
// not by removal, not by warm() eviction. It goes once another track plays.
{
  const { manager, revoked } = setup();
  await manager.download(playlist(1, [1, 2, 3, 4, 5, 6]));
  const playing = await manager.load(1);
  manager.pin(1);
  await manager.warm([2, 3, 4, 5, 6]);
  assert.ok(!revoked.includes(playing), 'Eviction skips the pinned URL');
  assert.equal(manager.urlFor(1), playing);
  await manager.remove(1);
  assert.equal(manager.has(1), false);
  assert.ok(!revoked.includes(playing), 'Removal defers the playing URL');
  manager.pin(null);
  assert.ok(revoked.includes(playing), 'Released once nothing pins it');
}

// Storage full stops the whole job and keeps what was saved.
{
  const { store, manager } = setup();
  store.failChunk = rec => rec.id === 22;
  const result = await manager.download(playlist(1, [11, 22, 33]));
  assert.equal(result.stopped, 'quota');
  assert.equal(manager.has(11), true);
  assert.equal(manager.has(22), false);
  assert.equal(manager.has(33), false);
}

// A pause during a response that ignores abort still prevents committing it.
{
  let manager;
  const seen = [];
  ({ manager } = setup({ fetchTrack: async track => {
    seen.push({ ...manager.job() });
    if (track.id === 22) manager.pause();
    return { chunks: body(1), contentLength: 1, type: 'audio/flac' };
  } }));
  const events = [];
  const off = manager.onChange(job => events.push(job && { ...job }));
  const result = await manager.download(playlist(1, [11, 22]));
  assert.equal(result.stopped, 'paused');
  assert.equal(manager.has(11), true);
  assert.equal(manager.has(22), false);
  assert.deepEqual(seen[0], { playlistId: 1, done: 0, total: 2 });
  assert.equal(manager.job(), null);
  assert.ok(events.some(e => e && e.done === 1), 'Progress is published');
  assert.equal(events.at(-1), null, 'The end of a job is published');
  off();
  await manager.download(playlist(1, [11, 22]));
  assert.equal(events.at(-1), null);
  assert.ok(!events.some(e => e && e.total === 2 && e.done === 2), 'Unsubscribed listeners hear nothing');
}

// warm() keeps at most four object URLs alive.
{
  const { manager, revoked } = setup();
  await manager.download(playlist(1, [1, 2, 3, 4, 5, 6]));
  assert.equal(manager.urlFor(1), '', 'Nothing is warm before warm()');
  await manager.warm([1, 2, 3, 4, 5, 6]);
  assert.equal(revoked.length, 2);
  assert.equal(manager.urlFor(1), '');
  assert.ok(manager.urlFor(6).startsWith('blob:'));
  assert.ok(manager.urlFor(3).startsWith('blob:'));
  assert.ok((await manager.load(1)).startsWith('blob:'));
  assert.equal(await manager.load(999), '', 'Unknown tracks have no URL');
  assert.equal(await manager.usage(), 60);
}

console.log('frontend_offline_store=OK');
