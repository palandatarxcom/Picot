// ABOUTME: Pure reverse reader for session JSONL history pages.
// ABOUTME: Scans backward in fixed blocks, extracts only small structural
// ABOUTME: fields per line, and materializes only the selected page (or a
// ABOUTME: bounded preview of a single oversized turn).

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fmt;
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

pub const REVERSE_BLOCK_SIZE: usize = 64 * 1024;
const SEGMENT_CHUNK_SIZE: usize = 8192;
const MAX_DEPTH: usize = 200;
const MAX_ID_BYTES: usize = 256;
const MAX_SMALL_FIELD_BYTES: usize = 256;
const MAX_KEY_BYTES: usize = 1024;
const PREVIEW_STRING_TIERS: [usize; 4] = [8192, 1024, 256, 64];
const PREVIEW_MAX_ITEMS: usize = 1024;
const TREE_PREVIEW_CHARS: usize = 200;

/// How a page read starts: from a host-resolved leaf, or from the scan
/// state a previous page handed back. The leaf is never trusted from the
/// wire at this layer; the host resolves it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageStart {
    Leaf(LeafSelection),
    Resume(ScanState),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeafSelection {
    Known(String),
    /// Pi explicitly reported an empty branch (`leafId: null`).
    Null,
    /// No authoritative leaf is known yet; the host must not guess one.
    Unknown,
}

/// Monotonic scan continuation: the next older node must have this id and
/// must start before `scan_offset`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanState {
    pub expected_id: String,
    pub scan_offset: u64,
}

#[derive(Debug, Clone)]
pub struct PageRequest {
    pub start: PageStart,
    pub max_turns: usize,
    pub max_bytes: usize,
    /// Wall-clock bound for the initial node search and between turns.
    /// Expiry during the initial search yields `ScanInProgress` with a
    /// monotonic resume offset; expiry mid-turn finishes the turn.
    pub deadline: Option<Instant>,
    /// Cooperative cancellation checked between lines/turns.
    pub cancel: Option<Arc<AtomicBool>>,
}

/// One UI turn inside a page: `entries[start..end]`, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRange {
    pub start: usize,
    pub end: usize,
    pub user_entry_id: Option<String>,
}

/// Per-turn chain anchor kept by the host window so a newer page can be
/// reverse-read from its own turn boundary instead of rescanning from EOF.
/// `newest_scan_offset` is the exclusive upper byte bound that finds
/// `newest_id`; `oldest_parent_id` is the stable entry id just before the
/// turn for window-continuity validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnAnchor {
    pub newest_id: String,
    pub newest_scan_offset: u64,
    pub oldest_start: u64,
    pub oldest_parent_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PageStats {
    pub bytes_read: u64,
    pub max_buffered: usize,
    pub materialized_bytes: usize,
    pub lines_scanned: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageResult {
    pub entries: Vec<Value>,
    pub turns: Vec<TurnRange>,
    /// Turn anchors of this page's own turns, oldest first.
    pub anchors: Vec<TurnAnchor>,
    pub next: Option<ScanState>,
    pub has_more: bool,
    pub omitted: bool,
    pub stats: PageStats,
}

impl PageResult {
    /// The reader-level wire shape the byte budget is measured against:
    /// entries + turn ranges + continuation + flags, nothing else.
    pub fn response_value(&self) -> Value {
        json!({
            "entries": self.entries,
            "turns": self.turns.iter().map(|turn| json!({
                "start": turn.start,
                "end": turn.end,
                "userEntryId": turn.user_entry_id,
            })).collect::<Vec<_>>(),
            "next": self.next.as_ref().map(|next| json!({
                "expectedId": next.expected_id,
                "scanOffset": next.scan_offset,
            })),
            "hasMore": self.has_more,
            "omitted": self.omitted,
        })
    }

    /// Exact UTF-8 length of `response_value()` serialized compactly.
    pub fn serialized_len(&self) -> usize {
        value_serialized_len(&self.response_value())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageError {
    /// v1 session lines carry no `parentId`; true paging is unsupported.
    UnsupportedV1,
    UnknownLeaf,
    LeafNotFound {
        id: String,
    },
    MissingParent {
        id: String,
    },
    ForwardReference {
        id: String,
    },
    Cycle {
        id: String,
    },
    Duplicate {
        id: String,
    },
    NodeDamaged {
        offset: u64,
        reason: String,
    },
    TruncatedTail {
        offset: u64,
    },
    /// Even the minimal preview of one turn exceeds `max_bytes`.
    BudgetTooSmall,
    Cancelled,
    /// The initial node search outlived its deadline; resume from
    /// (`expected_id`, `scan_offset`) — the offset only ever moves back.
    ScanInProgress {
        expected_id: String,
        scan_offset: u64,
    },
    InvalidRequest(String),
    Io(String),
}

impl fmt::Display for PageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PageError::UnsupportedV1 => write!(f, "v1 session without parent chain is unsupported"),
            PageError::UnknownLeaf => write!(f, "authoritative leaf is unknown"),
            PageError::LeafNotFound { id } => write!(f, "leaf entry {id} not found"),
            PageError::MissingParent { id } => write!(f, "parent entry {id} missing from chain"),
            PageError::ForwardReference { id } => {
                write!(f, "parent entry {id} appears after its child")
            }
            PageError::Cycle { id } => write!(f, "parent chain cycles at entry {id}"),
            PageError::Duplicate { id } => write!(f, "entry id {id} seen twice on the chain"),
            PageError::NodeDamaged { offset, reason } => {
                write!(f, "damaged session node at byte {offset}: {reason}")
            }
            PageError::TruncatedTail { offset } => {
                write!(f, "truncated or damaged session tail at byte {offset}")
            }
            PageError::BudgetTooSmall => write!(f, "byte budget cannot hold even a preview turn"),
            PageError::Cancelled => write!(f, "session page read cancelled"),
            PageError::ScanInProgress {
                expected_id,
                scan_offset,
            } => {
                write!(
                    f,
                    "scan for {expected_id} in progress at byte {scan_offset}"
                )
            }
            PageError::InvalidRequest(message) => write!(f, "invalid page request: {message}"),
            PageError::Io(message) => write!(f, "session page io error: {message}"),
        }
    }
}

impl std::error::Error for PageError {}

fn damaged(offset: u64, reason: impl Into<String>) -> PageError {
    PageError::NodeDamaged {
        offset,
        reason: reason.into(),
    }
}

// ---- counting reader -------------------------------------------------

struct CountingReader<R: Read> {
    inner: R,
    bytes_read: u64,
}

impl<R: Read + Seek> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buf)?;
        self.bytes_read += read as u64;
        Ok(read)
    }
}

impl<R: Read + Seek> Seek for CountingReader<R> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

// ---- byte source over a file segment -------------------------------

trait ByteSource {
    fn next_byte(&mut self) -> Result<Option<u8>, String>;
    /// Consume string-body bytes up to and including the closing quote,
    /// adding the decoded-escaped length (excluding quotes) to `escaped`.
    /// Implementations may bulk-scan; the default decodes char by char.
    fn skip_string_body(&mut self, escaped: &mut usize) -> Result<(), String> {
        loop {
            match self.next_byte()? {
                None => return Err("unterminated string".to_string()),
                Some(b'"') => return Ok(()),
                Some(b'\\') => {
                    let ch = decode_escape_from(self)?;
                    *escaped += escaped_char_len(ch);
                }
                Some(b) if b < 0x20 => return Err("control character in string".to_string()),
                Some(b) if b < 0x80 => *escaped += 1,
                Some(b) => {
                    let ch = decode_utf8_from(self, b)?;
                    *escaped += escaped_char_len(ch);
                }
            }
        }
    }
}

fn decode_hex4_from<S: ByteSource + ?Sized>(src: &mut S) -> Result<u32, String> {
    let mut value: u32 = 0;
    for _ in 0..4 {
        let byte = src
            .next_byte()?
            .ok_or("unterminated unicode escape".to_string())?;
        let digit = (byte as char)
            .to_digit(16)
            .ok_or("bad unicode escape".to_string())?;
        value = value * 16 + digit;
    }
    Ok(value)
}

fn decode_escape_from<S: ByteSource + ?Sized>(src: &mut S) -> Result<char, String> {
    // The backslash has been consumed.
    match src.next_byte()? {
        Some(b'"') => Ok('"'),
        Some(b'\\') => Ok('\\'),
        Some(b'/') => Ok('/'),
        Some(b'b') => Ok('\u{08}'),
        Some(b'f') => Ok('\u{0c}'),
        Some(b'n') => Ok('\n'),
        Some(b'r') => Ok('\r'),
        Some(b't') => Ok('\t'),
        Some(b'u') => {
            let first = decode_hex4_from(src)?;
            if (0xd800..0xdc00).contains(&first) {
                if src.next_byte()? != Some(b'\\') || src.next_byte()? != Some(b'u') {
                    return Err("unpaired surrogate escape".to_string());
                }
                let second = decode_hex4_from(src)?;
                if !(0xdc00..0xe000).contains(&second) {
                    return Err("unpaired surrogate escape".to_string());
                }
                let combined = 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00);
                char::from_u32(combined).ok_or("bad surrogate pair".to_string())
            } else if (0xdc00..0xe000).contains(&first) {
                Err("lone low surrogate escape".to_string())
            } else {
                char::from_u32(first).ok_or("bad unicode escape".to_string())
            }
        }
        _ => Err("bad string escape".to_string()),
    }
}

fn decode_utf8_from<S: ByteSource + ?Sized>(src: &mut S, first: u8) -> Result<char, String> {
    let extra = if first >= 0xf0 {
        3
    } else if first >= 0xe0 {
        2
    } else if first >= 0xc0 {
        1
    } else {
        return Err("bad utf-8 lead byte".to_string());
    };
    let mut bytes = vec![first];
    for _ in 0..extra {
        let next = src
            .next_byte()?
            .ok_or("unterminated utf-8 sequence".to_string())?;
        if !(0x80..0xc0).contains(&next) {
            return Err("bad utf-8 continuation".to_string());
        }
        bytes.push(next);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| "invalid utf-8".to_string())?;
    text.chars()
        .next()
        .ok_or("empty utf-8 sequence".to_string())
}

struct SegmentReader<'a, R: Read + Seek> {
    reader: &'a mut CountingReader<R>,
    end: u64,
    buf: Vec<u8>,
    pos: usize,
    len: usize,
    next_offset: u64,
    exhausted: bool,
}

impl<'a, R: Read + Seek> SegmentReader<'a, R> {
    fn new(reader: &'a mut CountingReader<R>, start: u64, end: u64) -> Result<Self, PageError> {
        reader
            .seek(SeekFrom::Start(start))
            .map_err(|e| PageError::Io(e.to_string()))?;
        Ok(Self {
            reader,
            end,
            buf: vec![0; SEGMENT_CHUNK_SIZE],
            pos: 0,
            len: 0,
            next_offset: start,
            exhausted: start >= end,
        })
    }

    fn refill(&mut self) -> Result<bool, String> {
        if self.exhausted {
            return Ok(false);
        }
        let remaining = (self.end - self.next_offset) as usize;
        let want = remaining.min(self.buf.len());
        let mut filled = 0;
        while filled < want {
            match self.reader.read(&mut self.buf[filled..want]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(e) => return Err(format!("io:{e}")),
            }
        }
        if filled == 0 {
            self.exhausted = true;
            return Ok(false);
        }
        self.pos = 0;
        self.len = filled;
        self.next_offset += filled as u64;
        if self.next_offset >= self.end {
            self.exhausted = true;
        }
        Ok(true)
    }
}

impl<R: Read + Seek> ByteSource for SegmentReader<'_, R> {
    fn next_byte(&mut self) -> Result<Option<u8>, String> {
        if self.pos >= self.len && !self.refill()? {
            return Ok(None);
        }
        let byte = self.buf[self.pos];
        self.pos += 1;
        Ok(Some(byte))
    }

    fn skip_string_body(&mut self, escaped: &mut usize) -> Result<(), String> {
        loop {
            if self.pos >= self.len && !self.refill()? {
                return Err("unterminated string".to_string());
            }
            let slice = &self.buf[self.pos..self.len];
            match slice
                .iter()
                .position(|b| *b == b'"' || *b == b'\\' || *b < 0x20 || *b >= 0x80)
            {
                None => {
                    *escaped += slice.len();
                    self.pos = self.len;
                }
                Some(index) => {
                    *escaped += index;
                    self.pos += index;
                    let byte = self.buf[self.pos];
                    self.pos += 1;
                    match byte {
                        b'"' => return Ok(()),
                        b'\\' => {
                            let ch = decode_escape_from(self)?;
                            *escaped += escaped_char_len(ch);
                        }
                        _ if byte < 0x20 => return Err("control character in string".to_string()),
                        _ => {
                            let ch = decode_utf8_from(self, byte)?;
                            *escaped += escaped_char_len(ch);
                        }
                    }
                }
            }
        }
    }
}

// ---- streaming JSON walker -------------------------------------------

struct Parser<S: ByteSource> {
    src: S,
    peeked: Option<u8>,
}

#[derive(Clone, Copy)]
enum BuildMode {
    Raw,
    Preview { cap_chars: usize },
}

impl<S: ByteSource> Parser<S> {
    fn next_byte(&mut self) -> Result<Option<u8>, String> {
        if let Some(byte) = self.peeked.take() {
            return Ok(Some(byte));
        }
        self.src.next_byte()
    }

    fn peek_byte(&mut self) -> Result<Option<u8>, String> {
        if self.peeked.is_none() {
            self.peeked = self.src.next_byte()?;
        }
        Ok(self.peeked)
    }

    fn skip_ws(&mut self) -> Result<(), String> {
        loop {
            match self.peek_byte()? {
                Some(b' ' | b'\t' | b'\r' | b'\n') => {
                    self.next_byte()?;
                }
                _ => return Ok(()),
            }
        }
    }

    fn expect(&mut self, want: u8) -> Result<(), String> {
        match self.next_byte()? {
            Some(byte) if byte == want => Ok(()),
            other => Err(format!(
                "expected {} got {:?}",
                want as char,
                other.map(|b| b as char)
            )),
        }
    }

    /// Next decoded char inside a string body; `None` at the closing quote.
    /// After the first byte is taken the parser peek is empty, so escapes
    /// and UTF-8 continuations can stream straight from the source.
    fn decode_char(&mut self) -> Result<Option<char>, String> {
        match self.next_byte()? {
            None => Err("unterminated string".to_string()),
            Some(b'"') => Ok(None),
            Some(b'\\') => Ok(Some(decode_escape_from(&mut self.src)?)),
            Some(b) if b < 0x20 => Err("control character in string".to_string()),
            Some(b) if b < 0x80 => Ok(Some(b as char)),
            Some(b) => Ok(Some(decode_utf8_from(&mut self.src, b)?)),
        }
    }

    fn read_string_collected(&mut self, limit: usize) -> Result<(Option<String>, usize), String> {
        // Opening quote already consumed.
        let mut escaped = 2usize;
        let mut collected: Option<Vec<u8>> = Some(Vec::new());
        while let Some(ch) = self.decode_char()? {
            escaped += escaped_char_len(ch);
            if let Some(buf) = &mut collected {
                let mut encoding = [0u8; 4];
                buf.extend_from_slice(ch.encode_utf8(&mut encoding).as_bytes());
                if buf.len() > limit {
                    collected = None;
                }
            }
        }
        let text = match collected {
            Some(bytes) => Some(String::from_utf8(bytes).map_err(|_| "invalid utf-8".to_string())?),
            None => None,
        };
        Ok((text, escaped))
    }

    fn read_string_counted(&mut self) -> Result<usize, String> {
        if self.peeked.is_none() {
            let mut inner = 0usize;
            self.src.skip_string_body(&mut inner)?;
            return Ok(2 + inner);
        }
        let mut escaped = 2usize;
        while let Some(ch) = self.decode_char()? {
            escaped += escaped_char_len(ch);
        }
        Ok(escaped)
    }

    fn read_string_capped(&mut self, cap_chars: usize) -> Result<String, String> {
        let mut text = String::new();
        let mut seen = 0usize;
        loop {
            match self.decode_char()? {
                None => return Ok(text),
                Some(ch) => {
                    if seen == cap_chars {
                        // Discard the remainder of the body in bulk.
                        let mut ignored = 0usize;
                        self.src.skip_string_body(&mut ignored)?;
                        text.push_str("...[preview truncated]");
                        return Ok(text);
                    }
                    text.push(ch);
                    seen += 1;
                }
            }
        }
    }

    fn read_literal_rest(&mut self, rest: &str) -> Result<(), String> {
        for want in rest.bytes() {
            self.expect(want)?;
        }
        Ok(())
    }

    fn read_number_token(&mut self, first: u8) -> Result<String, String> {
        let mut token = Vec::new();
        token.push(first);
        while let Some(b @ (b'-' | b'+' | b'0'..=b'9' | b'.' | b'e' | b'E')) = self.peek_byte()? {
            self.next_byte()?;
            token.push(b);
            if token.len() > 128 {
                return Err("number token too long".to_string());
            }
        }
        String::from_utf8(token).map_err(|_| "bad number".to_string())
    }

