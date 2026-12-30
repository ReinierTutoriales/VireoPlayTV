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
}

#[derive(Debug, Default)]
pub(super) struct Pending(Vec<Segment>);

impl Pending {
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
            });
        }
        Some(title)
    }

    pub(super) fn active(&self) -> bool {
        !self.0.is_empty()
    }

    pub(super) fn data(&mut self, key: u8, bytes: &[u8]) {
        if let Some(s) = self.0.iter_mut().find(|s| s.key == key) {
            s.received = s.received.saturating_add(bytes.len() as u64);
            let take = bytes.len().min(MAX_PART_BYTES - s.prefix.len());
            s.prefix.extend_from_slice(&bytes[..take]);
        }
    }

    pub(super) fn finish(&mut self, key: u8, stream: u32, log: &VideoLog) -> Option<()> {
        let index = self.0.iter().position(|s| s.key == key)?;
        let s = self.0.swap_remove(index);
        if stream == 0 || s.size.is_some_and(|size| size != s.received) {
            return None;
        }
        let id = identity(&s.prefix, s.received, s.end - s.start)?;
        if id == s.title {
            return None;
        }
        let mut seen = log
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        seen.ranges.insert(Range {
            stream,
            title: s.title,
            id,
            start: s.start,
            end: s.end,
            at: Instant::now(),
        });
        Some(())
    }
}

fn identity(mut bytes: &[u8], mut remaining: u64, length_ms: u64) -> Option<String> {
    let mut id = None;
    while !bytes.is_empty() {
        let size = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
        let kind = bytes.get(4..8)?;
        if size < 8 || size as u64 > remaining {
            return None;
        }
        if kind == b"mdat" || kind == b"moof" {
            return id;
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
                    if let Some(value) = line.strip_prefix("Stitched-Video-Duration-Us:")
                        && value.trim().parse::<u64>().ok()? < length_ms * 1000
                    {
                        return None;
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
struct Range {
    stream: u32,
    title: String,
    id: String,
    start: u64,
    end: u64,
    at: Instant,
}

#[derive(Debug, Default)]
pub(super) struct Ranges(VecDeque<Range>);

impl Ranges {
    fn insert(&mut self, mut range: Range) {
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
