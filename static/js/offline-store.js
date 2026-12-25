/* VELVET offline-store: playlists and albums downloaded to this device for offline playback.
 * Classic script (globals) like the other extracted modules.
 *
 * Tracks are stored once per track id; playlists and albums are manifests
 * that reference them, so removing one never deletes a track another still
 * uses. Playlists are keyed by their numeric id, albums by "album:<id>".
 * Audio is streamed into IndexedDB in bounded chunks (a hi-res FLAC or a
 * transcoded WAV can be hundreds of MB; holding it whole in memory gets the
 * PWA killed on iOS) and reassembled as one Blob of disk-backed parts.
 * It is handed to <audio> as a blob: URL rather than served back through the
 * service worker, so WebKit itself handles seeking and lock-screen reads.
 * Object URLs are created ahead of time (warm) because iOS refuses play() when
 * an IndexedDB read sits between the user's tap and the play() call.
 */
const OFFLINE_WARM_LIMIT = 4;
const OFFLINE_FETCH_ATTEMPTS = 3;
const OFFLINE_CHUNK_BYTES = 4 * 1024 * 1024;
const OFFLINE_RETRY_DELAYS_MS = [1000, 3000];

// Album manifests share the playlists store under a string key.
const offlineManifestKey = id => (String(id).startsWith('album:') ? String(id) : Number(id));
const isOfflineAlbumKey = id => typeof id === 'string';

function unreferencedOfflineTracks(manifests, id, replacement) {
  const previous = manifests.find(manifest => manifest.id === id);
  if (!previous) return [];
  const remaining = new Set(replacement?.trackIds);
  manifests.forEach(manifest => {
    if (manifest.id !== id) manifest.trackIds.forEach(trackId => remaining.add(trackId));
  });
  return [...new Set(previous.trackIds)].filter(trackId => !remaining.has(trackId));
}