    fn skip_value(&mut self, depth: usize) -> Result<usize, String> {
        if depth > MAX_DEPTH {
            return Err("json nesting too deep".to_string());
        }
        self.skip_ws()?;
        match self.next_byte()? {
            Some(b'"') => self.read_string_counted(),
            Some(b'{') => self.skip_object(depth),
            Some(b'[') => self.skip_array(depth),
            Some(b't') => {
                self.read_literal_rest("rue")?;
                Ok(4)
            }
            Some(b'f') => {
                self.read_literal_rest("alse")?;
                Ok(5)
            }
            Some(b'n') => {
                self.read_literal_rest("ull")?;
                Ok(4)
            }
            Some(first @ (b'-' | b'0'..=b'9')) => {
                let token = self.read_number_token(first)?;
                let number: serde_json::Number =
                    serde_json::from_str(&token).map_err(|_| "bad number".to_string())?;
                Ok(number.to_string().len())
            }
            other => Err(format!("unexpected token {:?}", other.map(|b| b as char))),
        }
    }

    fn skip_object(&mut self, depth: usize) -> Result<usize, String> {
        // '{' already consumed.
        let mut size = 2usize;
        let mut count = 0usize;
        self.skip_ws()?;
        if self.peek_byte()? == Some(b'}') {
            self.next_byte()?;
            return Ok(size);
        }
        loop {
            self.skip_ws()?;
            self.expect(b'"')?;
            let key_len = self.read_string_counted()?;
            self.skip_ws()?;
            self.expect(b':')?;
            let value_len = self.skip_value(depth + 1)?;
            if count > 0 {
                size += 1;
            }
            size += key_len + 1 + value_len;
            count += 1;
            self.skip_ws()?;
            match self.next_byte()? {
                Some(b',') => continue,
                Some(b'}') => return Ok(size),
                other => {
                    return Err(format!(
                        "expected ',' or '}}' got {:?}",
                        other.map(|b| b as char)
                    ))
                }
            }
        }
    }

    fn skip_array(&mut self, depth: usize) -> Result<usize, String> {
        let mut size = 2usize;
        let mut count = 0usize;
        self.skip_ws()?;
        if self.peek_byte()? == Some(b']') {
            self.next_byte()?;
            return Ok(size);
        }
        loop {
            let value_len = self.skip_value(depth + 1)?;
            if count > 0 {
                size += 1;
            }
            size += value_len;
            count += 1;
            self.skip_ws()?;
            match self.next_byte()? {
                Some(b',') => continue,
                Some(b']') => return Ok(size),
                other => {
                    return Err(format!(
                        "expected ',' or ']' got {:?}",
                        other.map(|b| b as char)
                    ))
                }
            }
        }
    }

    /// Read a string-or-other field. Returns `(collected, serialized_len)`;
    /// a non-string field yields `None` and is fully consumed.
    fn read_string_field(&mut self, limit: usize) -> Result<(Option<String>, usize), String> {
        self.skip_ws()?;
        if self.peek_byte()? == Some(b'"') {
            self.next_byte()?;
            return self.read_string_collected(limit);
        }
        let len = self.skip_value(2)?;
        Ok((None, len))
    }

    /// Stream a JSON string into a bounded first-line preview summary. Any
    /// other value is skipped with its exact serialized length; the rest of
    /// a huge string body is bulk-skipped once the preview is settled.
    fn read_text_field_value(&mut self) -> Result<(Option<TextFieldValue>, usize), String> {
        self.skip_ws()?;
        if self.peek_byte()? != Some(b'"') {
            return Ok((None, self.skip_value(2)?));
        }
        self.next_byte()?;
        let mut field = TextFieldValue::default();
        let mut escaped = 2usize;
        loop {
            if field.state.done {
                let mut rest = 0usize;
                self.src.skip_string_body(&mut rest)?;
                escaped += rest;
                break;
            }
            match self.decode_char()? {
                None => break,
                Some(ch) => {
                    escaped += escaped_char_len(ch);
                    field.push_char(ch);
                }
            }
        }
        Ok((Some(field), escaped))
    }

    fn build_value(&mut self, mode: BuildMode, depth: usize) -> Result<Value, String> {
        if depth > MAX_DEPTH {
            return Err("json nesting too deep".to_string());
        }
        self.skip_ws()?;
        match self.next_byte()? {
            Some(b'"') => {
                let cap = match mode {
                    BuildMode::Raw => usize::MAX,
                    BuildMode::Preview { cap_chars } => cap_chars,
                };
                Ok(Value::String(self.read_string_capped(cap)?))
            }
            Some(b'{') => {
                let mut map = serde_json::Map::new();
                let mut truncated = false;
                self.skip_ws()?;
                if self.peek_byte()? == Some(b'}') {
                    self.next_byte()?;
                    return Ok(Value::Object(map));
                }
                loop {
                    self.skip_ws()?;
                    self.expect(b'"')?;
                    let (key, _) = self.read_string_collected(MAX_KEY_BYTES)?;
                    self.skip_ws()?;
                    self.expect(b':')?;
                    let over_cap =
                        matches!(mode, BuildMode::Preview { .. }) && map.len() >= PREVIEW_MAX_ITEMS;
                    if over_cap {
                        truncated = true;
                        self.skip_value(depth + 1)?;
                    } else {
                        let value = self.build_value(mode, depth + 1)?;
                        if let Some(key) = key {
                            map.insert(key, value);
                        }
                    }
                    self.skip_ws()?;
                    match self.next_byte()? {
                        Some(b',') => continue,
                        Some(b'}') => break,
                        other => {
                            return Err(format!(
                                "expected ',' or '}}' got {:?}",
                                other.map(|b| b as char)
                            ))
                        }
                    }
                }
                if truncated {
                    map.insert("previewTruncated".to_string(), Value::Bool(true));
                }
                Ok(Value::Object(map))
            }
            Some(b'[') => {
                let mut items = Vec::new();
                let mut truncated = false;
                self.skip_ws()?;
                if self.peek_byte()? == Some(b']') {
                    self.next_byte()?;
                    return Ok(Value::Array(items));
                }
                loop {
                    let over_cap = matches!(mode, BuildMode::Preview { .. })
                        && items.len() >= PREVIEW_MAX_ITEMS;
                    if over_cap {
                        truncated = true;
                        self.skip_value(depth + 1)?;
                    } else {
                        items.push(self.build_value(mode, depth + 1)?);
                    }
                    self.skip_ws()?;
                    match self.next_byte()? {
                        Some(b',') => continue,
                        Some(b']') => break,
                        other => {
                            return Err(format!(
                                "expected ',' or ']' got {:?}",
                                other.map(|b| b as char)
                            ))
                        }
                    }
                }
                if truncated {
                    items.push(Value::String("...[preview truncated]".to_string()));
                }
                Ok(Value::Array(items))
            }
            Some(b't') => {
                self.read_literal_rest("rue")?;
                Ok(Value::Bool(true))
            }
            Some(b'f') => {
                self.read_literal_rest("alse")?;
                Ok(Value::Bool(false))
            }
            Some(b'n') => {
                self.read_literal_rest("ull")?;
                Ok(Value::Null)
            }
            Some(first @ (b'-' | b'0'..=b'9')) => {
                let token = self.read_number_token(first)?;
                let number: serde_json::Number =
                    serde_json::from_str(&token).map_err(|_| "bad number".to_string())?;
                Ok(Value::Number(number))
            }
            other => Err(format!("unexpected token {:?}", other.map(|b| b as char))),
        }
    }

    fn ensure_trailing_end(&mut self) -> Result<(), String> {
        self.skip_ws()?;
        match self.next_byte()? {
            None => Ok(()),
            Some(_) => Err("trailing bytes after json value".to_string()),
        }
    }
}

// ---- line metadata ----------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParentState {
    Missing,
    Null,
    Some(String),
    Bad,
}

#[derive(Debug, Clone)]
// Tool association fields are extracted for the host pairing step
// (Task 2); Task 1 keeps them on the metadata record.
#[allow(dead_code)]
struct Meta {
    id: String,
    parent: ParentState,
    type_name: Option<String>,
    role: Option<String>,
    tool_call_id: Option<String>,
    tool_call_ids: Vec<String>,
    stop_reason: Option<String>,
    text_preview: String,
    has_text: bool,
    has_image: bool,
    start: u64,
    end: u64,
    serialized_len: usize,
}

impl Meta {
    fn is_user(&self) -> bool {
        self.type_name.as_deref() == Some("message") && self.role.as_deref() == Some("user")
    }
}

#[derive(Default)]
struct MetaBuilder {
    id: Option<String>,
    id_bad: bool,
    parent: Option<ParentState>,
    type_name: Option<String>,
    role: Option<String>,
    tool_call_id: Option<String>,
    tool_call_ids: Vec<String>,
    stop_reason: Option<String>,
    text: TextPreviewState,
    has_image: bool,
}

/// Streaming first-line preview state shared by message-level text (string
/// content or joined text blocks). Keeps at most 200 chars plus pending
/// trailing whitespace; never grows with the input.
#[derive(Debug, Clone, Default)]
struct TextPreviewState {
    preview: String,
    pending: String,
    preview_chars: usize,
    pending_chars: usize,
    started: bool,
    done: bool,
    has_non_ws: bool,
}

impl TextPreviewState {
    fn push_char(&mut self, ch: char) {
        if !ch.is_whitespace() {
            self.has_non_ws = true;
        }
        if self.done {
            return;
        }
        if ch == '\n' {
            if self.started {
                self.pending.clear();
                self.pending_chars = 0;
                self.done = true;
            }
            return;
        }
        if !self.started {
            if ch.is_whitespace() {
                return;
            }
            self.started = true;
            self.preview.push(ch);
            self.preview_chars += 1;
            if self.preview_chars >= TREE_PREVIEW_CHARS {
                self.done = true;
            }
            return;
        }
        if ch.is_whitespace() {
            let remaining =
                TREE_PREVIEW_CHARS.saturating_sub(self.preview_chars + self.pending_chars);
            if remaining > 0 {
                self.pending.push(ch);
                self.pending_chars += 1;
            }
            return;
        }
        self.flush_pending();
        if self.preview_chars < TREE_PREVIEW_CHARS {
            self.preview.push(ch);
            self.preview_chars += 1;
        }
        if self.preview_chars >= TREE_PREVIEW_CHARS {
            self.done = true;
        }
    }

    fn flush_pending(&mut self) {
        if self.pending_chars > 0 {
            self.preview.push_str(&self.pending);
            self.preview_chars += self.pending_chars;
            self.pending.clear();
            self.pending_chars = 0;
        }
    }

    /// Merge one parsed text string (string content or a text block).
    /// Block fields may arrive out of order, so the text is summarized first
    /// and merged once its block type is known.
    fn apply_field(&mut self, field: &TextFieldValue) {
        if self.done {
            if field.has_non_ws {
                self.has_non_ws = true;
            }
            return;
        }
        if !self.started {
            if !field.has_non_ws {
                return;
            }
            self.preview = field.state.preview.clone();
            self.pending = field.state.pending.clone();
            self.preview_chars = field.state.preview_chars;
            self.pending_chars = field.state.pending_chars;
            self.started = field.state.started;
            self.done = field.state.done;
            self.has_non_ws = true;
            return;
        }
        for ch in field.raw_head.chars() {
            self.push_char(ch);
            if self.done {
                break;
            }
        }
        if !self.done && field.beyond_head {
            if field.has_non_ws {
                self.flush_pending();
                if self.preview_chars >= TREE_PREVIEW_CHARS {
                    self.done = true;
                }
            } else if field.has_newline {
                self.pending.clear();
                self.pending_chars = 0;
                self.done = true;
            }
        }
        if field.has_non_ws {
            self.has_non_ws = true;
        }
    }
}

#[derive(Debug, Clone, Default)]
struct TextFieldValue {
    state: TextPreviewState,
    raw_head: String,
    raw_chars: usize,
    beyond_head: bool,
    has_newline: bool,
    has_non_ws: bool,
}

impl TextFieldValue {
    fn push_char(&mut self, ch: char) {
        if !ch.is_whitespace() {
            self.has_non_ws = true;
        }
        if ch == '\n' {
            self.has_newline = true;
        }
        if self.raw_chars < TREE_PREVIEW_CHARS {
            self.raw_head.push(ch);
            self.raw_chars += 1;
        } else {
            self.beyond_head = true;
        }
        self.state.push_char(ch);
    }
}

fn parse_meta_with_parser<S: ByteSource>(
    parser: &mut Parser<S>,
    start: u64,
    end: u64,
) -> Result<Option<Meta>, String> {
    parser.skip_ws()?;
    match parser.peek_byte()? {
        None => return Ok(None),
        Some(b'{') => {
            parser.next_byte()?;
        }
        Some(_) => return Err("session entry is not an object".to_string()),
    }
    let mut builder = MetaBuilder::default();
    let mut size = 2usize;
    let mut fields = 0usize;
    parser.skip_ws()?;
    if parser.peek_byte()? != Some(b'}') {
        loop {
            parser.skip_ws()?;
            parser.expect(b'"')?;
            let (key, key_len) = parser.read_string_collected(MAX_KEY_BYTES)?;
            parser.skip_ws()?;
            parser.expect(b':')?;
            let value_len = match key.as_deref() {
                Some("id") => {
                    let (value, len) = parser.read_string_field(MAX_ID_BYTES)?;
                    match value {
                        Some(id) => builder.id = Some(id),
                        None => builder.id_bad = true,
                    }
                    len
                }
                Some("parentId") => {
                    parser.skip_ws()?;
                    if parser.peek_byte()? == Some(b'n') {
                        parser.next_byte()?;
                        parser.read_literal_rest("ull")?;
                        builder.parent = Some(ParentState::Null);
                        4
                    } else {
                        let (value, len) = parser.read_string_field(MAX_ID_BYTES)?;
                        builder.parent = Some(match value {
                            Some(parent) => ParentState::Some(parent),
                            None => ParentState::Bad,
                        });
                        len
                    }
                }
                Some("type") => {
                    let (value, len) = parser.read_string_field(MAX_SMALL_FIELD_BYTES)?;
                    builder.type_name = value;
                    len
                }
                Some("message") => walk_message(parser, &mut builder)?,
                _ => parser.skip_value(1)?,
            };
            if fields > 0 {
                size += 1;
            }
            size += key_len + 1 + value_len;
            fields += 1;
            parser.skip_ws()?;
            match parser.next_byte()? {
                Some(b',') => continue,
                Some(b'}') => break,
                other => {
                    return Err(format!(
                        "expected ',' or '}}' got {:?}",
                        other.map(|b| b as char)
                    ))
                }
            }
        }
    } else {
        parser.next_byte()?;
    }
    parser.ensure_trailing_end()?;
    let id = match builder.id {
        Some(id) if !builder.id_bad => id,
        _ => return Err("missing or invalid entry id".to_string()),
    };
    let parent = builder.parent.unwrap_or(ParentState::Missing);
    if parent == ParentState::Bad {
        return Err("invalid parentId".to_string());
    }
    Ok(Some(Meta {
        id,
        parent,
        type_name: builder.type_name,
        role: builder.role,
        tool_call_id: builder.tool_call_id,
        tool_call_ids: builder.tool_call_ids,
        stop_reason: builder.stop_reason,
        text_preview: builder.text.preview,
        has_text: builder.text.has_non_ws,
        has_image: builder.has_image,
        start,
        end,
        serialized_len: size,
    }))
}

fn walk_message<S: ByteSource>(
    parser: &mut Parser<S>,
    builder: &mut MetaBuilder,
) -> Result<usize, String> {
    parser.skip_ws()?;
    if parser.peek_byte()? != Some(b'{') {
        return parser.skip_value(1);
    }
    parser.next_byte()?;
    let mut size = 2usize;
    let mut fields = 0usize;
    parser.skip_ws()?;
    if parser.peek_byte()? == Some(b'}') {
        parser.next_byte()?;
        return Ok(size);
    }
    loop {
        parser.skip_ws()?;
        parser.expect(b'"')?;
        let (key, key_len) = parser.read_string_collected(MAX_KEY_BYTES)?;
        parser.skip_ws()?;
        parser.expect(b':')?;
        let value_len = match key.as_deref() {
            Some("role") => {
                let (value, len) = parser.read_string_field(MAX_SMALL_FIELD_BYTES)?;
                builder.role = value;
                len
            }
            Some("toolCallId") => {
                let (value, len) = parser.read_string_field(MAX_ID_BYTES)?;
                builder.tool_call_id = value;
                len
            }
            Some("stopReason") => {
                let (value, len) = parser.read_string_field(MAX_SMALL_FIELD_BYTES)?;
                builder.stop_reason = value;
                len
            }
            Some("content") => walk_content(parser, builder)?,
            _ => parser.skip_value(2)?,
        };
        if fields > 0 {
            size += 1;
        }
        size += key_len + 1 + value_len;
        fields += 1;
        parser.skip_ws()?;
        match parser.next_byte()? {
            Some(b',') => continue,
            Some(b'}') => return Ok(size),
            other => {
                return Err(format!(
                    "expected ',' or '}}' got {:?}",
                    other.map(|b| b as char)
                ))
            }
        }
    }
}

