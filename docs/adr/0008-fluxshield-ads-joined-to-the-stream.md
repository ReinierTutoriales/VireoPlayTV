# ADR 0008 — Ads joined to the video stream

Status: accepted. Host-verified 2026-12-30; engine build and device validation pending.

## Context

The server can join ads to the video on one timeline and deliver both in the same stream. The other layers of FluxShield do not reach them: there is no ad request to refuse, no field to prune, and the player keeps one source. Until now such an ad was passed over only when the player declared it (`SSAP, AD` with its progress). Without that the ad played, because a jump by a guessed length would skip the video.

A jump that is safe needs three facts: that an ad is on screen, where it starts, and how long it lasts. The player's mark gives the first. This record is about the other two.

### What the stream says

A streaming response (`videoplayback?sabr=1`, `application/vnd.yt-ump`) is a sequence of parts: type, length, payload. The definitions below come from [googlevideo 5.2.0](https://github.com/LuanRT/googlevideo) and the [PipePipe protocol notes](https://priveetee.github.io/Docs-PipePipe/extractor/sabr-control-parts.html), read on 2026-12-30.

| Part | What it carries | Use |
|---|---|---|
| 42, `FORMAT_INITIALIZATION_METADATA` | Video id (1), end in ms (3), end in ticks and timescale (9, 10), clip id (11) | **Used.** It comes before the first media of each video and track. The end of an ad is its whole length. |
| 20, `MEDIA_HEADER` | Video id, segment number, start, duration | Not used. It describes one segment, not the ad. |
| 69, `CUEPOINT_LIST` | Ad cue points: event, total length, playhead | Not used. It announces a break, not each ad, and nobody was found reading it from a TV response. |
| 57, `SABR_CONTEXT_UPDATE`, scope 4 | Opaque ad context, to be echoed by the client | Not touched. Dropping it can stop the stream. |
| 70 and 71, stitched regions and segments | Unknown. No published definition | Not read. |

googlevideo checks the video id of parts 20 and 42 and warns when it is not the requested one, which supports that media of another video can come in the same stream. Desktop filter lists show the timeline from the other side: the player keeps `ssap` ranges in which `video.duration` is the ads plus the video ([AdGuard, `specific.txt`](https://github.com/AdguardTeam/AdguardFilters/blob/master/BaseFilter/sections/specific.txt), read on 2026-12-30).

## Decision

1. **Read, never rewrite.** `stream_videos.rs` walks the part headers as the bytes go by, in pieces of any size. It keeps the id, clip and length of the last 32 videos described. Media is passed over by its declared length. A broken sequence ends the reading of that response; the page always gets its bytes.
2. **Only when it is needed.** Reading a large response means copying it through the loader. The signed rule `!vf-stream-videos read if ads.read-stream` turns it on, and the page asks for it only after an ad played inside a video and the player did not declare it. It lasts 30 days from the last such ad, so a TV that gets them does not learn it again. Small responses that the loader already holds are read at no extra cost.
3. **The page decides.** The list travels with the counters (`streamVideos`), is read only while an ad plays inside the video, and is never stored or sent. The ad on screen is:
   - the video the player names, if it is not the requested one; or
   - the only other video, if its length accounts for all the time the timeline has beyond the video; or
   - the next one in stream order, if together they account for that time and the break opens the timeline.

   Anything else is not settled, and the ad plays.
4. **The start is observed, on the early side.** It is zero for a break that opens the timeline. Otherwise it is the time update before the last one that showed the video, and only if playback ran from there into the break. The jump therefore ends at the end of the ad or up to about half a second before it. A break entered by a seek has no known start.
5. **The existing guards stay.** One second of steady playback before a jump, ads of 180 s at most, a timeline long enough for both, six jumps per break, and none on protected titles.

The player's own clock for ads (`getCurrentTime(2)`, `getDuration(2)` while `getAdState()` is 1) is tried before the stream. It costs nothing, and a player without it changes nothing.

## Rejected

- **Removing the ad parts from the stream.** The player and the server agree on the timeline; missing segments are asked for again or stall the video.
- **Jumping by `duration − contentLength`.** It adds every ad of the video and would skip the video between two breaks.
- **Declaring to the server that ads are limited by the client.** It means rewriting each streaming request.
- **Replacing page functions to read the `ssap` ranges.** [ADR 0005](0005-fluxshield-document-start-injection-and-prune-rules.md) forbids it.
- **Reading every stream from the start.** It would copy all media on every TV for ads that may never come.

## Consequences

- It needs a new APK. Published engines read the rule as a comment.
- Not covered: the first such ad on a TV, or the first after 30 days without one, a break entered by a seek, separate breaks of one video when the player does not name the ad, protected titles, live streams.
- The server still inserts the ad and may count the jump as not watched. Its reaction has not been measured.

## Verification

`tooling/test-embedded-ads.sh` builds a stream in this format, reads it with the packaged rules through the shared module and plays the session in a browser with the bundle of the APK. `tooling/test-media-host-fallback.py` runs the loader taken from the patches and checks that every body reaches the page whole. Results are in [VALIDATION.md](../VALIDATION.md).

No embedded ad has been captured on the TV client. The `ads.inside` line of `adb logcat -s VireoPlay` shows what a real one gives: `named` (whether the player names the ad) and `streamed` (the lengths its stream declared).
