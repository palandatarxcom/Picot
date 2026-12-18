// ABOUTME: Bounded streaming JSONL text scan for sidebar session search.
// ABOUTME: Extracts snippets and entry ids without materializing whole lines,
// ABOUTME: giant image/base64 fields, or serde_json::Value trees.

use std::collections::VecDeque;
use std::io::Read;

pub(crate) const SEARCH_CHUNK_SIZE: usize = 64 * 1024;
const SNIPPET_CONTEXT_CHARS: usize = 60;
const FIRST_MESSAGE_CHARS: usize = 120;
const MAX_DEPTH: usize = 200;
const MAX_KEY_CHARS: usize = 1024;
const MAX_ID_CHARS: usize = 1024;
const MAX_SMALL_CHARS: usize = 512;
const MAX_METADATA_CHARS: usize = 8 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SearchMatch {
    pub entry_id: Option<String>,
    pub role: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct SearchScanStats {
    pub bytes_read: u64,
    pub max_buffered: usize,
}

#[derive(Debug, Default)]
pub(crate) struct SessionSearchScan {
    pub session_id: Option<String>,
    pub session_timestamp: String,
    pub session_name: Option<String>,
    pub cwd: Option<String>,
    pub first_message: Option<String>,
    pub matches: Vec<SearchMatch>,
    pub user_messages: usize,
    pub line_count: usize,
    pub stats: SearchScanStats,
}

/// Scan one session JSONL stream for `query` and session metadata. Every line
/// is parsed as a bounded byte stream: giant strings in unselected fields are
/// skipped without allocating, and the whole file is never held in memory.
pub(crate) fn scan_session_for_search<R: Read>(
    reader: &mut R,
    query: &str,
    max_matches: usize,
) -> SessionSearchScan {
    let query = SearchQuery::new(query);
    let mut stream = LineStream::new(reader);
    let mut scan = SessionSearchScan::default();
    loop {
        let outcome = {
            let mut parser = JsonParser::new(&mut stream);
            parse_session_line(&mut parser, &query)
        };
        let had_non_ws = stream.finish_line();
        if had_non_ws {
            scan.line_count += 1;
        }
        if let Ok(Some(fields)) = outcome {
            apply_line(&mut scan, fields, max_matches);
        }
        if stream.is_eof() {
            break;
        }
    }
    scan.stats.bytes_read = stream.bytes_read();
    scan.stats.max_buffered = stream.max_buffered();
    scan
}

struct SearchQuery {
    needle: Vec<char>,
    failure: Vec<usize>,
    ring_capacity: usize,
}

impl SearchQuery {
    fn new(query: &str) -> Self {
        let needle: Vec<char> = query.to_lowercase().chars().collect();
        let failure = build_failure(&needle);
        let ring_capacity = SNIPPET_CONTEXT_CHARS + needle.len() + 8;
        Self {
            needle,
            failure,
            ring_capacity,
        }
    }
}

fn build_failure(needle: &[char]) -> Vec<usize> {
    let mut failure = vec![0usize; needle.len()];
    let mut matched = 0usize;
    for index in 1..needle.len() {
        while matched > 0 && needle[index] != needle[matched] {
            matched = failure[matched - 1];
        }
        if needle[index] == needle[matched] {
            matched += 1;
        }
        failure[index] = matched;
    }
    failure
}

struct TextCollector<'q> {
    query: &'q SearchQuery,
    head: String,
    head_chars: usize,
    total_chars: usize,
    ring: VecDeque<char>,
    kmp_state: usize,
    lower_origins: VecDeque<usize>,
    matched: bool,
    snippet_chars: Vec<char>,
    start_ordinal: usize,
    target_end: usize,
    snippet_complete: bool,
    has_more_after: bool,
}

impl<'q> TextCollector<'q> {
    fn new(query: &'q SearchQuery) -> Self {
        Self {
            query,
            head: String::new(),
            head_chars: 0,
            total_chars: 0,
            ring: VecDeque::with_capacity(query.ring_capacity),
            kmp_state: 0,
            lower_origins: VecDeque::with_capacity(query.needle.len()),
            matched: false,
            snippet_chars: Vec::new(),
            start_ordinal: 0,
            target_end: 0,
            snippet_complete: false,
            has_more_after: false,
        }
    }

    fn buffer_budget(&self) -> usize {
        self.query.ring_capacity * 4
            + (FIRST_MESSAGE_CHARS + self.query.needle.len() + 2 * SNIPPET_CONTEXT_CHARS + 8) * 4
            + self.query.needle.len() * 8
    }

    fn can_bulk_skip(&self) -> bool {
        self.matched
            && self.snippet_complete
            && self.has_more_after
            && self.head_chars >= FIRST_MESSAGE_CHARS
    }

