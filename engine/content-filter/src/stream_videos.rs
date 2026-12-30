//! Reads which videos a streaming response carries.
//!
//! The TV player streams through `videoplayback` requests marked `sabr=1`. A response is a sequence
//! of parts: a type, a payload length and the payload. Before the first media of each video and
//! track, one part describes it (type 42): the video it belongs to, its clip and where it ends. An ad
//! joined to the stream by the server is a video of its own there, so this part gives its exact
//! length, which a media header (type 20) does not: that one describes a single segment.
//!
//! The reader walks the part headers as the bytes go by. Media is skipped by its declared length and
//! never copied, and nothing in the stream is changed. Any part it cannot read is left out; a broken
//! sequence ends the reading of that response.
//!
//! Enabled by one line, `!vf-stream-videos read if <option>`, which older engines read as a comment.
//! The option asks for every response; without it only those the loader already holds are read.

use crate::response::Options;
use crate::stream_policy::{is_stream_url, read_varint};
use std::collections::VecDeque;
use std::fmt::Write;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

const RULE_PREFIX: &str = "!vf-stream-videos";
/// Part that describes a video before its media (`FORMAT_INITIALIZATION_METADATA`).
const VIDEO_PART: u64 = 42;
/// Largest description read; real ones are a few hundred bytes.
const MAX_PART_BYTES: usize = 4096;
/// A part header: a type and a length of up to five bytes each.
const MAX_HEADER_BYTES: usize = 10;
/// Videos remembered, oldest out first.
const MAX_VIDEOS: usize = 32;
const MAX_ID_BYTES: usize = 64;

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
    length_ms: u64,
}

/// The videos seen lately, shared by the readers of one filter.
#[derive(Debug, Default, Clone)]
pub(crate) struct VideoLog(Arc<Mutex<VecDeque<(Video, Instant)>>>);

impl VideoLog {
    fn add(&self, video: Video) {
        let mut log = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        // The audio and the picture of a video come apart and can differ by a frame or two. The
        // shorter one never leads past its end.
        if let Some((known, seen)) = log
            .iter_mut()
            .find(|(known, _)| known.id == video.id && known.clip == video.clip)
        {
            known.length_ms = known.length_ms.min(video.length_ms);
            *seen = now;
            return;
        }
        if log.len() == MAX_VIDEOS {
            log.pop_front();
        }
        log.push_back((video, now));
    }

    /// `id:length:age` of each video, in milliseconds, separated by commas.
    pub(crate) fn describe(&self) -> String {
        let log = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let mut text = String::new();
        for (video, seen) in log.iter() {
            let comma = if text.is_empty() { "" } else { "," };
            let age = seen.elapsed().as_millis();
            // Writing to a string cannot fail.
            let _ = write!(text, "{comma}{}:{}:{age}", video.id, video.length_ms);
        }
        text
    }
}

#[derive(Debug)]
enum State {
    /// Collecting a part header.
    Header,
    /// Collecting the description of a video: bytes still to come.
    Video(usize),
    /// Passing over a part: bytes still to come.
    Skip(u64),
    /// The sequence broke. Nothing more is read.
    Ended,
}

/// Reads one streaming response.
#[derive(Debug)]
pub struct StreamReader {
    log: VideoLog,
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
            state: State::Header,
            held: Vec::new(),
        })
    }

    pub(crate) fn read(&mut self, mut bytes: &[u8]) {
        while !bytes.is_empty() {
            match self.state {
                State::Ended => return,
                State::Skip(left) => {
                    let step = usize::try_from(left).map_or(bytes.len(), |n| n.min(bytes.len()));
                    bytes = &bytes[step..];
                    self.state = match left - step as u64 {
                        0 => State::Header,
                        left => State::Skip(left),
                    };
                }
                State::Video(left) => {
                    let step = left.min(bytes.len());
                    self.held.extend_from_slice(&bytes[..step]);
                    bytes = &bytes[step..];
                    self.state = State::Video(left - step);
                    if left == step {
                        if let Some(video) = parse_video(&self.held) {
                            self.log.add(video);
                        }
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
        self.state = match usize::try_from(size) {
            Ok(0) => State::Header,
            Ok(size) if part == VIDEO_PART && size <= MAX_PART_BYTES => State::Video(size),
            _ => State::Skip(size),
        };
    }
}

fn parse_video(message: &[u8]) -> Option<Video> {
    let (mut id, mut clip) = (None, String::new());
    let (mut end_ms, mut ticks, mut timescale) = (0, 0, 0);
    let mut pos = 0;
    while pos < message.len() {
        let (key, start) = read_varint(message, pos)?;
        let (field, wire) = (key >> 3, key & 7);
        pos = match wire {
            0 => {
                let (value, end) = read_varint(message, start)?;
                match field {
                    3 => end_ms = value,
                    9 => ticks = value,
                    10 => timescale = value,
                    _ => {}
                }
                end
            }
            1 => start.checked_add(8)?,
            2 => {
                let (size, start) = read_varint(message, start)?;
                let end = start.checked_add(usize::try_from(size).ok()?)?;
                let value = message.get(start..end)?;
                match field {
                    1 => id = Some(read_id(value)?),
                    11 => clip = read_id(value)?,
                    _ => {}
                }
                end
            }
            5 => start.checked_add(4)?,
            _ => return None,
        };
    }
    if end_ms == 0 && timescale > 0 {
        end_ms = ticks.checked_mul(1000)? / timescale;
    }
    // A day bounds what is a length; the page decides what is an ad.
    (pos == message.len() && (1..=86_400_000).contains(&end_ms)).then_some(Video {
        id: id?,
        clip,
        length_ms: end_ms,
    })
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
        log.iter()
            .map(|(v, _)| (v.id.clone(), v.length_ms))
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
