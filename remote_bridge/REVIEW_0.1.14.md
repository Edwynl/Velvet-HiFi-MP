# 0.1.14 scoped review

Acceptance beta; no main merge or deployment authorized. Base: 53576377e7c53339886f45a5d5f7568fb89bed29. Packaged commit: BUILD_INFO.txt.

Edwyn reports successful physical EXN100 24/96 playback on 0.1.13, but intermittent Failed to cast while the previous track continues. Device discovery appears normal in that setup. The precise physical failure is not yet reproduced or diagnosed from renderer logs.

Confirmed recovery gap: on visibility return, an unchanged session revision/track does not restore the page's confirmed playback state or restart its cast polling. New visibilitychange/pageshow/online handling requests reconciliation even for the same session revision. It uses the existing adopt path without any Cast/Play POST. Pending user commands take precedence; reconciliation waits and retries. Explicit local output choice remains protected. Admin-password interaction retains its existing behavior and is not forcibly timed out.

Separately, partial SSDP discovery previously replaced the entire cache if any device replied. Validated endpoints now survive missed replies for 180 seconds, expire when absent, and refresh on new replies. A deterministic old-implementation probe fails the partial-scan and expiration checks, with the endpoint-refresh control passing. This is an independently confirmed defect, not a claim that discovery caused Edwyn's reported symptom.

Cast diagnostics report track ID, renderer, stage, transport outcome and elapsed time; SOAP errors identify HTTP status or SOAP Fault. No media-grant URL or credentials are added to these logs. No audio conversion, main server, frontend PWA metadata, safe-area or production port change.

Validation: 37 Node tests pass, including three same-revision lifecycle events and pending-control precedence; 114 Python tests pass. Authenticated current-main isolated 24/96 stereo FLAC E2E: 20/20, including original-byte SHA-256, HEAD, Range, Stop and revoked grants. The new discovery tests initially left an altered renderer in their shared fixture, causing later test timeouts; fixture reset was corrected before the clean full rerun. No live device or production service participated.

The physical lock/unlock, Tailscale reconnect and intermittent EXN100 cast failure still require retesting at home. This release does not claim all causes of Failed to cast are fixed, and deliberately adds no blind replay/recast retries.