    fn feed(&mut self, ch: char) {
        let index = self.total_chars;
        self.total_chars += 1;
        if self.head_chars < FIRST_MESSAGE_CHARS {
            self.head.push(ch);
            self.head_chars += 1;
        }
        if self.matched {
            if self.snippet_complete {
                if index >= self.target_end {
                    self.has_more_after = true;
                }
                return;
            }
            if index < self.target_end {
                self.snippet_chars.push(ch);
            }
            if index + 1 >= self.target_end {
                self.snippet_complete = true;
            }
            return;
        }
        let needle = &self.query.needle;
        if needle.is_empty() {
            return;
        }
        self.ring.push_back(ch);
        while self.ring.len() > self.query.ring_capacity {
            self.ring.pop_front();
        }
        for lower in ch.to_lowercase() {
            self.lower_origins.push_back(index);
            while self.lower_origins.len() > needle.len() {
                self.lower_origins.pop_front();
            }
            while self.kmp_state > 0 && needle[self.kmp_state] != lower {
                self.kmp_state = self.query.failure[self.kmp_state - 1];
            }
            if needle[self.kmp_state] == lower {
                self.kmp_state += 1;
            }
            if self.kmp_state == needle.len() {
                let origin = self.lower_origins.front().copied().unwrap_or(index);
                self.begin_match(origin, index);
                break;
            }
        }
    }

    fn begin_match(&mut self, origin: usize, index: usize) {
        self.matched = true;
        self.start_ordinal = origin.saturating_sub(SNIPPET_CONTEXT_CHARS);
        self.target_end = origin + self.query.needle.len() + SNIPPET_CONTEXT_CHARS;
        let ring_start = (index + 1).saturating_sub(self.ring.len());
        let skip = self.start_ordinal.saturating_sub(ring_start);
        self.snippet_chars = self.ring.iter().skip(skip).copied().collect();
        if index + 1 >= self.target_end {
            self.snippet_complete = true;
        }
    }

    fn head_text(&self) -> String {
        self.head.clone()
    }

    fn snippet_text(&self) -> Option<String> {
        if !self.matched {
            return None;
        }
        let body: String = self.snippet_chars.iter().collect();
        let body = body.replace('\n', " ");
        let mut snippet = String::new();
        if self.start_ordinal > 0 {
            snippet.push('…');
        }
        snippet.push_str(&body);
        if self.has_more_after {
            snippet.push('…');
        }
        Some(snippet)
    }
}

fn read_text_value<'q, 'p, 's, R: Read>(
    parser: &mut JsonParser<'p, 's, R>,
    query: &'q SearchQuery,
) -> Result<TextCollector<'q>, String> {
    // Opening quote already consumed.
    let mut collector = TextCollector::new(query);
    parser.note(collector.buffer_budget());
    loop {
        if collector.can_bulk_skip() {
            parser.skip_string_rest()?;
            return Ok(collector);
        }
        match parser.decode_char()? {
            None => return Ok(collector),
            Some(ch) => collector.feed(ch),
        }
    }
}

#[derive(Default)]
struct LineFields<'q> {
    entry_type: Option<String>,
    id: Option<String>,
    timestamp: Option<String>,
    cwd: Option<String>,
    name: Option<String>,
    message: Option<MessageFields<'q>>,
}

#[derive(Default)]
struct MessageFields<'q> {
    role: Option<String>,
    content: Option<TextCollector<'q>>,
}

