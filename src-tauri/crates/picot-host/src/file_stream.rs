// ABOUTME: Chunked preview reads: one open fd per handle, sequential bounded chunks.
// ABOUTME: Chunks stay under the 16 MiB WS frame cap; close and teardown drop the fd.

use crate::host_server::PreviewScope;
use base64::Engine;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::sync::Mutex;

/// Raw bytes per chunk: 1.5 MiB. A multiple of 3 so unpadded base64 chunks
/// concatenate to the whole-file encoding, and the worst-case JSON escaping
/// of a text chunk (6x for control characters) stays under WS_PHYSICAL_FRAME_BYTES.
pub const FILE_CHUNK_BYTES: usize = 3 * 512 * 1024;
/// Cap on concurrently open preview streams per connection.
pub const MAX_FILE_STREAMS_PER_CLIENT: usize = 16;

const IO_ERROR: (&str, &str) = ("file_access_failed", "File read failed");
const BINARY_ERROR: (&str, &str) = ("binary_file", "Binary file requires raw download");
const NOT_OPEN: (&str, &str) = ("invalid_handle", "File stream is not open");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StreamMode {
    /// `file_read` semantics: metadata-only for image/pdf, UTF-8 text otherwise.
    Read,
    /// `file_raw` semantics: raw bytes, base64 chunks.
    Raw,
}

pub(crate) enum ReadChunk {
    Text { data: String, eof: bool },
    Raw { content_base64: String, eof: bool },
}

pub(crate) struct FileStream {
    client_id: String,
    scope: PreviewScope,
    workspace_id: String,
    mode: StreamMode,
    file: File,
    size: u64,
    modified_at_ms: u128,
    offset: u64,
    /// Incomplete trailing UTF-8 sequence carried into the next text chunk.
    carry: Vec<u8>,
}

impl FileStream {
    pub(crate) fn new(
        client_id: String,
        scope: PreviewScope,
        workspace_id: String,
        mode: StreamMode,
        opened: crate::host_files::OpenFile,
    ) -> Self {
        Self {
            client_id,
            scope,
            workspace_id,
            mode,
            file: opened.file,
            size: opened.size,
            modified_at_ms: opened.modified_at_ms,
            offset: 0,
            carry: Vec::new(),
        }
    }

    fn read_bytes(&mut self) -> Result<Vec<u8>, (&'static str, &'static str)> {
        let remaining = self.size.saturating_sub(self.offset);
        let want = remaining.min(FILE_CHUNK_BYTES as u64) as usize;
        let mut buf = vec![0_u8; want];
        let mut filled = 0;
        while filled < want {
            match self.file.read(&mut buf[filled..]) {
                Ok(0) => break,
                Ok(read) => filled += read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(IO_ERROR),
            }
        }
        buf.truncate(filled);
        if filled < want {
            // The open version promised these bytes; an early EOF means the
            // file shrank under the same fd.
            return Err(("file_conflict", "File changed during preview"));
        }
        self.offset += filled as u64;
        Ok(buf)
    }