function createOfflineManager({
  store, fetchTrack, createObjectURL, revokeObjectURL, persist = null,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  withWriteLock = action => action(),
}) {
  const stored = new Map(); // id -> committed record
  const manifests = new Map();
  const warmUrls = new Map(); // track id -> object URL; insertion order is least recent first
  const listeners = new Set();
  let current = null;
  let initializing = null;
  let writes = Promise.resolve();
  // The track <audio> is playing from its blob: URL. That URL is never revoked
  // while pinned; a removal parks it here until another track takes over.
  let pinnedId = null;
  let releaseOnUnpin = null;

  const snapshot = () => current && { playlistId: current.playlistId, done: current.done, total: current.total };
  // A track ID identifies a change to one cached file. Without an ID,
  // listeners refresh metadata and availability from the store index.
  const emit = (trackId = null) => {
    const job = snapshot();
    listeners.forEach(listener => { try { listener(job, trackId); } catch (error) { console.warn('[VELVET] offline listener', error); } });
  };
  const isQuotaError = error => error?.name === 'QuotaExceededError';

  function write(action) {
    const result = writes.then(() => withWriteLock(action));
    writes = result.catch(() => {});
    return result;
  }

  async function refreshIndex() {
    const [tracks, collections] = await Promise.all([store.listTracks(), store.listPlaylists()]);
    const available = new Map(tracks.filter(record => !record.damaged).map(record => [record.id, record]));
    for (const [id, record] of stored) {
      const latest = available.get(id);
      if (latest && latest.savedAt === record.savedAt) available.set(id, record);
      else forget(id);
    }
    available.forEach((record, id) => stored.set(id, record));
    manifests.clear();
    collections.forEach(collection => manifests.set(collection.id, collection));
  }

  // Streams one track into chunks; resolves its metadata record once the
  // whole body arrived and passed the size checks. Partial chunks are removed.
  async function saveTrack(track, signal) {
    const id = Number(track.id);
    await store.deleteChunks(id); // Leftovers of an interrupted earlier attempt.
    try {
      const { chunks, contentLength = null, minBytes = null, type = '' } = await fetchTrack(track, signal);
      let parts = [];
      let partBytes = 0;
      let index = 0;
      let size = 0;
      const flush = async () => {
        if (!parts.length) return;
        await store.putChunk({ id, index: index++, blob: new Blob(parts, { type }) });
        parts = [];
        partBytes = 0;
      };
      for await (const piece of chunks) {
        parts.push(piece);
        partBytes += piece.byteLength;
        size += piece.byteLength;
        if (partBytes >= OFFLINE_CHUNK_BYTES) await flush();
      }
      await flush();
      if (signal.aborted) throw signal.reason || new Error('Download paused');
      if (!size) throw new Error('Empty download');
      if (contentLength != null && size !== contentLength) {
        throw new Error(`Incomplete download: ${size}/${contentLength} bytes`);
      }
      if (minBytes != null && size < minBytes) {
        throw new Error(`Incomplete transcode: ${size} bytes, expected at least ${minBytes}`);
      }
      return { id, size, type, chunks: index, savedAt: Date.now() };
    } catch (error) {
      await store.deleteChunks(id).catch(() => {});
      throw error;
    }
  }

  // Throws the last error after OFFLINE_FETCH_ATTEMPTS, backing off between
  // attempts. Quota errors and a pause end it at once.
  async function saveWithRetries(track, job) {
    let lastError;
    for (let attempt = 0; attempt < OFFLINE_FETCH_ATTEMPTS; attempt++) {
      if (attempt) await sleep(OFFLINE_RETRY_DELAYS_MS[attempt - 1]);
      if (job.paused) break;
      try {
        return await saveTrack(track, job.controller.signal);
      } catch (error) {
        if (isQuotaError(error) || job.paused) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  function release(url) {
    if (url) revokeObjectURL(url);
  }

  function forget(id) {
    stored.delete(id);
    const url = warmUrls.get(id);
    if (!url) return;
    warmUrls.delete(id);
    if (id === pinnedId) releaseOnUnpin = url;
    else release(url);
  }

  async function replaceManifest(id, replacement) {
    const removed = await store.replaceManifest(id, replacement);
    if (replacement) manifests.set(id, replacement);
    else manifests.delete(id);
    removed.forEach(forget);
  }

  const manager = {
    init() {
      if (!initializing) {
        initializing = refreshIndex().then(emit).catch(error => {
          initializing = null;
          throw error;
        });
      }
      return initializing;
    },

    has: id => stored.has(Number(id)),

    urlFor: id => warmUrls.get(Number(id)) || '',

    async load(trackId) {
      const id = Number(trackId);
      const existing = warmUrls.get(id);
      if (existing) {
        warmUrls.delete(id);
        warmUrls.set(id, existing);
        return existing;
      }
      const expected = stored.get(id);
      if (!expected) return '';
      const [record, chunks] = await store.getTrackData(id);
      if (stored.get(id) !== expected) return '';
      if (!record || record.damaged || record.size <= 0 || chunks.length !== record.chunks
          || chunks.some((chunk, index) => chunk.index !== index || !chunk.blob?.size)
          || chunks.reduce((total, chunk) => total + chunk.blob.size, 0) !== record.size) {
        forget(id);
        emit(id);
        if (record && !record.damaged) {
          await store.markDamaged(record).catch(() => {});
        }
        return '';
      }
      if (warmUrls.has(id)) return manager.load(id); // A concurrent load won the race.
      const url = createObjectURL(new Blob(chunks.map(chunk => chunk.blob), { type: record.type || '' }));
      warmUrls.set(id, url);
      while (warmUrls.size > OFFLINE_WARM_LIMIT) {
        const oldestId = [...warmUrls.keys()].find(key => key !== pinnedId);
        release(warmUrls.get(oldestId));
        warmUrls.delete(oldestId);
      }
      return url;
    },

    // Marks the track whose blob: URL <audio> now uses (null: none).
    pin(trackId) {
      pinnedId = trackId == null ? null : Number(trackId);
      if (releaseOnUnpin && !(pinnedId != null && warmUrls.get(pinnedId) === releaseOnUnpin)) {
        release(releaseOnUnpin);
        releaseOnUnpin = null;
      }
    },

    async warm(trackIds) {
      for (const id of trackIds) {
        if (manager.has(id)) await manager.load(id);
      }
    },

    status(playlist) {
      const total = playlist.tracks.length;
      const downloaded = playlist.tracks.filter(track => manager.has(track.id)).length;
      const manifest = manifests.get(offlineManifestKey(playlist.id));
      const saved = !!manifest;
      const synced = saved && manifest.trackIds.length === total
        && playlist.tracks.every((track, index) => Number(track.id) === manifest.trackIds[index])
        && (playlist.name || '') === manifest.name
        && (playlist.description || '') === (manifest.description || '');
      return { total, downloaded, missing: total - downloaded, saved, synced };
    },

    job: snapshot,

    // Stops now: the track in flight is abandoned and fetched again on resume.
    pause() {
      if (!current) return;
      current.paused = true;
      current.controller.abort();
    },

    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async download(playlist) {
      if (current) return { downloaded: 0, failed: 0, stopped: 'busy' };
      const playlistId = offlineManifestKey(playlist.id);
      const trackIds = playlist.tracks.map(track => Number(track.id));
      const job = current = { playlistId, done: 0, total: trackIds.length, paused: false, controller: new AbortController() };
      const result = { downloaded: 0, failed: 0, stopped: null };
      return write(async () => {
        await manager.init();
        await refreshIndex();
        if (job.paused) return { ...result, stopped: 'paused' };
        try {
          await replaceManifest(playlistId, {
            id: playlistId,
            name: playlist.name || '',
            description: playlist.description || '',
            info: playlist.info || null, // Album page details, for opening it offline.
            tracks: playlist.tracks,
            trackIds,
            savedAt: Date.now(),
          });
        } catch (error) {
          if (!isQuotaError(error)) throw error;
          result.stopped = 'quota';
          return result;
        }
        const occurrences = new Map();
        trackIds.forEach(id => occurrences.set(id, (occurrences.get(id) || 0) + 1));
        job.done = trackIds.filter(id => stored.has(id)).length;
        emit();
        const attempted = new Set();
        for (const track of playlist.tracks) {
          const id = Number(track.id);
          if (stored.has(id) || attempted.has(id)) continue;
          if (job.paused) { result.stopped = 'paused'; break; }
          attempted.add(id);
          let record;
          try {
            record = await saveWithRetries(track, job);
            await store.putTrack(record).catch(async error => {
              await store.deleteChunks(id).catch(() => {}); // No record means no track: free its audio.
              throw error;
            });
          } catch (error) {
            if (job.paused) { result.stopped = 'paused'; break; }
            if (isQuotaError(error)) { result.stopped = 'quota'; break; }
            console.warn('[VELVET] offline download skipped track', id, error?.message || error);
            result.failed++;
            continue;
          }
          stored.set(id, record);
          result.downloaded++;
          job.done += occurrences.get(id);
          emit(id);
        }
        return result;
      }).finally(() => {
        current = null;
        emit();
      }).then(async outcome => {
        if (outcome.downloaded && persist) {
          try { await persist(); } catch { /* Best effort: storage may still be evicted. */ }
        }
        return outcome;
      });
    },

    async remove(playlistId) {
      const id = offlineManifestKey(playlistId);
      if (current?.playlistId === id) manager.pause();
      await write(async () => {
        await manager.init();
        await replaceManifest(id, null);
        emit();
      });
    },

    async getPlaylist(playlistId) {
      await manager.init();
      return store.getPlaylist(offlineManifestKey(playlistId));
    },

    async listPlaylists() {
      await manager.init();
      return (await store.listPlaylists()).filter(saved => !isOfflineAlbumKey(saved.id));
    },

    async listAlbums() {
      await manager.init();
      return (await store.listPlaylists()).filter(saved => isOfflineAlbumKey(saved.id));
    },

    async usage() {
      return (await store.listTracks()).reduce((total, record) => total + (record.size || 0), 0);
    },
  };
  return manager;
}

function createIdbOfflineStore(idb, name = 'velvet-offline') {
  let opening = null;
  const open = () => opening || (opening = new Promise((resolve, reject) => {
    const request = idb.open(name, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('tracks', { keyPath: 'id' });           // {id, size, type, chunks, savedAt}
      db.createObjectStore('chunks', { keyPath: ['id', 'index'] }); // {id, index, blob}
      db.createObjectStore('playlists', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opening = null; reject(request.error); };
  }));
  // Resolve when the transaction commits, so a QuotaExceededError on commit
  // rejects instead of passing as a successful write.
  const run = async (storeNames, mode, operation) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, mode);
      const request = operation(tx);
      tx.oncomplete = () => resolve(Array.isArray(request) ? request.map(item => item.result) : request?.result);
      tx.onabort = () => reject(tx.error || new Error('Offline storage transaction failed'));
    });
  };
  const chunkRange = id => IDBKeyRange.bound([id, 0], [id, Infinity]);
  return {
    listTracks: () => run('tracks', 'readonly', tx => tx.objectStore('tracks').getAll()).then(values => values || []),
    putTrack: record => run('tracks', 'readwrite', tx => tx.objectStore('tracks').put(record)),
    putChunk: record => run('chunks', 'readwrite', tx => tx.objectStore('chunks').put(record)),
    getTrackData: id => run(['tracks', 'chunks'], 'readonly', tx => [
      tx.objectStore('tracks').get(id),
      tx.objectStore('chunks').getAll(chunkRange(id)),
    ]),
    markDamaged: record => run('tracks', 'readwrite', tx => {
      const tracks = tx.objectStore('tracks');
      const read = tracks.get(record.id);
      read.onsuccess = () => {
        const latest = read.result;
        if (latest?.savedAt === record.savedAt) tracks.put({ ...latest, damaged: true });
      };
    }),
    deleteChunks: id => run('chunks', 'readwrite', tx => tx.objectStore('chunks').delete(chunkRange(id))),
    listPlaylists: () => run('playlists', 'readonly', tx => tx.objectStore('playlists').getAll()).then(values => values || []),
    getPlaylist: id => run('playlists', 'readonly', tx => tx.objectStore('playlists').get(id)).then(value => value || null),
    async replaceManifest(id, replacement) {
      let removed;
      await run(['playlists', 'tracks', 'chunks'], 'readwrite', tx => {
        const collections = tx.objectStore('playlists');
        const read = collections.getAll();
        read.onsuccess = () => {
          removed = unreferencedOfflineTracks(read.result, id, replacement);
          if (replacement) collections.put(replacement);
          else collections.delete(id);
          removed.forEach(trackId => {
            tx.objectStore('tracks').delete(trackId);
            tx.objectStore('chunks').delete(chunkRange(trackId));
          });
        };
      });
      return removed;
    },
  };
}