fn apply_line(scan: &mut SessionSearchScan, fields: LineFields<'_>, max_matches: usize) {
    match fields.entry_type.as_deref() {
        Some("session") => {
            scan.session_id = fields.id;
            scan.session_timestamp = fields.timestamp.unwrap_or_default();
            scan.cwd = fields.cwd;
        }
        Some("session_info") => {
            scan.session_name = fields.name;
        }
        Some("message") => {
            if let Some(message) = fields.message {
                let role = message.role.unwrap_or_else(|| "unknown".to_string());
                if role == "user" {
                    scan.user_messages += 1;
                }
                if let Some(text) = message.content {
                    if role == "user" && scan.first_message.is_none() {
                        scan.first_message = Some(text.head_text());
                    }
                    if scan.matches.len() < max_matches {
                        if let Some(snippet) = text.snippet_text() {
                            scan.matches.push(SearchMatch {
                                entry_id: fields.id,
                                role,
                                snippet,
                            });
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn parse_session_line<'q, 'p, 's, R: Read>(
    parser: &mut JsonParser<'p, 's, R>,
    query: &'q SearchQuery,
) -> Result<Option<LineFields<'q>>, String> {
    parser.skip_ws()?;
    match parser.peek_byte()? {
        None => return Ok(None),
        Some(b'{') => {
            parser.next_byte()?;
        }
        Some(_) => {
            parser.skip_value(1)?;
            return Ok(None);
        }
    }
    let mut fields = LineFields::default();
    parser.skip_ws()?;
    if parser.peek_byte()? == Some(b'}') {
        parser.next_byte()?;
    } else {
        loop {
            parser.skip_ws()?;
            parser.expect(b'"')?;
            let key = parser.read_string_capped(MAX_KEY_CHARS)?;
            parser.skip_ws()?;
            parser.expect(b':')?;
            match key.as_deref() {
                Some("type") => fields.entry_type = parser.read_string_field(MAX_SMALL_CHARS)?,
                Some("id") => fields.id = parser.read_string_field(MAX_ID_CHARS)?,
                Some("timestamp") => {
                    fields.timestamp = parser.read_string_field(MAX_METADATA_CHARS)?;
                }
                Some("cwd") => fields.cwd = parser.read_string_field(MAX_METADATA_CHARS)?,
                Some("name") => fields.name = parser.read_string_field(MAX_METADATA_CHARS)?,
                Some("message") => fields.message = parse_message(parser, query)?,
                _ => parser.skip_value(1)?,
            }
            parser.skip_ws()?;
            match parser.next_byte()? {
                Some(b',') => continue,
                Some(b'}') => break,
                _ => return Err("expected ',' or '}'".to_string()),
            }
        }
    }
    parser.skip_ws()?;
    if parser.next_byte()?.is_some() {
        return Err("trailing bytes after json value".to_string());
    }
    Ok(Some(fields))
}

fn parse_message<'q, 'p, 's, R: Read>(
    parser: &mut JsonParser<'p, 's, R>,
    query: &'q SearchQuery,
) -> Result<Option<MessageFields<'q>>, String> {
    parser.skip_ws()?;
    if parser.peek_byte()? != Some(b'{') {
        parser.skip_value(1)?;
        return Ok(None);
    }
    parser.next_byte()?;
    let mut fields = MessageFields::default();
    parser.skip_ws()?;
    if parser.peek_byte()? == Some(b'}') {
        parser.next_byte()?;
        return Ok(Some(fields));
    }
    loop {
        parser.skip_ws()?;
        parser.expect(b'"')?;
        let key = parser.read_string_capped(MAX_KEY_CHARS)?;
        parser.skip_ws()?;
        parser.expect(b':')?;
        match key.as_deref() {
            Some("role") => fields.role = parser.read_string_field(MAX_SMALL_CHARS)?,
            Some("content") => fields.content = parse_content(parser, query)?,
            _ => parser.skip_value(2)?,
        }
        parser.skip_ws()?;
        match parser.next_byte()? {
            Some(b',') => continue,
            Some(b'}') => break,
            _ => return Err("expected ',' or '}'".to_string()),
        }
    }
    Ok(Some(fields))
}

fn parse_content<'q, 'p, 's, R: Read>(
    parser: &mut JsonParser<'p, 's, R>,
    query: &'q SearchQuery,
) -> Result<Option<TextCollector<'q>>, String> {
    parser.skip_ws()?;
    match parser.peek_byte()? {
        Some(b'"') => {
            parser.next_byte()?;
            Ok(Some(read_text_value(parser, query)?))
        }
        Some(b'[') => {
            parser.next_byte()?;
            let mut first_text_seen = false;
            let mut selected = None;
            parser.skip_ws()?;
            if parser.peek_byte()? == Some(b']') {
                parser.next_byte()?;
                return Ok(None);
            }
            loop {
                parser.skip_ws()?;
                if parser.peek_byte()? == Some(b'{') {
                    parser.next_byte()?;
                    let (block_type, text) = parse_content_block(parser, query, !first_text_seen)?;
                    if !first_text_seen && block_type.as_deref() == Some("text") {
                        first_text_seen = true;
                        selected = text;
                    }
                } else {
                    parser.skip_value(3)?;
                }
                parser.skip_ws()?;
                match parser.next_byte()? {
                    Some(b',') => continue,
                    Some(b']') => break,
                    _ => return Err("expected ',' or ']'".to_string()),
                }
            }
            Ok(selected)
        }
        Some(_) => {
            parser.skip_value(1)?;
            Ok(None)
        }
        None => Err("unexpected end of line".to_string()),
    }
}

fn parse_content_block<'q, 'p, 's, R: Read>(
    parser: &mut JsonParser<'p, 's, R>,
    query: &'q SearchQuery,
    collect_text: bool,
) -> Result<(Option<String>, Option<TextCollector<'q>>), String> {
    // Opening '{' already consumed.
    let mut block_type = None;
    let mut text = None;
    parser.skip_ws()?;
    if parser.peek_byte()? == Some(b'}') {
        parser.next_byte()?;
        return Ok((block_type, text));
    }
    loop {
        parser.skip_ws()?;
        parser.expect(b'"')?;
        let key = parser.read_string_capped(MAX_KEY_CHARS)?;
        parser.skip_ws()?;
        parser.expect(b':')?;
        match key.as_deref() {
            Some("type") => block_type = parser.read_string_field(MAX_SMALL_CHARS)?,
            Some("text") if collect_text => {
                parser.skip_ws()?;
                if parser.peek_byte()? == Some(b'"') {
                    parser.next_byte()?;
                    text = Some(read_text_value(parser, query)?);
                } else {
                    parser.skip_value(2)?;
                    text = None;
                }
            }
            _ => parser.skip_value(2)?,
        }
        parser.skip_ws()?;
        match parser.next_byte()? {
            Some(b',') => continue,
            Some(b'}') => break,
            _ => return Err("expected ',' or '}'".to_string()),
        }
    }
    Ok((block_type, text))
}