    fn read_chunk(&mut self) -> Result<ReadChunk, (&'static str, &'static str)> {
        // Reject a file modified in place since open instead of mixing versions.
        let metadata = self.file.metadata().map_err(|_| IO_ERROR)?;
        if metadata.len() != self.size
            || crate::host_files::modified_ms(&metadata) != self.modified_at_ms
        {
            return Err(("file_conflict", "File changed during preview"));
        }
        let bytes = self.read_bytes()?;
        let eof = self.offset >= self.size;
        if self.mode == StreamMode::Raw {
            return Ok(ReadChunk::Raw {
                content_base64: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes),
                eof,
            });
        }
        let mut data = std::mem::take(&mut self.carry);
        data.extend_from_slice(&bytes);
        match std::str::from_utf8(&data) {
            Ok(text) => Ok(ReadChunk::Text {
                data: text.to_owned(),
                eof,
            }),
            Err(error) => {
                if error.error_len().is_some() {
                    return Err(BINARY_ERROR);
                }
                // Incomplete trailing sequence: hold it for the next chunk. A
                // truncated tail at EOF is invalid UTF-8, not text.
                let valid_up_to = error.valid_up_to();
                if eof {
                    return Err(BINARY_ERROR);
                }
                let Ok(valid) = std::str::from_utf8(&data[..valid_up_to]) else {
                    return Err(BINARY_ERROR);
                };
                self.carry = data[valid_up_to..].to_vec();
                Ok(ReadChunk::Text {
                    data: valid.to_owned(),
                    eof,
                })
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct FileStreamRegistry {
    streams: Mutex<HashMap<String, FileStream>>,
}

impl FileStreamRegistry {
    pub(crate) fn open(
        &self,
        handle_id: String,
        stream: FileStream,
    ) -> Result<(), (&'static str, &'static str)> {
        let mut streams = self
            .streams
            .lock()
            .map_err(|_| ("host_operation_failed", "File stream registry unavailable"))?;
        let open_for_client = streams
            .values()
            .filter(|entry| entry.client_id == stream.client_id)
            .count();
        if open_for_client >= MAX_FILE_STREAMS_PER_CLIENT {
            return Err(("too_many_open_streams", "Too many open file previews"));
        }
        streams.insert(handle_id, stream);
        Ok(())
    }

    /// Read the next chunk. A caller that does not own the handle cannot drop
    /// it; an owner whose workspace scope lapsed loses it.
    pub(crate) fn read(
        &self,
        handle_id: &str,
        client_id: &str,
        workspace_id: &str,
        scope_valid: impl Fn(&PreviewScope) -> bool,
    ) -> Result<ReadChunk, (&'static str, &'static str)> {
        let mut streams = self
            .streams
            .lock()
            .map_err(|_| ("host_operation_failed", "File stream registry unavailable"))?;
        let Some(stream) = streams.get_mut(handle_id) else {
            return Err(NOT_OPEN);
        };
        if stream.client_id != client_id || stream.workspace_id != workspace_id {
            return Err(NOT_OPEN);
        }
        if !scope_valid(&stream.scope) {
            streams.remove(handle_id);
            return Err(("unauthorized_target", "Workspace is not authorized"));
        }
        match stream.read_chunk() {
            Ok(chunk) => Ok(chunk),
            Err(error) => {
                streams.remove(handle_id);
                Err(error)
            }
        }
    }

    pub(crate) fn close(&self, handle_id: &str, client_id: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            if streams
                .get(handle_id)
                .is_some_and(|stream| stream.client_id == client_id)
            {
                streams.remove(handle_id);
            }
        }
    }

    /// Connection teardown: dropping every handle closes its fd.
    pub(crate) fn close_client(&self, client_id: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            streams.retain(|_, stream| stream.client_id != client_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_files::{open_with_cap, OpenFile};
    use crate::window_owner::OwnerId;
    use std::fs;
    use std::path::PathBuf;

    fn scope(workspace_id: &str) -> PreviewScope {
        PreviewScope {
            owner: OwnerId::from_string("owner".into()),
            workspace_id: workspace_id.into(),
            generation: 1,
            device_id: None,
        }
    }

    fn workspace_with(name: &str, bytes: &[u8]) -> (tempfile::TempDir, PathBuf, OpenFile) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        fs::create_dir(&root).unwrap();
        fs::write(root.join(name), bytes).unwrap();
        let opened = open_with_cap(&root, name, crate::host_files::PREVIEW_READ_BYTES).unwrap();
        (dir, root, opened)
    }

    fn open_stream(
        registry: &FileStreamRegistry,
        handle_id: &str,
        client_id: &str,
        workspace_id: &str,
        mode: StreamMode,
        opened: OpenFile,
    ) {
        registry
            .open(
                handle_id.into(),
                FileStream::new(
                    client_id.into(),
                    scope(workspace_id),
                    workspace_id.into(),
                    mode,
                    opened,
                ),
            )
            .unwrap();
    }

    #[test]
    fn chunk_size_keeps_base64_groups_aligned_and_text_escaping_under_the_frame_cap() {
        const { assert!(FILE_CHUNK_BYTES.is_multiple_of(3)) };
        const { assert!(FILE_CHUNK_BYTES * 6 < crate::transport_limits::WS_PHYSICAL_FRAME_BYTES) };
        // Base64 of 1.5 MiB is ~2 MiB; far below the 16 MiB frame cap.
        assert!(
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .encode(vec![0_u8; FILE_CHUNK_BYTES])
                .len()
                < crate::transport_limits::WS_PHYSICAL_FRAME_BYTES
        );
    }

    #[test]
    fn raw_chunks_concatenate_to_the_whole_file_base64() {
        let payload: Vec<u8> = (0..(FILE_CHUNK_BYTES * 2 + 7))
            .map(|index| (index % 251) as u8)
            .collect();
        let (_dir, _root, opened) = workspace_with("photo.jpg", &payload);
        let registry = FileStreamRegistry::default();
        open_stream(&registry, "h1", "client", "ws", StreamMode::Raw, opened);
        let mut base64 = String::new();
        let mut eof = false;
        while !eof {
            match registry
                .read("h1", "client", "ws", |_| true)
                .expect("chunk reads")
            {
                ReadChunk::Raw {
                    content_base64,
                    eof: at_end,
                } => {
                    base64.push_str(&content_base64);
                    eof = at_end;
                }
                ReadChunk::Text { .. } => panic!("raw stream returned text"),
            }
        }
        assert_eq!(
            base64,
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&payload)
        );
    }

    #[test]
    fn text_chunks_never_split_a_utf8_sequence() {
        let mut text = "a".repeat(FILE_CHUNK_BYTES - 1);
        text.push_str("中文预览😀");
        text.push_str(&"z".repeat(FILE_CHUNK_BYTES));
        let (_dir, _root, opened) = workspace_with("notes.txt", text.as_bytes());
        let registry = FileStreamRegistry::default();
        open_stream(&registry, "h2", "client", "ws", StreamMode::Read, opened);
        let mut assembled = String::new();
        let mut eof = false;
        while !eof {
            match registry
                .read("h2", "client", "ws", |_| true)
                .expect("chunk reads")
            {
                ReadChunk::Text { data, eof: at_end } => {
                    assembled.push_str(&data);
                    eof = at_end;
                }
                ReadChunk::Raw { .. } => panic!("text stream returned raw bytes"),
            }
        }
        assert_eq!(assembled, text);
    }

    #[test]
    fn invalid_utf8_fails_and_drops_the_handle() {
        let (_dir, _root, opened) = workspace_with("blob.txt", &[b'a', 0xFF, b'b']);
        let registry = FileStreamRegistry::default();
        open_stream(&registry, "h3", "client", "ws", StreamMode::Read, opened);
        assert_eq!(
            registry.read("h3", "client", "ws", |_| true).err(),
            Some(BINARY_ERROR)
        );
        assert_eq!(
            registry.read("h3", "client", "ws", |_| true).err(),
            Some(NOT_OPEN)
        );
    }

    #[test]
    fn a_changed_file_is_rejected_instead_of_mixing_versions() {
        let payload = vec![b'a'; FILE_CHUNK_BYTES + 16];
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        fs::create_dir(&root).unwrap();
        let path = root.join("notes.txt");
        fs::write(&path, &payload).unwrap();
        let opened =
            open_with_cap(&root, "notes.txt", crate::host_files::PREVIEW_READ_BYTES).unwrap();
        let registry = FileStreamRegistry::default();
        open_stream(&registry, "h4", "client", "ws", StreamMode::Read, opened);
        assert!(registry.read("h4", "client", "ws", |_| true).is_ok());
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len((payload.len() + 1) as u64)
            .unwrap();
        assert_eq!(
            registry.read("h4", "client", "ws", |_| true).err(),
            Some(("file_conflict", "File changed during preview"))
        );
        assert_eq!(
            registry.read("h4", "client", "ws", |_| true).err(),
            Some(NOT_OPEN)
        );
    }

    #[test]
    fn foreign_clients_cannot_read_or_close_the_handle() {
        let (_dir, _root, opened) = workspace_with("notes.txt", b"hello");
        let registry = FileStreamRegistry::default();
        open_stream(
            &registry,
            "h5",
            "owner-client",
            "ws",
            StreamMode::Read,
            opened,
        );
        assert_eq!(
            registry.read("h5", "other-client", "ws", |_| true).err(),
            Some(NOT_OPEN)
        );
        assert_eq!(
            registry
                .read("h5", "owner-client", "other-ws", |_| true)
                .err(),
            Some(NOT_OPEN)
        );
        registry.close("h5", "other-client");
        registry.close("h5", "owner-client");
        assert_eq!(
            registry.read("h5", "owner-client", "ws", |_| true).err(),
            Some(NOT_OPEN)
        );
    }

    #[test]
    fn a_lapsed_scope_rejects_the_chunk_and_drops_the_handle() {
        let (_dir, _root, opened) = workspace_with("notes.txt", b"hello");
        let registry = FileStreamRegistry::default();
        open_stream(&registry, "h6", "client", "ws", StreamMode::Read, opened);
        assert_eq!(
            registry.read("h6", "client", "ws", |_| false).err(),
            Some(("unauthorized_target", "Workspace is not authorized"))
        );
        assert!(registry.read("h6", "client", "ws", |_| true).is_err());
    }

    #[test]
    fn teardown_releases_every_stream_of_the_connection() {
        let (_dir, _root, opened) = workspace_with("notes.txt", b"hello");
        let registry = FileStreamRegistry::default();
        open_stream(
            &registry,
            "h7",
            "gone-client",
            "ws",
            StreamMode::Read,
            opened,
        );
        let (_dir2, _root2, other) = workspace_with("other.txt", b"hi");
        open_stream(
            &registry,
            "h8",
            "live-client",
            "ws",
            StreamMode::Read,
            other,
        );
        registry.close_client("gone-client");
        assert_eq!(
            registry.read("h7", "gone-client", "ws", |_| true).err(),
            Some(NOT_OPEN)
        );
        assert!(registry.read("h8", "live-client", "ws", |_| true).is_ok());
    }

    #[test]
    fn open_streams_are_capped_per_client() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("notes.txt"), b"hello").unwrap();
        let registry = FileStreamRegistry::default();
        for index in 0..MAX_FILE_STREAMS_PER_CLIENT {
            let opened =
                open_with_cap(&root, "notes.txt", crate::host_files::PREVIEW_READ_BYTES).unwrap();
            open_stream(
                &registry,
                &format!("h-{index}"),
                "client",
                "ws",
                StreamMode::Read,
                opened,
            );
        }
        let extra =
            open_with_cap(&root, "notes.txt", crate::host_files::PREVIEW_READ_BYTES).unwrap();
        assert_eq!(
            registry
                .open(
                    "h-extra".into(),
                    FileStream::new(
                        "client".into(),
                        scope("ws"),
                        "ws".into(),
                        StreamMode::Read,
                        extra,
                    ),
                )
                .err(),
            Some(("too_many_open_streams", "Too many open file previews"))
        );
    }
}
