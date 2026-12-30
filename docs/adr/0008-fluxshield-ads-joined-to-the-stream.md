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
| 20, `MEDIA_HEADER` | Video id, segment number, start, duration | Identifies the title and supplies the clock for EMSG. |
| 21 and 22, media and end | Header key followed by media, then the closing key | Inspect the prefix and commit only on a matching end. |
| 57, `SABR_CONTEXT_UPDATE`, scope 4 | Opaque ad context, to be echoed by the client | Not touched. Dropping it can stop the stream. |
| 70 and 71, stitched regions and segments | No verified TV timing contract | Not read. |

googlevideo checks the video id of parts 20 and 42 and warns when it is not the requested one, which supports that media of another video can come in the same stream. Desktop filter lists show the timeline from the other side: the player keeps `ssap` ranges in which `video.duration` is the ads plus the video ([AdGuard, `specific.txt`](https://github.com/AdguardTeam/AdguardFilters/blob/master/BaseFilter/sections/specific.txt), read on 2026-12-30).

### Second round: two ways of joining, and what was seen

A public project published its reading of the web player and its own observations of real playback in December 2026 (read on 2026-12-30). They tell two cases apart.

| Case | What the stream has | Seen by them |
|---|---|---|
| Ad with its own id in the video's connection | Media of another video id, the same id that the player response names as the ad | Yes, in web playback before the video ([observation of 2026-12-25](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/qa/YT-OBS.md)). There the player shows it as a separate ad, not on the video's timeline. |
| Ad stitched into the timeline (`SSAP`) | Segments of the video itself, numbered in one row. The break is told by part 69 and by event messages inside the media (`Stitched-Video-Id`, `Stitched-Video-Duration-Us`). The player response announces it with `playerConfig.daiConfig.enableServerStitchedDai` ([research, section 1](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/youtube/research-ads.md)) | Not in 11 ordinary web videos: no announcement and no part 69. One live stream had 22 cue points and no ad on screen. |

The place of a break is `start_ticks / timescale − playhead_time_sec`, and its length `total_duration_sec`; the same break comes once per track with the same identifier. [yt-dlp's development branch](https://github.com/coletdjnz/yt-dlp-dev/blob/886098f1a983c3224469f9a56cfb92d7cb4fab99/yt_dlp/extractor/youtube/_streaming/sabr/processor.py) reads the part in the same way for web live streams.

The first round covered the first case on one timeline and only part of the second. Part 69 and the announcement cover the rest.

### Also read, and what it settles

- **Ad breaks in the middle, on the web** ([observation of 2026-12-26](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/qa/Y-ADS-OBS12.md)). The page asks for `player/ad_break` about 10 s before the position. The answer carries the ad with a stream address of its own, whose time starts at 0, and the video goes on where it was. That is an ad with its own source: refusing `player/ad_break` and the jump over separate sources cover it, not this record.
- **Order in the stream** ([observation of 2026-12-25](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/qa/YT-OBS.md)). With two ads before the video, part of the video arrives between them. Ads keep their order; the video does not mark where they end. That is why the order is used only among ads.
- **What the web player does with a marked break** ([research, sections 3 and 5](https://github.com/omniplay-player/omniplay/blob/5834f3d44b6349cdf7ed2ccfc853757c36ff8838/docs/youtube/research-ads.md)). On a start or a forecast it asks for `player/ad_break` and returns to the server, with each media request, the state of the break and the configuration it got. Without an answer it returns an error state. FluxShield refuses `player/ad_break`, so a client that works this way would have no configuration to return. Whether the server then leaves the ads out is not known: it is a hypothesis, and a reason to keep that rule.
- **How the web player skips a stitched ad** (same source, section 5). It reports the skip and jumps to the end of the break. The jump here is the same movement on the timeline, without the report.
- **Unit of time.** The web player takes a missing `timescale` as 1 and googlevideo as 1000. A mark without one is not used.
- **An extension that only speeds up or mutes** ([lawrencehook/remove-youtube-suggestions, proposal 235](https://github.com/lawrencehook/remove-youtube-suggestions/pull/235)). It confirms that the timeline holds the ads and the video, so a jump to its end would skip the video. Nothing taken.
- **Not read:** the discussion page of proposal 201 of the same public project, which could not be fetched. Its research document was read in the repository, except section 4, on ad reports.

## Decision

1. **Read, never rewrite.** `stream_videos.rs` walks the part headers as the bytes go by, in pieces of any size. It keeps the id, clip and length of the last 32 videos described, and the start and length of the last 16 ad breaks marked as started or going on. A stop mark shortens its break to what it ran, by its own time or by its place on the timeline. Each entry keeps a key of its stream, made from the `id` of the address, because streams of two titles overlap and a mark does not name its video. A forecast, a slate or a mark without a unit of time is left out. Beyond the bounded segment prefix, media is passed over by length. A broken sequence ends the reading of that response; the page always gets its bytes.
2. **Only when it is needed.** Reading a large response means copying it through the loader. The signed rule `!vf-stream-videos read if ads.read-stream` turns it on, and the page asks for it in two cases. One is a player response that announces ads stitched by the server: the reading is on from that moment, before the first such ad plays, until a title answers without the announcement. The other is an ad that played inside a video without the player declaring it: a finite timeline with at least three extra seconds renews the 30-day window, so a TV that gets them does not learn it again. A protected title is never jumped, so the option is off while it is on screen. Small responses that the loader already holds are read at no extra cost.
3. **The page decides.** The list travels with the counters (`streamVideos`), is read only while an ad plays inside the video, and is never stored or sent. The ad on screen is:
   - the break the server marked around the moment on screen, with all its ads. Its mark must be within 2.5 s of where the break was seen to begin, and not longer than the time the timeline has beyond the video. Of two around the same moment, the one that ends first counts; or
   - the video the player names, if it is not the requested one; or
   - the only other video, if its length accounts for all the time the timeline has beyond the video; or
   - the next one in stream order, if together they account for that time and the break opens the timeline.

   Only the stream that brought the title on screen counts. Without a key, ignore marks and timeline totals. Require an ad named by the player and observed since opening the title, excluding recent titles. Until the title was seen in a stream, nothing does.

   Anything else is not settled, and the ad plays.
4. **The start is the marked one, or it is observed on the early side.** Without a mark it is zero for a break that opens the timeline. Otherwise it is the time update before the last one that showed the video, and only if playback ran from there into the break. The jump therefore ends at the end of the ad or up to about half a second before it. A break entered by a seek has a known start only if the server marked it.
   A stale player id reproduced a second jump from 16 to 30 after landing at 15 on a 630-second timeline. Remember each streamed id until the break clears. After a named jump, require another name or independent timing evidence. Always compare a mark with the known start, including after a jump. A title change invalidates the break even on a reused element.
5. **The existing guards stay.** One second of steady playback before a jump, ads of 180 s at most (for a marked break, the whole break, so a longer one plays), a timeline long enough for both, six jumps per break, and none on protected titles. The player can keep its mark on screen after the last ad: a marked break is passed once, and lengths are not used again when the ads passed fill the time added.

The player's own clock for ads (`getCurrentTime(2)`, `getDuration(2)` while `getAdState()` is 1) is tried before the stream. It costs nothing, and a player without it changes nothing.

## Rejected

- **Removing the ad parts from the stream.** The player and the server agree on the timeline; missing segments are asked for again or stall the video.
- **Jumping by `duration − contentLength`.** It adds every ad of the video and would skip the video between two breaks.
- **Declaring to the server that ads are limited by the client.** It means rewriting each streaming request.
- **Replacing page functions to read the `ssap` ranges.** [ADR 0005](0005-fluxshield-document-start-injection-and-prune-rules.md) forbids it.
- **Reading every stream from the start.** It would copy all media on every TV for ads that may never come. The announcement in the player response tells when it is worth it.
- **Scanning samples for text.** Only structured top-level EMSG before the first movie fragment or media data box is eligible.
- **Reading the first 32 responses of each video at any size.** They would be copied on every TV, and the announcement does the same job at no cost.
- **Placing breaks by `adPlacements`.** The filter removes that field from the player response, and it describes ads with their own source.
- **Asking the server to skip segments** (`skip_sequence` of the request). It means rewriting each streaming request.

## Consequences

- It needs a new APK. Published engines read the rule as a comment.
- Not covered: protected titles and live streams. Without a mark of the server: a break entered by a seek and, when the player does not name the ad, separate breaks of one video. Without the announcement: the first such ad on a TV.
- The server still inserts the ad and may count the jump as not watched. Its reaction has not been measured.

## Assumptions not proved on a TV

1. The TV player receives streams in this format.
2. The start of a marked break is on the timeline of the video element. If earlier breaks were left out of it, a break seen to begin is not matched, and one entered by a seek falls short; neither skips the video.
3. The announcement has the same name on the TV. Its container, `daiConfig`, was seen in the TV response; the field was read in the web player.
4. The player marks its root while such an ad plays. Without the mark nothing acts.
5. The address of a stream carries `id`, and it differs between titles. It is the usual form of these addresses; no address of the TV was available. Without it the weaker rule above applies.
6. Copying the media through the loader does not slow a TV down.

Each one has a reading in [FLUXSHIELD.md, "Cómo leerlo en la TV"](../FLUXSHIELD.md#cómo-leerlo-en-la-tv), except the last, which needs a long 4K playback with the reading on.

## Segment events when a cue is missing

The [media header](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/protos/video_streaming/media_header.proto) gives start and duration in milliseconds. [Event headers](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/src/utils/EmsgSegmentMetadata.ts) and [a web player using segment references](https://github.com/abilas-sivarajah/adblock-tube-gx-desktop/blob/ed55569f89705f34ae218c588a885ec3ca543123/src/renderer/player.js#L606-L636) inform this design. Our reader associates payloads by the one-byte media header id. It keeps up to four 4096-byte prefixes per response. A matching end and any declared size must agree. Initialization and partial segments are excluded.

A distinct stitched video id identifies a candidate segment. An explicit finished flag or a declared ad duration shorter than that segment vetoes it. Only touching or overlapping intervals for the same playback key, title and stitched id merge. The last 16 ranges share the existing 4096-byte output budget after the older records. The page checks title, stream, age and cue overlap before applying the existing player, timing and protection checks. The TV timeline relationship remains a device hypothesis. Disable via the existing stream rule if that relationship fails.

## Clock selection and confirmation

[The Cuepoint schema](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/protos/video_streaming/cuepoint.proto) distinguishes START, CONTINUE and STOP from forecasts. A running offset must be in the half-open interval from zero to the duration. For STOP, keep the shortest positive bound from elapsed time, timeline position and the previous end. This is a conservative local decision when clocks disagree. [The part enumeration](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/protos/video_streaming/ump_part_id.proto) names 70 and 71 without enough timing information for another jump path. [Web observation 13](https://github.com/omniplay-player/omniplay/blob/df455aba35e30af7238de299f2d41d6ec475fb0f/docs/qa/Y-ADS-OBS13.md) distinguishes a banner from an in-stream ad. A banner alone cannot place a break on the TV timeline.

Check each player report against the title and source before giving it precedence. A player returning the full duration for its ad clock must leave stream matching available. Commit the id and advance the order only after landing. An ignored seek still spends an attempt and requires a fresh second of confirmation.

## What to investigate next

In this order, and only with a TV reading in hand:

1. Whether embedded ads reach the TV client and which case of the table they are. The `ads.inside` line answers it.
2. If a break is marked but not passed over, how its start relates to the timeline.
3. If the stream describes nothing, the types of its parts, starting with 70 and 71. Types and sizes are enough; no content or address.
4. Whether refusing `player/ad_break` already keeps stitched ads out: with the rule on, `break:` in `ads.inside` would never come with an ad on screen.
5. The server's reaction to the jump, by comparing breaks per hour with and without it.

## Pieces

| Piece | What it does here | Reaches the TV by |
|---|---|---|
| `stream_videos.rs` and four functions of `content_filter.h` | Reads parts 20–22, 42 and 69 with `stream_videos/emsg.rs` | APK |
| Patch 0001: `CreateStreamReader`, `ReadStream`, `streamVideos` in the counters | Hands the bytes to the reader without changing them | APK |
| Patch 0004: `ads.read-stream` among the accepted options | Lets the page ask for the reading | APK |
| Rule `!vf-stream-videos read if ads.read-stream` | Turns the reading on; removing it turns everything off without a new APK | Signed channel |
| `streamed-ads.ts` | Matches the stream with the ad on screen, and reads the announcement | APK |
| `stitched-ad-skipper.ts` | Finds where the break began, checks and jumps | APK |
| `tv-document.ts` | Keeps the 30 days, sends the option and writes `ads.inside` | APK |

## Verification

`tooling/test-embedded-ads.sh` builds a stream in this format, reads it with the packaged rules through the shared module and plays the session in a browser with the bundle of the APK. `tooling/test-media-host-fallback.py` runs the loader taken from the patches and checks that every body reaches the page whole. Results are in [VALIDATION.md](../VALIDATION.md).

No embedded ad has been captured on the TV client. The `ads.inside` line of `adb logcat -s VireoPlay` shows what a real one gives: `named` (whether the player names the ad), `streamed` (the lengths and marked breaks its stream declared) and `announced` (whether the player response announced it).
