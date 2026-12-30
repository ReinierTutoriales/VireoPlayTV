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
//! last.
//!
//! Responses of several videos can overlap, and a cue point does not name its video. The address of a
//! stream does tell one playback from another (`id`), and each media header names its video, so
//! everything read is kept with a key of its stream and the page takes only what came in the stream
//! of the video on screen.
//!
//! The reader walks the part headers as the bytes go by. Media is skipped by its declared length and
//! only a bounded prefix of timed segments is inspected for EMSG. Bytes are never rewritten. Any part it cannot read is left out; a broken
//! sequence ends the reading of that response.
//!
//! Enabled by one line, `!vf-stream-videos read if <option>`, which older engines read as a comment.
//! The option asks for every response; without it only those the loader already holds are read.

mod fluxshield_segments;

use crate::response::Options;
use crate::stream_policy::{is_stream_url, read_varint};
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
        if let Some(at) = position(breaks, &found.id, stream) {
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

    /// A stop can only shorten the break. Prefer the earlier positive end when clocks disagree.
    fn stop_break(&self, stop: &Stop, stream: u32) {
        let breaks = &mut self.0.lock().unwrap_or_else(PoisonError::into_inner).breaks;
        if let Some(at) = position(breaks, &stop.id, stream) {
            let known = &mut breaks[at].0;
            let ran_ms = stop
                .ran_ms
                .into_iter()
                .chain(stop.at_ms.and_then(|at| at.checked_sub(known.start_ms)))
                .filter(|ran| *ran > 0)
                .min();
            known.length_ms = known.length_ms.min(ran_ms.unwrap_or(known.length_ms));
        }
    }

    /// `id:length:age:stream` of each video and `+start:length:age:stream` of each break,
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
                "+{}:{}:{age}:{stream:x},",
                found.start_ms, found.length_ms
            );
        }
        seen.ad_intervals.describe(&mut text);
        text.pop();
        text
    }
}

fn position(breaks: &VecDeque<(Break, u32, Instant)>, id: &[u8], stream: u32) -> Option<usize> {
    breaks
        .iter()
        .position(|(known, of, _)| *of == stream && known.id == id)
}

/// A short key of the playback that `url` belongs to (FNV-1a of its `id`), or 0 without one.
fn stream_key(url: &str) -> u32 {
    let query = url.split_once('?').map_or("", |(_, query)| query);
    let id = query.split('&').find_map(|pair| pair.strip_prefix("id="));
    id.filter(|id| !id.is_empty()).map_or(0, |id| {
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
            22 => {
                self.segments.finish(self.held[0], self.stream, &self.log);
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
                if matches!(part, MEDIA_PART | VIDEO_PART | BREAKS_PART)
                    && size <= MAX_PART_BYTES =>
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

    fn timed(key: u8, start: u64, fields: &str) -> Vec<Vec<u8>> {
        let mut header = vec![8, key, 18, 5];
        header.extend(b"title");
        header.push(88);
        header.extend(varint(start));
        header.push(96);
        header.extend(varint(5000));
        let mut body = vec![0; 4];
        body.extend(b"urn:test\0\0");
        body.extend([0, 0, 3, 232]);
        body.extend([0; 12]);
        body.extend(fields.as_bytes());
        body.extend(b"\r\n\r\n");
        let mut bytes = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        bytes.extend(b"emsg");
        bytes.extend(body);
        bytes.extend(b"\0\0\0\x08moof");
        header.push(112);
        header.extend(varint(bytes.len() as u64));
        vec![
            part(20, &header),
            part(21, &[&[key][..], &bytes[..10]].concat()),
            part(21, &[&[key][..], &bytes[10..]].concat()),
            part(22, &[key]),
        ]
    }

    #[test]
    fn emsg_tracks_interleaved_segments_without_bridging_gaps() {
        let a = timed(1, 0, "Stitched-Video-Id: other");
        let b = timed(2, 5000, "Stitched-Video-Id: other");
        let c = timed(3, 11000, "Stitched-Video-Id: other");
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
            assert!(result.contains("!title:0:10000:"), "{result}");
            assert!(result.contains("!title:11000:5000:"));
            assert_eq!(result.matches('!').count(), 2);
        }
    }

    #[test]
    fn emsg_ends_where_the_ad_does_inside_its_last_segment() {
        let log = VideoLog::default();
        let mut reader = StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
        let ad = "Stitched-Video-Id: other\r\nStitched-Video-Duration-Us: 8000000";
        for start in [0, 5000] {
            reader.read(&timed(1, start, ad).concat());
        }
        assert!(
            log.describe().contains("!title:0:8000:"),
            "{}",
            log.describe()
        );
    }

    #[test]
    fn emsg_ignores_ambiguous_unfinished_and_unrelated_data() {
        let log = VideoLog::default();
        let mut reader = StreamReader::new("", &format!("{URL}&id=abc"), "", true, &log).unwrap();
        for fields in [
            "Stitched-Video-Id: title",
            "Stitched-Video-Id: other\r\nIs-Ad-Break-Finished: true",
            "Stitched-Video-Id: other\r\nStitched-Video-Id: conflict",
            "Stitched-Video-Duration-Us: 5000000",
            "Stitched-Video-Id: other\r\nStitched-Video-Duration-Us: 1000000",
        ] {
            reader.read(&timed(1, 0, fields).concat());
        }
        let parts = timed(1, 0, "Stitched-Video-Id: other");
        reader.read(&parts[..3].concat());
        reader.read(&part(22, &[2]));
        assert!(!log.describe().contains('!'));
        reader.read(&parts[0]);
        reader.read(&parts[2..].concat());
        let mut fake = parts.clone();
        fake[1][11..15].copy_from_slice(b"mdat");
        reader.read(&fake.concat());
        assert!(!log.describe().contains('!'));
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
        let (a, b) = (stream_key("?id=o-one"), stream_key("/x?sabr=1&id=o-two"));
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
        assert_eq!(
            stream_key("https://a.test/videoplayback?sabr=1&vid=1&id="),
            0
        );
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
