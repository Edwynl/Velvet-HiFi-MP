/* Velvet Remote Bridge: share this page's play queue with the bridge.
 *
 * Added by the bridge to the parent Velvet page it relays. Velvet's own
 * auto-next runs in this page, and iOS suspends the page when the phone
 * locks (or discards it), so the bridge plays the queue on by itself. This
 * script:
 *   - adds the queue to every cast request (bridge_queue: ids, index, repeat);
 *   - posts queue changes (added, removed, reordered, repeat) while casting,
 *     each against the session revision this page last saw: the bridge
 *     refuses an edit made before a change from elsewhere;
 *   - takes in changes from elsewhere (the bridge's own auto-next, another
 *     phone's cast or queue edit), merged with this page's unsent edits,
 *     without casting anything;
 *   - when that session stops elsewhere (another device's Stop, the end of
 *     the queue, another source on the renderer), shows it stopped and
 *     disarms Velvet's own cast auto-next, so this page never casts over it;
 *   - on a freshly loaded page (Safari or the PWA reloaded it), reattaches to
 *     the session still playing, repeat mode included, again without casting
 *     or changing anything.
 * It changes nothing when the page is not casting through the bridge and no
 * bridge session is playing.
 */
(() => {
  'use strict';
  // Velvet's page globals (classic-script bindings, not window properties).
  if (typeof state !== 'object' || typeof playTrack !== 'function' || typeof isCastZone !== 'function') return;

  const MAX_QUEUE = 5000;
  const SYNC_MS = 2000;
  const METADATA_FETCHES = 4; // in parallel, for a reattached queue
  // Entries before and after the current one whose details load with it;
  // the others load when the queue panel shows them.
  const METADATA_BEFORE = 5;
  const METADATA_AFTER = 40;
  // A bridge request still unanswered after this is abandoned, and the next
  // sync asks again (the bridge itself gives up on a silent renderer sooner).
  const REQUEST_MS = 6000;
  const CAST_PATH = /^\/api\/cast\/([^/]+)$/;
  const REPEAT_MODES = ['none', 'all', 'one'];
  const realFetch = window.fetch.bind(window);

  // The queue with `trackId` as its current entry, or null if unusable.
  function queueFor(trackId) {
    let ids = state.queue.map(track => Number(track && track.id));
    if (!ids.every(id => Number.isInteger(id) && id > 0)) return null;
    let index = ids[state.queueIdx] === trackId ? state.queueIdx : ids.indexOf(trackId);
    if (index < 0) return null;
    if (ids.length > MAX_QUEUE) {
      ids = ids.slice(index, index + MAX_QUEUE);
      index = 0;
    }
    const repeat = REPEAT_MODES.includes(state.repeatMode) ? state.repeatMode : 'none';
    return { ids, index, repeat };
  }

  const sameIds = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);

  // The bridge's queue as this page last agreed with it: { udn, revision,
  // ids, repeat }. This page's edits are what differs from it. `revision` is
  // null after this page's own cast until the page sees that cast's session.
  let base = null;

  // Three-way merge of this page's queue (`local`) with the bridge's newer
  // session (`server`), both descended from `from`. Each side's change is
  // kept where only it changed; where both changed the same thing, the
  // bridge's version (already in effect) stands and `conflict` says so.
  function reconcile(from, local, server) {
    const merged = { ids: server.ids, index: server.queue_index, repeat: server.repeat, conflict: false };
    if (!from || !local) return merged;
    if (!sameIds(local.ids, from.ids) && !sameIds(local.ids, server.ids)) {
      let index = local.ids.indexOf(server.track_id, local.index);
      if (index < 0) index = local.ids.indexOf(server.track_id);
      if (sameIds(server.ids, from.ids) && index >= 0) Object.assign(merged, { ids: local.ids, index });
      else merged.conflict = true;
    }
    if (local.repeat !== from.repeat && local.repeat !== server.repeat) {
      if (server.repeat === from.repeat) merged.repeat = local.repeat;
      else merged.conflict = true;
    }
    return merged;
  }

  function headers(extra = {}) {
    const result = { ...extra };
    if (typeof authState === 'object' && authState && authState.apiKey) result['X-API-Key'] = authState.apiKey;
    return result;
  }

  // `read(await send(url, init))`, abandoned after REQUEST_MS: the request
  // and its response body together, so a response that stalls after its
  // headers never holds the sync loop either. The signal aborts the request;
  // the race also covers a body read the abort cannot reach. Only network
  // phases are timed: never a person (see the administrator dialog below).
  async function within(send, url, init, read) {
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('The bridge did not answer in time'));
      }, REQUEST_MS);
    });
    const work = (async () => read(await send(url, { ...init, signal: controller.signal })))();
    work.catch(() => {}); // settles after the timeout: nobody is waiting for it
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  function getJson(url) {
    return within(realFetch, url, { headers: headers(), cache: 'no-store' },
      response => (response.ok ? response.json() : null));
  }

  // Every cast carries its queue, so the bridge knows what follows it.
  window.fetch = function bridgeFetch(input, init) {
    try {
      const url = new URL(typeof input === 'string' ? input : input.url, location.href);
      const cast = url.origin === location.origin ? CAST_PATH.exec(url.pathname) : null;
      if (cast && init && String(init.method || 'GET').toUpperCase() === 'POST' && typeof init.body === 'string') {
        const body = JSON.parse(init.body);
        const queue = Number.isInteger(body.track_id) ? queueFor(body.track_id) : null;
        if (queue) {
          init = { ...init, body: JSON.stringify({ ...body, bridge_queue: queue }) };
          // The cast sets the bridge's queue: later edits are relative to it.
          base = { udn: decodeURIComponent(cast[1]), revision: null, ids: queue.ids, repeat: queue.repeat };
          released = false;
        }
      }
    } catch {
      // Not a cast we understand: send it unchanged.
    }
    return realFetch(input, init);
  };

  // A fresh page may reattach until the user picks an output or plays
  // something here: from then on the page is theirs, never taken over.
  let userTookOver = false;
  let outputIntent = 0;
  let outputChanges = 0;
  if (typeof activateZone === 'function') {
    const velvetActivateZone = activateZone;
    // eslint-disable-next-line no-global-assign
    activateZone = async function bridgeActivateZone(...args) {
      userTookOver = true;
      outputIntent++;
      outputChanges++;
      try {
        return await velvetActivateZone.apply(this, args);
      } finally {
        outputChanges--;
      }
    };
  }

  // The session's queue as Velvet track objects: this page's own objects
  // where it has them, else placeholders filled from the parent afterwards.
  function queueFromSession(ids) {
    const known = new Map(state.queue.filter(Boolean).map(track => [Number(track.id), track]));
    return ids.map(id => known.get(id) || { id, title: '…', artist_name: '', placeholder: true });
  }

  async function loadEntry(entry) {
    const full = await getJson(`/api/tracks/${entry.id}`);
    if (full) Object.assign(entry, full, { placeholder: false });
  }

  // A filled-in entry in the open queue panel, changed in place: redrawing
  // the panel would scroll it back to the current track.
  function showRow(entry) {
    const list = document.getElementById('queue-list');
    const row = list && list.children[state.queue.indexOf(entry)];
    if (!row) return;
    const set = (selector, text) => {
      const element = row.querySelector(selector);
      if (element) element.textContent = text;
    };
    set('.queue-item-title', entry.title || '');
    set('.queue-item-sub', entry.artist_name || '');
    if (typeof fmt === 'function') set('.queue-item-dur', fmt(entry.duration));
  }

  // Details of the placeholders at `indices` of `queue`, a few requests at a
  // time; the rest are dropped once `queue` is no longer the page's (another
  // session, or the user's own choice).
  function hydrate(queue, indices) {
    const pending = indices.map(i => queue[i]).filter(entry => entry && entry.placeholder && !entry.loading);
    pending.forEach(entry => { entry.loading = true; });
    const worker = async () => {
      for (let entry = pending.shift(); entry; entry = pending.shift()) {
        if (state.queue === queue) await loadEntry(entry).catch(() => {});
        delete entry.loading;
        if (!entry.placeholder) showRow(entry);
      }
    };
    return Promise.all(Array.from({ length: Math.min(METADATA_FETCHES, pending.length) }, worker));
  }

  function hydrateAround(queue, index) {
    const around = [];
    for (let i = Math.max(0, index - METADATA_BEFORE); i <= Math.min(queue.length - 1, index + METADATA_AFTER); i++) {
      around.push(i);
    }
    hydrate(queue, around);
  }

  // The queue panel: placeholders load as their rows come into view.
  let rowObserver = null;
  function observeRows() {
    if (rowObserver) rowObserver.disconnect();
    rowObserver = null;
    const list = document.getElementById('queue-list');
    const queue = state.queue;
    if (!list || !queue.some(entry => entry && entry.placeholder)) return;
    const observer = rowObserver = new IntersectionObserver(seen => {
      const shown = seen.filter(item => item.isIntersecting).map(item => item.target);
      shown.forEach(row => observer.unobserve(row));
      if (shown.length) hydrate(queue, shown.map(row => Array.prototype.indexOf.call(list.children, row)));
    }, { rootMargin: '300px 0px' });
    Array.from(list.children).forEach((row, i) => {
      if (queue[i] && queue[i].placeholder) observer.observe(row);
    });
  }
  if (typeof renderQueue === 'function' && typeof IntersectionObserver === 'function') {
    const velvetRenderQueue = renderQueue;
    // eslint-disable-next-line no-global-assign
    renderQueue = function bridgeRenderQueue(...args) {
      const result = velvetRenderQueue.apply(this, args);
      observeRows();
      return result;
    };
  }

  function redrawOpenQueue() {
    if (typeof renderQueue === 'function' && document.getElementById('queue-panel')?.classList.contains('open')) renderQueue();
  }

  // Velvet's repeat buttons, as its own click handler leaves them.
  function showRepeat(mode) {
    state.repeatMode = mode;
    const color = mode !== 'none' ? 'var(--gold)' : '';
    for (const id of ['btn-repeat', 'mobile-btn-repeat']) {
      const button = document.getElementById(id);
      if (button) button.style.color = color;
    }
  }

  // Show what the bridge's session plays (with `merged`, its queue and
  // repeat as reconciled), exactly as Velvet does after a confirmed cast,
  // but without casting: the renderer already plays it.
  function sessionGuard() {
    const { outputMode, currentTrack, zoneEpoch, castSeq, castControlSeq } = state;
    const udn = state.castDevice?.udn;
    const intent = outputIntent;
    return () => outputChanges === 0 && outputIntent === intent && state.outputMode === outputMode &&
      state.castDevice?.udn === udn && state.currentTrack === currentTrack &&
      state.zoneEpoch === zoneEpoch && state.castSeq === castSeq &&
      state.castControlSeq === castControlSeq && !state.castPending && !state.castControlPending;
  }

  async function adopt(session, merged, { attach = false, isCurrent = sessionGuard() } = {}) {
    const queue = queueFromSession(merged.ids);
    const index = merged.index;
    if (!queue[index] || queue[index].id !== session.track_id) return false;
    if (queue[index].placeholder) {
      const before = currentQueue();
      await loadEntry(queue[index]);
      const after = currentQueue();
      if (before && (!after || !sameIds(before.ids, after.ids) || before.repeat !== after.repeat ||
                     before.index !== after.index)) return false;
    }
    if (!isCurrent() || (attach && userTookOver)) return false;
    if (attach) {
      state.outputMode = 'cast';
      state.castDevice = { udn: session.udn, name: session.name, type: 'cast', id: session.udn };
      state.nativeDevice = null;
      const castButton = document.getElementById('btn-cast');
      if (castButton) castButton.style.color = 'var(--gold)';
      if (typeof restoreZoneDspSelection === 'function') restoreZoneDspSelection();
    }
    // A new view of the renderer: older answers belong to the previous one.
    state.zoneEpoch = (state.zoneEpoch || 0) + 1;
    state.castControlSeq = (state.castControlSeq || 0) + 1;
    state.castControlPending = null;
    state.castPending = false;
    state.castStartOffset = 0;
    state.castPosition = Number(session.position) || 0;
    state.queue = queue;
    state.queueIdx = index;
    state.currentTrack = queue[index];
    state.castConfirmedTrackId = queue[index].id;
    state.castConfirmedTrack = queue[index];
    state.castConfirmedQueue = { queue, idx: index };
    state.castPlaybackUnverified = false;
    state.castMismatchNotified = false;
    state.castMismatchPolls = 0;
    state.castAutoNextArmed = true;
    state.playing = session.state === 'PLAYING';
    showRepeat(merged.repeat);
    if (typeof updatePlayerUI === 'function') updatePlayerUI(queue[index]);
    if (typeof updatePlayBtnUI === 'function') updatePlayBtnUI();
    if (typeof updateMediaSession === 'function') updateMediaSession(queue[index]);
    if (typeof startCastPolling === 'function') startCastPolling();
    hydrateAround(queue, index);
    redrawOpenQueue();
    return true;
  }

  // The same track plays, its queue or repeat changed (`merged`): show that.
  function applyQueue(merged, local) {
    if (!local || !sameIds(local.ids, merged.ids) || local.index !== merged.index) {
      const queue = queueFromSession(merged.ids);
      state.queue = queue;
      state.queueIdx = merged.index;
      if (state.castConfirmedQueue && state.castConfirmedTrackId === queue[merged.index].id) {
        state.castConfirmedQueue = { queue, idx: merged.index };
      }
      hydrateAround(queue, merged.index);
      redrawOpenQueue();
    }
    if (state.repeatMode !== merged.repeat) showRepeat(merged.repeat);
  }

  function agree(udn, session) {
    base = { udn, revision: session.revision, ids: session.ids, repeat: session.repeat };
  }

  // The session this page shows stopped elsewhere: another device's Stop,
  // the end of the queue, a Stop on the renderer, or another source (e.g.
  // StreamMagic) took the renderer. Show it stopped and take away Velvet's
  // own cast polling and auto-next, which could otherwise cast the next
  // track over that Stop; send nothing. Choosing a track casts again.
  let released = false;
  function release() {
    released = true;
    state.castAutoNextArmed = false;
    state.castPlaybackUnverified = true; // Velvet: no progress or auto-next from a status until a new cast
    state.playing = false;
    if (typeof stopCastPolling === 'function') stopCastPolling();
    if (typeof updatePlayBtnUI === 'function') updatePlayBtnUI();
    if (typeof showToast === 'function') showToast(`${state.castDevice.name || 'The renderer'} stopped playing`, 5000);
  }

  let seenSkips = '';
  let seenSessionError = '';
  let resyncing = false; // the last post was refused (409): no second immediate retry
  let busy = false;
  let resumePending = false;

  function reportSkips(session) {
    const signature = JSON.stringify(session.skipped || []);
    if (signature !== seenSkips && (session.skipped || []).length && typeof showToast === 'function') {
      showToast(`Skipped ${session.skipped.length} unplayable track(s) in the queue`, 6000);
    }
    seenSkips = signature;
    const error = session.media_error || session.error;
    const errorKey = error ? JSON.stringify([session.udn, session.track_id, error]) : '';
    if (error && errorKey !== seenSessionError && typeof showToast === 'function') {
      showToast(error, 6000);
    }
    seenSessionError = errorKey;
  }

  async function sync() {
    if (busy || outputChanges) return;
    busy = true;
    try {
      const isCurrent = sessionGuard();
      if (!isCastZone() || !state.castDevice) {
        // A fresh page: reattach to a session still playing or paused.
        if (userTookOver || state.currentTrack) return;
        const session = await getJson('/api/bridge/session');
        if (session && session.active && !session.idle && isCurrent() && !userTookOver
            && await adopt(session, reconcile(null, null, session), { attach: true, isCurrent })) agree(session.udn, session);
        return;
      }
      const udn = state.castDevice.udn;
      const session = await getJson(`/api/bridge/session/${udn}`);
      if (!session || !isCurrent()) return;
      if (session.active) reportSkips(session);
      let ours = base && base.udn === udn ? base : null;
      if (!session.active || session.idle) {
        if (ours && ours.revision !== null && !released) release();
        if (!session.active) base = null; // nothing left to edit against
        return;
      }
      if (ours && ours.revision !== null && session.revision < ours.revision) return; // an older answer
      // A suspended page can retain the same track/revision but lose its
      // polling and confirmed playback state. Reattach from the bridge on
      // return even if the queue did not change; never issue another cast.
      if (resumePending) {
        const local = currentQueue();
        const merged = reconcile(ours, local, session);
        if (!await adopt(session, merged, { isCurrent })) return;
        resumePending = false;
        released = false;
        agree(udn, session);
        ours = base;
        if (merged.conflict && typeof showToast === 'function') {
          showToast('The queue was changed on another device: showing that version', 5000);
        }
      }
      const current = state.currentTrack ? state.currentTrack.id : null;
      if (released) {
        // Playing again (Play on the renderer, or another device's cast): follow it afresh.
        if (await adopt(session, reconcile(ours, current === null ? null : queueFor(current), session), { isCurrent })) {
          released = false;
          agree(udn, session);
        }
        return;
      }
      if (!ours || session.revision !== ours.revision) {
        // A change this page has not seen: the bridge's own advance, or
        // another phone's cast or queue edit. Keep this page's own edits.
        const local = current === null ? null : queueFor(current);
        const merged = reconcile(ours, local, session);
        if (session.track_id !== current) {
          if (!await adopt(session, merged, { isCurrent })) return;
        } else {
          applyQueue(merged, local);
        }
        if (merged.conflict && typeof showToast === 'function') {
          showToast('The queue was changed on another device: showing that version', 5000);
        }
        agree(udn, session);
      }
      if (!state.currentTrack || state.currentTrack.id !== session.track_id) return; // ours is on its way
      const queue = queueFor(session.track_id);
      if (!queue || (sameIds(queue.ids, base.ids) && queue.repeat === base.repeat)) return;
      // One network request, timed as a whole, and abandoned for good on a
      // timeout (its own signal is aborted). The administrator password
      // dialog, which waits for a person, comes after it and outside any
      // timeout; this sync stays busy meanwhile, so nothing else is sent, and
      // once unlocked the edit goes again as a new request against the
      // revision current by then.
      const isCurrentPost = sessionGuard();
      const { status, answer } = await within(realFetch, `/api/bridge/queue/${udn}`, {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ track_id: session.track_id, ...queue, expected_revision: base.revision }),
      }, async response => ({ status: response.status, answer: await response.json().catch(() => null) }));
      if (!isCurrentPost()) return;
      const conflicted = status === 409;
      if (status === 200) {
        if (answer && answer.success) base = { udn, revision: answer.revision, ids: queue.ids, repeat: queue.repeat };
      } else if (conflicted && !resyncing) {
        setTimeout(sync, 0); // a change from elsewhere came first: merge it now (once; then every SYNC_MS)
      } else if (status === 403 && answer && answer.code === 'admin_password_required') {
        // Velvet's own dialog (one at a time, shared with its other requests).
        const unlocked = typeof ensureAdminSession === 'function' && await ensureAdminSession();
        if (!isCurrentPost()) return;
        if (unlocked) {
          setTimeout(sync, 0);
        } else {
          // Cancelled: the edit is dropped, and the page shows the bridge's
          // queue and repeat again, so nothing is left to send or ask about.
          const latest = currentQueue();
          if (!latest || !sameIds(latest.ids, queue.ids) || latest.index !== queue.index ||
              latest.repeat !== queue.repeat) return;
          applyQueue(reconcile(null, null, session), latest);
          if (typeof showToast === 'function') showToast('Queue change not saved: administrator access is needed', 5000);
        }
      }
      resyncing = conflicted;
    } catch {
      // Offline or the bridge restarted: try again next time.
    } finally {
      busy = false;
    }
  }

  setInterval(sync, SYNC_MS);
  function currentQueue() {
    return state.currentTrack ? queueFor(state.currentTrack.id) : null;
  }
  function resume() {
    if (document.visibilityState !== 'visible') return;
    resumePending = true;
    return sync();
  }
  document.addEventListener('visibilitychange', () => {
    return resume();
  });
  window.addEventListener('pageshow', resume);
  window.addEventListener('online', resume);
  // A reloaded page reattaches as soon as Velvet has started up.
  window.addEventListener('load', () => setTimeout(sync, 300));
  window.__velvetBridgeQueueSync = { sync, queueFor, adopt, reconcile };
})();
