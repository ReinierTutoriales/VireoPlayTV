//! Which parts of a media segment are an ad, by the metadata the segment itself starts with.
//!
//! The server describes a segment with text lines (`Name: value`). In MP4 they come in `emsg` boxes
//! and in WebM in a tag before the first cluster. For ads stitched into the video they hold four
//! lists, one entry for each piece of the segment in playing order: the videos
//! (`Stitched-Video-Id`), their playbacks (`Stitched-Video-Cpn`), how long each lasts from here
//! (`Stitched-Video-Duration-Us`) and how much of it played before (`Stitched-Video-Start-Time-Within-Ad-Us`).
//! Every entry ends with a comma, also the last. The video itself is one more entry.
//!
//! Only MEDIA_HEADER supplies the clock. Only the bytes before the first media are inspected; sample
//! bytes are never searched. See docs/adr/0008 for where this format was read.
use super::{MAX_MS, MAX_PART_BYTES, Value, VideoLog, for_each_field, read_id};
use std::collections::VecDeque;
use std::fmt::Write;
use std::time::Instant;

/// What comes at some place of a container, MP4 or WebM.
#[derive(Debug, PartialEq)]
enum Element {
    /// Its header needs this many bytes.
    More(usize),
    /// A container to look into: bytes of its header.
    Enter(usize),
    /// Bytes of its header and of all of it.
    Whole(usize, usize),
    /// The first media: nothing more to read.
    Media,
    Unreadable,
}

/// Longest piece taken for an ad.
const MAX_AD_MS: u64 = 180_000;

const WEBM_SEGMENT: u64 = 0x1853_8067;
const WEBM_CLUSTER: u64 = 0x1F43_B675;
const WEBM_TAGS: u64 = 0x1254_C367;
const WEBM_TAG: u64 = 0x7373;
const WEBM_SIMPLE_TAG: u64 = 0x67C8;
const WEBM_TAG_STRING: u64 = 0x4487;

/// The box at the start of `bytes`.
fn mp4_box(bytes: &[u8]) -> Element {
    let Some(header) = bytes.first_chunk::<8>() else {
        return Element::More(8);
    };
    if matches!(&header[4..], b"moof" | b"mdat") {
        return Element::Media;
    }
    match u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize {
        size @ 8..=MAX_PART_BYTES => Element::Whole(8, size),
        _ => Element::Unreadable,
    }
}

/// The identifier of the EBML element at the start of `bytes`, and where it ends.
fn webm_element(bytes: &[u8]) -> (u64, Element) {
    let Some(first) = bytes.first() else {
        return (0, Element::More(1));
    };
    let id_bytes = first.leading_zeros() as usize + 1;
    if id_bytes > 4 {
        return (0, Element::Unreadable);
    }
    let Some(size) = bytes.get(id_bytes) else {
        return (0, Element::More(id_bytes + 1));
    };
    let size_bytes = size.leading_zeros() as usize + 1;
    if size_bytes > 8 {
        return (0, Element::Unreadable);
    }
    let header = id_bytes + size_bytes;
    let Some(rest) = bytes.get(id_bytes..header) else {
        return (0, Element::More(header));
    };
    let number = |bytes: &[u8]| bytes.iter().fold(0, |n, b| n << 8 | u64::from(*b));
    let id = number(&bytes[..id_bytes]);
    if id == WEBM_CLUSTER {
        return (id, Element::Media);
    }
    // The segment lasts as long as the file and can leave its size open.
    if id == WEBM_SEGMENT {
        return (id, Element::Enter(header));
    }
    // All bits set means that the size is not known.
    let unknown = (1 << (7 * size_bytes)) - 1;
    let size = number(rest) & unknown;
    let element = match usize::try_from(size) {
        Ok(size) if size as u64 != unknown && size <= MAX_PART_BYTES => {
            Element::Whole(header, header + size)
        }
        _ => Element::Unreadable,
    };
    (id, element)
}

/// An MP4 box starts with its size, far below 16 MB before the media; no EBML element starts with 0.
fn is_webm(bytes: &[u8]) -> bool {
    bytes.first().is_some_and(|b| *b != 0)
}

