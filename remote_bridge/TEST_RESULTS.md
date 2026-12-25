# Velvet Remote Bridge — Validation

## Remote Bridge CI

The [Windows workflow](../.github/workflows/remote-bridge.yml) runs the Python Bridge suite and Node queue tests. Separate integration jobs use an isolated parent and simulated renderer to check stereo original-file delivery and six-channel fallback. The six-channel case expects the current main server to provide a browser downmix and the Bridge to refuse the cast before changing the renderer URI.

The workflow runs for pull requests to main and branch pushes that change Bridge files, root Python modules, server dependencies, the parent page or the workflow itself. Pull requests use the merge checkout so the Bridge and any server changes are tested together. [GitHub pull request checkout behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)

Local validation on the integrated main baseline passed 119 Python tests, 44 Node tests, 22 stereo integration checks and 9 six-channel integration checks. The workflow was also parsed locally to verify both test cases, trigger filters and read-only permissions.

## 0.1.14 — mobile resume / cast diagnostics

See REVIEW_0.1.14.md for scoped results and physical-validation limits.

## Codex acceptance delivery — 2026-11-15

Independent scoped review and fresh results: see REVIEW_2026-11-15.md.
111 Python tests and 33 Node tests passed. Authenticated isolated current-main
stereo E2E: 20/20; current-main multichannel refusal: 18/18; existing experimental
compat=off server worktree multichannel original-byte E2E: 20/20. Main PWA suite passed.
No production service was modified or restarted. This is a physical-acceptance beta;
see 实机验收清单.md. Historical results below are retained as prior author records.

## 0.1.13 (original file for sources a browser cannot decode) — 2026-11-06

- **Problem.** Main's `77eefcb` (2026-11-04) answers `/api/stream` with a stereo WAV downmix for
  files a browser cannot decode. The bridge uses that route and announces the source format to
  the renderer, so a 6-channel FLAC reached it as WAV: not byte-identical, no Range, `Content-Length: 0` on
  HEAD. `tests/manual_e2e_real_main.py` with a 6-channel source on that main: **12/20**.
- **Fix.** The bridge asks for `compat=off` (main branch `fix/stream-compat-off`). A parent that
  still answers `X-Output-Mode: CompatibilityTranscode` gets a `502` to the renderer and a log line asking to update it; the
  downmix is not relayed. Refused only at the renderer's fetch, not when casting.
- `python -m unittest discover -s tests`: **111 Python**; `node tests/queue_sync.test.mjs`: **33 Node**. Both new
  Python tests were seen failing first.
- Real main + bridge + fake renderer (`E2E_CHANNELS` selects the source): main with `compat=off`,
  mono **20/20**, 6-channel **20/20** (renderer original, phone browser downmix); main without it,
  6-channel **13/20**, the 7 failures being the intended 502 on the renderer's requests.
- Repository suite on `fix/stream-compat-off`: pytest `tests/` 572 passed.
- Not rerun: `run_tests.bat`, two-device admin browser run (no page code changed). Not covered:
  physical EXN100, including whether it plays multichannel FLAC at all.

## 0.1.12 (per-peer connection cap, optional item from the tenth review) — 2026-10-27

- `run_tests.bat --no-pause`: **109 Python + 33 Node, ALL TESTS PASSED, exit 0**; Python suite 10 consecutive full runs clean; `tests/manual_e2e_real_main.py`:
  **20/20**; two-device admin browser run: **all checks in three runs on fresh stacks** (40/39/39; the
  conditional Shuffle reorder step adds one). Repository suites (unchanged by this PR): pytest
  `tests/` 568 passed (one run); frontend Node 23/23 (`frontend-contract` from a path without spaces).
- **Cap.** Each port (control `:8877`, media `:8878`) counts the connections each peer IP
  holds open; the 33rd at once (`MAX_CONNECTIONS_PER_PEER = 32`) is refused on the accepting
  thread, before any handler thread exists: what has already arrived of its request is read
  and dropped (non-blocking, up to `DISCARD_LIMIT`), it gets `503 Service Unavailable` with
  `Retry-After: 2` and a JSON error, and is closed. A slot is freed when its handler thread
  ends, whatever the outcome. The cap is generous because behind Tailscale Serve every phone
  arrives as the same loopback peer. A client whose request arrives after the refusal may see
  a reset instead of the 503 (Windows drops unread answers on reset); it is not served either way.
