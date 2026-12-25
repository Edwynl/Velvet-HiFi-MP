# Remote Bridge 0.1.15 acceptance beta

The review covers the Bridge delta from 49251ee and its interaction with an isolated copy of main f247682. The package identifies its full commit in BUILD_INFO.txt.

- A session read, metadata read or queue change reply can update the page only while its output, track and command sequence still match. The same check applies after the administrator dialog. A current session can still restore polling after returning from the background.
- A new cast refreshes a stale renderer endpoint and waits briefly for a discovery already underway. A playing or paused session retains its last validated endpoint for transport controls during a missed SSDP scan.
- For known multichannel tracks and M4A, ALAC and AAC, a HEAD check detects a parent downmix before the Bridge changes the renderer URI. A parent that changes after the check still cannot send a downmix through the original-file route. Bridge status and logs distinguish command acceptance from the first media bytes sent to the renderer.

| Automated check | Result |
|---|---|
| Python Bridge unit and integration tests | 119 passed |
| Node queue synchronization tests | 44 passed |
| Isolated main and simulated renderer, stereo 24-bit / 96 kHz FLAC | 22/22 including byte equality, Range, JPEG cover and revocation |
| Isolated main and simulated renderer, six-channel FLAC | 9/9 including rejection before renderer commands and browser downmix |
| Main PWA protection checks | 3 passed |

The physical acceptance checklist covers EXN100 transport, iPhone lock and resume, real Tailscale reconnect and the intermittent cast failure. The automated checks exercise the renderer protocol with a simulated endpoint.