#[derive(Debug)]
struct Segment {
    key: u8,
    title: String,
    start: u64,
    end: u64,
    size: Option<u64>,
    received: u64,
    prefix: Vec<u8>,
    next: usize,
    sealed: bool,
    /// The prefix ends at the first media, so all before it is here.
    whole: bool,
}

impl Segment {
    // Read only through the header of the first media, even when the pipe splits a box.
    // Still count all bytes so MEDIA_END can verify the size.
    fn feed(&mut self, mut bytes: &[u8]) {
        self.received = self.received.saturating_add(bytes.len() as u64);
        while !self.sealed {
            let ahead = self.prefix.get(self.next..).unwrap_or(&[]);
            let element = if self.prefix.is_empty() {
                Element::More(1)
            } else if is_webm(&self.prefix) {
                webm_element(ahead).1
            } else {
                mp4_box(ahead)
            };
            let target = match element {
                Element::More(size) => self.next + size,
                Element::Enter(header) => {
                    self.next += header;
                    continue;
                }
                Element::Whole(_, size) => {
                    self.next += size;
                    continue;
                }
                Element::Media => {
                    self.whole = true;
                    self.sealed = true;
                    return;
                }
                Element::Unreadable => {
                    self.sealed = true;
                    return;
                }
            };
            if target > MAX_PART_BYTES {
                self.sealed = true;
                return;
            }
            if bytes.is_empty() {
                return;
            }
            let take = bytes.len().min(target - self.prefix.len());
            self.prefix.extend_from_slice(&bytes[..take]);
            bytes = &bytes[take..];
        }
    }
}

#[derive(Debug, Default)]
pub(super) struct SegmentReader(Vec<Segment>);

impl SegmentReader {
    pub(super) fn clear(&mut self) {
        self.0.clear();
    }

    pub(super) fn header(&mut self, message: &[u8]) -> Option<String> {
        let (mut key, mut title, mut start, mut length, mut size) = (None, None, None, None, None);
        let mut range = None;
        let mut usable = true;
        let mut present = 0u32;
        let parsed = for_each_field(message, |field, value| {
            if matches!(field, 1 | 2 | 8 | 11 | 12 | 14 | 15 | 17 | 18) {
                let bit = 1u32 << field;
                if present & bit != 0 {
                    return None;
                }
                present |= bit;
            }
            match (field, value) {
                (1, Value::Number(n)) => key = Some(u8::try_from(n).ok()?),
                (2, Value::Bytes(bytes)) => title = Some(read_id(bytes)?),
                (8 | 17 | 18, Value::Number(n)) if n != 0 => usable = false,
                (11, Value::Number(n)) => start = Some(n),
                (12, Value::Number(n)) => length = Some(n),
                (14, Value::Number(n)) => size = Some(n),
                (15, Value::Bytes(value)) => range = TimeRange::read(value),
                _ => {}
            }
            Some(())
        });
        if parsed.is_none() || key.is_none() {
            self.clear();
            parsed?;
            return title;
        }
        let key = key?;
        self.0.retain(|s| s.key != key);
        let title = title?;
        // The first segment can leave out its start, which is 0; the range in ticks confirms it.
        if let Some(range) = range {
            start = start.or(Some(range.start_ms));
            length = length.or(Some(range.length_ms));
        }
        if let (Some(start), Some(length)) = (start, length)
            && usable
            && self.0.len() < 4
            && (1..=MAX_AD_MS).contains(&length)
            && start <= MAX_MS - length
        {
            self.0.push(Segment {
                key,
                title: title.clone(),
                start,
                end: start + length,
                size,
                received: 0,
                prefix: Vec::new(),
                next: 0,
                sealed: false,
                whole: false,
            });
        }
        Some(title)
    }

    pub(super) fn active(&self) -> bool {
        !self.0.is_empty()
    }

    pub(super) fn data(&mut self, key: u8, bytes: &[u8]) {
        if let Some(s) = self.0.iter_mut().find(|s| s.key == key) {
            s.feed(bytes);
        }
    }

