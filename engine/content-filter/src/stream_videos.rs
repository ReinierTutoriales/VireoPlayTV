//! Reads which videos a streaming response carries.
//!
//! The TV player streams through `videoplayback` requests marked `sabr=1`. A response is a sequence
//! of parts: a type, a payload length and the payload. Before the first media of each video and
//! track, one part describes it (type 42): the video it belongs to, its clip and where it ends. An ad
//! joined to the stream by the server is a video of its own there, so this part gives its exact
//! length, which a media header (type 20) does not: that one describes a single segment.
//!
//! An ad stitched into the video's own segments has no description of its own. There the server marks
//! the break with a cue point (type 69): where it starts on the timeline and how long all its ads
//! last. It can also place each ad (type 71), and every segment starts with the ads it holds
//! (`fluxshield_segments`).
//!
//! Responses of several videos can overlap, and a cue point does not name its video. The address of a
//! stream does tell one playback from another (`id`), and each media header names its video, so
//! everything read is kept with a key of its stream and the page takes only what came in the stream
//! of the video on screen.
//!
//! The reader walks the part headers as the bytes go by. Media is skipped by its declared length and
//! only the bounded start of timed segments is inspected. Bytes are never rewritten. Any part it cannot read is left out; a broken
//! sequence ends the reading of that response.
//!
//! Enabled by one line, `!vf-stream-videos read if <option>`, which older engines read as a comment.
//! The option asks for every response; without it only those the loader already holds are read.

mod fluxshield_segments;

use crate::response::Options;
use crate::stream_policy::{is_stream_url, playback_query, read_varint};
use std::collections::VecDeque;
use std::fmt::Write;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

const RULE_PREFIX: &str = "!vf-stream-videos";
/// Part that describes a video before its media (`FORMAT_INITIALIZATION_METADATA`).
const VIDEO_PART: u64 = 42;
/// Part before each piece of media (`MEDIA_HEADER`); names the video and segment clock.
const MEDIA_PART: u64 = 20;
/// Part that marks ad breaks on the timeline (`CUEPOINT_LIST`).
const BREAKS_PART: u64 = 69;
/// Part with the place of each stitched ad (`STITCHED_SEGMENTS_METADATA_LIST`).
const ADS_PART: u64 = 71;
/// It carries data for the player's own reports with each ad.
const MAX_ADS_BYTES: usize = 64 * 1024;
/// Largest description read; real ones are a few hundred bytes.
const MAX_PART_BYTES: usize = 4096;
/// A part header: a type and a length of up to five bytes each.
const MAX_HEADER_BYTES: usize = 10;
/// Videos remembered, oldest out first.
const MAX_VIDEOS: usize = 32;
/// Breaks remembered, oldest out first.
const MAX_BREAKS: usize = 16;
const MAX_ID_BYTES: usize = 64;
/// A day bounds what is a time or a length; the page decides what is an ad.
const MAX_MS: u64 = 86_400_000;

/// Reads the optional line. The outer `None` means a malformed or repeated line, which rejects the
/// release.
pub(crate) fn parse_rule(list: &str) -> Option<Option<String>> {
    let mut option = None;
    for line in list.lines() {
        let mut words = line.split_whitespace();
        if words.next() != Some(RULE_PREFIX) {
            continue;
        }
        match words.collect::<Vec<_>>()[..] {
            ["read", "if", name] if option.is_none() && Options::is_name(name) => {
                option = Some(name.to_owned());
            }
            _ => return None,
        }
    }
    Some(option)
}

#[derive(Debug, PartialEq)]
struct Video {
    id: String,
    /// Tells two uses of the same video in one stream apart; empty when the server names none.
    clip: String,
    /// 0 while only its media was seen.
    length_ms: u64,
}

#[derive(Debug, PartialEq)]
struct Break {
    id: Vec<u8>,
    /// One ad the server placed, not a break mark.
    placed: bool,
    finished: bool,
    start_ms: u64,
    length_ms: u64,
}

#[derive(Debug, Default)]
struct Seen {
    ad_intervals: fluxshield_segments::AdIntervals,
    videos: VecDeque<(Video, u32, Instant)>,
    breaks: VecDeque<(Break, u32, Instant)>,
}

/// What the streams carried lately, shared by the readers of one filter.
#[derive(Debug, Default, Clone)]
pub(crate) struct VideoLog(Arc<Mutex<Seen>>);

impl VideoLog {
    fn add(&self, video: Video, stream: u32) {
        let videos = &mut self.0.lock().unwrap_or_else(PoisonError::into_inner).videos;
        let now = Instant::now();
        // The audio and the picture of a video come apart and can differ by a frame or two. The
        // shorter one never leads past its end.
        if let Some((known, _, seen)) = videos.iter_mut().find(|(known, of, _)| {
            *of == stream
                && known.id == video.id
                && (known.clip == video.clip || known.length_ms == 0 || video.length_ms == 0)
        }) {
            *seen = now;
            if known.length_ms == 0 {
                *known = video;
            } else if video.length_ms > 0 {
                known.length_ms = known.length_ms.min(video.length_ms);
            }
            return;
        }
        if videos.len() == MAX_VIDEOS {
            videos.pop_front();
        }
        videos.push_back((video, stream, now));
    }

    /// Audio and picture mark the same break, and the server repeats it while it goes on. The latest
    /// mark counts, because a new playback can reuse the name; one close to it only trims the end.
    fn add_break(&self, mut found: Break, stream: u32) {
        let breaks = &mut self.0.lock().unwrap_or_else(PoisonError::into_inner).breaks;
        if let Some(at) = position(breaks, &found.id, false, stream) {
            let known = breaks.remove(at).map(|(known, ..)| known);
            if let Some(known) = known.filter(|k| k.start_ms.abs_diff(found.start_ms) <= 1000) {
                let end = |b: &Break| b.start_ms + b.length_ms;
                let end = end(&known).min(end(&found));
                found.start_ms = found.start_ms.min(known.start_ms);
                found.length_ms = end - found.start_ms;
            }
        } else if breaks.len() == MAX_BREAKS {
            breaks.pop_front();
        }
        breaks.push_back((found, stream, Instant::now()));
    }

    fn replace_break(&self, found: Break, stream: u32) {
        let breaks = &mut self.0.lock().unwrap_or_else(PoisonError::into_inner).breaks;
        if let Some(at) = position(breaks, &found.id, true, stream) {
            // Responses can arrive out of order, and going back asks for the first segments again. A
            // forecast cannot supersede the end of the same placement. Each segment rounds its own
            // start, so two of them can differ.
            let known = &breaks[at].0;
            if known.finished && !found.finished && known.start_ms.abs_diff(found.start_ms) <= 1000
            {
                return;
            }
            breaks.remove(at);
        } else if breaks.len() == MAX_BREAKS {
            breaks.pop_front();
        }
        breaks.push_back((found, stream, Instant::now()));
    }

