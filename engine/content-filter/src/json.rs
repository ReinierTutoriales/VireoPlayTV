//! The two JSON tokens that need care, read the same way by every scanner of this module. Each moves
//! `pos` past the token, and returns `None` for text that is not JSON.

/// Scans the string that starts at `pos` and returns its raw contents, escapes included.
#[inline]
pub(crate) fn string<'a>(input: &'a [u8], pos: &mut usize) -> Option<&'a [u8]> {
    if *input.get(*pos)? != b'"' {
        return None;
    }
    *pos += 1;
    let start = *pos;
    loop {
        skip_plain(input, pos);
        match *input.get(*pos)? {
            b'"' => {
                let raw = &input[start..*pos];
                *pos += 1;
                return Some(raw);
            }
            b'\\' => match *input.get(*pos + 1)? {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => *pos += 2,
                b'u' => {
                    let hex = input.get(*pos + 2..*pos + 6)?;
                    if !hex.iter().all(u8::is_ascii_hexdigit) {
                        return None;
                    }
                    *pos += 6;
                }
                _ => return None,
            },
            0x00..=0x1f => return None,
            _ => *pos += 1,
        }
    }
}

/// Moves to the next quote, backslash or control byte, one machine word at a time. Stops early
/// only when less than a word is left, where `string` goes on byte by byte.
#[inline(always)]
fn skip_plain(input: &[u8], pos: &mut usize) {
    const WORD: usize = size_of::<usize>();
    const ONES: usize = usize::MAX / 255;
    const HIGH_BITS: usize = ONES << 7;
    while let Some((word, _)) = input[*pos..].split_first_chunk::<WORD>() {
        let word = usize::from_le_bytes(*word);
        // The lowest high bit set by `x - n & !x` marks the first byte of `x` below `n`.
        let below = |x: usize, n: usize| x.wrapping_sub(ONES * n) & !x;
        let stops =
            (below(word ^ (ONES * 0x22), 1) | below(word ^ (ONES * 0x5c), 1) | below(word, 0x20))
                & HIGH_BITS;
        if stops != 0 {
            *pos += stops.trailing_zeros() as usize / 8;
            return;
        }
        *pos += WORD;
    }
}

pub(crate) fn number(input: &[u8], pos: &mut usize) -> Option<()> {
    if input.get(*pos) == Some(&b'-') {
        *pos += 1;
    }
    if input.get(*pos) == Some(&b'0') {
        *pos += 1;
    } else {
        digits(input, pos)?;
    }
    if input.get(*pos) == Some(&b'.') {
        *pos += 1;
        digits(input, pos)?;
    }
    if matches!(input.get(*pos), Some(b'e' | b'E')) {
        *pos += 1;
        if matches!(input.get(*pos), Some(b'+' | b'-')) {
            *pos += 1;
        }
        digits(input, pos)?;
    }
    Some(())
}

/// At least one digit.
fn digits(input: &[u8], pos: &mut usize) -> Option<()> {
    let start = *pos;
    while matches!(input.get(*pos), Some(b'0'..=b'9')) {
        *pos += 1;
    }
    (*pos > start).then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_scan_stops_where_a_byte_scan_does() {
        // Every byte value at every offset of three words, alone and before a second stop.
        const LEN: usize = 3 * size_of::<usize>();
        for start in 0..size_of::<usize>() {
            for at in start..LEN {
                for byte in 0..=u8::MAX {
                    for filler in [b' ', b'a', 0x7f, 0x80, 0xff] {
                        let mut input = [filler; LEN];
                        input[at] = byte;
                        input[LEN - 1] = b'"';
                        let mut pos = start;
                        skip_plain(&input, &mut pos);
                        let stop = input[start..]
                            .iter()
                            .position(|b| matches!(b, b'"' | b'\\' | 0..=0x1f))
                            .map(|offset| start + offset)
                            .unwrap();
                        let words_end = LEN - (LEN - start) % size_of::<usize>();
                        assert_eq!(pos, stop.min(words_end), "{input:?} from {start}");
                    }
                }
            }
        }
    }

    #[test]
    fn numbers_are_those_of_json() {
        for (text, read) in [
            ("0", 1),
            ("-0.5", 4),
            ("12e+3,", 5),
            ("1.5E2]", 5),
            ("01", 1),
        ] {
            let mut pos = 0;
            assert_eq!(number(text.as_bytes(), &mut pos), Some(()), "{text}");
            assert_eq!(pos, read, "{text}");
        }
        for text in ["", "-", ".5", "1.", "1e", "1e+", "+1", "x"] {
            assert_eq!(number(text.as_bytes(), &mut 0), None, "{text}");
        }
    }
}