fn walk_content<S: ByteSource>(
    parser: &mut Parser<S>,
    builder: &mut MetaBuilder,
) -> Result<usize, String> {
    parser.skip_ws()?;
    if parser.peek_byte()? != Some(b'[') {
        let (field, len) = parser.read_text_field_value()?;
        if let Some(field) = field {
            builder.text.apply_field(&field);
        }
        return Ok(len);
    }
    parser.next_byte()?;
    let mut size = 2usize;
    let mut items = 0usize;
    parser.skip_ws()?;
    if parser.peek_byte()? == Some(b']') {
        parser.next_byte()?;
        return Ok(size);
    }
    loop {
        let item_len = walk_content_item(parser, builder)?;
        if items > 0 {
            size += 1;
        }
        size += item_len;
        items += 1;
        parser.skip_ws()?;
        match parser.next_byte()? {
            Some(b',') => continue,
            Some(b']') => return Ok(size),
            other => {
                return Err(format!(
                    "expected ',' or ']' got {:?}",
                    other.map(|b| b as char)
                ))
            }
        }
    }
}

fn walk_content_item<S: ByteSource>(
    parser: &mut Parser<S>,
    builder: &mut MetaBuilder,
) -> Result<usize, String> {
    parser.skip_ws()?;
    if parser.peek_byte()? != Some(b'{') {
        return parser.skip_value(3);
    }
    parser.next_byte()?;
    let mut size = 2usize;
    let mut fields = 0usize;
    let mut item_type: Option<String> = None;
    let mut item_id: Option<String> = None;
    let mut item_text: Option<TextFieldValue> = None;
    parser.skip_ws()?;
    if parser.peek_byte()? == Some(b'}') {
        parser.next_byte()?;
        return Ok(size);
    }
    loop {
        parser.skip_ws()?;
        parser.expect(b'"')?;
        let (key, key_len) = parser.read_string_collected(MAX_KEY_BYTES)?;
        parser.skip_ws()?;
        parser.expect(b':')?;
        let value_len = match key.as_deref() {
            Some("type") => {
                let (value, len) = parser.read_string_field(MAX_SMALL_FIELD_BYTES)?;
                item_type = value;
                len
            }
            Some("id") => {
                let (value, len) = parser.read_string_field(MAX_ID_BYTES)?;
                item_id = value;
                len
            }
            Some("text") => {
                let (value, len) = parser.read_text_field_value()?;
                item_text = value;
                len
            }
            _ => parser.skip_value(4)?,
        };
        if fields > 0 {
            size += 1;
        }
        size += key_len + 1 + value_len;
        fields += 1;
        parser.skip_ws()?;
        match parser.next_byte()? {
            Some(b',') => continue,
            Some(b'}') => break,
            other => {
                return Err(format!(
                    "expected ',' or '}}' got {:?}",
                    other.map(|b| b as char)
                ))
            }
        }
    }
    match item_type.as_deref() {
        Some("text") => {
            if let Some(field) = item_text {
                builder.text.apply_field(&field);
            }
        }
        Some("image") => builder.has_image = true,
        Some("toolCall") => {
            if let Some(id) = item_id {
                builder.tool_call_ids.push(id);
            }
        }
        _ => {}
    }
    Ok(size)
}

// ---- reverse / forward line scanners ----------------------------------

struct RevScanner {
    buf: Vec<u8>,
    buf_start: u64,
    buf_len: usize,
    scan_pos: u64,
    line_end: u64,
    done: bool,
}

impl RevScanner {
    fn new<R: Read + Seek>(
        reader: &mut CountingReader<R>,
        scan_end: u64,
        file_len: u64,
    ) -> Result<Self, PageError> {
        let mut line_end = scan_end;
        if scan_end == file_len && file_len > 0 {
            // A trailing LF belongs to the last line, not to a phantom
            // empty line after it.
            reader
                .seek(SeekFrom::Start(file_len - 1))
                .map_err(|e| PageError::Io(e.to_string()))?;
            let mut last = [0u8; 1];
            reader
                .read_exact(&mut last)
                .map_err(|e| PageError::Io(e.to_string()))?;
            if last[0] == b'\n' {
                line_end = file_len - 1;
            }
        }
        Ok(Self {
            buf: vec![0; REVERSE_BLOCK_SIZE],
            buf_start: 0,
            buf_len: 0,
            scan_pos: line_end,
            line_end,
            done: scan_end == 0,
        })
    }

    fn load_ending_at<R: Read + Seek>(
        &mut self,
        reader: &mut CountingReader<R>,
        end: u64,
    ) -> Result<(), PageError> {
        let start = end.saturating_sub(REVERSE_BLOCK_SIZE as u64);
        let len = (end - start) as usize;
        reader
            .seek(SeekFrom::Start(start))
            .map_err(|e| PageError::Io(e.to_string()))?;
        reader
            .read_exact(&mut self.buf[..len])
            .map_err(|e| PageError::Io(e.to_string()))?;
        self.buf_start = start;
        self.buf_len = len;
        Ok(())
    }

    fn next_range<R: Read + Seek>(
        &mut self,
        reader: &mut CountingReader<R>,
    ) -> Result<Option<(u64, u64)>, PageError> {
        if self.done {
            return Ok(None);
        }
        loop {
            let covers = self.buf_len > 0
                && self.scan_pos >= self.buf_start
                && self.scan_pos <= self.buf_start + self.buf_len as u64;
            if !covers {
                self.load_ending_at(reader, self.scan_pos)?;
            }
            let search_end = (self.scan_pos - self.buf_start) as usize;
            if let Some(rel) = self.buf[..search_end].iter().rposition(|b| *b == b'\n') {
                let lf = self.buf_start + rel as u64;
                let range = (lf + 1, self.line_end);
                self.line_end = lf;
                self.scan_pos = lf;
                return Ok(Some(range));
            }
            if self.buf_start == 0 {
                let range = (0, self.line_end);
                self.done = true;
                self.line_end = 0;
                self.scan_pos = 0;
                return Ok(Some(range));
            }
            self.scan_pos = self.buf_start;
            self.load_ending_at(reader, self.scan_pos)?;
        }
    }
}

struct FwdScanner {
    buf: Vec<u8>,
    buf_start: u64,
    pos: usize,
    len: usize,
    line_start: u64,
    end: u64,
    done: bool,
}

impl FwdScanner {
    fn new(start: u64, end: u64) -> Self {
        Self {
            buf: vec![0; REVERSE_BLOCK_SIZE],
            buf_start: start,
            pos: 0,
            len: 0,
            line_start: start,
            end,
            done: start >= end,
        }
    }

    fn next_range<R: Read + Seek>(
        &mut self,
        reader: &mut CountingReader<R>,
    ) -> Result<Option<(u64, u64)>, PageError> {
        if self.done {
            return Ok(None);
        }
        loop {
            if self.pos >= self.len {
                let remaining = self.end - self.buf_start - self.len as u64;
                if remaining == 0 {
                    self.done = true;
                    if self.line_start < self.end {
                        let range = (self.line_start, self.end);
                        self.line_start = self.end;
                        return Ok(Some(range));
                    }
                    return Ok(None);
                }
                let load_start = self.buf_start + self.len as u64;
                let want = (remaining as usize).min(self.buf.len());
                reader
                    .seek(SeekFrom::Start(load_start))
                    .map_err(|e| PageError::Io(e.to_string()))?;
                reader
                    .read_exact(&mut self.buf[..want])
                    .map_err(|e| PageError::Io(e.to_string()))?;
                self.buf_start = load_start;
                self.pos = 0;
                self.len = want;
            }
            let slice = &self.buf[self.pos..self.len];
            match slice.iter().position(|b| *b == b'\n') {
                Some(rel) => {
                    let lf_abs = self.buf_start + (self.pos + rel) as u64;
                    let range = (self.line_start, lf_abs);
                    self.pos += rel + 1;
                    self.line_start = lf_abs + 1;
                    return Ok(Some(range));
                }
                None => {
                    self.pos = self.len;
                }
            }
        }
    }
}

// ---- line-level helpers -----------------------------------------------

fn map_line_error(
    reason: String,
    start: u64,
    end: u64,
    file_len: u64,
    _file_ends_lf: bool,
) -> PageError {
    if let Some(io) = reason.strip_prefix("io:") {
        return PageError::Io(io.to_string());
    }
    // A parse failure on the line that runs to EOF without its LF is a
    // half-written tail; the same failure on a terminated line is a
    // damaged node. Callers only reach EOF ranges from an initial scan.
    if end == file_len {
        PageError::TruncatedTail { offset: start }
    } else {
        damaged(start, reason)
    }
}
fn parse_meta_at<R: Read + Seek>(
    reader: &mut CountingReader<R>,
    start: u64,
    end: u64,
    file_len: u64,
    file_ends_lf: bool,
) -> Result<Option<Meta>, PageError> {
    let segment = SegmentReader::new(reader, start, end)?;
    let mut parser = Parser {
        src: segment,
        peeked: None,
    };
    parse_meta_with_parser(&mut parser, start, end)
        .map_err(|reason| map_line_error(reason, start, end, file_len, file_ends_lf))
}

fn build_value_at<R: Read + Seek>(
    reader: &mut CountingReader<R>,
    meta: &Meta,
    mode: BuildMode,
    file_len: u64,
    file_ends_lf: bool,
) -> Result<Value, PageError> {
    let segment = SegmentReader::new(reader, meta.start, meta.end)?;
    let mut parser = Parser {
        src: segment,
        peeked: None,
    };
    let value = parser
        .build_value(mode, 0)
        .map_err(|reason| map_line_error(reason, meta.start, meta.end, file_len, file_ends_lf))?;
    parser
        .ensure_trailing_end()
        .map_err(|reason| map_line_error(reason, meta.start, meta.end, file_len, file_ends_lf))?;
    Ok(value)
}

/// Preview projection mirroring the bounded transcript shrink: oversized
/// image data becomes a text placeholder, other oversized `data` strings
/// are emptied and flagged.
fn preview_project(value: &Value, cap: usize) -> Value {
    match value {
        Value::String(_) => value.clone(),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| preview_project(item, cap))
                .collect(),
        ),
        Value::Object(map) => {
            let is_image = map.get("type").and_then(Value::as_str) == Some("image");
            let data_too_large = map
                .get("data")
                .and_then(Value::as_str)
                .is_some_and(|data| data.len() > cap);
            if is_image && data_too_large {
                return json!({
                    "type": "text",
                    "text": "[image omitted in preview: original data too large to send]"
                });
            }
            let mut out = serde_json::Map::new();
            for (key, item) in map {
                if key == "data" && item.as_str().is_some_and(|data| data.len() > cap) {
                    out.insert(key.clone(), Value::String(String::new()));
                    out.insert("previewTruncated".to_string(), Value::Bool(true));
                    continue;
                }
                out.insert(key.clone(), preview_project(item, cap));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn minimal_entry(meta: &Meta) -> Value {
    let mut entry = json!({
        "id": meta.id,
        "type": meta.type_name.clone().unwrap_or_else(|| "message".to_string()),
        "parentId": match &meta.parent {
            ParentState::Some(parent) => json!(parent),
            _ => Value::Null,
        },
    });
    let object = entry.as_object_mut().expect("entry object");
    if meta.type_name.as_deref() == Some("message") {
        let mut message = json!({
            "role": meta.role.clone().unwrap_or_else(|| "user".to_string()),
            "content": "[preview: entry too large to send in full]"
        });
        if let Some(tool_call_id) = &meta.tool_call_id {
            message.as_object_mut().expect("message object").insert(
                "toolCallId".to_string(),
                Value::String(tool_call_id.clone()),
            );
        }
        object.insert("message".to_string(), message);
    }
    entry
}

// ---- chain walking ------------------------------------------------------

enum SelectedTurn {
    Raw {
        metas_newest_first: Vec<Meta>,
    },
    Preview {
        values_oldest_first: Vec<Value>,
        metas_newest_first: Vec<Meta>,
    },
}

impl SelectedTurn {
    fn user_entry_id(&self) -> Option<String> {
        match self {
            SelectedTurn::Raw { metas_newest_first }
            | SelectedTurn::Preview {
                metas_newest_first, ..
            } => metas_newest_first
                .iter()
                .rev()
                .find(|meta| meta.is_user())
                .map(|meta| meta.id.clone()),
        }
    }
}

/// Metadata-only selection of one page: the same whole-turn/byte fitting
/// `read_session_page` uses, without materializing any entry value. A single
/// turn that cannot fit is returned as `oversized` for the caller to preview.
struct MetaPage {
    /// Selected turns, newest first; each turn's metas are newest first.
    turns: Vec<Vec<Meta>>,
    oversized: Option<Vec<Meta>>,
    /// Anchors of the selected turns (or the oversized turn), newest first.
    anchors_newest_first: Vec<TurnAnchor>,
    next: Option<ScanState>,
    has_more: bool,
}

fn meta_turn_shape(metas_newest_first: &[Meta]) -> (usize, Vec<usize>, Option<String>) {
    let user_entry_id = metas_newest_first
        .iter()
        .rev()
        .find(|meta| meta.is_user())
        .map(|meta| meta.id.clone());
    let sizes = metas_newest_first
        .iter()
        .rev()
        .map(|meta| meta.serialized_len)
        .collect();
    (metas_newest_first.len(), sizes, user_entry_id)
}

/// Serialized length of a page made of `selected` turns (newest first) plus
/// an optional older `extra` turn, matching `skeleton_len` + entry sizes.
fn page_total_len(
    selected: &[Vec<Meta>],
    extra: Option<&[Meta]>,
    next: &Option<ScanState>,
    has_more: bool,
    omitted: bool,
) -> usize {
    let mut turn_values = Vec::new();
    let mut sizes: Vec<usize> = Vec::new();
    let mut offset = 0usize;
    let push_turn = |metas: &[Meta],
                     turn_values: &mut Vec<Value>,
                     sizes: &mut Vec<usize>,
                     offset: &mut usize| {
        let (count, turn_sizes, user_entry_id) = meta_turn_shape(metas);
        turn_values.push(turn_value(*offset, *offset + count, &user_entry_id));
        sizes.extend(turn_sizes);
        *offset += count;
    };
    if let Some(extra) = extra {
        push_turn(extra, &mut turn_values, &mut sizes, &mut offset);
    }
    for metas in selected.iter().rev() {
        push_turn(metas, &mut turn_values, &mut sizes, &mut offset);
    }
    skeleton_len(&turn_values, next, has_more, omitted) - 2 + entries_array_len(&sizes)
}

/// Select one page's turns by metadata only. Shared by the materializing
/// page read and the metadata-only locate walk.
#[allow(clippy::too_many_arguments)]
fn scan_meta_page<R: Read + Seek>(
    counted: &mut CountingReader<R>,
    start: &PageStart,
    file_len: u64,
    file_ends_lf: bool,
    max_turns: usize,
    max_bytes: usize,
    deadline: Option<Instant>,
    cancel: Option<Arc<AtomicBool>>,
    stats: &mut PageStats,
    probe_id: Option<&str>,
    probe_seen: &mut bool,
) -> Result<MetaPage, PageError> {
    let (mut expected, mut bound, mut context) = match start {
        PageStart::Leaf(LeafSelection::Unknown) => return Err(PageError::UnknownLeaf),
        PageStart::Leaf(LeafSelection::Null) => {
            return Ok(MetaPage {
                turns: Vec::new(),
                oversized: None,
                anchors_newest_first: Vec::new(),
                next: None,
                has_more: false,
            })
        }
        PageStart::Leaf(LeafSelection::Known(id)) => {
            if id.is_empty() {
                return Err(PageError::InvalidRequest("leaf id is empty".to_string()));
            }
            (id.clone(), file_len, MissingContext::Leaf)
        }
        PageStart::Resume(scan) => {
            if scan.expected_id.is_empty() {
                return Err(PageError::InvalidRequest(
                    "scan expectedId is empty".to_string(),
                ));
            }
            if scan.scan_offset > file_len {
                return Err(PageError::MissingParent {
                    id: scan.expected_id.clone(),
                });
            }
            (
                scan.expected_id.clone(),
                scan.scan_offset,
                MissingContext::ResumeOrSubsequent,
            )
        }
    };
    let mut chain_seen: HashSet<String> = HashSet::new();
    let mut turns: Vec<Vec<Meta>> = Vec::new();
    let mut oversized: Option<Vec<Meta>> = None;
    let mut anchors_newest_first: Vec<TurnAnchor> = Vec::new();
    let mut first_collect = true;
    while turns.len() < max_turns {
        if cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Relaxed))
        {
            return Err(PageError::Cancelled);
        }
        if !turns.is_empty() && deadline.is_some_and(|limit| Instant::now() >= limit) {
            break;
        }
        let turn_newest_id = expected.clone();
        let turn_scan_offset = bound;
        let metas = collect_turn(
            counted,
            expected.clone(),
            bound,
            file_len,
            file_ends_lf,
            &mut chain_seen,
            stats,
            context,
            deadline,
            cancel.clone(),
            first_collect,
            probe_id,
            probe_seen,
        )?;
        first_collect = false;
        let turn_oldest = metas.last().expect("non-empty turn").clone();
        let turn_anchor = TurnAnchor {
            newest_id: turn_newest_id,
            newest_scan_offset: turn_scan_offset,
            oldest_start: turn_oldest.start,
            oldest_parent_id: match &turn_oldest.parent {
                ParentState::Some(parent) => Some(parent.clone()),
                _ => None,
            },
        };
        let (candidate_next, candidate_has_more) = next_state_from(&turn_oldest);
        let total = page_total_len(
            &turns,
            Some(&metas),
            &candidate_next,
            candidate_has_more,
            false,
        );
        if total <= max_bytes {
            let reached_root = !candidate_has_more;
            turns.push(metas);
            anchors_newest_first.push(turn_anchor);
            if reached_root {
                break;
            }
            match &turn_oldest.parent {
                ParentState::Some(parent) => {
                    expected = parent.clone();
                    bound = turn_oldest.start;
                    context = MissingContext::ResumeOrSubsequent;
                }
                _ => break,
            }
            continue;
        }
        if !turns.is_empty() {
            // Atomic turn fit: this turn waits for the next page.
            break;
        }
        // Single oversized turn: handled as a bounded preview by the caller.
        oversized = Some(metas);
        anchors_newest_first.push(turn_anchor);
        break;
    }
    let (next, has_more) = match oversized.as_ref() {
        Some(metas) => next_state_from(metas.last().expect("non-empty turn")),
        None => match turns.last() {
            Some(metas) => next_state_from(metas.last().expect("non-empty turn")),
            None => (None, false),
        },
    };
    Ok(MetaPage {
        turns,
        oversized,
        anchors_newest_first,
        next,
        has_more,
    })
}