- **Tests** (cap patched to 3, on both ports): three connections that never send a request
  are counted; one more, read without sending, gets the 503 with `Retry-After` and the JSON
  error in < 1 s and no handler thread; one more sending a GET at once gets the 503 or a reset,
  never service; another peer (127.0.0.2) is served normally meanwhile; after the three close,
  the count drops to zero and the first peer is served again. Ordinary and refused requests
  leave the count at zero. Mutations: no cap (2 tests fail), refusal skipped (2), slots never
  freed (3), one cap shared by all peers (3).

## 0.1.11 (tenth review: two P1 + P2) — 2026-10-26

- `run_tests.bat --no-pause`: **106 Python + 33 Node, ALL TESTS PASSED, exit 0**; Python suite 10 consecutive full runs clean; `tests/manual_e2e_real_main.py`:
  **20/20**; two-device admin browser run: **39/39 in three runs on fresh stacks**. Repository suites: frontend Node 23/23 (`frontend-contract` from a path
  without spaces); pytest 568 passed in both runs this time. Not consistently green
  overall: in 0.1.10 two of four runs had 1-2 failures in
  `test_tailscale_proxy_security` (see there); this PR does not touch that code.
- **P1-1 the administrator dialog is not timed.** 0.1.10 posted queue edits through Velvet's
  `managementFetch` inside the 6 s timed window; that call waits for the person's password
  dialog, so a slow person made the sync give up while the abandoned call later posted the
  edit anyway (its own signal replaces ours), with retries and 409s in between. Now the
  queue post is one plain request, timed and truly aborted on timeout; a `403
  admin_password_required` answer then calls Velvet's `ensureAdminSession()` outside any
  timeout, the sync staying busy (nothing else is sent, the dialog is not reopened). Unlocked:
  the edit goes again as one new request against the revision current by then. Cancelled:
  the edit is dropped and the page shows the bridge's queue and repeat again with a toast,
  so nothing is pending (0.1.10's "don't ask again" guard was keyed on the revision, and the
  browser run showed the bridge's next advance reopening the dialog for the same edit).
  Node (dialog answered whenever the test says): open past many request timeouts and sync
  ticks: one post (403), one dialog, then after unlock exactly one more post, applied once;
  Cancel: nothing more sent, the edit undone on the page, a new edit asks again; after a
  Cancel the bridge's advance is followed without a new dialog; another device's edit during
  the dialog is kept and the post uses the new revision. Mutations: dialog back inside the
  timed request (4 fail), no retry after unlock (2), Cancel keeping the edit (2).
  Browser (Velvet's real dialog on the tablet): held open 7.5 s past the 6 s timeout,
  nothing sent but the one refused post; Cancel: no edit, no second dialog, no late post for
  6 s, Repeat All shown again; a second edit, dialog held 7.5 s, unlock: exactly one
  authorized post (`403, 403, 200`), none later.
- **P1-2 a refused request's body is drained within a budget.** `discard_body()` reads
  only what arrives within `DISCARD_BUDGET` (0.5 s, all reads together; `read1` with the
  socket timeout set to the time left), then answers and closes; a body still incomplete
  is not waited for (that client may see a reset). Raw-socket tests: 1 byte of a claimed
  300 KB -> JSON 403 well within the budget, handler thread gone; a body dripping one byte
  every 20 ms for 10 s -> answered/closed within the budget, handler thread gone; a full
  300 KB body -> 403 (as in 0.1.10). Mutations: no budget (both partial tests fail),
  per-read timeout without the overall deadline (the drip test fails).
- **P2 recovery after slow renderer reads.** A session lookup's renderer read now uses a
  SOAP exchange whose socket the lookup closes at its deadline (`upnp_post_cancellable`,
  the `ActiveStream` close used for media relays), so the reader thread ends at once and its
  `SESSION_READERS` slot is free. Test: four lookups against a renderer dripping its answer
  (as many as there are slots), each 503 with its reader gone within 1 s; the renderer then
  answers normally and the next lookup gets 200 (`PLAYING`, 42 s) in < 0.8 s. Mutation,
  not closing at the deadline: the recovered renderer's lookup fails (503).

## 0.1.10 (intermittent cross-site test) — 2026-10-26

- `run_tests.bat --no-pause`: **103 Python + 30 Node, ALL TESTS PASSED, exit 0**; Python suite **15 consecutive full runs clean** (the old
  intermittent was about 1 in 14); `tests/manual_e2e_real_main.py`:
  **20/20**; two-device admin browser run: **34/34 in three runs on fresh stacks**. Repository suites: frontend Node 23/23 (`frontend-contract` from a
  path without spaces). pytest: 568 passed in two of four full runs; the other two had
  1 and 2 failures, the one named being
  `test_tailscale_proxy_security::test_unconfigured_proxy_cannot_browse_mutate_or_claim_initial_password`,
  which passed 6 of 6 times on its own. It starts its own uvicorn process and consults this
  PC's real Tailscale state; this PR changes nothing outside `remote_bridge/`, so it is an
  intermittent of the main repository's suite on this machine, left as is.
- **Cause.** The bridge refuses a cross-site POST (and any request it turns down before
  reading the body: peer, Host, Origin) without reading the request body, answers, and
  closes. Closing a socket that still holds unread request data sends a reset; on Windows
  the reset can discard the answer the client has not read yet, so the client saw a
  connection error instead of the 403. Reproduced deterministically: a 300 KB cross-site
  POST, the answer read only after the bridge closed: 20 of 20 attempts ended in
  `ConnectionAbortedError` (bodies small enough to sit in the request reader's buffer do not
  trigger it, hence the rarity in the old test).
- **Fix.** On a refusal, a body not yet read is read and dropped first, up to
  `DISCARD_LIMIT` (1 MiB); a larger claimed body is not read or waited for (that client may
  still see a reset). Same probe after the fix: 20 of 20 get `403 Forbidden`.
- **Tests.** The 300 KB refused POST, read after the close, five times: 403 each time
  (without the fix: `ConnectionAbortedError`). A refused POST claiming more than
  `DISCARD_LIMIT` and sending nothing is answered at once (with the size cap removed, the
  bridge waited for the body and the client timed out).

## 0.1.9 (ninth review: two P2) — 2026-10-26

- `run_tests.bat --no-pause`: **101 Python + 30 Node, ALL TESTS PASSED, exit 0**; Python suite eight further consecutive full runs clean;
  `tests/manual_e2e_real_main.py`: **20/20**; two-device admin browser run: **all checks in three runs on fresh stacks** (34/35/34; the
  35th is the extra same-track edit when Shuffle puts the playing song last).
  Repository suites (unchanged by this PR): pytest 568 passed; frontend Node 23/23 (`frontend-contract` from a path without
  spaces).
- **P2 page timeout covers the response body.** `within(send, url, init, read)` times the
  request *and* `read(response)` (the JSON body) as one unit: the AbortController is aborted
  at 6 s and the whole unit is also raced against that deadline, so a body that stalls after
  its headers releases the sync loop even where the abort cannot reach it (Velvet's
  `managementFetch` puts its own signal on the request, which no longer covers the body).
  Node, with a response whose `json()` never resolves and ignores the signal: a stalled
  session answer is abandoned and the next sync adopts the change; a stalled queue-post
  answer (through a managementFetch that substitutes its own signal) is abandoned and the
  edit sent again. Mutations: body read after the timer -> the suite hangs; abort without
  the race -> 2 tests fail.
- **P2 strict session-lookup deadline.** urllib's timeout bounds each socket operation, so a
  renderer sending its answer a byte at a time could hold a lookup well past
  `SESSION_READ_BUDGET`. Each renderer read of a lookup now runs on a daemon reader thread
  that the lookup waits for only until the absolute deadline, then answers 503; the
  abandoned read ends on its own (its socket timeout is the time that was left), and
  `SESSION_READERS` (4) caps how many can linger, a lookup finding none free also failing
  fast. Test with a real socket renderer dripping its whole answer (status line and headers
  included) one byte per 0.1 s, about 8 s in all, budget 0.8 s: two lookups in a row (the
  first one's reader still dripping) each answer 503 in < 1.5 s. Mutation, reading on the
  calling thread as 0.1.8 did: the lookup took 8.05 s. (A dripped body alone does not
  reproduce it: `read(amt)` returns with the first bytes, the half answer fails to parse.)
- A pre-existing intermittent, `test_cross_origin_cast_rejected` (about one error in
  fourteen full runs), is fixed in 0.1.10 (above).

## 0.1.8 (eighth review: two P2) — 2026-10-26

- `run_tests.bat --no-pause` (both suites): **100 Python + 28 Node, ALL TESTS PASSED, exit 0**;
  Python suite five consecutive runs (100 each); `tests/manual_e2e_real_main.py`: **20/20**; two-device admin browser run:
  **34/34 in three runs on fresh stacks** (unchanged scenarios: cookie path, Repeat
  All reattach, two-device CAS, edit-safe auto-next, near-end Stop with B's sync cut off,
  StreamMagic takeover). Repository suites (unchanged by this PR): pytest 568 passed; frontend Node 23/23 (`frontend-contract` from a path without
  spaces).
- **P2-1 test launcher.** `run_tests.bat` runs the Python suite, then
  `node tests/queue_sync.test.mjs` (always, even after a Python failure), prints
  `ALL TESTS PASSED` / `TESTS FAILED` and exits 0 / 1; Node missing is reported and counts as
  a failure. A double-click still pauses at the end; `--no-pause` for scripts. Checked here:
  both pass -> exit 0; Node removed from PATH -> message, exit 1; a deliberately failing
  Python test -> Node still ran (26 then), exit 1.
- **P2-2 bounded session reads.** All renderer reads of one `/api/bridge/session` lookup
  share `SESSION_READ_BUDGET` (2.5 s): each SOAP read gets only the time left (`soap()`,
  `transport()`, `position()` take a timeout; `SOAP_TIMEOUT` 8 s elsewhere), and a read that
  gets no answer (no transport state, or no TrackURI while playing/paused) ends the lookup
  with 503 at once instead of a guessed state. Before: up to 3 tries x 2 reads x 8 s = 48 s.
  queue_sync.js abandons any bridge request after 6 s (AbortController; Velvet's
  `managementFetch` gets the same timeout, its admin prompt is not timed), so `busy` is
  released and the next sync asks again.
  Python (SOAP timeout cut to 1 s, budget 0.8 s): silent renderer -> 503 in < 1.5 s, the
  renderer given <= 0.85 s in total; state answers but position hangs -> 503 within the
  budget; Stop while a lookup waits on the silent renderer -> the Stop still ends the session
  and revokes its tickets, the waiting lookup never returns the stopped session, the next
  lookup answers `{active: false}` at once. Node: a session read that never answers is
  abandoned and the next sync adopts the bridge's change; a queue post that never answers is
  abandoned and sent again.
- Mutation check: transport or position read without the budget, guessing on no answer
  (either check), no request timeout, signal not passed: each makes a test fail (or, for
  the missing timeout, hang).

## 0.1.7 (seventh review: one P1 + two P2) — 2026-10-25

- `python -m unittest discover -s tests -v`: **97 tests passed**, five consecutive runs;
  `node tests/queue_sync.test.mjs`: **26/26**; `tests/manual_e2e_real_main.py`: **20/20**. Repository suites (unchanged by
  this PR): pytest 568 passed; frontend Node 23/23 (`frontend-contract` only from a path
  without spaces: it does not decode `%20` in its own path).
- **Real browser, administrator password set, two devices** (`manual_browser_stack.py` +
  `manual_admin_two_devices.mjs`; the fake EXN100 now keeps RelTime on Stop, as some
  renderers do, and can be taken over by "another source"): **all checks passed in three runs on fresh stacks** (34 or 35 checks: when Shuffle
  puts the playing song last, one extra same-track edit moves it first so a next song
  exists; an earlier run without that step failed only because the queue correctly ended).
  The same driver against 0.1.6 (`4a4cbbe`) reproduces the review's P1: 2.3 s after phone
  A's Stop, tablet B cast Song 4 (`load` + `play` on the renderer), and when the other
  source's song ended a page cast Song 4 over it (30/35).
- **P1 a Stop from one device is final for all.** Two layers:
  1. Bridge (independent of any page's timers): `/api/cast/status` reports a STOPPED /
     NO_MEDIA_PRESENT renderer at position 0. Velvet's own cast auto-next fires only on
     STOPPED with position >= duration - 2, so no page can cast the next track over
     another device's Stop, an external source, or the bridge's own advance. The bridge
     monitor alone plays what follows (it already did, unattended). Status also stops
     serving the monitor's last read once the session has ended (it was up to 1.2 s old,
     from before the Stop). `Play` with no bridge session (after a Stop, or with another
     source on the renderer) is refused with "choose a track" instead of resuming a revoked
     stream or someone else's.
  2. Page: when its session disappears or goes idle, queue_sync.js disarms
     `castAutoNextArmed`, marks the cast unverified, stops Velvet's cast polling, shows
     "<renderer> stopped playing" once, and sends nothing; a later cast from any device
     (or Play on the renderer) is followed again.
  Python: B at 198/200 s, A stops, renderer keeps RelTime 198 with the revoked TrackURI:
  three status polls report STOPPED/0/no track, session inactive, zero SOAP actions;
  Play afterwards restarts nothing, a chosen track plays; StreamMagic taking the renderer
  mid-song ends the session and its song's end (RelTime kept) reports 0. Node: Stop
  disarms and stops polling, toast once, only session reads sent; idle then playing again
  is followed; a new cast after a Stop is followed; a page that never saw its session is
  not told. Browser: song within 2.4 s of its end, phone A switches output (Velvet sends
  Stop), the tablet's queue sync cut off (its `/api/bridge/session` requests aborted) so
  only Velvet's own polling runs there: no load, no Play, no cast for 9 s past the song's
  end; with sync restored the tablet shows stopped, auto-next disarmed, polling ended; 4 s
  later still nothing. Then phone casts again and the tablet follows; another source takes
  the EXN100: session ends, both pages disarm, nothing casts over it before or after its
  song ends.
- **P2 session read across a Stop or cast.** `session_info` answers only if the session it
  read is still the renderer's after the (unlocked) renderer reads, else looks again (3
  tries, then 503 so the page simply retries). Tests hold the renderer read: a concurrent
  Stop gives `{active: false}`, a concurrent new cast gives the new track.
- **P2 Windows asleep before the first remote cast.** New `stay_awake` (default true): the
  monitor thread holds `ES_SYSTEM_REQUIRED` for as long as the bridge runs, not only during
  a session. Tests: requested with no session, released at shutdown; config default,
  false, invalid value. On this PC `SetThreadExecutionState` returned the held
  `ES_CONTINUOUS|ES_SYSTEM_REQUIRED`; `powercfg /requests` needs an elevated prompt (not
  available here) and another process already held the system flag, so the per-process view
  remains a hardware-acceptance item. The README now lists the required host setup:
  `stay_awake`, power plan never sleep/hibernate on AC, lid action, Tailscale *Run
  unattended*, start at logon with auto-logon or "run whether user is logged on or not";
  what `stay_awake` cannot prevent (Start-menu sleep, power button, lid, update restarts).
- Mutation check: status keeping the end position, no session re-check, stale snapshot
  after Stop, blind Play, `stay_awake` ignored (Python); no release, release leaving
  auto-next armed, no re-follow (Node): each makes at least one test fail.
- Not covered here: physical EXN100 (including whether it keeps RelTime on Stop), real
  Tailscale LAN/WAN, iPhone/PWA lock and reload, 30-minute pause, FLAC 44.1/96/192 kHz on
  hardware, Windows power settings on the real host.

## 0.1.6 (sixth review: four P1 + P2) — 2026-10-25

- `python -m unittest discover -s tests -v`: **90 tests passed**, five consecutive runs;
  `node tests/queue_sync.test.mjs`: **22/22**; `tests/manual_e2e_real_main.py`: **20/20**.
- **Real browser, administrator password set** (`tests/manual_browser_stack.py` with
  `ADMIN_PASSWORD`, driven by `tests/manual_admin_two_devices.mjs`: real `main` server.py, the
  bridge, a fake EXN100 playing 4 x 25 s FLACs in real time, two Chromium sessions with
  separate cookie jars as phone and tablet): **23/23 checks, three runs on separate stacks**.
  The same script against 0.1.5 (`0116da0`) fails from the first queue edit: every
  `/bridge/queue` POST answered 403, the cold tablet page showed Repeat off and itself tried to
  post the queue.
- **P1-1 admin cookie path.** Velvet's admin cookie is `Path=/api`, so the session and queue
  endpoints moved to `/api/bridge/session[/udn]` and `/api/bridge/queue/{udn}` (answered by the
  bridge, never proxied); same admin and Origin checks. Test with a real `http.cookiejar`:
  login through the bridge's proxy, cast, then a queue edit return 200, no Cookie header added
  by hand; the jar sends the cookie to `/api/bridge/queue/x` and not to `/bridge/queue/x`.
  queue_sync.js posts through Velvet's `managementFetch`, so a second device's first edit
  opens Velvet's admin dialog (browser check) instead of failing silently; a cancelled prompt
  is not repeated for the same edit.
- **P1-2 repeat on reattach.** The reattached page takes the session's repeat mode and
  repeat-button colour, and records the session as its starting point, so attaching sends
  nothing. Browser: tablet cold page shows Repeat All, two cycles later the bridge revision
  is unchanged; phone set Repeat All, cold reload, still All on screen and on the bridge, then
  a jump to the last song wraps to the first.
- **P1-3 two devices.** `update_queue` is a compare-and-swap: `expected_revision` (required)
  must equal the session revision, else 409 with the current revision and nothing changes.
  queue_sync.js keeps the revision it last agreed with; a newer session revision is taken in
  even when the current song is the same, merged three-way with the page's unsent edits
  (each side's change kept where only it changed; both changing the tracks: the bridge's
  version stands and the page says so). Node tests with two pages on a CAS fake bridge:
  removal taken in and kept by a later repeat toggle; toggle before seeing the removal merged;
  a change landing between look and post refused then merged; conflicting reorders; edit
  across the bridge's own advance. Browser: phone removes an upcoming track, tablet shows it
  while the song plays on; tablet's repeat toggle keeps the removal; simultaneous phone
  Shuffle and tablet Repeat both kept and both pages converge.
- **P1-4 edits vs auto-advance.** Each advance try plays from a snapshot of one queue
  revision; `_play` re-checks the revision under the renderer lock before SetAVTransportURI
  and returns `stale`, and the advance chooses again from the edited queue (bounded).
  `update_queue` takes the renderer lock, so no edit lands between that check and the new
  session; an edit of the old track arriving then gets 409 and the page merges it. Any
  unexpected error in an advance now keeps the end pending and retries (bounded) instead of
  stranding the queue. The UI's catch-up cast no longer replaces the session's queue with
  the page's copy. Barrier tests (held `/api/tracks/6` lookup): next track removed ->
  plays 7; reordered -> plays the new next; queue cut to the current track -> ends cleanly,
  no exception; repeat changed -> kept and wraps; edit during SetAVTransportURI waits and
  gets 409. Browser: the bridge's advance played the next track of the edited queue and
  never loaded the removed one; both pages followed.
- **P2 metadata on reattach.** The current track first, then 5 before / 40 after it in
  the background (4 at a time); others load as their rows scroll into view in the queue
  panel (IntersectionObserver, rows updated in place). Loading stops once the page shows
  another queue. Node: a 5000-entry reattach makes at most 46 track requests.
- Mutation check: each of no revision re-check, unserialized edit, no CAS, no stuck guard,
  absorb overwriting, old `/bridge/queue` path (Python), and no repeat on adopt, no
  same-track adoption, fixed revision, merge dropping a side, unbounded or uncancelled
  loading, repeated admin prompt, no conflict detection, no resync after 409 (Node) makes
  at least one test fail.
- Not covered here: physical EXN100, real Tailscale LAN/WAN, 30-minute pause, FLAC
  44.1/96/192 kHz on hardware (separate acceptance gate). The fake renderer does not fetch
  audio bytes; byte/Range fidelity stays covered by the unit tests and
  `manual_e2e_real_main.py`.

## 0.1.5 (fifth review: two P1 + P2) — 2026-10-25

- `python -m unittest discover -s tests -v`: **81 tests passed**, five consecutive runs;
  `node tests/queue_sync.test.mjs`: **13/13**; `tests/manual_e2e_real_main.py`: 20/20.
- **P1-A user command vs auto-advance.** The monitor now checks for users' requests in
  flight and takes its arrival number in one critical section. Barrier tests reproduce the
  review's interleaving (monitor decides -> user Stop / new cast arrives and waits in its
  admin check -> monitor numbers its advance): on 0.1.4 (`519b1a3`) the Stop is answered
  `superseded` and the next track plays; now the Stop stops the renderer and ends the
  session, and the new track plays.
- **P1-B cold Safari/PWA reload.** `GET /bridge/session` returns the newest playing or paused
  session (renderer, track, queue ids, index, state, position); `queue_sync.js` reattaches a
  fresh page that has not chosen an output or played anything, filling track details from
  the parent, without any cast. Following the bridge (its own advance, or another phone's
  change) now also sets the page state directly, never re-casting. Node tests: reattach,
  never after the user takes over, idle/absent sessions ignored, another phone followed,
  stale revisions ignored. **Real browser** (`tests/manual_browser_stack.py`, 4 x 15 s
  FLACs): Play All, page discarded, two unattended advances, fresh page opened: it showed
  the EXN100 zone, Song 3 playing, the album queue with titles; then followed to Song 4;
  then switching to Local Web Player stopped the renderer and ended the session. Renderer
  log: one load per song, no load from the reattach.
- **P2 Stop near the end.** End of track = the renderer reports RelTime within 1 s of the end,
  or enough wall time passed since the last PLAYING read for the remainder to have played
  (renderers that reset RelTime). Tests (injected clock): Stop 3 s before the end, RelTime
  kept or reset -> no advance; natural end with reset RelTime, or reported end -> advance.
  A Stop within ~1.5 s of the end stays indistinguishable (documented).
- **P2 unplayable track.** 404 / unsupported format / renderer refusal: skipped, reported via
  the session (`skipped`, `error`) and a toast; at most once round the queue (test: whole
  queue gone with repeat 'all' looks each track up once). Parent unreachable (502): not
  skipped; retried 4 times with growing pauses, then stops with an error (test: recovers
  on retry; gives up after the retries). `upstream_json` now keeps the parent's 404.
- **P2 reproducible browser acceptance:** `tests/manual_browser_stack.py` with the steps.
- Mutation check of the new logic: any-near-end-stop, never-skip, stale snapshot, no retry
  backoff, and a looser skip bound each fail a test; a redundant bound was removed.

## 0.1.4 (fourth review: bridge-owned queue + three P2) — 2026-10-25

- `python -m unittest discover -s tests -v`: **71 tests passed**, three consecutive runs;
  `node tests/queue_sync.test.mjs`: **8/8** (no packages needed).
- **P1 unattended auto-next.** The bridge adds `/bridge/queue-sync.js` to the relayed Velvet
  page; it sends the queue (track ids, index, repeat) with each cast and on queue edits.
  A monitor thread (1 s) advances at the end of a track with no client involved, mirroring
  Velvet's cast-mode `playNext()`. Deterministic tests, monitor driven tick by tick with no
  client requests: album plays on exactly once per track (stale STOPPED reads included),
  queue end stops, Stop ends the queue, Pause and a stop on the device mid-track never
  advance, manual jump + repeat 'all' wraps, 4000 s track with RelTime reset to 0 on STOPPED,
  another source taking the renderer ends the session, queue edits and input limits (5000
  ids, ints, index must name the track), malformed queue still plays alone, the UI's
  catch-up cast is confirmed without restarting the track, the page's own late auto-next
  and the monitor never both advance, the monitor waits for a user's cast in flight, and
  a lagging TrackURI read after an advance is not counted. Mutation check: removing each
  of absorb / in-flight wait / end-of-track test / TrackURI identity / Stop-ends-session /
  repeat-all makes at least one test fail.
- **Real browser, real Velvet UI** (`main` server.py + bridge + a fake EXN100 that plays in
  real time, three 6 s FLACs, built-in browser): selected the EXN100 zone and pressed
  *Play All*, then
  1. navigated the tab away (no Velvet JS at all): the renderer loaded Song 1, 2, 3 once
     each, ~0.1 s apart, and stopped at the end of the queue;
  2. kept the page open: same single loads; the UI showed 1 → 2 → 3, never "unverified";
  3. froze the page's JS for 16 s (as iOS suspends it) during Song 1: the bridge played
     2 and 3; on wake the UI went straight to Song 3, confirmed, with no extra load.
- **P2 sleep:** the monitor thread holds the Windows keep-awake request while any queue
  session is playing or paused (gaps between tracks and long pauses included) and releases
  it on Stop / queue end (tested with the real monitor thread).
- **P2 connect/header wait:** media requests now use a socket registered for cancellation
  before it connects; Stop while the parent never answers frees the relay in under 3 s
  (open timeout 15 s, read timeout 60 s).
- **P2 packaging:** `build_zip.py` builds `Velvet-Remote-Bridge-<version>-<commit>.zip` from
  committed files only (refuses with uncommitted changes); the extracted package's own
  tests were run. Old 0.1.0 ZIPs are obsolete; no package is published before review.
- `tests/manual_e2e_real_main.py` against real `main` `server.py`: 20/20.

## 0.1.3 (third review: two P1 + stalled-source P2) — 2026-10-25

- `python -m unittest discover -s tests -v`: **55 tests passed**, three consecutive runs.
  The four control-race tests fail on 0.1.2 (`8174af5`) as the review describes; the
  security tests need the new verification hooks and error there.
- P1-A identity: a direct tailnet peer (parents' tablet, 100.80.1.20) sending
  `Tailscale-User-Login: <owner>` is refused (0.1.2 allowed it — reproduced). Identity
  comes only from the TCP source IP via `tailscale status`; the header counts only on a
  loopback connection while `tailscale serve status` shows a proxy to the control port
  and no Funnel. Loopback requests with `X-Forwarded-For`/`Forwarded`/`Tailscale-*` but
  no verified Serve get 403. `Tailscale-*`, `Forwarded`, `X-Real-IP`, `X-Forwarded-*`
  are stripped before the parent.
- P1-B ordering, each with the older request held in its admin check: Pause→Play ends
  playing (renderer saw only `Play`; the old Pause answers `superseded`), Play→Pause ends
  paused, Play→Stop stays stopped with the ticket revoked, Stop→Cast keeps the new track
  playing with its ticket. Uncontended Pause, Play, Stop all still reach the renderer.
- Kept behaviour: Cast then Pause/Play then a Range GET on the same stream (206); status at
  natural end reports STOPPED, position ≥ duration − 2 and the track_id (the UI's
  auto-next condition), and the following cast plays; cast-vs-Pause races from 0.1.2 pass.
- P2 stalled parent: with the relay blocked in `upstream.read()` on a parent that stopped
  sending, Stop frees the relay and the renderer sees EOF in under 3 s (not the 60 s read
  timeout): revoke now closes the parent connection (C-level close; on Windows a
  cross-thread `shutdown()` wakes neither a blocked recv nor a blocked send — measured).
- Found while testing: the relay used `read(128 KiB)`, which waits for the full amount;
  it now uses `read1()`, forwarding audio as it arrives on a slow link.
- `tests/manual_e2e_real_main.py` against real `main` `server.py`: 20/20.

## 0.1.2 (second review: six P1 fixes) — 2026-10-25

- `python -m unittest discover -s tests -v`: **42 tests passed**, three consecutive runs (Python 3.11).
  13 of the 14 new tests fail against 0.1.1 (`8a24f11`); the 14th, cast-after-Pause still plays,
  is the control case and passes on both.
- P1-1 proxy: a fresh interpreter with `http_proxy` pointing at a recording fake proxy — the
  default urllib opener goes through it, the bridge never does; the proxy never sees `X-API-Key`.
- P1-2 order: a Pause sent while a cast waits on a slow track lookup, and one sent while the
  cast's admin check is slow: in both, SOAP shows `Pause, SetAVTransportURI` with no `Play`,
  and the cast answers `transport: loaded`.
- P1-3 discovery: 30 description URLs on a host that accepts but never answers plus one EXN100:
  `describe()` returns the EXN100 within its 1 s deadline; total scan budget 5 s (< UI 8 s).
- P1-4 peer policy: owner's device allowed; other tailnet user, tagged device, unknown IP,
  Serve login of another user refused; `allowed_peers` by login and IP; fails closed with no
  `tailscale status`; unauthorized peers get 403 on `/`, `/api/*`, `/bridge/health`.
- P1-5 cancellation: Stop and a next-track cast end an already open, stalled media relay
  (server slot released, client sees EOF).
- P1-6 bounds: a reader that stops reading is dropped after the stall timeout, keep-awake is
  released, and a fresh `Range: bytes=4096-` GET on the same URL resumes (206); a second open
  stream over the per-renderer cap gets 503.
- `tests/manual_e2e_real_main.py` against real `main` `server.py`: 20/20 still pass.
- Real LAN: discovery 2.3 s (read-only); real `tailscale status --json` on this PC has the
  `Self.UserID` / `User` fields the peer policy uses.

**Still not verified:** EXN100 itself — in particular whether it resumes with a Range GET after
a pause longer than `MEDIA_STALL_TIMEOUT` (300 s); real two-site Tailscale; iPhone Safari.

## 0.1.1 (Claude review follow-up) — 2026-10-25

- `python -m unittest discover -s tests -v`: **28 tests passed** (Python 3.11);
  16 of them fail against the 0.1.0 `bridge.py`.
- `python -m py_compile bridge.py`: **passed**.
- **End-to-end against the real Velvet `main` `server.py`** (uvicorn, scanned 24-bit/96 kHz FLAC,
  fake renderer on 127.0.0.2 fetching like a DLNA client): 20/20 checks passed (`tests/manual_e2e_real_main.py`) —
  proxied UI, Chinese search, `/api/zones` with **no API key** (parent reports
  `passwordless_listening: true` for the bridge), cast, `HEAD` with `contentFeatures.dlna.org`
  / `transferMode.dlna.org`, full GET **sha256-identical** to the source file, `Range: bytes=1000-`
  and `bytes=-500` (206 + `Content-Range`), unsatisfiable range (416 + `bytes */size`), DIDL with
  `DLNA.ORG_OP=01` and 96000/24, status `track_id`, ticket refused from another LAN IP, phone
  browser stream through the bridge identical, Stop revokes the ticket, rebinding `Host` refused
  (421), cross-origin cast refused (403).
- **Real LAN SSDP discovery** on a Windows 11 PC with Hyper-V/WSL adapters: auto LAN IP now picks
  the Wi-Fi address (0.1.0 picked the Hyper-V switch), and discovery found a real DLNA renderer
  (Marantz M1) with an AVTransport control URL in 2.3 s. Read-only: no SOAP was sent to it.

**Still not verified:** Cambridge Audio EXN100 itself (SetAVTransportURI / Play / Pause / Seek,
display of art and format), iPhone Safari over a real Tailscale WAN link, >1 h tracks, >30 min
pause, Tailscale drop/recovery during playback, parent restart mid-track, Windows Defender
prompts on a clean machine.

## 0.1.0 — 2026-10-25

- `python -m unittest discover -s tests -v`: **14 tests passed**.
- `python -m py_compile bridge.py`: **passed**.
- Simulated upstream Velvet HTTP API, simulated DLNA renderer, media relay byte equality,
  `GET`/`HEAD`/`Range`, IP-bound grants, stop revocation, admin and Origin checks.

**Release style:** independent folder and standalone ZIP, no modification to parent Velvet main,
no GitHub Actions invocation.