async function* readResponseChunks(body) {
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { finished = true; return; }
      yield value;
    }
  } finally {
    if (!finished) reader.cancel().catch(() => {});
  }
}

if (typeof window !== 'undefined' && window.indexedDB) {
  let getTicket = async () => '';
  const manager = createOfflineManager({
    store: createIdbOfflineStore(window.indexedDB),
    withWriteLock: action => window.navigator.locks
      ? window.navigator.locks.request('velvet-offline', action)
      : action(),
    // The plain stream URL: original file for browser-playable codecs, the
    // server's stereo compatibility stream otherwise. Never DSP or upsampled.
    async fetchTrack(track, signal) {
      const ticket = await getTicket();
      const url = `/api/stream/${encodeURIComponent(track.id)}?upsample=none` +
        (ticket ? `&ticket=${encodeURIComponent(ticket)}` : '');
      const response = await fetch(url, { cache: 'no-store', signal });
      const type = (response.headers.get('Content-Type') || '').split(';')[0].trim();
      if (response.status !== 200 || !response.body || !/^(audio\/|application\/(ogg|octet-stream)$)/i.test(type)) {
        response.body?.cancel().catch(() => {});
        throw new Error(`Expected a full audio response (HTTP ${response.status})`);
      }
      const length = Number(response.headers.get('Content-Length'));
      const contentLength = Number.isFinite(length) && length > 0 ? length : null;
      let minBytes = null;
      if (contentLength == null) {
        // The compatibility transcode streams without a length: stereo s32 PCM
        // at the source rate, 8 bytes per frame. Without duration and rate a
        // cut-off transcode cannot be told from a complete one.
        const duration = Number(track.duration);
        const rate = Number(track.sample_rate);
        if (response.headers.get('X-Output-Mode') !== 'CompatibilityTranscode' || !(duration > 0 && rate > 0)) {
          response.body.cancel().catch(() => {});
          throw new Error('Cannot verify a download without a length');
        }
        minBytes = Math.floor(Math.max(0, duration * 0.98 - 0.5) * rate * 8);
      }
      return { chunks: readResponseChunks(response.body), contentLength, minBytes, type };
    },
    createObjectURL: blob => URL.createObjectURL(blob),
    revokeObjectURL: url => URL.revokeObjectURL(url),
    persist: () => window.navigator.storage?.persist?.(),
  });
  manager.configure = options => { if (options?.getTicket) getTicket = options.getTicket; };
  window.VelvetOffline = manager;
}