// ---- chunked line source ----------------------------------------------

struct ChunkReader<'a, R: Read> {
    reader: &'a mut R,
    buf: Vec<u8>,
    pos: usize,
    len: usize,
    eof: bool,
    bytes_read: u64,
}

impl<'a, R: Read> ChunkReader<'a, R> {
    fn new(reader: &'a mut R) -> Self {
        Self {
            reader,
            buf: vec![0; SEARCH_CHUNK_SIZE],
            pos: 0,
            len: 0,
            eof: false,
            bytes_read: 0,
        }
    }

    fn refill(&mut self) -> bool {
        if self.eof {
            return false;
        }
        loop {
            match self.reader.read(&mut self.buf) {
                Ok(0) => {
                    self.eof = true;
                    return false;
                }
                Ok(read) => {
                    self.pos = 0;
                    self.len = read;
                    self.bytes_read += read as u64;
                    return true;
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    self.eof = true;
                    return false;
                }
            }
        }
    }

    fn next_byte(&mut self) -> Option<u8> {
        if self.pos >= self.len && !self.refill() {
            return None;
        }
        let byte = self.buf[self.pos];
        self.pos += 1;
        Some(byte)
    }
}

struct LineStream<'a, R: Read> {
    inner: ChunkReader<'a, R>,
    line_ended: bool,
    eof: bool,
    line_has_non_ws: bool,
    max_buffered: usize,
}

impl<'a, R: Read> LineStream<'a, R> {
    fn new(reader: &'a mut R) -> Self {
        Self {
            inner: ChunkReader::new(reader),
            line_ended: false,
            eof: false,
            line_has_non_ws: false,
            max_buffered: SEARCH_CHUNK_SIZE,
        }
    }

    fn is_eof(&self) -> bool {
        self.eof
    }

    fn bytes_read(&self) -> u64 {
        self.inner.bytes_read
    }

    fn max_buffered(&self) -> usize {
        self.max_buffered
    }

    fn observe(&mut self, bytes: usize) {
        self.max_buffered = self.max_buffered.max(bytes);
    }

    fn next_byte(&mut self) -> Result<Option<u8>, String> {
        if self.line_ended || self.eof {
            return Ok(None);
        }
        match self.inner.next_byte() {
            None => {
                self.eof = true;
                Ok(None)
            }
            Some(b'\n') => {
                self.line_ended = true;
                Ok(None)
            }
            Some(byte) => {
                if !byte.is_ascii_whitespace() {
                    self.line_has_non_ws = true;
                }
                Ok(Some(byte))
            }
        }
    }

    fn finish_line(&mut self) -> bool {
        while !self.line_ended && !self.eof {
            match self.inner.next_byte() {
                None => self.eof = true,
                Some(b'\n') => self.line_ended = true,
                Some(byte) => {
                    if !byte.is_ascii_whitespace() {
                        self.line_has_non_ws = true;
                    }
                }
            }
        }
        let had_non_ws = self.line_has_non_ws;
        self.line_has_non_ws = false;
        if self.line_ended && !self.eof {
            self.line_ended = false;
        }
        had_non_ws
    }

    fn skip_string_body(&mut self) -> Result<(), String> {
        loop {
            if self.line_ended || self.eof {
                return Err("unterminated string".to_string());
            }
            if self.inner.pos >= self.inner.len && !self.inner.refill() {
                self.eof = true;
                return Err("unterminated string".to_string());
            }
            let slice = &self.inner.buf[self.inner.pos..self.inner.len];
            let special = slice.iter().position(|byte| {
                matches!(*byte, b'"' | b'\\' | b'\n') || *byte < 0x20 || *byte >= 0x80
            });
            let Some(index) = special else {
                self.inner.pos = self.inner.len;
                continue;
            };
            self.inner.pos += index;
            let byte = self.inner.buf[self.inner.pos];
            if byte == b'"' {
                self.inner.pos += 1;
                return Ok(());
            }
            if byte == b'\n' {
                self.inner.pos += 1;
                self.line_ended = true;
                return Err("control character in string".to_string());
            }
            self.inner.pos += 1;
            if byte == b'\\' {
                decode_escape_from(self)?;
            } else if byte < 0x20 {
                return Err("control character in string".to_string());
            } else {
                decode_utf8_from(self, byte)?;
            }
        }
    }
}

// ---- bounded JSON reader ----------------------------------------------

trait JsonBytes {
    fn next_json_byte(&mut self) -> Result<Option<u8>, String>;
}

impl<R: Read> JsonBytes for LineStream<'_, R> {
    fn next_json_byte(&mut self) -> Result<Option<u8>, String> {
        self.next_byte()
    }
}