    /// The segment of `key` is complete. `playback` is that of the video, when its address tells it.
    pub(super) fn finish(&mut self, key: u8, stream: u32, playback: &str, log: &VideoLog) {
        let Some(index) = self.0.iter().position(|s| s.key == key) else {
            return;
        };
        let s = self.0.swap_remove(index);
        if stream == 0 || !s.whole || s.size.is_some_and(|size| size != s.received) {
            return;
        }
        let Some(ads) = SegmentText::read(&s.prefix).ads(&s, playback) else {
            return;
        };
        let mut seen = log
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (id, start, end) in ads {
            seen.ad_intervals.insert(AdInterval {
                stream,
                title: s.title.clone(),
                id,
                start,
                end,
                at: Instant::now(),
            });
        }
    }
}

/// A stretch of the timeline: its start and length in ticks, and the ticks of a second.
pub(super) struct TimeRange {
    pub(super) start_ms: u64,
    pub(super) length_ms: u64,
}

impl TimeRange {
    pub(super) fn read(message: &[u8]) -> Option<Self> {
        let (mut start, mut length, mut timescale) = (0u64, None, 0);
        for_each_field(message, |field, value| {
            match (field, value) {
                (1, Value::Number(n)) => start = n,
                (2, Value::Number(n)) => length = Some(n),
                (3, Value::Number(n)) => timescale = n,
                _ => {}
            }
            Some(())
        })?;
        let ms = |ticks: u64| ticks.checked_mul(1000)?.checked_div(timescale);
        Some(Self {
            start_ms: ms(start)?,
            length_ms: ms(length?)?,
        })
    }
}

/// The lists a segment gives about its pieces. A later line replaces an earlier one.
#[derive(Debug, Default)]
struct SegmentText {
    ids: Vec<String>,
    playbacks: Vec<String>,
    lengths_us: Vec<String>,
    before_us: Vec<String>,
}

impl SegmentText {
    fn read(prefix: &[u8]) -> Self {
        let mut text = Self::default();
        if is_webm(prefix) {
            text.read_webm(
                prefix,
                &[WEBM_TAGS, WEBM_TAG, WEBM_SIMPLE_TAG, WEBM_TAG_STRING],
            );
        } else {
            text.read_mp4(prefix);
        }
        text
    }

    fn read_mp4(&mut self, mut bytes: &[u8]) {
        while let Element::Whole(header, size) = mp4_box(bytes) {
            let Some((whole, rest)) = bytes.split_at_checked(size) else {
                return;
            };
            if &whole[4..8] == b"emsg" {
                self.lines(emsg_data(&whole[header..]).unwrap_or(&[]));
            }
            bytes = rest;
        }
    }

    fn read_webm(&mut self, mut bytes: &[u8], path: &[u64]) {
        // Descend only along the metadata path, bounding recursion independently of input.
        let Some((&expected, rest_path)) = path.split_first() else {
            return;
        };
        loop {
            let (id, element) = webm_element(bytes);
            bytes = match element {
                Element::Enter(header) if expected == WEBM_TAGS => &bytes[header..],
                Element::Whole(header, size) => {
                    let Some((whole, rest)) = bytes.split_at_checked(size) else {
                        return;
                    };
                    if id == expected {
                        if rest_path.is_empty() {
                            self.lines(&whole[header..]);
                        } else {
                            self.read_webm(&whole[header..], rest_path);
                        }
                    }
                    rest
                }
                _ => return,
            };
        }
    }

    fn lines(&mut self, text: &[u8]) {
        let text = String::from_utf8_lossy(text);
        for line in text.split("\r\n").take_while(|line| !line.is_empty()) {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            let list = match name {
                "Stitched-Video-Id" => &mut self.ids,
                "Stitched-Video-Cpn" => &mut self.playbacks,
                "Stitched-Video-Duration-Us" => &mut self.lengths_us,
                "Stitched-Video-Start-Time-Within-Ad-Us" => &mut self.before_us,
                _ => continue,
            };
            let value = value.trim();
            let value = value.strip_suffix(',').unwrap_or(value);
            // A line without entries is a list the server did not fill in.
            *list = if value.is_empty() {
                Vec::new()
            } else {
                value
                    .split(',')
                    .map(|entry| entry.trim().to_owned())
                    .collect()
            };
        }
    }