    /// A stop can only shorten the break. Prefer the earlier positive end when clocks disagree.
    fn stop_break(&self, stop: &Stop, stream: u32) {
        let breaks = &mut self.0.lock().unwrap_or_else(PoisonError::into_inner).breaks;
        if let Some(at) = position(breaks, &stop.id, false, stream) {
            let known = &mut breaks[at].0;
            let ran_ms = stop
                .ran_ms
                .into_iter()
                .chain(stop.at_ms.and_then(|at| at.checked_sub(known.start_ms)))
                .filter(|ran| *ran > 0)
                .min();
            let from = known.start_ms;
            let forecast = known.length_ms;
            let length = forecast.min(ran_ms.unwrap_or(forecast));
            known.length_ms = length;
            // The ads placed in the part cut off will not play. One that comes instead is told again.
            breaks.retain(|(ad, of, _)| {
                *of != stream
                    || !ad.placed
                    || ad.finished
                    || !(from + length..from + forecast).contains(&ad.start_ms)
            });
        }
    }

    /// `id:length:age:stream` of each video, `+start:length:age:stream` of each marked break and
    /// `=start:length:age:stream` of each ad the server placed,
    /// separated by commas. Times are milliseconds; a length of 0 is not known yet. The stream is
    /// a key in hexadecimal, 0 when its address does not tell it.
    pub(crate) fn describe(&self) -> String {
        let seen = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let mut text = String::new();
        // Writing to a string cannot fail.
        for (video, stream, at) in &seen.videos {
            let age = at.elapsed().as_millis();
            let _ = write!(text, "{}:{}:{age}:{stream:x},", video.id, video.length_ms);
        }
        for (found, stream, at) in &seen.breaks {
            let age = at.elapsed().as_millis();
            let _ = write!(
                text,
                "{}{}:{}:{age}:{stream:x},",
                if found.placed { '=' } else { '+' },
                found.start_ms,
                found.length_ms
            );
        }
        seen.ad_intervals.describe(&mut text);
        text.pop();
        text
    }
}

fn position(
    breaks: &VecDeque<(Break, u32, Instant)>,
    id: &[u8],
    placed: bool,
    stream: u32,
) -> Option<usize> {
    breaks
        .iter()
        .position(|(known, of, _)| *of == stream && known.placed == placed && known.id == id)
}

fn query_value<'a>(url: &'a str, name: &str) -> Option<&'a str> {
    let value = playback_query(url)?
        .split('&')
        .find_map(|pair| pair.strip_prefix(name));
    value.filter(|value| !value.is_empty())
}