#[allow(clippy::too_many_arguments)]
fn find_node<R: Read + Seek>(
    reader: &mut CountingReader<R>,
    expected: &str,
    scan_end: u64,
    file_len: u64,
    file_ends_lf: bool,
    chain_seen: &HashSet<String>,
    stats: &mut PageStats,
    deadline: Option<Instant>,
    cancel: Option<&AtomicBool>,
    probe_id: Option<&str>,
    probe_seen: &mut bool,
) -> Result<Option<Meta>, PageError> {
    let mut scanner = RevScanner::new(reader, scan_end, file_len)?;
    let mut local_seen: HashSet<String> = HashSet::new();
    while let Some((start, end)) = scanner.next_range(reader)? {
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err(PageError::Cancelled);
        }
        if deadline.is_some_and(|limit| Instant::now() >= limit) {
            // Resume bound is the end of the line just yielded but not yet
            // parsed: rescanning from there re-includes it, and the bound
            // only ever moves backward.
            return Err(PageError::ScanInProgress {
                expected_id: expected.to_string(),
                scan_offset: end,
            });
        }
        if start == end {
            continue;
        }
        let meta = match parse_meta_at(reader, start, end, file_len, file_ends_lf)? {
            Some(meta) => meta,
            None => continue,
        };
        stats.lines_scanned += 1;
        if probe_id.is_some_and(|probe| meta.id == probe) {
            *probe_seen = true;
        }
        if !local_seen.insert(meta.id.clone()) {
            return Err(PageError::Duplicate { id: meta.id });
        }
        if meta.id == expected && meta.type_name.as_deref() == Some("session") && start == 0 {
            return Err(damaged(start, "expected parent is the session header"));
        }
        if meta.id != expected {
            if chain_seen.contains(&meta.id) {
                return Err(PageError::Duplicate { id: meta.id });
            }
            continue;
        }
        if meta.parent == ParentState::Missing {
            return Err(PageError::UnsupportedV1);
        }
        return Ok(Some(meta));
    }
    Ok(None)
}

fn exists_after<R: Read + Seek>(
    reader: &mut CountingReader<R>,
    expected: &str,
    from: u64,
    file_len: u64,
    file_ends_lf: bool,
) -> Result<bool, PageError> {
    let mut scanner = FwdScanner::new(from, file_len);
    while let Some((start, end)) = scanner.next_range(reader)? {
        let meta = parse_meta_at(reader, start, end, file_len, file_ends_lf)?;
        if let Some(meta) = meta {
            if meta.id == expected {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MissingContext {
    Leaf,
    ResumeOrSubsequent,
}

#[allow(clippy::too_many_arguments)]
fn collect_turn<R: Read + Seek>(
    reader: &mut CountingReader<R>,
    mut expected: String,
    mut bound: u64,
    file_len: u64,
    file_ends_lf: bool,
    chain_seen: &mut HashSet<String>,
    stats: &mut PageStats,
    context: MissingContext,
    deadline: Option<Instant>,
    cancel: Option<Arc<AtomicBool>>,
    allow_progress: bool,
    probe_id: Option<&str>,
    probe_seen: &mut bool,
) -> Result<Vec<Meta>, PageError> {
    let mut metas_newest_first: Vec<Meta> = Vec::new();
    loop {
        if cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Relaxed))
        {
            return Err(PageError::Cancelled);
        }
        if chain_seen.contains(&expected) {
            return Err(PageError::Cycle { id: expected });
        }
        let found = find_node(
            reader,
            &expected,
            bound,
            file_len,
            file_ends_lf,
            chain_seen,
            stats,
            if metas_newest_first.is_empty() && allow_progress {
                deadline
            } else {
                None
            },
            cancel.as_deref(),
            probe_id,
            probe_seen,
        )?;
        let Some(meta) = found else {
            if metas_newest_first.is_empty() && context == MissingContext::Leaf {
                return Err(PageError::LeafNotFound { id: expected });
            }
            if metas_newest_first.is_empty() {
                if exists_after(reader, &expected, bound, file_len, file_ends_lf)? {
                    return Err(PageError::ForwardReference { id: expected });
                }
                return Err(PageError::MissingParent { id: expected });
            }
            // A collected node's parent is absent below it.
            let oldest = metas_newest_first.last().expect("turn non-empty");
            if exists_after(reader, &expected, oldest.end, file_len, file_ends_lf)? {
                return Err(PageError::ForwardReference { id: expected });
            }
            return Err(PageError::MissingParent { id: expected });
        };
        let is_user = meta.is_user();
        let parent = meta.parent.clone();
        let start = meta.start;
        chain_seen.insert(meta.id.clone());
        metas_newest_first.push(meta);
        if is_user {
            return Ok(metas_newest_first);
        }
        match parent {
            ParentState::Null => return Ok(metas_newest_first),
            ParentState::Some(next) => {
                expected = next;
                bound = start;
            }
            ParentState::Missing => return Err(PageError::UnsupportedV1),
            ParentState::Bad => {
                return Err(damaged(start, "invalid parentId"));
            }
        }
    }
}

fn turn_value(start: usize, end: usize, user_entry_id: &Option<String>) -> Value {
    json!({"start": start, "end": end, "userEntryId": user_entry_id})
}

fn skeleton_len(
    turn_values: &[Value],
    next: &Option<ScanState>,
    has_more: bool,
    omitted: bool,
) -> usize {
    let skeleton = json!({
        "entries": [],
        "turns": turn_values,
        "next": next.as_ref().map(|next| json!({
            "expectedId": next.expected_id,
            "scanOffset": next.scan_offset,
        })),
        "hasMore": has_more,
        "omitted": omitted,
    });
    value_serialized_len(&skeleton)
}

fn entries_array_len(sizes: &[usize]) -> usize {
    if sizes.is_empty() {
        2
    } else {
        2 + sizes.iter().sum::<usize>() + (sizes.len() - 1)
    }
}

fn next_state_from(oldest: &Meta) -> (Option<ScanState>, bool) {
    match &oldest.parent {
        ParentState::Some(parent) => (
            Some(ScanState {
                expected_id: parent.clone(),
                scan_offset: oldest.start,
            }),
            true,
        ),
        _ => (None, false),
    }
}

/// Cold-read leaf: the id of the last valid non-header entry, scanning
/// backward and skipping lines that fail to parse (e.g. a half-written
/// tail). `None` when the file holds only the header. The caller still
/// walks the real chain from this id, so a damaged ancestor surfaces as
/// a typed reader error rather than being hidden here.
pub(crate) fn cold_leaf<R: Read + Seek>(reader: &mut R) -> Result<Option<String>, PageError> {
    let file_len = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| PageError::Io(e.to_string()))?;
    if file_len == 0 {
        return Ok(None);
    }
    let mut counted = CountingReader {
        inner: reader,
        bytes_read: 0,
    };
    let file_ends_lf = {
        counted
            .seek(SeekFrom::Start(file_len - 1))
            .map_err(|e| PageError::Io(e.to_string()))?;
        let mut last = [0u8; 1];
        counted
            .read_exact(&mut last)
            .map_err(|e| PageError::Io(e.to_string()))?;
        last[0] == b'\n'
    };
    let mut scanner = RevScanner::new(&mut counted, file_len, file_len)?;
    while let Some((start, end)) = scanner.next_range(&mut counted)? {
        if start == end {
            continue;
        }
        match parse_meta_at(&mut counted, start, end, file_len, file_ends_lf) {
            Ok(Some(meta)) => {
                if meta.type_name.as_deref() == Some("session") {
                    return Ok(None);
                }
                return Ok(Some(meta.id));
            }
            Ok(None) => continue,
            Err(PageError::Io(message)) => return Err(PageError::Io(message)),
            Err(_) => continue,
        }
    }
    Ok(None)
}

/// Whether any entry with `id` exists in the file (used to distinguish a
/// locate target on another branch from one that is absent entirely).
#[cfg(test)]
pub(crate) fn entry_present<R: Read + Seek>(reader: &mut R, id: &str) -> Result<bool, PageError> {
    let file_len = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| PageError::Io(e.to_string()))?;
    if file_len == 0 {
        return Ok(false);
    }
    let mut counted = CountingReader {
        inner: reader,
        bytes_read: 0,
    };
    let file_ends_lf = file_ends_with_lf(&mut counted, file_len)?;
    entry_present_before(&mut counted, id, file_len, file_len, file_ends_lf)
}

/// Whether any line in `[0, scan_end]` carries `id`. Parse errors are
/// tolerated (a damaged unrelated line cannot hide the target) while I/O
/// errors surface.
fn entry_present_before<R: Read + Seek>(
    counted: &mut CountingReader<R>,
    id: &str,
    scan_end: u64,
    file_len: u64,
    file_ends_lf: bool,
) -> Result<bool, PageError> {
    let mut scanner = RevScanner::new(counted, scan_end, file_len)?;
    while let Some((start, end)) = scanner.next_range(counted)? {
        if start == end {
            continue;
        }
        match parse_meta_at(counted, start, end, file_len, file_ends_lf) {
            Ok(Some(meta)) if meta.id == id => return Ok(true),
            Ok(_) => continue,
            Err(PageError::Io(message)) => return Err(PageError::Io(message)),
            Err(_) => continue,
        }
    }
    Ok(false)
}

/// Read one page of whole UI turns ending at the leaf (or resuming from a
/// prior page's scan state), oldest entry first. `reader` must be an
/// already-validated open session file; header/workspace validation is
/// the caller's job. Never emits a resumable continuation for a broken
/// or incomplete chain: those are typed errors.
pub fn read_session_page<R: Read + Seek>(
    reader: &mut R,
    request: &PageRequest,
) -> Result<PageResult, PageError> {
    if request.max_turns == 0 {
        return Err(PageError::InvalidRequest(
            "maxTurns must be positive".to_string(),
        ));
    }
    if request.max_bytes == 0 {
        return Err(PageError::InvalidRequest(
            "maxBytes must be positive".to_string(),
        ));
    }
    let file_len = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| PageError::Io(e.to_string()))?;
    let mut counted = CountingReader {
        inner: reader,
        bytes_read: 0,
    };
    let mut stats = PageStats {
        max_buffered: REVERSE_BLOCK_SIZE,
        ..Default::default()
    };
    let file_ends_lf = file_ends_with_lf(&mut counted, file_len)?;
    if matches!(request.start, PageStart::Leaf(LeafSelection::Unknown)) {
        return Err(PageError::UnknownLeaf);
    }
    if matches!(request.start, PageStart::Leaf(LeafSelection::Null)) {
        return Ok(PageResult {
            entries: Vec::new(),
            turns: Vec::new(),
            anchors: Vec::new(),
            next: None,
            has_more: false,
            omitted: false,
            stats: PageStats::default(),
        });
    }
    let mut probe_seen = false;
    let meta_page = scan_meta_page(
        &mut counted,
        &request.start,
        file_len,
        file_ends_lf,
        request.max_turns,
        request.max_bytes,
        request.deadline,
        request.cancel.clone(),
        &mut stats,
        None,
        &mut probe_seen,
    )?;
    let MetaPage {
        turns: page_turns,
        oversized,
        mut anchors_newest_first,
        next,
        has_more,
    } = meta_page;
    let anchors = if oversized.is_some() {
        anchors_newest_first
    } else {
        anchors_newest_first.reverse();
        anchors_newest_first
    };
    let mut selected: Vec<SelectedTurn> = Vec::new();
    let mut omitted = false;
    if let Some(metas) = oversized {
        let preview = preview_turn(
            &mut counted,
            &metas,
            request.max_bytes,
            &next,
            has_more,
            file_len,
            file_ends_lf,
        )?;
        selected.push(preview);
        omitted = true;
    } else {
        for metas in page_turns {
            selected.push(SelectedTurn::Raw {
                metas_newest_first: metas,
            });
        }
    }

    // Materialize the selected page, oldest turn first.
    let mut entries: Vec<Value> = Vec::new();
    let mut turns: Vec<TurnRange> = Vec::new();
    for turn in selected.iter().rev() {
        let start = entries.len();
        match turn {
            SelectedTurn::Raw { metas_newest_first } => {
                for meta in metas_newest_first.iter().rev() {
                    entries.push(build_value_at(
                        &mut counted,
                        meta,
                        BuildMode::Raw,
                        file_len,
                        file_ends_lf,
                    )?);
                }
            }
            SelectedTurn::Preview {
                values_oldest_first,
                ..
            } => {
                entries.extend(values_oldest_first.iter().cloned());
            }
        }
        turns.push(TurnRange {
            start,
            end: entries.len(),
            user_entry_id: turn.user_entry_id(),
        });
    }
    // The continuation must point at the parent of the oldest included
    // node; when the page stopped because a turn did not fit, that is
    // still the oldest selected node's parent (the unfitted turn's
    // newest node), which `next_state_from` already encodes.
    let materialized: usize = entries.iter().map(value_serialized_len).sum();
    stats.bytes_read = counted.bytes_read;
    stats.materialized_bytes = materialized;
    let result = PageResult {
        entries,
        turns,
        anchors,
        next,
        has_more,
        omitted,
        stats,
    };
    if result.serialized_len() > request.max_bytes {
        return Err(PageError::BudgetTooSmall);
    }
    Ok(result)
}

fn file_ends_with_lf<R: Read + Seek>(
    counted: &mut CountingReader<R>,
    file_len: u64,
) -> Result<bool, PageError> {
    if file_len == 0 {
        return Ok(false);
    }
    counted
        .seek(SeekFrom::Start(file_len - 1))
        .map_err(|e| PageError::Io(e.to_string()))?;
    let mut last = [0u8; 1];
    counted
        .read_exact(&mut last)
        .map_err(|e| PageError::Io(e.to_string()))?;
    Ok(last[0] == b'\n')
}

/// Outcome of the metadata-only locate walk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocateOutcome {
    /// Materializing one page from `start` yields the page containing the
    /// target entry. `newer_turns` are the turn anchors strictly newer than
    /// the target page, oldest first, reused for downward navigation.
    Found {
        start: PageStart,
        stats: PageStats,
        newer_turns: Vec<TurnAnchor>,
    },
    /// The entry exists in the file but not on the active chain.
    NotActive { stats: PageStats },
    /// No entry with this id exists in the file.
    NotFound { stats: PageStats },
}

/// Does the single oversized turn fit even as minimal preview entries?
/// (The same BudgetTooSmall bound `preview_turn` enforces, checked from
/// metadata alone so the locate walk never materializes.)
fn minimal_preview_fits(
    metas_newest_first: &[Meta],
    max_bytes: usize,
    next: &Option<ScanState>,
    has_more: bool,
) -> bool {
    let values: Vec<Value> = metas_newest_first.iter().rev().map(minimal_entry).collect();
    let sizes: Vec<usize> = values.iter().map(value_serialized_len).collect();
    let user_id = metas_newest_first
        .iter()
        .rev()
        .find(|meta| meta.is_user())
        .map(|meta| meta.id.clone());
    let turn_values = vec![turn_value(0, values.len(), &user_id)];
    skeleton_len(&turn_values, next, has_more, true) - 2 + entries_array_len(&sizes) <= max_bytes
}

