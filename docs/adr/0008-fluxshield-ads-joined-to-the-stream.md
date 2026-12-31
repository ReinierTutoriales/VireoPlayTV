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
| 71, `STITCHED_SEGMENTS_METADATA_LIST` | For each ad: where it plays, which stretch of the ad that is, its expected length and whether it ends there | **Used** (fourth round). It places every ad by itself, from its first segment. |
| 70, `STITCHED_REGIONS_OF_INTEREST` | By its name and the `region` of part 71 (x, y, width, height), areas of the picture | Not read. The web player ignores it too. |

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
- **Scanning samples for text.** Only the structured text before the first media is eligible: `emsg` boxes in MP4, tags in WebM.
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

Read start and duration in milliseconds from fields 11 and 12 of UMP part 20. Match the first byte of each part 21 and the closing part 22 to the header id in field 1. The FluxShield segment reader keeps up to four prefixes of at most 4096 bytes per response. It stops collecting at the first complete eight-byte `moof` or `mdat` header and continues counting the remaining bytes for size validation. A matching end and any declared size must agree. Initialization and partial segments are excluded.

The text before the media has one list per field, with an entry for each piece of the segment in playing order and a comma after every entry, also the last:

| Field | Each entry |
|---|---|
| `Stitched-Video-Id`, `Stitched-Video-Cpn` | The video of the piece and its playback. The requested video is one more entry |
| `Stitched-Video-Duration-Us` | How long the piece lasts from here |
| `Stitched-Video-Start-Time-Within-Ad-Us` | How much of that ad played before this segment |

So one segment gives where its ad began, even when playback enters in the middle, and a segment shared by an ad and the video keeps the part of the video. The requested video is told by its id in the media header or by the `cpn` of the address. Lists of different lengths, without durations or without a way to tell the video leave the segment out. No piece counts past the end of its segment. Intervals of the same ad merge when they touch, within 50 ms for the rounding of two segments. `Is-Ad-Break-Finished` says how the break goes on and does not decide.

The last 16 ranges share the existing 4096-byte output budget after the older records. The page checks title, stream, age and cue overlap before applying the existing player, timing and protection checks. Disable via the existing stream rule if the timeline of the TV turns out to be another.

## What the official player reads

