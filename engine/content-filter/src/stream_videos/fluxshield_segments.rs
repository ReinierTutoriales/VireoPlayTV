//! Bounded ISO BMFF prefix inspection. Only MEDIA_HEADER supplies the segment clock.
//! Never search arbitrary sample bytes for strings or infer a break from its advertised duration.
use super::{MAX_MS, MAX_PART_BYTES, Value, VideoLog, for_each_field, read_id};
use std::collections::VecDeque;
use std::fmt::Write;
use std::time::Instant;

#[derive(Debug)]
struct Segment {
    key: u8,
    title: String,
    start: u64,
    end: u64,
    size: Option<u64>,
    received: u64,
    prefix: Vec<u8>,
    next_box: usize,
    sealed: bool,
}

impl Segment {
    // Read only through the first fragment header, even when the pipe splits a box.
    // Still count all bytes so MEDIA_END can verify the size.
    fn feed(&mut self, mut bytes: &[u8]) {
        self.received = self.received.saturating_add(bytes.len() as u64);
        while !self.sealed && !bytes.is_empty() {
            let target = self.next_box + 8;
            if target > MAX_PART_BYTES {
                self.sealed = true;
                return;
            }
            let take = bytes.len().min(target - self.prefix.len());
            self.prefix.extend_from_slice(&bytes[..take]);
            bytes = &bytes[take..];
            if self.prefix.len() < target {
                return;
            }
            let header = &self.prefix[self.next_box..];
            let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
            if matches!(&header[4..], b"moof" | b"mdat") || !(8..=MAX_PART_BYTES).contains(&size) {
                self.sealed = true;
                return;
            }
            self.next_box += size;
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
        let mut usable = true;
        let mut present = 0u32;
        let parsed = for_each_field(message, |field, value| {
            if matches!(field, 1 | 2 | 8 | 11 | 12 | 14 | 17 | 18) {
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
        if let (Some(start), Some(length)) = (start, length)
            && usable
            && self.0.len() < 4
            && (1..=180_000).contains(&length)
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
                next_box: 0,
                sealed: false,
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

    pub(super) fn finish(&mut self, key: u8, stream: u32, log: &VideoLog) -> Option<()> {
        let index = self.0.iter().position(|s| s.key == key)?;
        let s = self.0.swap_remove(index);
        if stream == 0 || s.size.is_some_and(|size| size != s.received) {
            return None;
        }
        let (id, declared) = stitched_video_id(&s.prefix, s.received, s.end - s.start)?;
        if id == s.title {
            return None;
        }
        let mut seen = log
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        seen.ad_intervals.insert(AdInterval {
            stream,
            title: s.title,
            id,
            start: s.start,
            end: s.end,
            declared,
            at: Instant::now(),
        });
        Some(())
    }
}

/// The ad a segment belongs to, and how long that ad lasts when an event tells.
fn stitched_video_id(
    mut bytes: &[u8],
    mut remaining: u64,
    length_ms: u64,
) -> Option<(String, Option<u64>)> {
    let mut id = None;
    let mut declared: Option<u64> = None;
    while !bytes.is_empty() {
        let size = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
        let kind = bytes.get(4..8)?;
        if size < 8 || size as u64 > remaining {
            return None;
        }
        if kind == b"mdat" || kind == b"moof" {
            return id.map(|id| (id, declared));
        }
        if kind == b"emsg" {
            let body = bytes.get(8..size)?;
            let fields = match body.get(..4)? {
                [0, 0, 0, 0] => body.get(4..)?,
                [1, 0, 0, 0] => body.get(24..)?,
                _ => return None,
            };
            let mut strings = fields.splitn(3, |b| *b == 0);
            if strings.next()?.is_empty() {
                return None;
            }
            strings.next()?;
            let data = strings.next()?;
            let timing = if body[0] == 0 { data } else { &body[4..] };
            let data = if body[0] == 0 { data.get(16..)? } else { data };
            if timing.get(..4)? == [0; 4] {
                return None;
            }
            if let Ok(text) = std::str::from_utf8(data) {
                for line in text.split("\r\n").take_while(|l| !l.is_empty()) {
                    if let Some(value) = line.strip_prefix("Stitched-Video-Id:") {
                        let next = read_id(value.trim().as_bytes())?;
                        if id.as_ref().is_some_and(|old| old != &next) {
                            return None;
                        }
                        id = Some(next);
                    }
                    if let Some(value) = line.strip_prefix("Stitched-Video-Duration-Us:") {
                        let lasts = value.trim().parse::<u64>().ok()? / 1000;
                        if lasts < length_ms {
                            return None;
                        }
                        declared = Some(declared.map_or(lasts, |known| known.min(lasts)));
                    }
                    if let Some(value) = line.strip_prefix("Is-Ad-Break-Finished:")
                        && !matches!(value.trim(), "0" | "false")
                    {
                        return None;
                    }
                }
            }
        }
        bytes = bytes.get(size..)?;
        remaining -= size as u64;
    }
    None
}

#[derive(Debug)]
struct AdInterval {
    stream: u32,
    title: String,
    id: String,
    start: u64,
    end: u64,
    /// How long the ad lasts by its own events. Its last segment can go on with the video.
    declared: Option<u64>,
    at: Instant,
}

#[derive(Debug, Default)]
pub(super) struct AdIntervals(VecDeque<AdInterval>);

impl AdIntervals {
    fn insert(&mut self, mut range: AdInterval) {
        // Merge only continuous coverage of the same creative. Never bridge a gap.
        self.0.retain(|r| {
            if r.stream == range.stream
                && r.title == range.title
                && r.id == range.id
                && r.start <= range.end
                && range.start <= r.end
            {
                range.start = range.start.min(r.start);
                range.end = range.end.max(r.end);
                range.declared = range.declared.into_iter().chain(r.declared).min();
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
                (r.end - r.start).min(r.declared.unwrap_or(u64::MAX)),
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