/// Metadata-only locate: walk pages from `start` exactly as
/// `read_session_page` would fit them (same turn/byte boundaries and error
/// semantics) until the page containing `entry_id` is found. Nothing is
/// materialized; the caller reads that page once. On a miss the walk decides
/// inactive-vs-absent from the entries it already parsed, scanning only the
/// unscanned file prefix (usually just the header) instead of re-reading the
/// whole file.
#[allow(clippy::too_many_arguments)]
pub fn locate_page_start<R: Read + Seek>(
    reader: &mut R,
    start: PageStart,
    entry_id: &str,
    max_turns: usize,
    max_bytes: usize,
    deadline: Option<Instant>,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<LocateOutcome, PageError> {
    let mut newer_turns_rev = Vec::new();
    locate_page_start_with_progress(
        reader,
        start,
        entry_id,
        max_turns,
        max_bytes,
        deadline,
        cancel,
        &mut newer_turns_rev,
    )
}

/// Like [`locate_page_start`], but keeps traversed turn anchors in
/// `newer_turns_rev` (newest-first reversed order) so a deadline-timeout
/// locate continuation can resume without re-walking from EOF. On `Found`
/// the anchors are returned oldest-first in `newer_turns`.
#[allow(clippy::too_many_arguments)]
pub fn locate_page_start_with_progress<R: Read + Seek>(
    reader: &mut R,
    start: PageStart,
    entry_id: &str,
    max_turns: usize,
    max_bytes: usize,
    deadline: Option<Instant>,
    cancel: Option<Arc<AtomicBool>>,
    newer_turns_rev: &mut Vec<TurnAnchor>,
) -> Result<LocateOutcome, PageError> {
    if max_turns == 0 {
        return Err(PageError::InvalidRequest(
            "maxTurns must be positive".to_string(),
        ));
    }
    if max_bytes == 0 {
        return Err(PageError::InvalidRequest(
            "maxBytes must be positive".to_string(),
        ));
    }
    if entry_id.is_empty() {
        return Err(PageError::InvalidRequest("entry id is empty".to_string()));
    }
    let file_len = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| PageError::Io(e.to_string()))?;
    let mut counted = CountingReader {
        inner: reader,
        bytes_read: 0,
    };
    let mut stats = PageStats {
        max_buffered: REVERSE_BLOCK_SIZE,
        ..Default::default()
    };
    let file_ends_lf = file_ends_with_lf(&mut counted, file_len)?;
    let mut current = start;
    let mut probe_seen = false;
    let mut scanned_floor = file_len;
    loop {
        if cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Relaxed))
        {
            return Err(PageError::Cancelled);
        }
        let meta_page = scan_meta_page(
            &mut counted,
            &current,
            file_len,
            file_ends_lf,
            max_turns,
            max_bytes,
            deadline,
            cancel.clone(),
            &mut stats,
            Some(entry_id),
            &mut probe_seen,
        )?;
        if let Some(metas) = meta_page.oversized.as_ref() {
            if let Some(oldest) = metas.last() {
                scanned_floor = oldest.start;
            }
            if !minimal_preview_fits(metas, max_bytes, &meta_page.next, meta_page.has_more) {
                return Err(PageError::BudgetTooSmall);
            }
            if metas.iter().any(|meta| meta.id == entry_id) {
                stats.bytes_read = counted.bytes_read;
                let mut newer_turns = std::mem::take(newer_turns_rev);
                newer_turns.reverse();
                return Ok(LocateOutcome::Found {
                    start: current,
                    stats,
                    newer_turns,
                });
            }
        } else {
            if let Some(oldest) = meta_page.turns.last().and_then(|turn| turn.last()) {
                scanned_floor = oldest.start;
            }
            if meta_page
                .turns
                .iter()
                .any(|turn| turn.iter().any(|meta| meta.id == entry_id))
            {
                stats.bytes_read = counted.bytes_read;
                let mut newer_turns = std::mem::take(newer_turns_rev);
                newer_turns.reverse();
                return Ok(LocateOutcome::Found {
                    start: current,
                    stats,
                    newer_turns,
                });
            }
        }
        newer_turns_rev.extend(meta_page.anchors_newest_first.iter().cloned());
        if !meta_page.has_more {
            break;
        }
        let next = meta_page.next.expect("has_more implies a continuation");
        current = PageStart::Resume(next);
    }
    let present = if probe_seen {
        true
    } else if scanned_floor == 0 {
        false
    } else {
        // The walk parsed every line from EOF down to `scanned_floor`; a
        // target unseen so far can only sit in the unscanned prefix below it.
        entry_present_before(
            &mut counted,
            entry_id,
            scanned_floor - 1,
            file_len,
            file_ends_lf,
        )?
    };
    stats.bytes_read = counted.bytes_read;
    if present {
        Ok(LocateOutcome::NotActive { stats })
    } else {
        Ok(LocateOutcome::NotFound { stats })
    }
}

/// Request for the lightweight Info tree metadata read.
#[derive(Debug, Clone)]
pub struct TreeMetaRequest {
    pub leaf: LeafSelection,
    pub max_bytes: usize,
    pub navigation_offset: Option<usize>,
    pub cancel: Option<Arc<AtomicBool>>,
}

/// Projected metadata for every readable entry (bounded by `max_bytes`,
/// active chain locked atomically) plus leaf/truncation/damage state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeMetaResult {
    pub entries: Vec<Value>,
    pub leaf_id: Option<String>,
    pub leaf_state: &'static str,
    pub truncated: bool,
    pub next_offset: Option<usize>,
    pub tail_damaged_offset: Option<u64>,
    pub stats: PageStats,
}

/// One entry reduced to what the Info tree renderer reads: links, type,
/// role/error, first-line text preview, and image marker. Large content and
/// base64 fields are consumed by the streaming parser without allocation.
fn tree_entry_value(meta: &Meta) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(meta.id.clone()));
    map.insert(
        "parentId".to_string(),
        match &meta.parent {
            ParentState::Some(parent) => Value::String(parent.clone()),
            _ => Value::Null,
        },
    );
    map.insert(
        "type".to_string(),
        Value::String(
            meta.type_name
                .clone()
                .unwrap_or_else(|| "message".to_string()),
        ),
    );
    let has_message = meta.type_name.as_deref() == Some("message")
        || meta.role.is_some()
        || meta.stop_reason.is_some()
        || meta.has_text
        || meta.has_image;
    if has_message {
        let mut message = serde_json::Map::new();
        if let Some(role) = &meta.role {
            message.insert("role".to_string(), Value::String(role.clone()));
        }
        if let Some(reason) = &meta.stop_reason {
            message.insert("stopReason".to_string(), Value::String(reason.clone()));
        }
        let content = if meta.has_text {
            Value::String(meta.text_preview.clone())
        } else if meta.has_image {
            json!([{"type": "image"}])
        } else {
            json!([])
        };
        message.insert("content".to_string(), content);
        map.insert("message".to_string(), Value::Object(message));
    }
    Value::Object(map)
}

/// Streaming metadata tree read over an already-validated open session file.
/// Scans forward in fixed blocks, parses only bounded structural/preview
/// fields (never materializing giant content/base64), validates the parent
/// graph with the same reader semantics as paging (v1 unsupported, missing
/// parent, forward reference, cycle, duplicate, damaged node), and budgets
/// the projected entries atomically. A complete valid final line is
/// accepted; a half-written unterminated final line is skipped and reported
/// via `tail_damaged_offset` instead of becoming a node or leaf.
pub fn read_session_tree_meta<R: Read + Seek>(
    reader: &mut R,
    request: &TreeMetaRequest,
) -> Result<TreeMetaResult, PageError> {
    if request.max_bytes == 0 {
        return Err(PageError::InvalidRequest(
            "maxBytes must be positive".to_string(),
        ));
    }
    if request.leaf == LeafSelection::Unknown {
        return Err(PageError::UnknownLeaf);
    }
    let file_len = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| PageError::Io(e.to_string()))?;
    let mut counted = CountingReader {
        inner: reader,
        bytes_read: 0,
    };
    let mut stats = PageStats {
        max_buffered: REVERSE_BLOCK_SIZE,
        ..Default::default()
    };
    let file_ends_lf = if file_len > 0 {
        counted
            .seek(SeekFrom::Start(file_len - 1))
            .map_err(|e| PageError::Io(e.to_string()))?;
        let mut last = [0u8; 1];
        counted
            .read_exact(&mut last)
            .map_err(|e| PageError::Io(e.to_string()))?;
        last[0] == b'\n'
    } else {
        false
    };
    let mut metas: Vec<Meta> = Vec::new();
    let mut id_to_index: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    let mut tail_damaged_offset = None;
    let mut scanner = FwdScanner::new(0, file_len);
    while let Some((start, end)) = scanner.next_range(&mut counted)? {
        if request
            .cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Relaxed))
        {
            return Err(PageError::Cancelled);
        }
        if start == end {
            continue;
        }
        match parse_meta_at(&mut counted, start, end, file_len, file_ends_lf) {
            Ok(Some(meta)) => {
                if id_to_index.contains_key(&meta.id) {
                    return Err(PageError::Duplicate { id: meta.id });
                }
                let index = metas.len();
                id_to_index.insert(meta.id.clone(), index);
                metas.push(meta);
            }
            Ok(None) => continue,
            // A half-written unterminated final line is not a node; a stable
            // damaged (terminated) line stays an explicit error below.
            Err(PageError::TruncatedTail { offset }) => {
                tail_damaged_offset = Some(offset);
                continue;
            }
            Err(error) => return Err(error),
        }
    }
    // Parent graph validation in file order: append-only format means a
    // parent must exist earlier; v1 lines carry no parentId at all.
    for (index, meta) in metas.iter().enumerate() {
        let is_header = meta.type_name.as_deref() == Some("session");
        match &meta.parent {
            ParentState::Some(parent) => {
                if parent == &meta.id {
                    return Err(PageError::Cycle { id: parent.clone() });
                }
                let Some(&parent_index) = id_to_index.get(parent) else {
                    return Err(PageError::MissingParent { id: parent.clone() });
                };
                if metas[parent_index].type_name.as_deref() == Some("session") {
                    return Err(damaged(meta.start, "parent entry is the session header"));
                }
                if parent_index >= index {
                    return Err(PageError::ForwardReference { id: parent.clone() });
                }
            }
            ParentState::Null => {}
            ParentState::Missing => {
                if !is_header {
                    return Err(PageError::UnsupportedV1);
                }
            }
            ParentState::Bad => return Err(damaged(meta.start, "invalid parentId")),
        }
    }
    // Resolve the host-provided leaf and lock its active chain.
    let (leaf_id, leaf_state, active_chain): (Option<String>, &'static str, Vec<usize>) =
        match &request.leaf {
            LeafSelection::Unknown => return Err(PageError::UnknownLeaf),
            LeafSelection::Null => (None, "null", Vec::new()),
            LeafSelection::Known(id) => {
                if id.is_empty() {
                    return Err(PageError::InvalidRequest("leaf id is empty".to_string()));
                }
                let Some(&leaf_index) = id_to_index.get(id) else {
                    return Err(PageError::LeafNotFound { id: id.clone() });
                };
                if metas[leaf_index].type_name.as_deref() == Some("session") {
                    return Err(PageError::LeafNotFound { id: id.clone() });
                }
                let mut chain = Vec::new();
                let mut seen = HashSet::new();
                let mut cursor = leaf_index;
                loop {
                    if !seen.insert(cursor) {
                        return Err(PageError::Cycle {
                            id: metas[cursor].id.clone(),
                        });
                    }
                    chain.push(cursor);
                    match &metas[cursor].parent {
                        ParentState::Some(parent) => {
                            let Some(&parent_index) = id_to_index.get(parent) else {
                                return Err(PageError::MissingParent { id: parent.clone() });
                            };
                            if metas[parent_index].type_name.as_deref() == Some("session") {
                                return Err(damaged(
                                    metas[cursor].start,
                                    "parent entry is the session header",
                                ));
                            }
                            if parent_index >= cursor {
                                return Err(PageError::ForwardReference { id: parent.clone() });
                            }
                            cursor = parent_index;
                        }
                        _ => break,
                    }
                }
                (Some(id.clone()), "known", chain)
            }
        };
    if let Some(offset) = request.navigation_offset {
        let mut turns = Vec::new();
        let mut answer = "";
        for &index in &active_chain {
            if request
                .cancel
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Relaxed))
            {
                return Err(PageError::Cancelled);
            }
            let meta = &metas[index];
            if meta.type_name.as_deref() != Some("message") {
                continue;
            }
            match meta.role.as_deref() {
                Some("user") => {
                    turns.push((meta, answer));
                    answer = "";
                }
                Some("assistant") if answer.is_empty() && meta.has_text => {
                    answer = &meta.text_preview;
                }
                _ => {}
            }
        }
        if offset > turns.len() {
            return Err(PageError::InvalidRequest(
                "offset is outside the navigation index".into(),
            ));
        }
        let mut entries = Vec::new();
        let mut bytes = 2; // Array delimiters.
        for (user, answer) in turns.iter().rev().skip(offset) {
            let turn = json!({
                "entryId": user.id,
                "promptPreview": user.text_preview,
                "answerPreview": answer,
            });
            let next_bytes = bytes + value_serialized_len(&turn) + usize::from(!entries.is_empty());
            if next_bytes > request.max_bytes {
                if entries.is_empty() {
                    return Err(PageError::BudgetTooSmall);
                }
                break;
            }
            bytes = next_bytes;
            entries.push(turn);
        }
        let end = offset + entries.len();
        stats.bytes_read = counted.bytes_read;
        stats.materialized_bytes = bytes;
        stats.lines_scanned = metas.len();
        return Ok(TreeMetaResult {
            entries,
            leaf_id,
            leaf_state,
            truncated: tail_damaged_offset.is_some(),
            next_offset: (end < turns.len()).then_some(end),
            tail_damaged_offset,
            stats,
        });
    }
    let sizes: Vec<usize> = metas
        .iter()
        .map(|meta| value_serialized_len(&tree_entry_value(meta)))
        .collect();
    let mut locked = vec![false; metas.len()];
    for index in active_chain {
        locked[index] = true;
    }
    let locked_sizes: Vec<usize> = sizes
        .iter()
        .zip(&locked)
        .filter(|(_, is_locked)| **is_locked)
        .map(|(size, _)| *size)
        .collect();
    let mut current_len = entries_array_len(&locked_sizes);
    if current_len > request.max_bytes {
        return Err(PageError::BudgetTooSmall);
    }
    let mut kept = locked.clone();
    let mut current_count = locked_sizes.len();
    for index in (0..metas.len()).rev() {
        if kept[index] {
            continue;
        }
        // Keep a non-active entry atomically with its not-yet-kept ancestors
        // so a cut tree never fabricates a root-level branch.
        let mut group = vec![index];
        let mut seen = HashSet::from([index]);
        let mut cursor = index;
        while let ParentState::Some(parent) = &metas[cursor].parent {
            let Some(&parent_index) = id_to_index.get(parent) else {
                break;
            };
            if kept[parent_index] || !seen.insert(parent_index) {
                break;
            }
            group.push(parent_index);
            cursor = parent_index;
        }
        let group_sum: usize = group.iter().map(|&i| sizes[i]).sum();
        let extra = group_sum
            + if current_count > 0 {
                group.len()
            } else {
                group.len().saturating_sub(1)
            };
        if current_len + extra > request.max_bytes {
            break;
        }
        current_len += extra;
        current_count += group.len();
        for i in group {
            kept[i] = true;
        }
    }
    let mut entries = Vec::new();
    let mut materialized = 0usize;
    for (index, meta) in metas.iter().enumerate() {
        if kept[index] {
            entries.push(tree_entry_value(meta));
            materialized += sizes[index];
        }
    }
    let truncated = entries.len() < metas.len() || tail_damaged_offset.is_some();
    stats.bytes_read = counted.bytes_read;
    stats.materialized_bytes = materialized;
    stats.lines_scanned = metas.len();
    Ok(TreeMetaResult {
        entries,
        leaf_id,
        leaf_state,
        truncated,
        next_offset: None,
        tail_damaged_offset,
        stats,
    })
}

fn preview_turn<R: Read + Seek>(
    reader: &mut CountingReader<R>,
    metas_newest_first: &[Meta],
    max_bytes: usize,
    next: &Option<ScanState>,
    has_more: bool,
    file_len: u64,
    file_ends_lf: bool,
) -> Result<SelectedTurn, PageError> {
    let oldest_first: Vec<&Meta> = metas_newest_first.iter().rev().collect();
    for cap in PREVIEW_STRING_TIERS {
        let mut values = Vec::with_capacity(oldest_first.len());
        for meta in &oldest_first {
            let built = build_value_at(
                reader,
                meta,
                BuildMode::Preview { cap_chars: cap },
                file_len,
                file_ends_lf,
            )?;
            values.push(preview_project(&built, cap));
        }
        let sizes: Vec<usize> = values.iter().map(value_serialized_len).collect();
        let user_id = oldest_first
            .iter()
            .find(|meta| meta.is_user())
            .map(|meta| meta.id.clone());
        let turn_values = vec![turn_value(0, values.len(), &user_id)];
        let total =
            skeleton_len(&turn_values, next, has_more, true) - 2 + entries_array_len(&sizes);
        if total <= max_bytes {
            return Ok(SelectedTurn::Preview {
                values_oldest_first: values,
                metas_newest_first: metas_newest_first.to_vec(),
            });
        }
    }
    let values: Vec<Value> = oldest_first
        .iter()
        .map(|meta| minimal_entry(meta))
        .collect();
    let sizes: Vec<usize> = values.iter().map(value_serialized_len).collect();
    let user_id = oldest_first
        .iter()
        .find(|meta| meta.is_user())
        .map(|meta| meta.id.clone());
    let turn_values = vec![turn_value(0, values.len(), &user_id)];
    let total = skeleton_len(&turn_values, next, has_more, true) - 2 + entries_array_len(&sizes);
    if total <= max_bytes {
        return Ok(SelectedTurn::Preview {
            values_oldest_first: values,
            metas_newest_first: metas_newest_first.to_vec(),
        });
    }
    Err(PageError::BudgetTooSmall)
}

/// Exact serialized length of a value, counted structurally (no copy).
pub(crate) fn value_serialized_len(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(number) => number.to_string().len(),
        Value::String(text) => 2 + text.chars().map(escaped_char_len).sum::<usize>(),
        Value::Array(items) => {
            2 + items.iter().map(value_serialized_len).sum::<usize>()
                + items.len().saturating_sub(1)
        }
        Value::Object(map) => {
            2 + map
                .iter()
                .map(|(key, item)| {
                    2 + key.chars().map(escaped_char_len).sum::<usize>()
                        + 1
                        + value_serialized_len(item)
                })
                .sum::<usize>()
                + map.len().saturating_sub(1)
        }
    }
}