fn decode_hex4_from<S: JsonBytes + ?Sized>(source: &mut S) -> Result<u32, String> {
    let mut value = 0u32;
    for _ in 0..4 {
        let byte = source
            .next_json_byte()?
            .ok_or_else(|| "unterminated unicode escape".to_string())?;
        let digit = (byte as char)
            .to_digit(16)
            .ok_or_else(|| "bad unicode escape".to_string())?;
        value = value * 16 + digit;
    }
    Ok(value)
}

fn decode_escape_from<S: JsonBytes + ?Sized>(source: &mut S) -> Result<char, String> {
    match source.next_json_byte()? {
        Some(b'"') => Ok('"'),
        Some(b'\\') => Ok('\\'),
        Some(b'/') => Ok('/'),
        Some(b'b') => Ok('\u{08}'),
        Some(b'f') => Ok('\u{0c}'),
        Some(b'n') => Ok('\n'),
        Some(b'r') => Ok('\r'),
        Some(b't') => Ok('\t'),
        Some(b'u') => {
            let first = decode_hex4_from(source)?;
            if (0xd800..0xdc00).contains(&first) {
                if source.next_json_byte()? != Some(b'\\') || source.next_json_byte()? != Some(b'u')
                {
                    return Err("unpaired surrogate escape".to_string());
                }
                let second = decode_hex4_from(source)?;
                if !(0xdc00..0xe000).contains(&second) {
                    return Err("unpaired surrogate escape".to_string());
                }
                let combined = 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00);
                char::from_u32(combined).ok_or_else(|| "bad surrogate pair".to_string())
            } else if (0xdc00..0xe000).contains(&first) {
                Err("lone low surrogate escape".to_string())
            } else {
                char::from_u32(first).ok_or_else(|| "bad unicode escape".to_string())
            }
        }
        _ => Err("bad string escape".to_string()),
    }
}

fn decode_utf8_from<S: JsonBytes + ?Sized>(source: &mut S, first: u8) -> Result<char, String> {
    let extra = if first >= 0xf0 {
        3
    } else if first >= 0xe0 {
        2
    } else if first >= 0xc0 {
        1
    } else {
        return Err("bad utf-8 lead byte".to_string());
    };
    let mut bytes = [0u8; 4];
    bytes[0] = first;
    for slot in bytes.iter_mut().take(extra + 1).skip(1) {
        let next = source
            .next_json_byte()?
            .ok_or_else(|| "unterminated utf-8 sequence".to_string())?;
        if !(0x80..0xc0).contains(&next) {
            return Err("bad utf-8 continuation".to_string());
        }
        *slot = next;
    }
    let text = std::str::from_utf8(&bytes[..=extra]).map_err(|_| "invalid utf-8".to_string())?;
    text.chars()
        .next()
        .ok_or_else(|| "empty utf-8 sequence".to_string())
}

struct JsonParser<'p, 's, R: Read> {
    src: &'p mut LineStream<'s, R>,
    peeked: Option<u8>,
}

impl<'p, 's, R: Read> JsonParser<'p, 's, R> {
    fn new(src: &'p mut LineStream<'s, R>) -> Self {
        Self { src, peeked: None }
    }