/// A short key of the playback that `url` belongs to (FNV-1a of its `id`), or 0 without one.
fn stream_key(url: &str) -> u32 {
    query_value(url, "id=").map_or(0, |id| {
        id.bytes()
            .fold(0x811c_9dc5_u32, |hash, byte| {
                (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
            })
            .max(1)
    })
}

#[derive(Debug)]
enum State {
    /// Collecting a part header.
    Header,
    /// Collecting a part that is read: its type and the bytes still to come.
    Read(u64, usize),
    /// Passing over a part: bytes still to come.
    Skip(u64),
    Media(Option<u8>, u64),
    /// The sequence broke. Nothing more is read.
    Ended,
}

/// Reads one streaming response.
#[derive(Debug)]
pub struct StreamReader {
    log: VideoLog,
    stream: u32,
    /// The playback the address names (`cpn`), to tell the video from its ads; empty without it.
    playback: String,
    /// The video its last media header named, so each is noted once.
    media: String,
    segments: fluxshield_segments::SegmentReader,
    state: State,
    held: Vec<u8>,
}

impl StreamReader {
    /// A reader for `url`, or `None` when the rule or the request does not ask for one. `held` says
    /// that the loader copies this response anyway.
    pub(crate) fn new(
        option: &str,
        url: &str,
        options: &str,
        held: bool,
        log: &VideoLog,
    ) -> Option<Self> {
        (is_stream_url(url) && (held || Options::parse(options).has(option))).then(|| Self {
            log: log.clone(),
            stream: stream_key(url),
            playback: query_value(url, "cpn=").unwrap_or_default().to_owned(),
            media: String::new(),
            segments: fluxshield_segments::SegmentReader::default(),
            state: State::Header,
            held: Vec::new(),
        })
    }

    pub(crate) fn read(&mut self, mut bytes: &[u8]) {
        while !bytes.is_empty() {
            match self.state {
                State::Ended => return,
                State::Media(key, left) => {
                    let step = usize::try_from(left).unwrap_or(usize::MAX).min(bytes.len());
                    let key_byte = key.unwrap_or(bytes[0]);
                    self.segments
                        .data(key_byte, &bytes[usize::from(key.is_none())..step]);
                    bytes = &bytes[step..];
                    self.state = match left - step as u64 {
                        0 => State::Header,
                        left => State::Media(Some(key_byte), left),
                    };
                }
                State::Skip(left) => {
                    let step = usize::try_from(left).map_or(bytes.len(), |n| n.min(bytes.len()));
                    bytes = &bytes[step..];
                    self.state = match left - step as u64 {
                        0 => State::Header,
                        left => State::Skip(left),
                    };
                }
                State::Read(part, left) => {
                    let step = left.min(bytes.len());
                    self.held.extend_from_slice(&bytes[..step]);
                    bytes = &bytes[step..];
                    self.state = State::Read(part, left - step);
                    if left == step {
                        self.read_part(part);
                        self.next_part();
                    }
                }
                State::Header => {
                    self.held.push(bytes[0]);
                    bytes = &bytes[1..];
                    self.read_header();
                }
            }
        }
    }

    fn read_part(&mut self, part: u64) {
        match part {
            BREAKS_PART => read_breaks(&self.held, &self.log, self.stream),
            ADS_PART => read_ads(&self.held, &self.log, self.stream, &self.playback),
            22 => {
                self.segments
                    .finish(self.held[0], self.stream, &self.playback, &self.log);
            }
            MEDIA_PART => {
                if let Some(id) = self
                    .segments
                    .header(&self.held)
                    .filter(|id| *id != self.media)
                {
                    self.media.clone_from(&id);
                    let video = Video {
                        id,
                        clip: String::new(),
                        length_ms: 0,
                    };
                    self.log.add(video, self.stream);
                }
            }
            _ => {
                if let Some(video) = parse_video(&self.held) {
                    self.log.add(video, self.stream);
                }
            }
        }
    }

    fn next_part(&mut self) {
        self.held.clear();
        self.state = State::Header;
    }

    fn read_header(&mut self) {
        let read = crate::stream_policy::read_part_varint;
        let header =
            read(&self.held, 0).and_then(|(part, at)| Some((part, read(&self.held, at)?.0)));
        let Some((part, size)) = header else {
            if self.held.len() >= MAX_HEADER_BYTES {
                self.state = State::Ended;
            }
            return;
        };
        self.held.clear();
        if (part == MEDIA_PART && (size == 0 || size > MAX_PART_BYTES as u64))
            || (part == 22 && size != 1)
            || (part == 21 && size == 0)
        {
            self.segments.clear();
        }
        self.state = match usize::try_from(size) {
            Ok(1) if part == 22 => State::Read(22, 1),
            Ok(_) if part == 21 && self.segments.active() => State::Media(None, size),
            Ok(0) => State::Header,
            Ok(size)
                if (matches!(part, MEDIA_PART | VIDEO_PART | BREAKS_PART)
                    && size <= MAX_PART_BYTES)
                    || (part == ADS_PART && size <= MAX_ADS_BYTES) =>
            {
                State::Read(part, size)
            }
            _ => State::Skip(size),
        };
    }
}

enum Value<'a> {
    Number(u64),
    Double(f64),
    Bytes(&'a [u8]),
}

/// Reads each field of a message in order. `None` when it is malformed or `each` refuses one.
fn for_each_field<'a>(
    message: &'a [u8],
    mut each: impl FnMut(u64, Value<'a>) -> Option<()>,
) -> Option<()> {
    let mut pos = 0;
    while pos < message.len() {
        let (key, start) = read_varint(message, pos)?;
        let value;
        (value, pos) = match key & 7 {
            0 => {
                let (number, end) = read_varint(message, start)?;
                (Some(Value::Number(number)), end)
            }
            1 => {
                let end = start.checked_add(8)?;
                let bytes = message.get(start..end)?.try_into().ok()?;
                (Some(Value::Double(f64::from_le_bytes(bytes))), end)
            }
            2 => {
                let (size, start) = read_varint(message, start)?;
                let end = start.checked_add(usize::try_from(size).ok()?)?;
                (Some(Value::Bytes(message.get(start..end)?)), end)
            }
            5 => {
                let end = start.checked_add(4)?;
                message.get(start..end)?;
                (None, end)
            }
            _ => return None,
        };
        if let Some(value) = value {
            each(key >> 3, value)?;
        }
    }
    Some(())
}

fn parse_video(message: &[u8]) -> Option<Video> {
    let (mut id, mut clip) = (None, String::new());
    let (mut end_ms, mut ticks, mut timescale) = (0, 0, 0);
    for_each_field(message, |field, value| {
        match (field, value) {
            (1, Value::Bytes(value)) => id = Some(read_id(value)?),
            (3, Value::Number(value)) => end_ms = value,
            (9, Value::Number(value)) => ticks = value,
            (10, Value::Number(value)) => timescale = value,
            (11, Value::Bytes(value)) => clip = read_id(value)?,
            _ => {}
        }
        Some(())
    })?;
    if end_ms == 0 && timescale > 0 {
        end_ms = ticks.checked_mul(1000)? / timescale;
    }
    (1..=MAX_MS).contains(&end_ms).then_some(Video {
        id: id?,
        clip,
        length_ms: end_ms,
    })
}

/// Notes each ad break of a list. One that cannot be read leaves the others.
fn read_breaks(list: &[u8], log: &VideoLog, stream: u32) {
    let mut found = Vec::new();
    let read = for_each_field(list, |field, value| {
        if let (1, Value::Bytes(info)) = (field, value) {
            found.extend(parse_mark(info));
        }
        Some(())
    });
    if read.is_some() {
        for mark in found {
            match mark {
                Mark::Runs(found) => log.add_break(found, stream),
                Mark::Stops(stop) => log.stop_break(&stop, stream),
            }
        }
    }
}

/// Notes where each stitched ad is; its end, once told, counts over an estimate. Only the picture's
/// list places them, and only when the address tells which playback is the video.
fn read_ads(message: &[u8], log: &VideoLog, stream: u32, playback: &str) {
    if playback.is_empty() {
        return;
    }
    let (mut track, mut found) = (0, Vec::new());
    let read = for_each_field(message, |field, value| {
        match (field, value) {
            (1, Value::Bytes(list)) => {
                for_each_field(list, |field, value| {
                    if let (1, Value::Bytes(ad)) = (field, value) {
                        found.extend(parse_ad(ad, playback));
                    }
                    Some(())
                })?;
            }
            (2, Value::Number(value)) => track = value,
            _ => {}
        }
        Some(())
    });
    if read.is_some() && track == 2 {
        for ad in found {
            log.replace_break(ad, stream);
        }
    }
}

/// One entry: a stretch of the timeline (2) and the stretch of the ad that plays there (7), the
/// playback of the ad (5), how long the ad is expected to last (8) and whether it ends here (9). One
/// that ends here needs no forecast.
fn parse_ad(message: &[u8], playback: &str) -> Option<Break> {
    let (mut here, mut inside, mut id) = (None, None, None);
    let (mut expected_ms, mut ends) = (None, false);
    for_each_field(message, |field, value| {
        match (field, value) {
            (2, Value::Bytes(value)) => here = fluxshield_segments::TimeRange::read(value),
            (5, Value::Bytes(value)) => id = Some(read_id(value)?),
            (7, Value::Bytes(value)) => inside = fluxshield_segments::TimeRange::read(value),
            (8, Value::Number(value)) => expected_ms = Some(value),
            (9, Value::Number(value)) => ends = value != 0,
            _ => {}
        }
        Some(())
    })?;
    let (inside, id) = (inside?, id?);
    let start_ms = here?.start_ms.checked_sub(inside.start_ms)?;
    let so_far = inside.start_ms.checked_add(inside.length_ms)?;
    let length_ms = if ends {
        so_far
    } else {
        so_far.max(expected_ms?)
    };
    (id != playback && start_ms <= MAX_MS && (1..=MAX_MS).contains(&length_ms)).then(|| Break {
        id: id.into_bytes(),
        placed: true,
        finished: ends,
        start_ms,
        length_ms,
    })
}

enum Mark {
    Runs(Break),
    Stops(Stop),
}

/// The break of this name is over.
struct Stop {
    id: Vec<u8>,
    ran_ms: Option<u64>,
    /// Where it stopped on the timeline.
    at_ms: Option<u64>,
}

fn parse_mark(info: &[u8]) -> Option<Mark> {
    let (mut cue, mut range) = (None, None);
    for_each_field(info, |field, value| {
        match (field, value) {
            (1, Value::Bytes(value)) => cue = Some(value),
            (4, Value::Bytes(value)) => range = Some(value),
            _ => {}
        }
        Some(())
    })?;
    let (mut kind, mut event, mut id) = (0, 0, Vec::new());
    let (mut length, mut playhead) = (0.0, 0.0);
    for_each_field(cue?, |field, value| {
        match (field, value) {
            (1, Value::Number(value)) => kind = value,
            (2, Value::Number(value)) => event = value,
            (3, Value::Double(value)) => length = value,
            (4, Value::Double(value)) => playhead = value,
            (6, Value::Bytes(value)) => id = value.get(..value.len().min(256))?.to_vec(),
            _ => {}
        }
        Some(())
    })?;
    if kind != 1 || id.is_empty() {
        return None;
    }
    let (mut ticks, mut timescale) = (0, 0);
    for_each_field(range.unwrap_or(&[]), |field, value| {
        match (field, value) {
            (1, Value::Number(value)) => ticks = value,
            (3, Value::Number(value)) => timescale = value,
            _ => {}
        }
        Some(())
    })?;
    let at = (timescale > 0).then_some(ticks as f64 / timescale as f64);
    if event == 3 {
        return Some(Mark::Stops(Stop {
            id,
            ran_ms: to_ms(playhead).filter(|ran| *ran > 0),
            at_ms: at.and_then(to_ms),
        }));
    }
    // An ad break that starts or goes on. A forecast is no break, and clients do not agree on the
    // unit of a range that names none.
    if !matches!(event, 1 | 2) || !(0.0..length).contains(&playhead) {
        return None;
    }
    // The mark can be sent with the break under way: `playhead` is how far into it.
    let start_ms = to_ms(at? - playhead)?;
    let length_ms = to_ms(length).filter(|length| *length > 0)?;
    Some(Mark::Runs(Break {
        id,
        placed: false,
        finished: false,
        start_ms,
        length_ms,
    }))
}

fn to_ms(seconds: f64) -> Option<u64> {
    let ms = (seconds * 1000.0).floor();
    // NaN is in no range.
    (0.0..=MAX_MS as f64).contains(&ms).then_some(ms as u64)
}

fn read_id(value: &[u8]) -> Option<String> {
    let valid = (1..=MAX_ID_BYTES).contains(&value.len())
        && value
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    // Only ASCII gets here.
    valid.then(|| String::from_utf8_lossy(value).into_owned())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    const URL: &str = "https://rr1.googlevideo.com/videoplayback?a=1&sabr=1";

    fn address(query: &str) -> String {
        format!("https://rr1.googlevideo.com/videoplayback?{query}")
    }

    fn varint(mut value: u64) -> Vec<u8> {
        let mut out = Vec::new();
        while value > 127 {
            out.push(value as u8 | 128);
            value >>= 7;
        }
        out.push(value as u8);
        out
    }

    /// A part with the four-byte length form, whatever its size.
    pub(crate) fn part(kind: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![kind, 0xf0];
        out.extend((payload.len() as u32).to_le_bytes());
        out.extend(payload);
        out
    }

    pub(crate) fn video(id: &str, clip: &str, length_ms: u64) -> Vec<u8> {
        let mut out = vec![1 << 3 | 2, id.len() as u8];
        out.extend(id.bytes());
        out.extend([2 << 3 | 2, 2, 8, 1]);
        out.push(3 << 3);
        out.extend(varint(length_ms));
        if !clip.is_empty() {
            out.extend([11 << 3 | 2, clip.len() as u8]);
            out.extend(clip.bytes());
        }
        part(42, &out)
    }

    fn lengths(log: &VideoLog) -> Vec<(String, u64)> {
        let log = log.0.lock().unwrap();
        log.videos
            .iter()
            .map(|(v, ..)| (v.id.clone(), v.length_ms))
            .collect()
    }

    fn reader(log: &VideoLog) -> StreamReader {
        StreamReader::new("ads.read-stream", URL, "", true, log).unwrap()
    }

    /// Two ads before a video, as audio and picture, with media that looks like part headers.
    fn stream() -> Vec<u8> {
        let media = part(21, &[42; 70_000]);
        [
            part(35, &[8, 1]),
            video("adAAAAAAAAA", "one", 15_040),
            part(20, &[8, 0]),
            media.clone(),
            part(22, &[0]),
            video("adAAAAAAAAA", "one", 15_000),
            video("adAAAAAAAAA", "two", 6_000),
            media,
            video("requested00", "", 600_000),
        ]
        .concat()
    }

    #[test]
    fn reads_each_video_once_however_the_stream_is_cut() {
        let bytes = stream();
        for size in [1, 2, 7, 4096, 65_536, bytes.len()] {
            let log = VideoLog::default();
            let mut reader = reader(&log);
            for chunk in bytes.chunks(size) {
                reader.read(chunk);
            }
            assert_eq!(
                lengths(&log),
                [
                    ("adAAAAAAAAA".to_owned(), 15_000),
                    ("adAAAAAAAAA".to_owned(), 6_000),
                    ("requested00".to_owned(), 600_000)
                ],
                "{size}"
            );
            assert!(log.describe().starts_with("adAAAAAAAAA:15000:"));
        }
    }

    #[test]
    fn leaves_out_what_it_cannot_read_and_goes_on() {
        let log = VideoLog::default();
        let mut reader = reader(&log);
        reader.read(&video("bad id", "", 1000));
        reader.read(&video("nolength", "", 0));
        reader.read(&video("toolong", "", 90_000_000));
        reader.read(&part(42, &[10, 50, 1]));
        reader.read(&part(42, &[0; MAX_PART_BYTES + 1]));
        reader.read(&part(42, &[]));
        // The length in ticks, when the server gives it that way.
        let ticks = [
            vec![10, 2, b'a', b'd', 9 << 3],
            varint(90_000),
            vec![10 << 3],
            varint(6_000),
        ];
        reader.read(&part(42, &ticks.concat()));
        assert_eq!(lengths(&log), [("ad".to_owned(), 15_000)]);
    }

    /// A list with one cue point: event, identifier, start in 90 kHz ticks, length and playhead.
    fn cue(kind: u8, event: u8, id: &str, ticks: u64, length: f64, playhead: f64) -> Vec<u8> {
        let bytes = |field: u8, value: &[u8]| {
            [vec![field << 3 | 2, value.len() as u8], value.to_vec()].concat()
        };
        let cue = [
            vec![1 << 3, kind, 2 << 3, event, 3 << 3 | 1],
            length.to_le_bytes().to_vec(),
            vec![4 << 3 | 1],
            playhead.to_le_bytes().to_vec(),
            bytes(6, id.as_bytes()),
        ];
        let range = [vec![1 << 3], varint(ticks), vec![3 << 3], varint(90_000)];
        let info = [
            bytes(1, &cue.concat()),
            vec![2 << 3, 1],
            bytes(4, &range.concat()),
        ];
        part(69, &bytes(1, &info.concat()))
    }

    fn breaks(log: &VideoLog) -> Vec<(u64, u64)> {
        let log = log.0.lock().unwrap();
        log.breaks
            .iter()
            .map(|(b, ..)| (b.start_ms, b.length_ms))
            .collect()
    }

    #[test]
    fn reads_the_breaks_the_server_marks_on_the_timeline() {
        let bytes = [
            video("requested00", "", 600_000),
            cue(1, 1, "first", 9_000_000, 30.0, 0.0),
            part(21, &[69; 9000]),
            // The other track, and the same break told while it plays.
            cue(1, 1, "first", 9_001_800, 29.98, 0.0),
            cue(1, 2, "first", 9_900_000, 30.0, 10.0),
            cue(1, 2, "second", 18_000_000, 15.5, 0.0),
        ]
        .concat();
        for size in [1, 3, 4096, bytes.len()] {
            let log = VideoLog::default();
            let mut reader = reader(&log);
            bytes.chunks(size).for_each(|chunk| reader.read(chunk));
            assert_eq!(breaks(&log), [(100_000, 30_000), (200_000, 15_500)]);
            assert!(log.describe().contains(",+100000:30000:"));
        }
    }

    #[test]
    fn a_name_used_again_elsewhere_is_another_break() {
        let log = VideoLog::default();
        let mut reader = reader(&log);
        reader.read(&cue(1, 1, "one", 9_000_000, 30.0, 0.0));
        reader.read(&cue(1, 1, "one", 900_000, 6.0, 0.0));
        assert_eq!(breaks(&log), [(10_000, 6_000)]);
        for i in 0..MAX_BREAKS + 2 {
            reader.read(&cue(1, 1, &format!("b{i}"), 0, 6.0, 0.0));
        }
        assert_eq!(breaks(&log).len(), MAX_BREAKS);
    }

    #[test]
    fn a_break_that_stops_early_is_as_long_as_it_ran() {
        let log = VideoLog::default();
        let mut reader = reader(&log);
        reader.read(&cue(1, 1, "one", 9_000_000, 30.0, 0.0));
        reader.read(&cue(1, 3, "other", 9_900_000, 30.0, 10.0));
        reader.read(&cue(1, 3, "one", 9_000_000, 30.0, 0.0));
        assert_eq!(breaks(&log), [(100_000, 30_000)]);
        // Without the time it ran, its place on the timeline tells it.
        reader.read(&cue(1, 3, "one", 11_250_000, 30.0, 0.0));
        assert_eq!(breaks(&log), [(100_000, 25_000)]);
        reader.read(&cue(1, 3, "one", 10_800_000, 30.0, 20.0));
        assert_eq!(breaks(&log), [(100_000, 20_000)]);
        reader.read(&cue(1, 3, "one", 13_500_000, 30.0, 50.0));
        assert_eq!(breaks(&log), [(100_000, 20_000)]);
    }

    #[test]
    fn a_stop_uses_the_earlier_of_two_positive_clocks() {
        let log = VideoLog::default();
        let mut reader = reader(&log);
        reader.read(&cue(1, 1, "one", 9_000_000, 30.0, 0.0));
        reader.read(&cue(1, 3, "one", 9_900_000, 30.0, 20.0));
        assert_eq!(breaks(&log), [(100_000, 10_000)]);
    }

    #[test]
    fn a_stop_takes_away_the_ads_placed_after_it() {
        let log = VideoLog::default();
        let url = format!("{URL}&id=abc&cpn=own");
        let mut reader = StreamReader::new("", &url, "", true, &log).unwrap();
        reader.read(&cue(1, 1, "one", 9_000_000, 30.0, 0.0));
        reader.read(&place(2, "a", 100_000, (0, 5000), 10_000, false));
        reader.read(&place(2, "b", 115_000, (0, 5000), 15_000, false));
        reader.read(&place(2, "c", 130_000, (0, 5000), 6000, false));
        reader.read(&cue(1, 3, "one", 9_900_000, 30.0, 10.0));
        let left = [(100_000, 10_000), (100_000, 10_000), (130_000, 6000)];
        let mut found = breaks(&log);
        found.sort_unstable();
        assert_eq!(found, left);
        // Told again, it plays after all.
        reader.read(&place(2, "b", 115_000, (0, 5000), 15_000, false));
        assert_eq!(breaks(&log).len(), 4);
    }

    #[test]
    fn an_ad_that_ends_needs_no_forecast() {
        let log = VideoLog::default();
        let url = format!("{URL}&id=abc&cpn=own");
        let mut reader = StreamReader::new("", &url, "", true, &log).unwrap();
        let without = |ends| {
            let mut bytes = place(2, "a", 65_000, (5000, 3000), 15_000, ends);
            // An unknown field in place of the forecast.
            let at = bytes
                .windows(4)
                .rposition(|w| w == [64, 152, 117, 72])
                .unwrap();
            bytes[at] = 13 << 3;
            bytes
        };
        reader.read(&place(2, "a", 60_000, (0, 5000), 15_000, false));
        reader.read(&without(false));
        assert_eq!(breaks(&log), [(60_000, 15_000)]);
        reader.read(&without(true));
        assert_eq!(breaks(&log), [(60_000, 8000)]);
    }

    fn ebml(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let size = (payload.len() as u16 | 0x4000).to_be_bytes();
        [id, &size, payload].concat()
    }

    /// The start of a segment with `text`, as MP4 and as WebM. The media itself is not told apart.
    fn containers(text: &str) -> [Vec<u8>; 2] {
        let text = format!("Sequence-Number: 7\r\n{text}\r\n\r\n");
        let mut event = vec![0; 4];
        event.extend(b"http://youtube.com/streaming/metadata/segment/102015\0\0");
        event.extend([0; 16]);
        event.extend(text.as_bytes());
        let mut mp4 = b"\0\0\0\x10styp\0\0\0\0\0\0\0\0".to_vec();
        mp4.extend(((event.len() + 8) as u32).to_be_bytes());
        mp4.extend(b"emsg");
        mp4.extend(event);
        mp4.extend(b"\0\0\x10\0moof");
        let tag = [
            ebml(
                &[0x45, 0xa3],
                b"http://youtube.com/streaming/metadata/segment/102015",
            ),
            ebml(&[0x44, 0x87], text.as_bytes()),
        ];
        let tag = ebml(&[0x73, 0x73], &ebml(&[0x67, 0xc8], &tag.concat()));
        let webm = [
            ebml(&[0x1a, 0x45, 0xdf, 0xa3], b"\x42\x86\x81\x01"),
            // The segment leaves its size open.
            vec![0x18, 0x53, 0x80, 0x67, 1, 255, 255, 255, 255, 255, 255, 255],
            ebml(&[0x12, 0x54, 0xc3, 0x67], &tag),
            ebml(&[0x15, 0x49, 0xa9, 0x66], &[0; 40]),
            vec![0x1f, 0x43, 0xb6, 0x75, 1, 255, 255, 255, 255, 255, 255, 255],
            b"Stitched-Video-Id: fake,".to_vec(),
        ];
        [mp4, webm.concat()]
    }

    /// A segment of five seconds of the video `title`, in the four parts that carry it.
    fn segment(key: u8, start: u64, bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut header = vec![8, key, 18, 5];
        header.extend(b"title");
        header.push(88);
        header.extend(varint(start));
        header.push(96);
        header.extend(varint(5000));
        header.push(112);
        header.extend(varint(bytes.len() as u64));
        vec![
            part(20, &header),
            part(21, &[&[key][..], &bytes[..10]].concat()),
            part(21, &[&[key][..], &bytes[10..]].concat()),
            part(22, &[key]),
        ]
    }

    /// The ad intervals after segments `(start, text)` in each container.
    fn intervals(segments: &[(u64, &str)]) -> String {
        let [mp4, webm] = [0, 1].map(|container| {
            let log = VideoLog::default();
            let url = format!("{URL}&id=abc&cpn=own");
            let mut reader = StreamReader::new("", &url, "", true, &log).unwrap();
            for (start, text) in segments {
                reader.read(&segment(1, *start, &containers(text)[container]).concat());
            }
            let text = log.describe();
            let found: Vec<_> = text.split(',').filter(|e| e.starts_with('!')).collect();
            found
                .iter()
                .map(|e| e.split(':').skip(1).take(2).collect::<Vec<_>>().join("+"))
                .collect::<Vec<_>>()
                .join(" ")
        });
        assert_eq!(mp4, webm);
        mp4
    }

    const ONE_AD: &str = "Stitched-Video-Id: other,\r\nStitched-Video-Duration-Us: 5000000,";

    #[test]
    fn segments_tell_their_ads_however_they_interleave() {
        for container in [0, 1] {
            let bytes = &containers(ONE_AD)[container];
            let (a, b, c) = (
                segment(1, 0, bytes),
                segment(2, 5001, bytes),
                segment(3, 11_000, bytes),
            );
            let data: Vec<_> = a
                .iter()
                .zip(&b)
                .flat_map(|(x, y)| [x, y])
                .chain(&c)
                .flatten()
                .copied()
                .collect();
            for size in [1, 7, data.len()] {
                let log = VideoLog::default();
                let mut reader =
                    StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
                for chunk in data.chunks(size) {
                    reader.read(chunk);
                }
                let result = log.describe();
                // Rounding between two segments is no gap; most of a second is.
                assert!(result.contains("!title:0:10001:"), "{result}");
                assert!(result.contains("!title:11000:5000:"));
                assert_eq!(result.matches('!').count(), 2);
            }
        }
    }

    #[test]
    fn unsupported_mp4_versions_and_misplaced_webm_tags_are_ignored() {
        let log = VideoLog::default();
        let mut reader = StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
        let mut mp4 = containers(ONE_AD)[0].clone();
        mp4[24] = 2;
        mp4.splice(28..28, [0; 20]);
        let size = (mp4.len() - 24) as u32;
        mp4[16..20].copy_from_slice(&size.to_be_bytes());
        reader.read(&segment(1, 0, &mp4).concat());
        let stray = [
            ebml(&[0x44, 0x87], ONE_AD.as_bytes()),
            vec![0x1f, 0x43, 0xb6, 0x75, 0x80],
        ]
        .concat();
        reader.read(&segment(2, 0, &stray).concat());
        assert!(!log.describe().contains('!'));
    }

    #[test]
    fn submillisecond_rounding_never_inverts_a_piece() {
        let text = "Stitched-Video-Id: title,ad,\r\nStitched-Video-Duration-Us: 1,2,";
        assert_eq!(intervals(&[(1000, text)]), "");
    }

    #[test]
    fn wrong_offsets_neither_reach_into_the_title_nor_lose_the_ad() {
        let read = |lengths: &str, offsets: &str| {
            let ids = if lengths.matches(',').count() == 2 {
                "title,ad,"
            } else {
                "one,title,ad,"
            };
            intervals(&[(
                1000,
                &format!(
                    "Stitched-Video-Id: {ids}\r\nStitched-Video-Duration-Us: {lengths}\r\n\
                     Stitched-Video-Start-Time-Within-Ad-Us: {offsets}"
                ),
            )])
        };
        // After the title, with one offset missing, with none that can be read.
        for offsets in ["0,2000000,", "0,", "0,2000000,0,", "x,-1,"] {
            assert_eq!(read("2000000,3000000,", offsets), "3000+3000");
        }
        // The ad that opens the segment counts too, and its own offset is before the timeline here.
        assert_eq!(
            read("1000000,1000000,3000000,", "0,0,2000000,"),
            "3000+3000 1000+1000"
        );
        assert_eq!(
            read("1000000,1000000,3000000,", "9000000,0,0,"),
            "3000+3000 1000+1000"
        );
        assert_eq!(
            read("1000000,1000000,3000000,", "400000,0,0,"),
            "3000+3000 600+1400"
        );
    }

    #[test]
    fn random_segments_give_every_ad_and_no_title() {
        let mut seed = 11u32;
        let mut next = |below: usize| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 8) as usize % below
        };
        for _ in 0..4000 {
            let start_us = 20_000_000;
            let mut at = start_us;
            let (mut ids, mut lengths, mut offsets) = (String::new(), String::new(), String::new());
            let (mut ads, mut titles) = (Vec::new(), Vec::new());
            for piece in 0..1 + next(5) {
                let length = [next(3), next(3000), next(900_000)][next(3)];
                let title = next(3) == 0;
                ids += &if title {
                    "title,".to_owned()
                } else {
                    format!("ad{piece},")
                };
                lengths += &format!("{length},");
                // Right, wrong or missing.
                let offset = [0, next(9_000_000)][next(2)];
                if next(12) > 0 {
                    offsets += &format!("{offset},");
                }
                let list = if title { &mut titles } else { &mut ads };
                list.push((at, at + length));
                at += length;
            }
            let text = format!(
                "Stitched-Video-Id: {ids}\r\nStitched-Video-Duration-Us: {lengths}\r\n\
                 Stitched-Video-Start-Time-Within-Ad-Us: {offsets}"
            );
            let found: Vec<(usize, usize)> = intervals(&[(20_000, &text)])
                .split_whitespace()
                .map(|range| {
                    let (start, length) = range.split_once('+').unwrap();
                    let start = start.parse::<usize>().unwrap();
                    (
                        start * 1000,
                        (start + length.parse::<usize>().unwrap()) * 1000,
                    )
                })
                .collect();
            for (start, end) in titles {
                assert!(
                    found
                        .iter()
                        .all(|f| f.1 <= start || end <= f.0 || start == end),
                    "{text}"
                );
            }
            for (start, end) in ads.into_iter().filter(|(start, end)| end - start >= 2000) {
                let (start, end) = (start.next_multiple_of(1000), end / 1000 * 1000);
                assert!(found.iter().any(|f| f.0 <= start && f.1 == end), "{text}");
            }
        }
    }

    #[test]
    fn an_old_forecast_cannot_extend_a_finished_ad() {
        let log = VideoLog::default();
        let url = format!("{URL}&id=abc&cpn=own");
        let mut reader = StreamReader::new("", &url, "", true, &log).unwrap();
        reader.read(&place(2, "a", 65_000, (5000, 3000), 15_000, true));
        reader.read(&place(2, "a", 60_000, (0, 5000), 15_000, false));
        assert_eq!(breaks(&log), [(60_000, 8000)]);
        // Each segment rounds its own start.
        for start in [59_999, 60_001] {
            reader.read(&place(2, "a", start, (0, 5000), 15_000, false));
            assert_eq!(breaks(&log), [(60_000, 8000)]);
        }
        reader.read(&place(2, "a", 90_000, (0, 5000), 15_000, false));
        assert_eq!(breaks(&log), [(90_000, 15_000)]);
    }

    #[test]
    fn a_segment_lists_its_pieces_in_playing_order() {
        // The first of two ads began before this segment, the second goes on after it.
        let two = "Stitched-Video-Id: one,two,\r\nStitched-Video-Cpn: a,b,\r\n\
                   Stitched-Video-Duration-Us: 2000000,9000000,\r\n\
                   Stitched-Video-Start-Time-Within-Ad-Us: 4000000,0,";
        assert_eq!(intervals(&[(20_000, two)]), "22000+3000 16000+6000");
        // The ad ends inside its last segment and the video follows, named by its id or playback.
        let start = "Stitched-Video-Id: other,\r\nStitched-Video-Cpn: a,\r\n\
                     Stitched-Video-Duration-Us: 5000000,\r\n\
                     Stitched-Video-Start-Time-Within-Ad-Us: 0,";
        for ids in ["Stitched-Video-Id: other,title,\r\n", ""] {
            let end = format!(
                "{ids}Stitched-Video-Cpn: a,own,\r\n\
                 Stitched-Video-Duration-Us: 3000000,2000000,\r\n\
                 Stitched-Video-Start-Time-Within-Ad-Us: 5000000,60000000,\r\n\
                 Is-Ad-Break-Finished: true"
            );
            assert_eq!(intervals(&[(0, start), (5000, &end)]), "0+8000");
            // Entered in the middle, its last segment alone still tells where it began.
            assert_eq!(intervals(&[(5000, &end)]), "0+8000");
        }
        // The video first, then an ad.
        let last =
            "Stitched-Video-Id: title,other,\r\nStitched-Video-Duration-Us: 1500000,3500000,";
        assert_eq!(intervals(&[(30_000, last)]), "31500+3500");
    }

    #[test]
    fn an_empty_entry_or_list_does_not_lose_the_ad() {
        let lengths = "Stitched-Video-Duration-Us: 2000000,3000000,";
        let ids = "Stitched-Video-Id: title,ad,";
        for playbacks in ["", ",", ",,", "own,,", ",a,"] {
            let text = format!("{ids}\r\nStitched-Video-Cpn: {playbacks}\r\n{lengths}");
            assert_eq!(intervals(&[(1000, &text)]), "3000+3000", "{playbacks}");
        }
        let text = format!("Stitched-Video-Id: \r\nStitched-Video-Cpn: own,a,\r\n{lengths}");
        assert_eq!(intervals(&[(1000, &text)]), "3000+3000");
    }

    #[test]
    fn a_wrong_offset_never_takes_time_before_the_segment() {
        let read = |ids: &str, lengths: &str, offsets: &str| {
            intervals(&[(
                600_000,
                &format!(
                    "Stitched-Video-Id: {ids}\r\nStitched-Video-Duration-Us: {lengths}\r\n\
                     Stitched-Video-Start-Time-Within-Ad-Us: {offsets}"
                ),
            )])
        };
        assert_eq!(read("ad,", "5000000,", "180000001,"), "600000+5000");
        assert_eq!(read("ad,", "5000000,", "10000000,"), "590000+15000");
        // An empty piece of the title still comes before the ad.
        assert_eq!(
            read("title,ad,", "0,5000000,", "0,10000000,"),
            "600000+5000"
        );
    }

    #[test]
    fn an_element_of_unknown_size_ends_the_reading() {
        let [_, mut webm] = containers(ONE_AD);
        let info = webm
            .windows(4)
            .position(|w| w == [0x15, 0x49, 0xa9, 0x66])
            .unwrap();
        webm.splice(info + 4..info + 6, [0xff]);
        let log = VideoLog::default();
        let mut reader = StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
        reader.read(&segment(1, 0, &webm).concat());
        assert!(!log.describe().contains('!'));
    }

    #[test]
    fn a_segment_that_does_not_settle_its_ads_is_left_out() {
        for text in [
            "Stitched-Video-Id: title,\r\nStitched-Video-Duration-Us: 5000000,",
            "Stitched-Video-Cpn: own,\r\nStitched-Video-Duration-Us: 5000000,",
            "Stitched-Video-Id: other,",
            "Stitched-Video-Duration-Us: 5000000,",
            "Stitched-Video-Id: ,\r\nStitched-Video-Duration-Us: 5000000,",
            "Stitched-Video-Id: other,\r\nStitched-Video-Duration-Us: x,",
            "Stitched-Video-Id: other,\r\nStitched-Video-Duration-Us: 1,2,",
            "Stitched-Video-Id: one,two,\r\nStitched-Video-Cpn: a,\r\nStitched-Video-Duration-Us: 1,2,",
            "",
        ] {
            assert_eq!(intervals(&[(1000, text)]), "", "{text}");
        }
        let log = VideoLog::default();
        // Without the playback of the video, playbacks alone do not tell it from an ad.
        let mut reader = StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
        let playbacks = "Stitched-Video-Cpn: a,\r\nStitched-Video-Duration-Us: 5000000,";
        for bytes in &containers(playbacks) {
            reader.read(&segment(1, 0, bytes).concat());
        }
        for bytes in &containers(ONE_AD) {
            // Another key closes, a piece is missing, or the media comes first.
            let parts = segment(1, 0, bytes);
            reader.read(&parts[..3].concat());
            reader.read(&part(22, &[2]));
            reader.read(&parts[0]);
            reader.read(&parts[2..].concat());
            let media_first = [b"\0\0\0\x08mdat", &bytes[..]].concat();
            reader.read(&segment(1, 0, &media_first).concat());
            // Cut before the first media.
            reader.read(&segment(1, 0, &bytes[..60]).concat());
        }
        assert!(!log.describe().contains('!'), "{}", log.describe());
    }

    #[test]
    fn the_first_segment_can_give_its_start_in_ticks_only() {
        let bytes = &containers(ONE_AD)[0];
        let range = [vec![2 << 3], varint(450_000), vec![3 << 3], varint(90_000)].concat();
        let mut header = vec![8, 1, 18, 5];
        header.extend(b"title");
        header.extend([15 << 3 | 2, range.len() as u8]);
        header.extend(range);
        let log = VideoLog::default();
        let mut reader = StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
        reader.read(&part(20, &header));
        reader.read(&part(21, &[&[1][..], bytes].concat()));
        reader.read(&part(22, &[1]));
        assert!(log.describe().contains("!title:0:5000:"));
    }

    #[test]
    fn damaged_streams_read_the_same_however_they_are_cut() {
        let mut seed = 7u32;
        let mut next = |below: usize| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 8) as usize % below
        };
        let url = format!("{URL}&id=abc&cpn=own");
        let whole = [
            stream(),
            cue(1, 1, "first", 9_000_000, 30.0, 0.0),
            place(2, "a", 65_000, (5000, 5000), 15_000, false),
            segment(1, 0, &containers(ONE_AD)[0]).concat(),
            segment(2, 5000, &containers(ONE_AD)[1]).concat(),
        ];
        for _ in 0..3000 {
            // Without the long media, so that the damage lands on what is read.
            let mut bytes = whole[1..].concat();
            for _ in 0..next(4) {
                let at = next(bytes.len());
                match next(3) {
                    0 => bytes[at] = next(256) as u8,
                    1 => drop(bytes.drain(at..(at + next(20)).min(bytes.len()))),
                    _ => bytes.insert(at, next(256) as u8),
                }
            }
            let mut read = |cut: usize| {
                let log = VideoLog::default();
                let mut reader = StreamReader::new("", &url, "", true, &log).unwrap();
                let mut rest = &bytes[..];
                while !rest.is_empty() {
                    let (piece, after) = rest.split_at((1 + next(cut)).min(rest.len()));
                    reader.read(piece);
                    rest = after;
                }
                // Without the ages.
                let text = log.describe();
                text.split(',')
                    .map(|entry| {
                        let mut fields: Vec<_> = entry.split(':').collect();
                        if fields.len() > 3 {
                            fields.remove(fields.len() - 2);
                        }
                        fields.join(":")
                    })
                    .collect::<Vec<_>>()
            };
            assert_eq!(read(1), read(200));
        }
    }

    /// Part 71 with one ad: where it plays, which part of the ad that is, its expected length.
    fn place(
        track: u8,
        playback: &str,
        at: u64,
        inside: (u64, u64),
        expected: u64,
        ends: bool,
    ) -> Vec<u8> {
        let range = |field: u8, start: u64, length: u64| {
            let range = [
                vec![1 << 3],
                varint(start * 90),
                vec![2 << 3],
                varint(length * 90),
                vec![3 << 3],
                varint(90_000),
            ]
            .concat();
            [vec![field << 3 | 2, range.len() as u8], range].concat()
        };
        let report = [vec![6 << 3 | 2], varint(9000), vec![7; 9000]].concat();
        let ad = [
            range(2, at, inside.1),
            vec![5 << 3 | 2, playback.len() as u8],
            playback.as_bytes().to_vec(),
            report,
            range(7, inside.0, inside.1),
            vec![8 << 3],
            varint(expected),
            vec![9 << 3, u8::from(ends)],
        ]
        .concat();
        let list = [vec![1 << 3 | 2], varint(ad.len() as u64), ad].concat();
        let message = [
            vec![1 << 3 | 2],
            varint(list.len() as u64),
            list,
            vec![2 << 3, track],
        ];
        part(71, &message.concat())
    }

    #[test]
    fn reads_where_the_server_places_each_ad() {
        let log = VideoLog::default();
        let url = format!("{URL}&id=abc&cpn=own");
        let mut reader = StreamReader::new("", &url, "", true, &log).unwrap();
        // The sound does not place it, and the video is no ad.
        reader.read(&place(1, "a", 60_000, (0, 5000), 15_000, false));
        reader.read(&place(2, "own", 60_000, (0, 5000), 15_000, false));
        assert_eq!(breaks(&log), []);
        // Told from its second segment.
        reader.read(&place(2, "a", 65_000, (5000, 5000), 15_000, false));
        reader.read(&place(2, "b", 75_000, (0, 5000), 6000, false));
        assert_eq!(breaks(&log), [(60_000, 15_000), (75_000, 6000)]);
        // It ends before it was expected to, or goes on for longer.
        reader.read(&place(2, "a", 70_000, (10_000, 2500), 15_000, true));
        reader.read(&place(2, "b", 80_000, (5000, 3000), 6000, false));
        assert_eq!(breaks(&log), [(60_000, 12_500), (75_000, 8000)]);
        reader.read(&place(2, "c", 1000, (5000, 3000), 6000, false));
        reader.read(&place(2, "d", 1000, (0, 0), 0, true));
        assert_eq!(breaks(&log).len(), 2);

        let log = VideoLog::default();
        let mut reader = StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
        reader.read(&place(2, "a", 60_000, (0, 5000), 15_000, false));
        assert_eq!(breaks(&log), []);
    }

    /// A media header that names its video.
    fn media(id: &str) -> Vec<u8> {
        let head = vec![1 << 3, 0, 2 << 3 | 2, id.len() as u8];
        part(20, &[head, id.as_bytes().to_vec()].concat())
    }

    #[test]
    fn keeps_what_each_stream_brings_apart() {
        let log = VideoLog::default();
        let open = |id: &str| {
            let url = format!("{URL}&id={id}&rn=1");
            StreamReader::new("ads.read-stream", &url, "", true, &log).unwrap()
        };
        let (mut one, mut two) = (open("o-one"), open("o-two"));
        one.read(&video("videoA00001", "", 600_000));
        one.read(&cue(1, 1, "same", 0, 30.0, 0.0));
        // Of the second only the media was seen, and both go on at once.
        two.read(&media("videoB00002"));
        two.read(&cue(1, 1, "same", 0, 15.0, 0.0));
        one.read(&cue(1, 3, "same", 0, 30.0, 20.0));
        let (a, b) = (
            stream_key(&address("id=o-one")),
            stream_key(&address("sabr=1&id=o-two")),
        );
        assert!(a != b && a != 0 && b != 0);
        let text = log.describe();
        let entries: Vec<Vec<&str>> = text.split(',').map(|e| e.split(':').collect()).collect();
        let found: Vec<_> = entries.iter().map(|e| (e[0], e[1], e[3])).collect();
        let (a, b) = (format!("{a:x}"), format!("{b:x}"));
        assert_eq!(
            found,
            [
                ("videoA00001", "600000", &*a),
                ("videoB00002", "0", &*b),
                ("+0", "20000", &*a),
                ("+0", "15000", &*b)
            ]
        );
        // Its description completes it, and its media does not undo it.
        two.read(&video("videoB00002", "clip", 60_000));
        two.read(&media("videoB00002"));
        open("o-two").read(&media("videoB00002"));
        assert_eq!(lengths(&log)[1], ("videoB00002".to_owned(), 60_000));
        assert_eq!(lengths(&log).len(), 2);
        assert_eq!(stream_key(&address("sabr=1&vid=1&id=")), 0);
        assert_eq!(stream_key(&address("id=a#x")), stream_key(&address("id=a")));
    }

    #[test]
    fn leaves_out_marks_that_are_not_a_break_under_way() {
        let log = VideoLog::default();
        let mut reader = reader(&log);
        reader.read(&cue(2, 1, "slate", 90_000, 5.0, 0.0));
        for event in [0, 3, 4, 5, 6] {
            reader.read(&cue(1, event, "event", 90_000, 5.0, 0.0));
        }
        reader.read(&cue(1, 1, "", 90_000, 5.0, 0.0));
        for length in [0.0, -1.0, f64::NAN, f64::INFINITY, 1e9] {
            reader.read(&cue(1, 1, "length", 90_000, length, 0.0));
        }
        reader.read(&cue(1, 1, "before the start", 90_000, 5.0, 3.0));
        for offset in [-1.0, 5.0, 6.0] {
            reader.read(&cue(1, 2, "invalid", 900_000, 5.0, offset));
        }
        reader.read(&part(69, &[10, 9, 1]));
        assert_eq!(breaks(&log), []);
        assert_eq!(log.describe(), "");
        reader.read(&cue(1, 1, "good", 90_000, 5.0, 0.0));
        assert_eq!(breaks(&log), [(1000, 5000)]);
    }

    /// The caller of the C ABI passes 4096 bytes.
    #[test]
    fn the_longest_answer_fits_the_buffer_of_the_engine() {
        let log = VideoLog::default();
        let url = format!("{URL}&id=o-1");
        let mut reader = StreamReader::new("ads.read-stream", &url, "", true, &log).unwrap();
        for i in 0..MAX_VIDEOS {
            reader.read(&video(&format!("{i:064}"), "", MAX_MS));
        }
        for i in 0..MAX_BREAKS {
            reader.read(&cue(1, 1, &format!("b{i}"), 86_400 * 90_000, 86_400.0, 0.0));
        }
        // Ages of up to ten digits, about four months.
        assert!(log.describe().len() + 48 * 10 <= 4096);
    }

    #[test]
    fn remembers_a_bounded_number_of_videos() {
        let log = VideoLog::default();
        let mut reader = reader(&log);
        for i in 0..MAX_VIDEOS + 3 {
            reader.read(&video(&format!("video{i}"), "", 1000));
        }
        assert_eq!(lengths(&log).len(), MAX_VIDEOS);
        assert_eq!(lengths(&log)[0].0, "video3");
    }

    #[test]
    fn reads_only_streams_that_are_held_or_asked_for() {
        let log = VideoLog::default();
        let made = |url, options, held| {
            StreamReader::new("ads.read-stream", url, options, held, &log).is_some()
        };
        assert!(made(URL, "", true));
        assert!(made(URL, "feed.shorts,ads.read-stream", false));
        assert!(!made(URL, "feed.shorts", false));
        assert!(!made(
            "https://rr1.googlevideo.com/videoplayback?a=1",
            "ads.read-stream",
            true
        ));
        assert!(!made(
            "https://example.com/videoplayback?sabr=1",
            "ads.read-stream",
            true
        ));
    }

    #[test]
    fn a_malformed_or_repeated_line_rejects_the_release() {
        let line = "!vf-stream-videos read if ads.read-stream";
        assert_eq!(parse_rule("||a.test^"), Some(None));
        assert_eq!(parse_rule(line), Some(Some("ads.read-stream".into())));
        for bad in [
            "!vf-stream-videos",
            "!vf-stream-videos read",
            "!vf-stream-videos skip if a.b",
        ] {
            assert_eq!(parse_rule(bad), None, "{bad}");
        }
        assert_eq!(parse_rule(&format!("{line}\n{line}")), None);
    }
}