fn escaped_char_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\u{08}' | '\u{0c}' | '\n' | '\r' | '\t' => 2,
        ch if ch < ' ' => 6,
        ch => ch.len_utf8(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::fs;
    use std::io::{Seek, Write as IoWrite};
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_session(
        lines: &[String],
        separator: &str,
        trailing_separator: bool,
    ) -> (PathBuf, PathBuf) {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "picot-session-page-{nonce}-{seq}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let mut body = lines.join(separator);
        if trailing_separator && !lines.is_empty() {
            body.push_str(separator);
        }
        fs::write(&path, body).unwrap();
        (dir, path)
    }

    fn read_page(path: &PathBuf, request: &PageRequest) -> Result<PageResult, PageError> {
        let mut file = fs::File::open(path).unwrap();
        read_session_page(&mut file, request)
    }

    fn leaf_request(leaf: &str, max_turns: usize, max_bytes: usize) -> PageRequest {
        PageRequest {
            start: PageStart::Leaf(LeafSelection::Known(leaf.to_string())),
            max_turns,
            max_bytes,
            deadline: None,
            cancel: None,
        }
    }

    fn ids_of(entries: &[Value]) -> Vec<String> {
        entries
            .iter()
            .map(|entry| entry["id"].as_str().expect("entry id").to_string())
            .collect()
    }

    fn msg(id: &str, parent: Option<&str>, role: &str, content: Value) -> String {
        let parent = parent.map_or("null".to_string(), |p| format!("\"{p}\""));
        format!(
            "{{\"type\":\"message\",\"id\":\"{id}\",\"parentId\":{parent},\"message\":{{\"role\":\"{role}\",\"content\":{}}}}}",
            serde_json::to_string(&content).unwrap()
        )
    }

    fn header() -> String {
        "{\"type\":\"session\",\"id\":\"session-1\",\"timestamp\":\"2026-01-01\",\"cwd\":\"/tmp\"}"
            .to_string()
    }

    /// Naive oracle: full parse, walk the parent chain from `leaf`, split
    /// oldest-first into UI turns (a user message starts a turn; anything
    /// before the first user is one prefix turn).
    fn oracle_chain(lines: &[String], leaf: &str) -> Vec<Value> {
        let entries: Vec<Value> = lines
            .iter()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect();
        let by_id: HashMap<&str, &Value> = entries
            .iter()
            .filter_map(|entry| entry["id"].as_str().map(|id| (id, entry)))
            .collect();
        let mut chain = Vec::new();
        let mut current = Some(leaf);
        while let Some(id) = current {
            let entry = by_id[id];
            chain.push(entry.clone());
            current = entry["parentId"].as_str();
        }
        chain.reverse();
        chain
    }

    fn oracle_turns(chain: &[Value]) -> Vec<Vec<String>> {
        let mut turns: Vec<Vec<String>> = Vec::new();
        for entry in chain {
            let is_user = entry["type"] == "message" && entry["message"]["role"] == "user";
            if is_user || turns.is_empty() {
                turns.push(Vec::new());
            }
            turns
                .last_mut()
                .unwrap()
                .push(entry["id"].as_str().unwrap().to_string());
        }
        turns
    }

    fn page_turn_ids(page: &PageResult) -> Vec<Vec<String>> {
        page.turns
            .iter()
            .map(|turn| ids_of(&page.entries[turn.start..turn.end]))
            .collect()
    }

    /// Page through a whole fixture with `max_turns = 1` and compare every
    /// page against the oracle turns, newest page first.
    fn assert_pages_match_oracle(lines: &[String], leaf: &str) {
        let oracle = oracle_chain(lines, leaf);
        let expected = oracle_turns(&oracle);
        let (_dir, path) = temp_session(lines, "\n", true);
        let mut expected_pages: Vec<Vec<String>> = expected.iter().rev().cloned().collect();
        let mut request = leaf_request(leaf, 1, 1 << 20);
        let mut guard = 0;
        loop {
            let page = read_page(&path, &request).expect("page read");
            assert!(page.serialized_len() <= 1 << 20);
            let turn_ids = page_turn_ids(&page);
            assert_eq!(turn_ids.len(), 1, "one turn per page");
            assert_eq!(turn_ids[0], expected_pages.remove(0), "turn mismatch");
            if !page.has_more {
                assert!(page.next.is_none());
                break;
            }
            let next = page.next.clone().expect("continuation issued");
            request = PageRequest {
                start: PageStart::Resume(next),
                max_turns: 1,
                max_bytes: 1 << 20,
                deadline: None,
                cancel: None,
            };
            guard += 1;
            assert!(guard <= expected.len(), "pagination did not terminate");
        }
        assert!(
            expected_pages.is_empty(),
            "oracle turns left unpaged: {expected_pages:?}"
        );
        let _ = _dir;
    }

    fn multi_turn_lines() -> Vec<String> {
        vec![
            header(),
            msg("u1", None, "user", json!("first question")),
            msg(
                "a1",
                Some("u1"),
                "assistant",
                json!([{"type": "toolCall", "id": "call-1", "name": "read"}]),
            ),
            msg(
                "tr1",
                Some("a1"),
                "toolResult",
                json!([{"type": "text", "text": "file body"}]),
            ),
            "{\"type\":\"compaction\",\"id\":\"c1\",\"parentId\":\"tr1\"}".to_string(),
            msg(
                "a2",
                Some("c1"),
                "assistant",
                json!([{"type": "text", "text": "answer one"}]),
            ),
            msg("u2", Some("a2"), "user", json!("second question")),
            msg(
                "a3",
                Some("u2"),
                "assistant",
                json!([{"type": "text", "text": "answer two"}]),
            ),
        ]
    }

    #[test]
    fn session_page_oracle_multi_turn_with_compaction() {
        assert_pages_match_oracle(&multi_turn_lines(), "a3");
    }

    #[test]
    fn session_page_oracle_branch_summary_and_context_edit_attach() {
        let mut lines = multi_turn_lines();
        lines.insert(
            4,
            "{\"type\":\"branch_summary\",\"id\":\"bs1\",\"parentId\":\"tr1\"}".to_string(),
        );
        // Rewire a2 under bs1, and add a context_edit node before u2.
        lines[5] = msg(
            "a2",
            Some("bs1"),
            "assistant",
            json!([{"type": "text", "text": "answer one"}]),
        );
        lines.insert(
            6,
            "{\"type\":\"context_edit\",\"id\":\"ce1\",\"parentId\":\"a2\"}".to_string(),
        );
        lines[7] = msg("u2", Some("ce1"), "user", json!("second question"));
        assert_pages_match_oracle(&lines, "a3");
    }

    #[test]
    fn session_page_oracle_old_leaf_and_side_branch() {
        let mut lines = multi_turn_lines();
        // An inactive sibling branch appended after the leaf, plus a newer
        // unrelated turn: paging from the old leaf a2 must not see them.
        lines.push(msg("u9", Some("a2"), "user", json!("side branch")));
        lines.push(msg("a9", Some("u9"), "assistant", json!("side answer")));
        let (_dir, path) = temp_session(&lines, "\n", true);
        let page = read_page(&path, &leaf_request("a2", 5, 1 << 20)).expect("old leaf page");
        assert_eq!(ids_of(&page.entries), vec!["u1", "a1", "tr1", "c1", "a2"]);
        assert!(!page.has_more);
    }

    #[test]
    fn session_page_no_user_prefix_is_one_prefix_turn() {
        let lines = vec![
            header(),
            msg(
                "a0",
                None,
                "assistant",
                json!([{"type": "text", "text": "opening"}]),
            ),
            msg("t0", Some("a0"), "toolResult", json!("early tool")),
            msg("u1", Some("t0"), "user", json!("question")),
            msg("a1", Some("u1"), "assistant", json!("answer")),
        ];
        let (_dir, path) = temp_session(&lines, "\n", true);
        let page = read_page(&path, &leaf_request("a1", 5, 1 << 20)).expect("prefix page");
        assert_eq!(
            page_turn_ids(&page),
            vec![vec!["a0", "t0"], vec!["u1", "a1"]]
        );
        assert_eq!(page.turns[0].user_entry_id, None);
        assert_eq!(page.turns[1].user_entry_id.as_deref(), Some("u1"));
        assert!(!page.has_more);
    }

    #[test]
    fn session_page_null_and_unknown_leaf() {
        let lines = multi_turn_lines();
        let (_dir, path) = temp_session(&lines, "\n", true);
        let null_page = read_page(
            &path,
            &PageRequest {
                start: PageStart::Leaf(LeafSelection::Null),
                max_turns: 2,
                max_bytes: 4096,
                deadline: None,
                cancel: None,
            },
        )
        .expect("null leaf is an empty page");
        assert!(null_page.entries.is_empty() && null_page.turns.is_empty());
        assert!(!null_page.has_more && null_page.next.is_none() && !null_page.omitted);
        let unknown = read_page(
            &path,
            &PageRequest {
                start: PageStart::Leaf(LeafSelection::Unknown),
                max_turns: 2,
                max_bytes: 4096,
                deadline: None,
                cancel: None,
            },
        );
        assert_eq!(unknown, Err(PageError::UnknownLeaf));
    }

    #[test]
    fn session_page_crlf_and_no_final_lf() {
        let lines = multi_turn_lines();
        for (separator, trailing) in [("\r\n", true), ("\n", false), ("\r\n", false)] {
            let (_dir, path) = temp_session(&lines, separator, trailing);
            let page = read_page(&path, &leaf_request("a3", 5, 1 << 20))
                .unwrap_or_else(|e| panic!("separator {separator:?} trailing {trailing}: {e}"));
            assert_eq!(
                ids_of(&page.entries),
                vec!["u1", "a1", "tr1", "c1", "a2", "u2", "a3"]
            );
        }
    }

    #[test]
    fn session_page_shuffled_fields_escaped_keys_huge_field_first() {
        let huge = "h".repeat(200 * 1024);
        // message (with the huge string) before id/parentId/type, and the
        // id key itself written with a unicode escape.
        let lines = vec![
            header(),
            format!(
                "{{\"message\":{{\"content\":\"{huge}\",\"role\":\"user\"}},\"parentId\":null,\"type\":\"message\",\"i\\u0064\":\"u1\"}}"
            ),
            "{\"id\":\"a1\",\"parentId\":\"u1\",\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"dear \\\"reader\\\"\\nline\"}]}}".to_string(),
        ];
        let (_dir, path) = temp_session(&lines, "\n", true);
        let page = read_page(&path, &leaf_request("a1", 5, 1 << 21)).expect("shuffled page");
        assert_eq!(ids_of(&page.entries), vec!["u1", "a1"]);
        assert_eq!(
            page.entries[0]["message"]["content"]
                .as_str()
                .unwrap()
                .len(),
            huge.len()
        );
        assert_eq!(
            page.entries[1]["message"]["content"][0]["text"]
                .as_str()
                .unwrap(),
            "dear \"reader\"\nline"
        );
    }

    #[test]
    fn session_page_utf8_split_across_block_boundary() {
        // Place a snowman so its 3 bytes straddle the 64 KiB reverse-block
        // boundary and another across the 8 KiB segment chunk boundary.
        let prefix = "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"";
        let filler_len = REVERSE_BLOCK_SIZE - prefix.len() - 1;
        let content = format!(
            "{}{}{}{}",
            "x".repeat(filler_len),
            "☃",
            "y".repeat(9000),
            "☃"
        );
        let lines = vec![
            header(),
            format!("{prefix}{content}\"}}}}"),
            msg("a1", Some("u1"), "assistant", json!("done")),
        ];
        let (_dir, path) = temp_session(&lines, "\n", true);
        let page = read_page(&path, &leaf_request("a1", 5, 1 << 21)).expect("utf8 page");
        let text = page.entries[0]["message"]["content"].as_str().unwrap();
        assert_eq!(text.chars().filter(|c| *c == '☃').count(), 2);
        assert_eq!(ids_of(&page.entries), vec!["u1", "a1"]);
    }

    #[test]
    fn session_page_v1_missing_parent_id_is_unsupported() {
        let lines = vec![
            header(),
            "{\"type\":\"message\",\"id\":\"u1\",\"message\":{\"role\":\"user\",\"content\":\"q\"}}".to_string(),
            "{\"type\":\"message\",\"id\":\"a1\",\"message\":{\"role\":\"assistant\",\"content\":\"a\"}}".to_string(),
        ];
        let (_dir, path) = temp_session(&lines, "\n", true);
        assert_eq!(
            read_page(&path, &leaf_request("a1", 2, 4096)),
            Err(PageError::UnsupportedV1)
        );
    }

    #[test]
    fn session_page_missing_parent_cycle_duplicate_forward_ref() {
        // Missing parent.
        let lines = vec![
            header(),
            msg("u1", Some("ghost"), "user", json!("q")),
            msg("a1", Some("u1"), "assistant", json!("a")),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        assert_eq!(
            read_page(&path, &leaf_request("a1", 2, 4096)),
            Err(PageError::MissingParent {
                id: "ghost".to_string()
            })
        );
        // Cycle u1 -> a1 -> u1.
        let lines = vec![
            header(),
            msg("u1", Some("a1"), "user", json!("q")),
            msg("a1", Some("u1"), "assistant", json!("a")),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        assert!(matches!(
            read_page(&path, &leaf_request("a1", 2, 4096)),
            Err(PageError::Cycle { .. })
        ));
        // Duplicate id on the chain path: a second a1 sits between the
        // original a1 and its child, so the walk meets a1 twice.
        let lines = vec![
            header(),
            msg("u1", None, "user", json!("q")),
            msg("a1", Some("u1"), "assistant", json!("a")),
            msg("a1", Some("u1"), "assistant", json!("dup")),
            msg("u2", Some("a1"), "user", json!("q2")),
            msg("a2", Some("u2"), "assistant", json!("a2")),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        assert!(matches!(
            read_page(&path, &leaf_request("a2", 2, 4096)),
            Err(PageError::Duplicate { .. })
        ));
        // Forward reference: u1's parent a1 is defined after u1.
        let lines = vec![
            header(),
            msg("u1", Some("a1"), "user", json!("q")),
            msg("a1", Some("u1"), "assistant", json!("a")),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        let result = read_page(&path, &leaf_request("u1", 2, 4096));
        assert!(
            matches!(result, Err(PageError::ForwardReference { .. })),
            "forward ref must be named, got {result:?}"
        );
        // Leaf that does not exist at all.
        assert_eq!(
            read_page(&path, &leaf_request("nope", 2, 4096)),
            Err(PageError::LeafNotFound {
                id: "nope".to_string()
            })
        );
    }

    #[test]
    fn session_page_damaged_node_and_truncated_tail() {
        // Damaged interior node that the chain needs.
        let lines = vec![
            header(),
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"q\"".to_string(),
            msg("a1", Some("u1"), "assistant", json!("a")),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        assert!(matches!(
            read_page(&path, &leaf_request("a1", 2, 1 << 20)),
            Err(PageError::NodeDamaged { .. })
        ));
        // Half-written tail line (no trailing LF, unbalanced JSON).
        let mut lines = multi_turn_lines();
        lines.push("{\"type\":\"message\",\"id\":\"u3\",\"parentId\":\"a3\",\"message\":{\"role\":\"user\",\"con".to_string());
        let (_d, path) = temp_session(&lines, "\n", false);
        assert!(matches!(
            read_page(&path, &leaf_request("a3", 2, 1 << 20)),
            Err(PageError::TruncatedTail { .. })
        ));
    }

    #[test]
    fn session_page_exact_budget_fit_and_atomic_drop() {
        let lines = multi_turn_lines();
        let (_d, path) = temp_session(&lines, "\n", true);
        let full = read_page(&path, &leaf_request("a3", 5, 1 << 20)).expect("full page");
        assert_eq!(full.turns.len(), 2);
        // The counted length is the real serialized length, escapes and all.
        let exact = serde_json::to_string(&full.response_value()).unwrap().len();
        assert_eq!(full.serialized_len(), exact);
        // Just-fit budget keeps both turns raw.
        let just_fit = read_page(&path, &leaf_request("a3", 5, exact)).expect("just fit");
        assert_eq!(just_fit.turns.len(), 2);
        assert!(!just_fit.omitted);
        // One byte less drops the oldest turn atomically (never splits it).
        let dropped = read_page(&path, &leaf_request("a3", 5, exact - 1)).expect("one byte less");
        assert_eq!(page_turn_ids(&dropped), vec![vec!["u2", "a3"]]);
        assert!(dropped.has_more);
        assert!(dropped.serialized_len() < exact);
        // Resuming from the dropped page yields the older turn whole.
        let older = read_page(
            &path,
            &PageRequest {
                start: PageStart::Resume(dropped.next.clone().unwrap()),
                max_turns: 5,
                max_bytes: 1 << 20,
                deadline: None,
                cancel: None,
            },
        )
        .expect("older page");
        assert_eq!(
            page_turn_ids(&older),
            vec![vec!["u1", "a1", "tr1", "c1", "a2"]]
        );
        assert!(!older.has_more);
    }

    #[test]
    fn session_page_exact_budget_counts_escapes() {
        let tricky = "quote\" backslash\\ newline\n tab\t bell\u{7} snowman ☃ slash/";
        let lines = vec![
            header(),
            msg("u1", None, "user", json!(tricky)),
            msg("a1", Some("u1"), "assistant", json!(tricky)),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        let full = read_page(&path, &leaf_request("a1", 5, 1 << 20)).expect("tricky page");
        let exact = serde_json::to_string(&full.response_value()).unwrap().len();
        assert_eq!(
            full.serialized_len(),
            exact,
            "counted length must match serde exactly"
        );
        let just_fit = read_page(&path, &leaf_request("a1", 5, exact)).expect("exact fit");
        assert!(!just_fit.omitted, "exact fit must stay raw, not preview");
        assert_eq!(ids_of(&just_fit.entries), vec!["u1", "a1"]);
    }

    #[test]
    fn session_page_single_oversized_turn_becomes_bounded_preview() {
        let image_data = "A".repeat(300 * 1024);
        let long_text = "lorem ".repeat(30 * 1024);
        let lines = vec![
            header(),
            msg("u0", None, "user", json!("earlier question")),
            msg("a0", Some("u0"), "assistant", json!("earlier answer")),
            msg(
                "u1",
                Some("a0"),
                "user",
                json!([{"type": "text", "text": long_text.clone()}]),
            ),
            msg(
                "a1",
                Some("u1"),
                "assistant",
                json!([
                    {"type": "image", "data": image_data, "mimeType": "image/png"},
                    {"type": "text", "text": long_text},
                ]),
            ),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        let page = read_page(&path, &leaf_request("a1", 5, 4096)).expect("preview page");
        assert!(page.omitted, "oversized turn must be flagged");
        assert_eq!(
            ids_of(&page.entries),
            vec!["u1", "a1"],
            "whole turn consumed"
        );
        assert!(page.has_more, "earlier turn still exists");
        assert!(page.serialized_len() <= 4096);
        let wire = serde_json::to_string(&page.response_value()).unwrap();
        assert!(
            !wire.contains(&"A".repeat(4096)),
            "no half base64 payload in preview"
        );
        assert!(
            wire.contains("image omitted"),
            "image placeholder present: {}",
            &wire[..wire.len().min(400)]
        );
        assert!(
            wire.contains("preview truncated"),
            "text truncation marker present"
        );
        // Stable anchors survive the preview.
        assert_eq!(page.turns[0].user_entry_id.as_deref(), Some("u1"));
        assert_eq!(page.entries[1]["message"]["role"], "assistant");
        // The continuation still reaches the older turn in full.
        let older = read_page(
            &path,
            &PageRequest {
                start: PageStart::Resume(page.next.clone().unwrap()),
                max_turns: 5,
                max_bytes: 4096,
                deadline: None,
                cancel: None,
            },
        )
        .expect("older page");
        assert_eq!(ids_of(&older.entries), vec!["u0", "a0"]);
        assert!(!older.omitted);
    }

    #[test]
    fn session_page_impossible_budget_is_an_error_not_a_retry_loop() {
        let lines = multi_turn_lines();
        let (_d, path) = temp_session(&lines, "\n", true);
        assert_eq!(
            read_page(&path, &leaf_request("a3", 5, 16)),
            Err(PageError::BudgetTooSmall)
        );
        assert!(matches!(
            read_page(&path, &leaf_request("a3", 0, 4096)),
            Err(PageError::InvalidRequest(_))
        ));
    }

    #[test]
    fn session_page_non_selected_giant_prefix_is_not_read() {
        let giant = "g".repeat(2 * 1024 * 1024);
        let lines = vec![
            header(),
            msg("u1", None, "user", json!(giant)),
            msg("a1", Some("u1"), "assistant", json!("answer one")),
            msg("u2", Some("a1"), "user", json!("question two")),
            msg("a2", Some("u2"), "assistant", json!("answer two")),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        let page = read_page(&path, &leaf_request("a2", 1, 4096)).expect("tail page");
        assert_eq!(ids_of(&page.entries), vec!["u2", "a2"]);
        assert!(
            page.stats.bytes_read < 512 * 1024,
            "giant prefix must stay untouched, bytes_read={}",
            page.stats.bytes_read
        );
        assert!(page.stats.max_buffered <= REVERSE_BLOCK_SIZE);
    }

    #[test]
    fn session_page_resume_survives_append_and_rejects_truncation() {
        let lines = multi_turn_lines();
        let (dir, path) = temp_session(&lines, "\n", true);
        let first = read_page(&path, &leaf_request("a3", 1, 1 << 20)).expect("first page");
        let next = first.next.clone().unwrap();
        // Appending a newer turn does not disturb the older continuation.
        {
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(file, "{}", msg("u3", Some("a3"), "user", json!("third"))).unwrap();
            writeln!(
                file,
                "{}",
                msg("a4", Some("u3"), "assistant", json!("third answer"))
            )
            .unwrap();
        }
        let older = read_page(
            &path,
            &PageRequest {
                start: PageStart::Resume(next.clone()),
                max_turns: 5,
                max_bytes: 1 << 20,
                deadline: None,
                cancel: None,
            },
        )
        .expect("older page after append");
        assert_eq!(ids_of(&older.entries), vec!["u1", "a1", "tr1", "c1", "a2"]);
        // Truncating below the scan offset invalidates the continuation.
        let truncated_len = next.scan_offset - 1;
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(truncated_len)
            .unwrap();
        let result = read_page(
            &path,
            &PageRequest {
                start: PageStart::Resume(next),
                max_turns: 5,
                max_bytes: 1 << 20,
                deadline: None,
                cancel: None,
            },
        );
        assert!(
            matches!(
                result,
                Err(PageError::MissingParent { .. }) | Err(PageError::LeafNotFound { .. })
            ),
            "got {result:?}"
        );
        let _ = dir;
    }

    #[test]
    fn session_page_max_turns_is_atomic() {
        let lines = multi_turn_lines();
        let (_d, path) = temp_session(&lines, "\n", true);
        let page = read_page(&path, &leaf_request("a3", 1, 1 << 20)).expect("one turn page");
        assert_eq!(page_turn_ids(&page), vec![vec!["u2", "a3"]]);
        let page = read_page(&path, &leaf_request("a3", 2, 1 << 20)).expect("two turn page");
        assert_eq!(page.turns.len(), 2);
        assert!(!page.has_more);
    }

    #[test]
    fn session_page_tool_association_fields_are_extracted() {
        let lines = vec![
            header(),
            msg("u1", None, "user", json!("q")),
            msg("a1", Some("u1"), "assistant", json!([{"type": "toolCall", "id": "call-1", "name": "read"}])),
            "{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"a1\",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"call-1\",\"content\":\"body\"}}".to_string(),
        ];
        let (_d, path) = temp_session(&lines, "\n", true);
        let body = fs::read(&path).unwrap();
        let text = String::from_utf8(body.clone()).unwrap();
        let mut file = fs::File::open(&path).unwrap();
        let mut counted = CountingReader {
            inner: &mut file,
            bytes_read: 0,
        };
        let line_range = |needle: &str| {
            let at = text.find(needle).unwrap();
            let start = text[..at].rfind('\n').unwrap() + 1;
            let end = text[at..].find('\n').map(|i| at + i).unwrap_or(text.len());
            (start as u64, end as u64)
        };
        let (start, end) = line_range("\"id\":\"tr1\"");
        let meta = parse_meta_at(&mut counted, start, end, body.len() as u64, true)
            .unwrap()
            .expect("tr1 meta");
        assert_eq!(meta.role.as_deref(), Some("toolResult"));
        assert_eq!(meta.tool_call_id.as_deref(), Some("call-1"));
        let (start, end) = line_range("\"id\":\"a1\"");
        let meta = parse_meta_at(&mut counted, start, end, body.len() as u64, true)
            .unwrap()
            .expect("a1 meta");
        assert_eq!(meta.tool_call_ids, vec!["call-1".to_string()]);
    }

    #[test]
    fn session_page_deadline_returns_scan_in_progress_then_resume_completes() {
        let mut lines = vec![
            header(),
            msg("u1", None, "user", json!("q")),
            msg("a1", Some("u1"), "assistant", json!("a")),
        ];
        for index in 0..20000 {
            lines.push(msg(
                &format!("s{index}"),
                Some("a1"),
                "assistant",
                json!("side"),
            ));
        }
        let (_d, path) = temp_session(&lines, "\n", true);
        let file_len = fs::metadata(&path).unwrap().len();
        let mut request = leaf_request("a1", 5, 1 << 20);
        request.deadline = Some(std::time::Instant::now());
        let result = read_page(&path, &request);
        let error = match result {
            Err(error @ PageError::ScanInProgress { .. }) => error,
            other => panic!("expected ScanInProgress, got {other:?}"),
        };
        let PageError::ScanInProgress {
            expected_id,
            scan_offset,
        } = error
        else {
            unreachable!("matched above");
        };
        assert_eq!(expected_id, "a1");
        assert!(
            scan_offset <= file_len,
            "resume offset must not move forward"
        );
        let resumed = read_page(
            &path,
            &PageRequest {
                start: PageStart::Resume(ScanState {
                    expected_id,
                    scan_offset,
                }),
                max_turns: 5,
                max_bytes: 1 << 20,
                deadline: None,
                cancel: None,
            },
        )
        .expect("resumed scan completes");
        assert_eq!(ids_of(&resumed.entries), vec!["u1", "a1"]);
    }

    #[test]
    fn session_page_cancelled_flag_aborts() {
        let lines = multi_turn_lines();
        let (_d, path) = temp_session(&lines, "\n", true);
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let mut request = leaf_request("a3", 5, 1 << 20);
        request.cancel = Some(cancel);
        assert_eq!(read_page(&path, &request), Err(PageError::Cancelled));
    }

    #[test]
    fn session_page_cold_leaf_skips_half_tail_and_finds_last_valid() {
        let mut lines = multi_turn_lines();
        lines.push("{\"type\":\"message\",\"id\":\"u3\",\"parentId\":\"a3\",\"message\":{\"role\":\"user\",\"con".to_string());
        let (_d, path) = temp_session(&lines, "\n", false);
        let mut file = fs::File::open(&path).unwrap();
        assert_eq!(cold_leaf(&mut file).unwrap().as_deref(), Some("a3"));
        assert!(entry_present(&mut file, "c1").unwrap());
        assert!(!entry_present(&mut file, "nope").unwrap());
    }

    /// Ignored 176 MiB synthetic probe: a giant image line sits mid-chain.
    /// Reading only the newest small turn must not touch it; reading the
    /// whole chain must process it linearly with bounded buffers and a
    /// bounded preview. Run with `--ignored --nocapture`.
    #[test]
    #[ignore = "176 MiB synthetic perf probe; run explicitly with --ignored"]
    fn session_page_perf_probe_176mib() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("picot-session-page-perf-{nonce}"));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let started = std::time::Instant::now();
        {
            let mut file = fs::File::create(&path).unwrap();
            writeln!(
                file,
                "{{\"type\":\"session\",\"id\":\"session-perf\",\"cwd\":\"/tmp\"}}"
            )
            .unwrap();
            writeln!(file, "{}", msg("u1", None, "user", json!("look"))).unwrap();
            // Giant toolResult image line, streamed in 1 MiB chunks.
            write!(file, "{{\"type\":\"message\",\"id\":\"tr1\",\"parentId\":\"u1\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"image\",\"data\":\"").unwrap();
            let chunk = "A".repeat(1024 * 1024);
            for _ in 0..176 {
                file.write_all(chunk.as_bytes()).unwrap();
            }
            writeln!(file, "\",\"mimeType\":\"image/png\"}}]}}}}").unwrap();
            writeln!(
                file,
                "{}",
                msg("a1", Some("tr1"), "assistant", json!("seen"))
            )
            .unwrap();
            writeln!(file, "{}", msg("u2", Some("a1"), "user", json!("next"))).unwrap();
            writeln!(
                file,
                "{}",
                msg("a2", Some("u2"), "assistant", json!("done"))
            )
            .unwrap();
        }
        let file_len = fs::metadata(&path).unwrap().len();
        println!(
            "[perf] fixture bytes={file_len} written in {:?}",
            started.elapsed()
        );

        // Newest turn only: the giant line is older than the page cut.
        let mut file = fs::File::open(&path).unwrap();
        let t = std::time::Instant::now();
        let tail = read_session_page(&mut file, &leaf_request("a2", 1, 8192)).expect("tail page");
        println!(
            "[perf] tail_page {:?} bytes_read={} max_buffered={} materialized={} entries={}",
            t.elapsed(),
            tail.stats.bytes_read,
            tail.stats.max_buffered,
            tail.stats.materialized_bytes,
            tail.entries.len()
        );
        assert_eq!(ids_of(&tail.entries), vec!["u2", "a2"]);
        assert!(
            tail.stats.bytes_read < 1024 * 1024,
            "tail page touched the giant line: {}",
            tail.stats.bytes_read
        );

        // The giant turn itself (leaf a1): it must be previewed, linearly.
        let mut file = fs::File::open(&path).unwrap();
        file.seek(SeekFrom::Start(0)).unwrap();
        let t = std::time::Instant::now();
        let whole = read_session_page(&mut file, &leaf_request("a1", 5, 8192)).expect("whole page");
        println!(
            "[perf] whole_chain {:?} bytes_read={} max_buffered={} materialized={} response={} omitted={} entries={}",
            t.elapsed(), whole.stats.bytes_read, whole.stats.max_buffered, whole.stats.materialized_bytes,
            whole.serialized_len(), whole.omitted, whole.entries.len()
        );
        assert_eq!(ids_of(&whole.entries), vec!["u1", "tr1", "a1"]);
        assert!(whole.omitted);
        assert!(whole.serialized_len() <= 8192);
        assert!(whole.stats.max_buffered <= REVERSE_BLOCK_SIZE);
        assert!(whole.stats.materialized_bytes <= 8192);
        assert!(
            whole.stats.bytes_read >= 176 * 1024 * 1024,
            "giant line processed linearly"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    fn tree_request(leaf: LeafSelection, max_bytes: usize) -> TreeMetaRequest {
        TreeMetaRequest {
            leaf,
            max_bytes,
            navigation_offset: None,
            cancel: None,
        }
    }

    fn read_tree(path: &PathBuf, request: &TreeMetaRequest) -> Result<TreeMetaResult, PageError> {
        let mut file = fs::File::open(path).unwrap();
        read_session_tree_meta(&mut file, request)
    }

    fn tree_header(id: &str) -> String {
        format!("{{\"type\":\"session\",\"id\":\"{id}\"}}")
    }

    #[test]
    fn tree_meta_projects_previews_roles_errors_images_and_skips_big_fields() {
        let big = "A".repeat(200_000);
        let lines = vec![
            tree_header("session-1"),
            // Entry fields out of order; multi-line text with trailing spaces.
            r#"{"message":{"content":[{"type":"text","text":"  first line  \nsecond"}],"role":"user"},"type":"message","parentId":null,"id":"u1"}"#.to_string(),
            r#"{"type":"message","id":"a1","parentId":"u1","message":{"stopReason":"error","role":"assistant","content":""}}"#.to_string(),
            // JSON escapes / UTF-8 / CRLF content string.
            r#"{"type":"message","id":"u2","parentId":"a1","message":{"content":"  \"quoted\" \u4f60\u597d \ud83d\ude00  \r\nnext","role":"user"}}"#.to_string(),
            // Huge base64 image before the type field (out-of-order block fields).
            format!(
                "{{\"type\":\"message\",\"id\":\"img1\",\"parentId\":\"u2\",\"message\":{{\"content\":[{{\"data\":\"{big}\",\"type\":\"image\"}}],\"role\":\"user\"}}}}"
            ),
            r#"{"type":"message","id":"a2","parentId":"img1","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}"#.to_string(),
            r#"{"type":"message","id":"side","parentId":"a1","message":{"role":"assistant","content":"side"}}"#.to_string(),
        ];
        let (dir, path) = temp_session(&lines, "\r\n", true);
        let file_len = fs::metadata(&path).unwrap().len();
        let result = read_tree(
            &path,
            &tree_request(LeafSelection::Known("a2".to_string()), 1 << 20),
        )
        .expect("tree meta");
        assert_eq!(
            ids_of(&result.entries),
            vec!["session-1", "u1", "a1", "u2", "img1", "a2", "side"]
        );
        assert_eq!(result.leaf_id.as_deref(), Some("a2"));
        assert_eq!(result.leaf_state, "known");
        assert!(!result.truncated);
        assert_eq!(result.tail_damaged_offset, None);
        assert_eq!(result.entries[1]["message"]["role"], "user");
        assert_eq!(result.entries[1]["message"]["content"], "first line");
        assert_eq!(result.entries[2]["message"]["stopReason"], "error");
        assert_eq!(
            result.entries[3]["message"]["content"],
            "\"quoted\" 你好 😀"
        );
        assert_eq!(
            result.entries[4]["message"]["content"],
            json!([{"type": "image"}])
        );
        assert_eq!(result.entries[5]["message"]["content"], "ok");
        assert_eq!(result.entries[6]["id"], "side");
        // No giant field or full JSON was materialized; scan is bounded.
        assert!(result.stats.max_buffered <= REVERSE_BLOCK_SIZE);
        assert!(result.stats.materialized_bytes < 4096);
        assert!(result.stats.bytes_read >= file_len);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tree_meta_preview_is_capped_and_tracks_first_non_empty_line_across_blocks() {
        let long_line = "x".repeat(300);
        let lines = vec![
            tree_header("session-1"),
            format!(
                "{{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"text\",\"text\":\"\\n   \\n{long_line}\"}}]}}}}"
            ),
            r#"{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"text":"   ","type":"text"},{"text":"joined line","type":"text"}]}}"#.to_string(),
        ];
        let (dir, path) = temp_session(&lines, "\n", true);
        let result = read_tree(
            &path,
            &tree_request(LeafSelection::Known("a1".to_string()), 1 << 20),
        )
        .expect("tree meta");
        let user_preview = result.entries[1]["message"]["content"].as_str().unwrap();
        assert_eq!(user_preview.chars().count(), 200);
        assert!(user_preview.chars().all(|ch| ch == 'x'));
        // Leading whitespace-only block does not close the line; next text block joins.
        assert_eq!(result.entries[2]["message"]["content"], "joined line");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tree_meta_half_tail_is_marked_and_complete_unterminated_last_line_is_accepted() {
        let base = vec![
            tree_header("session-1"),
            r#"{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"q"}}"#.to_string(),
        ];
        // Complete last line without trailing LF is accepted.
        let complete = vec![
            base[0].clone(),
            base[1].clone(),
            r#"{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":"ok"}}"#.to_string(),
        ];
        let (dir, path) = temp_session(&complete, "\n", false);
        let accepted = read_tree(
            &path,
            &tree_request(LeafSelection::Known("a1".to_string()), 1 << 20),
        )
        .expect("complete final line");
        assert_eq!(ids_of(&accepted.entries), vec!["session-1", "u1", "a1"]);
        assert!(!accepted.truncated);
        let _ = fs::remove_dir_all(&dir);

        // Half-written unterminated tail is not a node/leaf and is marked.
        let mut half = base.clone();
        half.push(r#"{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":"o"#.to_string());
        let (dir, path) = temp_session(&half, "\n", false);
        let marked = read_tree(
            &path,
            &tree_request(LeafSelection::Known("u1".to_string()), 1 << 20),
        )
        .expect("half tail skipped");
        assert_eq!(ids_of(&marked.entries), vec!["session-1", "u1"]);
        assert!(marked.truncated);
        assert!(marked.tail_damaged_offset.is_some());
        let _ = fs::remove_dir_all(&dir);

        // Terminated malformed line is stable damage, not a skipped tail.
        let mut damaged = base.clone();
        damaged.push(r#"{"type":"message","id":"a1","#.to_string());
        let (dir, path) = temp_session(&damaged, "\n", true);
        let error = read_tree(
            &path,
            &tree_request(LeafSelection::Known("u1".to_string()), 1 << 20),
        )
        .unwrap_err();
        assert!(matches!(error, PageError::NodeDamaged { .. }), "{error:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tree_meta_rejects_v1_missing_forward_cycle_duplicate_and_missing_leaf() {
        let header = tree_header("session-1");
        let cases: Vec<(Vec<String>, PageError)> = vec![
            (
                vec![
                    header.clone(),
                    r#"{"type":"message","id":"u1","message":{"role":"user","content":"q"}}"#.to_string(),
                ],
                PageError::UnsupportedV1,
            ),
            (
                vec![
                    header.clone(),
                    r#"{"type":"message","id":"u1","parentId":"ghost","message":{"role":"user","content":"q"}}"#.to_string(),
                ],
                PageError::MissingParent { id: "ghost".to_string() },
            ),
            (
                vec![
                    header.clone(),
                    r#"{"type":"message","id":"u1","parentId":"p1","message":{"role":"user","content":"q"}}"#.to_string(),
                    r#"{"type":"message","id":"p1","parentId":null,"message":{"role":"user","content":"p"}}"#.to_string(),
                ],
                PageError::ForwardReference { id: "p1".to_string() },
            ),
            (
                vec![
                    header.clone(),
                    r#"{"type":"message","id":"u1","parentId":"u1","message":{"role":"user","content":"q"}}"#.to_string(),
                ],
                PageError::Cycle { id: "u1".to_string() },
            ),
            (
                vec![
                    header.clone(),
                    r#"{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"q"}}"#.to_string(),
                    r#"{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"q2"}}"#.to_string(),
                ],
                PageError::Duplicate { id: "u1".to_string() },
            ),
        ];
        for (lines, expected) in cases {
            let (dir, path) = temp_session(&lines, "\n", true);
            let error = read_tree(
                &path,
                &tree_request(LeafSelection::Known("u1".to_string()), 1 << 20),
            )
            .unwrap_err();
            assert_eq!(error, expected);
            let _ = fs::remove_dir_all(&dir);
        }
        // A leaf id absent from the file is an explicit leaf error.
        let (dir, path) = temp_session(&[header], "\n", true);
        let error = read_tree(
            &path,
            &tree_request(LeafSelection::Known("nope".to_string()), 1 << 20),
        )
        .unwrap_err();
        assert_eq!(
            error,
            PageError::LeafNotFound {
                id: "nope".to_string()
            }
        );
        // Explicit null leaf returns the tree with null leaf state.
        let null = read_tree(&path, &tree_request(LeafSelection::Null, 1 << 20)).unwrap();
        assert_eq!(null.leaf_id, None);
        assert_eq!(null.leaf_state, "null");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tree_meta_budget_locks_active_chain_and_cancels() {
        let mut lines = vec![
            tree_header("session-1"),
            r#"{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"root"}}"#.to_string(),
            r#"{"type":"compaction","id":"c1","parentId":"u1"}"#.to_string(),
            r#"{"type":"message","id":"a1","parentId":"c1","message":{"role":"assistant","content":"answer"}}"#.to_string(),
        ];
        // Older side branches that must be cut before the locked chain.
        for index in 0..80 {
            let content = format!("side {index} {}", "y".repeat(120));
            lines.push(format!(
                "{{\"type\":\"message\",\"id\":\"s{index}\",\"parentId\":\"a1\",\"message\":{{\"role\":\"user\",\"content\":\"{content}\"}}}}"
            ));
        }
        lines.push(r#"{"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"newest"}}"#.to_string());
        let (dir, path) = temp_session(&lines, "\n", true);
        let full = read_tree(
            &path,
            &tree_request(LeafSelection::Known("u2".to_string()), 1 << 20),
        )
        .unwrap();
        assert!(!full.truncated);
        assert_eq!(full.entries.len(), lines.len());

        let budget = 2500;
        let cut = read_tree(
            &path,
            &tree_request(LeafSelection::Known("u2".to_string()), budget),
        )
        .unwrap();
        assert!(cut.truncated);
        let kept = ids_of(&cut.entries);
        // Active chain locked atomically (header not required; chain is).
        for id in ["u1", "c1", "a1", "u2"] {
            assert!(kept.contains(&id.to_string()), "missing {id}: {kept:?}");
        }
        assert!(kept.len() < lines.len());
        let cut_bytes = serde_json::to_string(&cut.entries).unwrap().len();
        assert!(cut_bytes <= budget, "{cut_bytes} > {budget}");

        // Impossible budget for the active chain is explicit.
        let tiny = read_tree(
            &path,
            &tree_request(LeafSelection::Known("u2".to_string()), 16),
        )
        .unwrap_err();
        assert_eq!(tiny, PageError::BudgetTooSmall);

        let mut request = tree_request(LeafSelection::Known("u2".to_string()), 1 << 20);
        request.cancel = Some(std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
            true,
        )));
        assert_eq!(read_tree(&path, &request), Err(PageError::Cancelled));
        let _ = fs::remove_dir_all(&dir);
    }

    fn oracle_locate(
        path: &PathBuf,
        leaf: &str,
        entry_id: &str,
        max_turns: usize,
        max_bytes: usize,
    ) -> Result<PageStart, String> {
        let mut start = PageStart::Leaf(LeafSelection::Known(leaf.to_string()));
        loop {
            let page = read_page(
                path,
                &PageRequest {
                    start: start.clone(),
                    max_turns,
                    max_bytes,
                    deadline: None,
                    cancel: None,
                },
            )
            .map_err(|error| format!("{error:?}"))?;
            if page
                .entries
                .iter()
                .any(|entry| entry["id"].as_str() == Some(entry_id))
            {
                return Ok(start);
            }
            if !page.has_more {
                let mut file = fs::File::open(path).unwrap();
                let present = entry_present(&mut file, entry_id).unwrap();
                return Err(if present {
                    "entry_not_active".to_string()
                } else {
                    "entry_not_found".to_string()
                });
            }
            start = PageStart::Resume(page.next.expect("continuation issued"));
        }
    }

    fn walk_locate(
        path: &PathBuf,
        leaf: &str,
        entry_id: &str,
        max_turns: usize,
        max_bytes: usize,
    ) -> Result<LocateOutcome, PageError> {
        let mut file = fs::File::open(path).unwrap();
        locate_page_start(
            &mut file,
            PageStart::Leaf(LeafSelection::Known(leaf.to_string())),
            entry_id,
            max_turns,
            max_bytes,
            None,
            None,
        )
    }

    #[test]
    fn locate_page_start_matches_the_page_walking_oracle() {
        let lines = vec![
            header(),
            msg("u1", None, "user", serde_json::json!("q1")),
            msg("a1", Some("u1"), "assistant", serde_json::json!("a1")),
            r#"{"type":"compaction","id":"c1","parentId":"a1"}"#.to_string(),
            msg("t1", Some("c1"), "toolResult", serde_json::json!("tool")),
            msg("side", Some("c1"), "user", serde_json::json!("side branch")),
            msg("u2", Some("t1"), "user", serde_json::json!("q2")),
            msg("a2", Some("u2"), "assistant", serde_json::json!("a2")),
            msg("u3", Some("a2"), "user", serde_json::json!("q3")),
            msg("a3", Some("u3"), "assistant", serde_json::json!("a3")),
        ];
        let (dir, path) = temp_session(&lines, "\n", true);
        for (max_turns, max_bytes) in [(1usize, 1 << 20), (2, 1 << 20), (5, 1 << 20), (1, 700)] {
            for target in [
                "u1",
                "a1",
                "c1",
                "t1",
                "u2",
                "a2",
                "u3",
                "a3",
                "side",
                "ghost",
                "session-1",
            ] {
                let expected = oracle_locate(&path, "a3", target, max_turns, max_bytes);
                let actual = walk_locate(&path, "a3", target, max_turns, max_bytes);
                match (expected, actual) {
                    (Ok(expected_start), Ok(LocateOutcome::Found { start, stats, .. })) => {
                        assert_eq!(
                            start, expected_start,
                            "turn/bytes {max_turns}/{max_bytes} {target}"
                        );
                        assert_eq!(stats.materialized_bytes, 0, "locate never materializes");
                    }
                    (Err(expected_code), Ok(LocateOutcome::NotActive { .. })) => {
                        assert!(
                            expected_code.contains("entry_not_active")
                                || expected_code.contains("broken_chain"),
                            "{target}: {expected_code}"
                        );
                    }
                    (Err(expected_code), Ok(LocateOutcome::NotFound { .. })) => {
                        assert!(
                            expected_code.contains("entry_not_found"),
                            "{target}: {expected_code}"
                        );
                    }
                    (Err(expected_code), Err(error)) => {
                        assert_eq!(
                            format!("{error:?}"),
                            expected_code,
                            "{target} turn/bytes {max_turns}/{max_bytes}"
                        );
                    }
                    (expected, actual) => {
                        panic!("{target} turn/bytes {max_turns}/{max_bytes}: {expected:?} vs {actual:?}");
                    }
                }
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn locate_page_start_detects_inactive_entries_on_both_sides_of_the_chain() {
        // An inactive root physically before the active root (prefix probe)
        // and an inactive branch line appended after the active leaf (walk
        // probe) are both inactive, while an absent id stays not-found.
        let lines = vec![
            header(),
            msg(
                "old-root",
                None,
                "user",
                serde_json::json!("abandoned root"),
            ),
            msg("u2", None, "user", serde_json::json!("active root")),
            msg(
                "a2",
                Some("u2"),
                "assistant",
                serde_json::json!("active answer"),
            ),
            msg(
                "late-side",
                Some("u2"),
                "user",
                serde_json::json!("late side"),
            ),
        ];
        let (dir, path) = temp_session(&lines, "\n", true);
        assert!(matches!(
            walk_locate(&path, "a2", "old-root", 5, 1 << 20).unwrap(),
            LocateOutcome::NotActive { .. }
        ));
        assert!(matches!(
            walk_locate(&path, "a2", "late-side", 5, 1 << 20).unwrap(),
            LocateOutcome::NotActive { .. }
        ));
        assert!(matches!(
            walk_locate(&path, "a2", "ghost", 5, 1 << 20).unwrap(),
            LocateOutcome::NotFound { .. }
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn locate_page_start_preserves_deadline_cancel_and_oversized_preview() {
        let lines = vec![
            header(),
            msg("u1", None, "user", serde_json::json!("x".repeat(4000))),
            msg(
                "a1",
                Some("u1"),
                "assistant",
                serde_json::json!("y".repeat(4000)),
            ),
            msg("u2", Some("a1"), "user", serde_json::json!("small")),
            msg("a2", Some("u2"), "assistant", serde_json::json!("small")),
        ];
        let (dir, path) = temp_session(&lines, "\n", true);
        // Oversized turn is still found inside its bounded preview page run.
        let found = walk_locate(&path, "a2", "u1", 5, 1500).unwrap();
        match found {
            LocateOutcome::Found { start, .. } => {
                let page = read_page(
                    &path,
                    &PageRequest {
                        start,
                        max_turns: 5,
                        max_bytes: 1500,
                        deadline: None,
                        cancel: None,
                    },
                )
                .unwrap();
                assert!(page.omitted);
                assert!(ids_of(&page.entries).contains(&"u1".to_string()));
            }
            other => panic!("expected found: {other:?}"),
        }
        // Impossible preview budget surfaces BudgetTooSmall like the old walk.
        assert_eq!(
            walk_locate(&path, "a2", "u1", 5, 120).unwrap_err(),
            PageError::BudgetTooSmall
        );
        // Deadline expiry yields a monotonic scan continuation.
        let mut file = fs::File::open(&path).unwrap();
        let expired = locate_page_start(
            &mut file,
            PageStart::Leaf(LeafSelection::Known("a2".to_string())),
            "u1",
            5,
            1 << 20,
            Some(Instant::now()),
            None,
        );
        assert!(matches!(expired, Err(PageError::ScanInProgress { .. })));
        let mut file = fs::File::open(&path).unwrap();
        let cancelled = locate_page_start(
            &mut file,
            PageStart::Leaf(LeafSelection::Known("a2".to_string())),
            "u1",
            5,
            1 << 20,
            None,
            Some(Arc::new(AtomicBool::new(true))),
        );
        assert_eq!(cancelled, Err(PageError::Cancelled));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn locate_page_start_does_not_materialize_intermediate_pages() {
        let mut lines = vec![header()];
        let mut parent: Option<String> = None;
        for index in 0..60 {
            let user = format!("u{index}");
            let answer = format!("a{index}");
            lines.push(msg(
                &user,
                parent.as_deref(),
                "user",
                serde_json::json!(format!("prompt {index} {}", "p".repeat(2048))),
            ));
            lines.push(msg(
                &answer,
                Some(&user),
                "assistant",
                serde_json::json!(format!("answer {index} {}", "a".repeat(2048))),
            ));
            parent = Some(answer);
        }
        let (dir, path) = temp_session(&lines, "\n", true);
        let file_len = fs::metadata(&path).unwrap().len();
        // Old locate: page-by-page full reads, materializing every page on
        // the way to the oldest turn.
        let mut old_bytes = 0u64;
        let mut old_materialized = 0usize;
        let mut start = PageStart::Leaf(LeafSelection::Known("a59".to_string()));
        loop {
            let page = read_page(
                &path,
                &PageRequest {
                    start: start.clone(),
                    max_turns: 5,
                    max_bytes: 1 << 20,
                    deadline: None,
                    cancel: None,
                },
            )
            .unwrap();
            old_bytes += page.stats.bytes_read;
            old_materialized += page.stats.materialized_bytes;
            if page
                .entries
                .iter()
                .any(|entry| entry["id"].as_str() == Some("u0"))
            {
                break;
            }
            if !page.has_more {
                break;
            }
            start = PageStart::Resume(page.next.expect("continuation issued"));
        }
        let found = walk_locate(&path, "a59", "u0", 5, 1 << 20).unwrap();
        match found {
            LocateOutcome::Found { start, stats, .. } => {
                assert_eq!(stats.materialized_bytes, 0);
                assert!(
                    old_materialized > 0 && stats.materialized_bytes < old_materialized,
                    "old materialized {old_materialized}, walk {stats:?}"
                );
                assert!(
                    stats.bytes_read < old_bytes,
                    "walk {} vs old {old_bytes}: {stats:?}",
                    stats.bytes_read
                );
                let page = read_page(
                    &path,
                    &PageRequest {
                        start,
                        max_turns: 5,
                        max_bytes: 1 << 20,
                        deadline: None,
                        cancel: None,
                    },
                )
                .unwrap();
                assert!(ids_of(&page.entries).contains(&"u0".to_string()));
                // One page materialization only, replacing the old full walk:
                // every intermediate page's entry values are never built.
                assert!(
                    page.stats.materialized_bytes < old_materialized,
                    "old materialized {old_materialized}, page {:?}",
                    page.stats
                );
                assert!(
                    page.stats.materialized_bytes < (file_len / 4) as usize,
                    "page materialized too much: {:?}",
                    page.stats
                );
            }
            other => panic!("expected found: {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