    fn note(&mut self, bytes: usize) {
        self.src.observe(bytes);
    }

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
            _ => Err(format!("expected '{}'", want as char)),
        }
    }

    fn skip_string_rest(&mut self) -> Result<(), String> {
        self.src.skip_string_body()
    }

    fn decode_char(&mut self) -> Result<Option<char>, String> {
        match self.next_byte()? {
            None => Err("unterminated string".to_string()),
            Some(b'"') => Ok(None),
            Some(b'\\') => Ok(Some(decode_escape_from(self)?)),
            Some(byte) if byte < 0x20 => Err("control character in string".to_string()),
            Some(byte) if byte < 0x80 => Ok(Some(byte as char)),
            Some(byte) => Ok(Some(decode_utf8_from(self, byte)?)),
        }
    }

    fn read_string_capped(&mut self, cap_chars: usize) -> Result<Option<String>, String> {
        let mut out = String::new();
        let mut count = 0usize;
        loop {
            match self.decode_char()? {
                None => {
                    self.note(out.len());
                    return Ok(Some(out));
                }
                Some(ch) => {
                    if count < cap_chars {
                        out.push(ch);
                        count += 1;
                    } else {
                        self.src.skip_string_body()?;
                        self.note(out.len());
                        return Ok(None);
                    }
                }
            }
        }
    }

    fn read_string_field(&mut self, cap_chars: usize) -> Result<Option<String>, String> {
        self.skip_ws()?;
        if self.peek_byte()? == Some(b'"') {
            self.next_byte()?;
            self.read_string_capped(cap_chars)
        } else {
            self.skip_value(2)?;
            Ok(None)
        }
    }

    fn read_literal_rest(&mut self, rest: &str) -> Result<(), String> {
        for want in rest.bytes() {
            self.expect(want)?;
        }
        Ok(())
    }

    fn skip_number(&mut self, first: u8) -> Result<(), String> {
        let mut token = Vec::new();
        token.push(first);
        while let Some(byte @ (b'-' | b'+' | b'0'..=b'9' | b'.' | b'e' | b'E')) =
            self.peek_byte()?
        {
            self.next_byte()?;
            token.push(byte);
            if token.len() > 128 {
                return Err("number token too long".to_string());
            }
        }
        let text = std::str::from_utf8(&token).map_err(|_| "bad number".to_string())?;
        serde_json::from_str::<serde_json::Number>(text).map_err(|_| "bad number".to_string())?;
        Ok(())
    }

    fn skip_object_body(&mut self, depth: usize) -> Result<(), String> {
        self.skip_ws()?;
        if self.peek_byte()? == Some(b'}') {
            self.next_byte()?;
            return Ok(());
        }
        loop {
            self.skip_ws()?;
            self.expect(b'"')?;
            self.skip_string_rest()?;
            self.skip_ws()?;
            self.expect(b':')?;
            self.skip_value(depth + 1)?;
            self.skip_ws()?;
            match self.next_byte()? {
                Some(b',') => continue,
                Some(b'}') => return Ok(()),
                _ => return Err("expected ',' or '}'".to_string()),
            }
        }
    }

    fn skip_array_body(&mut self, depth: usize) -> Result<(), String> {
        self.skip_ws()?;
        if self.peek_byte()? == Some(b']') {
            self.next_byte()?;
            return Ok(());
        }
        loop {
            self.skip_value(depth + 1)?;
            self.skip_ws()?;
            match self.next_byte()? {
                Some(b',') => continue,
                Some(b']') => return Ok(()),
                _ => return Err("expected ',' or ']'".to_string()),
            }
        }
    }

    fn skip_value(&mut self, depth: usize) -> Result<(), String> {
        if depth > MAX_DEPTH {
            return Err("json nesting too deep".to_string());
        }
        self.skip_ws()?;
        match self.next_byte()? {
            Some(b'"') => self.skip_string_rest(),
            Some(b'{') => self.skip_object_body(depth),
            Some(b'[') => self.skip_array_body(depth),
            Some(b't') => self.read_literal_rest("rue"),
            Some(b'f') => self.read_literal_rest("alse"),
            Some(b'n') => self.read_literal_rest("ull"),
            Some(first @ (b'-' | b'0'..=b'9')) => self.skip_number(first),
            Some(_) => Err("unexpected json token".to_string()),
            None => Err("unexpected end of line".to_string()),
        }
    }
}