The first rounds took the format from other clients. The web player of YouTube itself settles it: version `c271e571`, modified 2026-10-15, kept as a test recording in [NewPipeExtractor](https://github.com/TeamNewPipe/NewPipeExtractor/tree/def45736808393c2fd9bef01377c9fd6749ead47/extractor/src/test/resources/mocks/v1/org/schabi/newpipe/extractor/services/youtube/youtubejavascriptextractor) and read on 2026-12-30. Its names are shortened in every version, so search for the texts:

- `Stitched-Video-Id`: each list is split by commas and its last entry dropped. The ranges are then laid out one after another from the start of the segment, less the time played before, and the requested playback only advances the clock.
- `307544935` (the WebM `Tags` element): a WebM segment gives the same text in `Segment > Tags > Tag > SimpleTag > TagString`. [Mozilla's bug 1362440](https://bugzilla.mozilla.org/show_bug.cgi?id=1362440) shows such a tag in a VP9 live stream of YouTube.
- `case 71`: a list of ads for each track (field 1, then 1) and the track (2; the picture is 2). In each ad, the stretch of the timeline (2) and of the ad (7) as start, length and timescale, the playback (5), its expected length in ms (8) and whether it ends here (9). The ad starts at the first start less the second. It lasts what has played, or the expected length if that is longer and it does not end here. The player skips the entry of the requested playback; without `cpn` in the address this cannot be told, and the part is not used.
- Part 70 has no case. It is dropped.

When playback matches part 71 against part 69, an overlapping placement cannot outlast the break. Compare both after collecting the marks for the selected stream. Round endpoints to whole milliseconds before testing overlap, including segment events. A placement starting at the end of a break is independent. This rule matters when the player keeps its ad class after a shorter break.

The local reader treats a completed part 71 placement as stronger evidence than later forecasts with the same stream and playback id that start within a second of it: each segment rounds its own start. Arrival order across requests need not match presentation order, and going back asks for the first segments again. A later placement at a different start remains eligible. The lengths place every piece; the time played before is used only for the piece that opens the segment, and only with one entry for each piece. A wrong offset therefore shortens an ad to this segment and does not drop it. The player reads a missing one as 0 too. Round inwards to whole milliseconds before testing for positive length.

The TV client is another program of the same service. That it reads the same format is likely, not seen.

See the [EMSG maintenance procedure](../FLUXSHIELD.md#mantenimiento-de-emsg-y-webm) for diagnostics, regression tests and rollback.

## Clock selection and confirmation

[The Cuepoint schema](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/protos/video_streaming/cuepoint.proto) distinguishes START, CONTINUE and STOP from forecasts. A running offset must be in the half-open interval from zero to the duration. For STOP, keep the shortest positive bound from elapsed time, timeline position and the previous end. This is a conservative local decision when clocks disagree. [The part enumeration](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/protos/video_streaming/ump_part_id.proto) names 70 and 71; the contents of 71 come from the player itself, below. [Web observation 13](https://github.com/omniplay-player/omniplay/blob/df455aba35e30af7238de299f2d41d6ec475fb0f/docs/qa/Y-ADS-OBS13.md) distinguishes a banner from an in-stream ad. A banner alone cannot place a break on the TV timeline.

Check each player report against the title and source before giving it precedence. A player returning the full duration for its ad clock must leave stream matching available. Commit the id and advance the order only after landing. An ignored seek still spends an attempt and requires a fresh second of confirmation. A jump that reaches further than any before gives the attempts back.

## What to investigate next

In this order, and only with a TV reading in hand:

1. Whether embedded ads reach the TV client and which case of the table they are. The `ads.inside` line answers it.
2. If a break is marked but not passed over, how its start relates to the timeline.
3. If the stream describes nothing, the types of its parts, starting with 71, and whether the address carries `cpn`. Types and sizes are enough; no content or address.
4. Whether refusing `player/ad_break` already keeps stitched ads out: with the rule on, `break:` in `ads.inside` would never come with an ad on screen.
5. The server's reaction to the jump, by comparing breaks per hour with and without it.

## Pieces

| Piece | What it does here | Reaches the TV by |
|---|---|---|
| `stream_videos.rs` and four functions of `content_filter.h` | Reads parts 20–22, 42, 69 and 71 with `stream_videos/fluxshield_segments.rs` | APK |
| Patch 0001: `CreateStreamReader`, `ReadStream`, `streamVideos` in the counters | Hands the bytes to the reader without changing them | APK |
| Patch 0004: `ads.read-stream` among the accepted options | Lets the page ask for the reading | APK |
| Rule `!vf-stream-videos read if ads.read-stream` | Turns the reading on; removing it turns everything off without a new APK | Signed channel |
| `streamed-ads.ts` | Matches the stream with the ad on screen, and reads the announcement | APK |
| `stitched-ad-skipper.ts` | Finds where the break began, checks and jumps | APK |
| `tv-document.ts` | Keeps the 30 days, sends the option and writes `ads.inside` | APK |

## Verification

`tooling/test-embedded-ads.sh` builds a stream in this format, reads it with the packaged rules through the shared module and plays the session in a browser with the bundle of the APK. `tooling/test-media-host-fallback.py` runs the loader taken from the patches and checks that every body reaches the page whole. Results are in [VALIDATION.md](../VALIDATION.md).

No embedded ad has been captured on the TV client. The `ads.inside` line of `adb logcat -s VireoPlay` shows what a real one gives: `named` (whether the player names the ad), `streamed` (the lengths and marked breaks its stream declared) and `announced` (whether the player response announced it).
