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
| 69, `CUEPOINT_LIST` | Ad cue points: event, identifier, start on the timeline, total length, playhead | **Used** (second round). It gives the whole break, so it serves when the ad has no description of its own. |
| 20, `MEDIA_HEADER` | Video id, segment number, start, duration | Not used. It describes one segment, not the ad. |
| 57, `SABR_CONTEXT_UPDATE`, scope 4 | Opaque ad context, to be echoed by the client | Not touched. Dropping it can stop the stream. |
| 70 and 71, stitched regions and segments | Unknown. No published definition | Not read. |

googlevideo checks the video id of parts 20 and 42 and warns when it is not the requested one, which supports that media of another video can come in the same stream. Desktop filter lists show the timeline from the other side: the player keeps `ssap` ranges in which `video.duration` is the ads plus the video ([AdGuard, `specific.txt`](https://github.com/AdguardTeam/AdguardFilters/blob/master/BaseFilter/sections/specific.txt), read on 2026-12-30).

### Second round: two ways of joining, and what was seen

A public project published its reading of the web player and its own observations of real playback in December 2026 (read on 2026-12-30). They tell two cases apart.

| Case | What the stream has | Seen by them |
|---|---|---|
| Ad with its own id in the video's connection | Media of another video id, the same id that the player response names as the ad | Yes, in web playback before the video ([observation of 2026-12-25](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/qa/YT-OBS.md)). There the player shows it as a separate ad, not on the video's timeline. |
| Ad stitched into the timeline (`SSAP`) | Segments of the video itself, numbered in one row. The break is told by part 69 and by event messages inside the media (`Stitched-Video-Id`, `Stitched-Video-Duration-Us`). The player response announces it with `playerConfig.daiConfig.enableServerStitchedDai` ([research, section 1](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/youtube/research-ads.md)) | Not in 11 ordinary web videos: no announcement and no part 69. One live stream had 22 cue points and no ad on screen. |

The place of a break is `start_ticks / timescale − playhead_time_sec`, and its length `total_duration_sec`; the same break comes once per track with the same identifier. [yt-dlp's development branch](https://github.com/coletdjnz/yt-dlp-dev/blob/886098f1a983c3224469f9a56cfb92d7cb4fab99/yt_dlp/extractor/youtube/_streaming/sabr/processor.py) reads the part in the same way for web live streams.

The first round covered the first case on one timeline and only part of the second. Part 69 and the announcement cover the rest.

## Decision

1. **Read, never rewrite.** `stream_videos.rs` walks the part headers as the bytes go by, in pieces of any size. It keeps the id, clip and length of the last 32 videos described, and the start and length of the last 16 ad breaks marked as started or going on. A forecast, a slate or a mark without a unit of time is left out. Media is passed over by its declared length. A broken sequence ends the reading of that response; the page always gets its bytes.
2. **Only when it is needed.** Reading a large response means copying it through the loader. The signed rule `!vf-stream-videos read if ads.read-stream` turns it on, and the page asks for it in two cases. One is a player response that announces ads stitched by the server: the reading is on from that moment until the app closes, before the first such ad plays. The other is an ad that played inside a video without the player declaring it: it lasts 30 days from the last such ad, so a TV that gets them does not learn it again. Small responses that the loader already holds are read at no extra cost.
3. **The page decides.** The list travels with the counters (`streamVideos`), is read only while an ad plays inside the video, and is never stored or sent. The ad on screen is:
   - the break the server marked around the moment on screen, with all its ads. Its mark must not be later than the break was seen to begin, nor longer than the time the timeline has beyond the video; or
   - the video the player names, if it is not the requested one; or
   - the only other video, if its length accounts for all the time the timeline has beyond the video; or
   - the next one in stream order, if together they account for that time and the break opens the timeline.

   Anything else is not settled, and the ad plays.
4. **The start is the marked one, or it is observed on the early side.** Without a mark it is zero for a break that opens the timeline. Otherwise it is the time update before the last one that showed the video, and only if playback ran from there into the break. The jump therefore ends at the end of the ad or up to about half a second before it. A break entered by a seek has a known start only if the server marked it.
5. **The existing guards stay.** One second of steady playback before a jump, ads of 180 s at most, a timeline long enough for both, six jumps per break, and none on protected titles. The player can keep its mark on screen after the last ad: a marked break is passed once, and lengths are not used again when the ads passed fill the time added.

The player's own clock for ads (`getCurrentTime(2)`, `getDuration(2)` while `getAdState()` is 1) is tried before the stream. It costs nothing, and a player without it changes nothing.

## Rejected

- **Removing the ad parts from the stream.** The player and the server agree on the timeline; missing segments are asked for again or stall the video.
- **Jumping by `duration − contentLength`.** It adds every ad of the video and would skip the video between two breaks.
- **Declaring to the server that ads are limited by the client.** It means rewriting each streaming request.
- **Replacing page functions to read the `ssap` ranges.** [ADR 0005](0005-fluxshield-document-start-injection-and-prune-rules.md) forbids it.
- **Reading every stream from the start.** It would copy all media on every TV for ads that may never come. The announcement in the player response tells when it is worth it.
- **Reading the event messages inside the media.** They repeat what part 69 gives and would mean parsing the media itself.
- **Asking the server to skip segments** (`skip_sequence` of the request). It means rewriting each streaming request.

## Consequences

- It needs a new APK. Published engines read the rule as a comment.
- Not covered: protected titles and live streams. Without a mark of the server: a break entered by a seek and, when the player does not name the ad, separate breaks of one video. Without the announcement: the first such ad on a TV.
- The server still inserts the ad and may count the jump as not watched. Its reaction has not been measured.

## Verification

`tooling/test-embedded-ads.sh` builds a stream in this format, reads it with the packaged rules through the shared module and plays the session in a browser with the bundle of the APK. `tooling/test-media-host-fallback.py` runs the loader taken from the patches and checks that every body reaches the page whole. Results are in [VALIDATION.md](../VALIDATION.md).

No embedded ad has been captured on the TV client. The `ads.inside` line of `adb logcat -s VireoPlay` shows what a real one gives: `named` (whether the player names the ad) and `streamed` (the lengths its stream declared).