impl<'p, 's, R: Read> JsonBytes for JsonParser<'p, 's, R> {
    fn next_json_byte(&mut self) -> Result<Option<u8>, String> {
        self.next_byte()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn scan(text: &str, query: &str, max_matches: usize) -> SessionSearchScan {
        let mut cursor = Cursor::new(text.as_bytes().to_vec());
        scan_session_for_search(&mut cursor, query, max_matches)
    }

    fn line(entries: &[&str]) -> String {
        let mut text = String::new();
        for entry in entries {
            text.push_str(entry);
            text.push('\n');
        }
        text
    }

    #[test]
    fn search_extracts_real_entry_ids_text_snippets_and_metadata() {
        let text = line(&[
            r#"{"type":"session","id":"session-a","timestamp":"2026-01-01","cwd":"/workspace"}"#,
            r#"{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"please refactor the widget factory"}}"#,
            r#"{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"refactor internally"},{"type":"text","text":"Here is the refactor answer"},{"type":"text","text":"second block"}]}}"#,
            r#"{"type":"message","id":"tr1","parentId":"a1","message":{"role":"toolResult","toolCallId":"call-1","content":[{"type":"image","data":"AAAArefactorBBBB","mimeType":"image/png"},{"type":"text","text":"tool refactor output"}]}}"#,
            r#"{"type":"session_info","name":"Renamed session"}"#,
        ]);
        let result = scan(&text, "refactor", 3);
        assert_eq!(result.session_id.as_deref(), Some("session-a"));
        assert_eq!(result.session_timestamp, "2026-01-01");
        assert_eq!(result.cwd.as_deref(), Some("/workspace"));
        assert_eq!(result.session_name.as_deref(), Some("Renamed session"));
        assert_eq!(
            result.first_message.as_deref(),
            Some("please refactor the widget factory")
        );
        assert_eq!(result.matches.len(), 3);
        assert_eq!(result.matches[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(result.matches[0].role, "user");
        assert_eq!(
            result.matches[0].snippet,
            "please refactor the widget factory"
        );
        assert_eq!(result.matches[1].entry_id.as_deref(), Some("a1"));
        assert_eq!(result.matches[1].role, "assistant");
        assert_eq!(result.matches[1].snippet, "Here is the refactor answer");
        assert_eq!(result.matches[2].entry_id.as_deref(), Some("tr1"));
        assert_eq!(result.matches[2].role, "toolResult");
        assert_eq!(result.matches[2].snippet, "tool refactor output");
        assert_eq!(result.user_messages, 1);
        assert_eq!(result.line_count, 5);
    }

    #[test]
    fn search_handles_out_of_order_fields_escapes_utf8_crlf_and_no_final_lf() {
        let mut text = String::new();
        text.push_str(
            r#"{"cwd":"/workspace","id":"session-b","type":"session","timestamp":"2026-02-02"}"#,
        );
        text.push_str("\r\n");
        // `message` before `type`; content before role; escaped + raw UTF-8 text.
        text.push_str(
            r#"{"message":{"content":[{"text":"  line one \"quoted\" \u4f60\u597d \ud83d\ude00\nline two refactor target","type":"text"}],"role":"assistant"},"id":"a9","type":"message"}"#,
        );
        text.push_str("\r\n");
        text.push_str(
            r#"{"message":{"content":[{"type":"text","text":"second refactor mention"}],"role":"user"},"id":"u9","type":"message"}"#,
        );
        let result = scan(&text, "REFACTOR", 3);
        assert_eq!(result.session_id.as_deref(), Some("session-b"));
        assert_eq!(result.matches.len(), 2);
        assert_eq!(result.matches[0].entry_id.as_deref(), Some("a9"));
        assert_eq!(
            result.matches[0].snippet,
            "  line one \"quoted\" 你好 😀 line two refactor target"
        );
        assert_eq!(result.matches[1].entry_id.as_deref(), Some("u9"));
        assert_eq!(
            result.first_message.as_deref(),
            Some("second refactor mention")
        );
    }

    #[test]
    fn search_snippet_truncates_with_context_and_ellipses() {
        let prefix = "a".repeat(80);
        let suffix = "b".repeat(80);
        let body = format!("{prefix}needle{suffix}");
        let text = line(&[
            r#"{"type":"session","id":"s","cwd":"/workspace"}"#,
            &serde_json::json!({"type":"message","id":"m1","message":{"role":"assistant","content":body}}).to_string(),
        ]);
        let result = scan(&text, "needle", 3);
        let snippet = &result.matches[0].snippet;
        assert!(snippet.starts_with('…'));
        assert!(snippet.ends_with('…'));
        assert!(snippet.contains("needle"));
        let inner: String = snippet
            .chars()
            .skip(1)
            .take_while(|ch| *ch != '…')
            .collect();
        assert_eq!(inner, format!("{}needle{}", "a".repeat(60), "b".repeat(60)));
        // first_message absent for assistant-only match.
        assert_eq!(result.first_message, None);
    }

    #[test]
    fn search_skips_giant_image_data_and_only_matches_text_blocks() {
        let giant = "Q".repeat(300 * 1024);
        let text = line(&[
            r#"{"type":"session","id":"img","cwd":"/workspace"}"#,
            &format!(
                "{{\"type\":\"message\",\"id\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":[{{\"data\":\"{giant}\",\"type\":\"image\"}},{{\"type\":\"text\",\"text\":\"needle in text\"}}]}}}}"
            ),
            r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"needle in thinking"},{"type":"toolCall","id":"c1","name":"needle","arguments":"needle"}]}}"#,
        ]);
        let result = scan(&text, "needle", 3);
        assert_eq!(result.matches.len(), 1);
        assert_eq!(result.matches[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(result.matches[0].snippet, "needle in text");
        assert!(result.stats.max_buffered < 256 * 1024);
    }

    #[test]
    fn search_stops_matching_image_base64_and_ignores_non_text_content() {
        let giant = "needle".repeat(20_000);
        let text = line(&[
            r#"{"type":"session","id":"img2","cwd":"/workspace"}"#,
            &format!(
                "{{\"type\":\"message\",\"id\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"image\",\"data\":\"{giant}\"}}]}}}}"
            ),
        ]);
        let result = scan(&text, "needle", 3);
        assert!(result.matches.is_empty());
        assert_eq!(result.first_message, None);
        assert_eq!(result.user_messages, 1);
    }

    #[test]
    fn search_tolerates_damaged_lines_and_caps_matches() {
        let text = line(&[
            r#"{"type":"session","id":"s","cwd":"/workspace"}"#,
            r#"{"type":"message","id":"bad","message":{"role":"user","content":"unterminated"#,
            r#"not json at all"#,
            r#"{"type":"message","id":"u1","message":{"role":"user","content":"needle one"}}"#,
            r#"{"type":"message","id":"u2","message":{"role":"assistant","content":"needle two"}}"#,
            r#"{"type":"message","id":"u3","message":{"role":"assistant","content":"needle three"}}"#,
            r#"{"type":"message","id":"u4","message":{"role":"assistant","content":"needle four"}}"#,
        ]);
        let result = scan(&text, "needle", 2);
        assert_eq!(result.matches.len(), 2);
        assert_eq!(result.matches[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(result.matches[1].entry_id.as_deref(), Some("u2"));
        assert_eq!(result.line_count, 7);
    }

    #[test]
    fn search_keeps_utf8_split_across_chunk_boundaries_and_skips_invalid_lines() {
        let filler = "x".repeat(SEARCH_CHUNK_SIZE + 37);
        let text = line(&[
            r#"{"type":"session","id":"s","cwd":"/workspace"}"#,
            &format!(
                "{{\"type\":\"message\",\"id\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":\"{filler} 你好 needle\"}}}}"
            ),
            "{\"type\":\"message\",\"id\":\"bad\",\"message\":{\"role\":\"user\",\"content\":\"\u{00ff}",
        ]);
        // Append an invalid UTF-8 byte line between valid lines.
        let mut bytes = text.into_bytes();
        bytes.extend_from_slice(b"{\"type\":\"message\",\"id\":\"bad2\"}\n\xff\xfe\n");
        bytes.extend_from_slice(
            b"{\"type\":\"message\",\"id\":\"u2\",\"message\":{\"role\":\"user\",\"content\":\"needle after\"}}\n",
        );
        let mut cursor = Cursor::new(bytes);
        let result = scan_session_for_search(&mut cursor, "needle", 3);
        assert_eq!(result.matches.len(), 2);
        assert_eq!(result.matches[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(result.matches[1].entry_id.as_deref(), Some("u2"));
        assert_eq!(result.first_message.as_deref().map(str::len), Some(120));
        assert!(result.stats.max_buffered >= SEARCH_CHUNK_SIZE);
        assert!(result.stats.max_buffered < SEARCH_CHUNK_SIZE + 64 * 1024);
    }

    #[test]
    fn search_selects_first_text_block_even_when_fields_are_out_of_order() {
        let text = line(&[
            r#"{"type":"session","id":"s","cwd":"/workspace"}"#,
            r#"{"type":"message","id":"m1","message":{"role":"assistant","content":[{"data":"x","type":"image"},{"text":"late type needle","type":"text"},{"text":"ignored second","type":"text"}]}}"#,
            r#"{"type":"message","id":"m2","message":{"role":"assistant","content":[{"text":123,"type":"text"},{"text":"needle later","type":"text"}]}}"#,
        ]);
        let result = scan(&text, "needle", 3);
        assert_eq!(result.matches.len(), 1);
        assert_eq!(result.matches[0].snippet, "late type needle");
    }

    #[test]
    fn search_does_not_claim_empty_lines_or_missing_fields() {
        let result = scan("", "needle", 3);
        assert!(result.matches.is_empty());
        assert_eq!(result.line_count, 0);
        assert_eq!(result.session_id, None);
    }

    #[test]
    #[ignore = "176 MiB synthetic perf probe; run explicitly with --ignored --nocapture"]
    fn search_perf_probe_176mib_base64() {
        use std::io::Write;
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("picot-search-perf-{nonce}"));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        {
            let mut file = std::fs::File::create(&path).unwrap();
            writeln!(
                file,
                "{{\"type\":\"session\",\"id\":\"perf\",\"cwd\":\"/workspace\"}}"
            )
            .unwrap();
            writeln!(
                file,
                "{{\"type\":\"message\",\"id\":\"u1\",\"message\":{{\"role\":\"user\",\"content\":\"find needle here\"}}}}"
            )
            .unwrap();
            write!(
                file,
                "{{\"type\":\"message\",\"id\":\"tr1\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"image\",\"data\":\""
            )
            .unwrap();
            let chunk = "A".repeat(1024 * 1024);
            for _ in 0..176 {
                file.write_all(chunk.as_bytes()).unwrap();
            }
            writeln!(file, "\",\"mimeType\":\"image/png\"}}]}}}}").unwrap();
            writeln!(
                file,
                "{{\"type\":\"message\",\"id\":\"a1\",\"message\":{{\"role\":\"assistant\",\"content\":\"needle answer\"}}}}"
            )
            .unwrap();
        }
        let file_len = std::fs::metadata(&path).unwrap().len();
        let started = std::time::Instant::now();
        let mut file = std::fs::File::open(&path).unwrap();
        let result = scan_session_for_search(&mut file, "needle", 3);
        println!(
            "[perf] search bytes_read={} max_buffered={} materialized_matches={} elapsed={:?}",
            result.stats.bytes_read,
            result.stats.max_buffered,
            result.matches.len(),
            started.elapsed()
        );
        assert_eq!(result.session_id.as_deref(), Some("perf"));
        assert_eq!(result.matches.len(), 2);
        assert_eq!(result.matches[0].entry_id.as_deref(), Some("u1"));
        assert_eq!(result.matches[1].entry_id.as_deref(), Some("a1"));
        assert!(result.matches.iter().all(|m| !m.snippet.contains('A')));
        assert!(result.stats.bytes_read >= file_len);
        assert!(result.stats.max_buffered <= SEARCH_CHUNK_SIZE + 64 * 1024);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