    /// Name, start and end of each ad in the segment `s`, as far as the segment reaches. `None` when the
    /// lists do not agree or do not tell the video from its ads.
    fn ads(&self, s: &Segment, playback: &str) -> Option<Vec<(String, u64, u64)>> {
        let pieces = self.ids.len().max(self.playbacks.len());
        let agree = |list: &[String]| list.is_empty() || list.len() == pieces;
        if pieces == 0
            || self.lengths_us.len() != pieces
            || !agree(&self.ids)
            || !agree(&self.playbacks)
            || (self.ids.is_empty() && playback.is_empty())
        {
            return None;
        }
        let mut ads = Vec::new();
        let (mut at, end) = (s.start * 1000, s.end * 1000);
        for i in 0..pieces {
            let length = self.lengths_us[i].parse::<u64>().ok()?;
            let id = self.ids.get(i);
            let of = self.playbacks.get(i);
            // No piece counts past its segment: the next one tells how it goes on.
            let until = at.saturating_add(length).min(end);
            let video = id.is_some_and(|id| *id == s.title)
                || of.is_some_and(|of| !playback.is_empty() && of == playback);
            if !video && until > at {
                // The place of a playback can be empty.
                let name = read_id(of.filter(|of| !of.is_empty()).or(id)?.as_bytes())?;
                // Only what opens the segment can continue from a previous one: a later offset would
                // reclaim time of the pieces before it. The lengths place the piece without the
                // offsets, so wrong ones only leave the ad starting here.
                let before = (i == 0 && self.before_us.len() == pieces)
                    .then(|| self.before_us[i].parse::<u64>().ok())
                    .flatten()
                    // Longer than any ad: a wrong offset.
                    .filter(|before| *before <= MAX_AD_MS * 1000);
                let start = at.checked_sub(before.unwrap_or(0)).unwrap_or(at);
                let start_ms = start.div_ceil(1000);
                let end_ms = until / 1000;
                if start_ms < end_ms {
                    ads.push((name, start_ms, end_ms));
                }
            }
            at = until;
        }
        Some(ads)
    }
}

/// The text of an event box, after its version, names and times.
fn emsg_data(body: &[u8]) -> Option<&[u8]> {
    let version = body.first().filter(|v| **v <= 1)?;
    let fields = body.get(if *version == 0 { 4 } else { 24 }..)?;
    let mut strings = fields.splitn(3, |b| *b == 0);
    let data = strings.nth(2)?;
    data.get(if *version == 0 { 16 } else { 0 }..)
}

/// How far the end of a segment may be from the start of the next one: a frame or two.
const ROUNDING_MS: u64 = 50;

#[derive(Debug)]
struct AdInterval {
    stream: u32,
    title: String,
    id: String,
    start: u64,
    end: u64,
    at: Instant,
}

#[derive(Debug, Default)]
pub(super) struct AdIntervals(VecDeque<AdInterval>);

impl AdIntervals {
    fn insert(&mut self, mut range: AdInterval) {
        // Merge only continuous coverage of the same ad. Never bridge a gap beyond the rounding of
        // two segments.
        self.0.retain(|r| {
            if r.stream == range.stream
                && r.title == range.title
                && r.id == range.id
                && r.start <= range.end + ROUNDING_MS
                && range.start <= r.end + ROUNDING_MS
            {
                range.start = range.start.min(r.start);
                range.end = range.end.max(r.end);
                return false;
            }
            true
        });
        if self.0.len() == 16 {
            self.0.pop_front();
        }
        self.0.push_back(range);
    }

    pub(super) fn describe(&self, text: &mut String) {
        for r in self.0.iter().rev() {
            let before = text.len();
            let _ = write!(
                text,
                "!{}:{}:{}:{}:{:x},",
                r.title,
                r.start,
                r.end - r.start,
                r.at.elapsed().as_millis(),
                r.stream
            );
            if text.len() > 4096 {
                text.truncate(before);
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stops_copying_at_media_even_across_split_headers() {
        let mut bytes = vec![0; 65536];
        bytes[..8].copy_from_slice(b"\0\0\0\x10styp");
        bytes[16..24].copy_from_slice(b"\0\0\xff\xf0mdat");
        for split in [1, 7, 16, 23, bytes.len()] {
            let mut reader = SegmentReader::default();
            reader.header(&[8, 1, 18, 1, b'v', 88, 0, 96, 10]);
            for piece in bytes.chunks(split) {
                reader.data(1, piece);
            }
            assert_eq!(reader.0[0].prefix.len(), 24);
            assert_eq!(reader.0[0].received, 65536);
        }
    }
}
