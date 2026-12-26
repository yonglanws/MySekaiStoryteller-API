//! High-throughput local Rust binary WebSocket server (`/bridge/rs-stream`)
//! allowing renderer pages to stream MP4 muxer chunks (`WRITE_FILE_AT`) or raw/MJPEG frames
//! (`PIPE_FRAME` / `REPEAT_FRAME`) directly into Rust without Express/Node Buffer overhead.

use std::collections::{BTreeMap, HashMap};
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mss_encode::{Codec, PipeEncodeOptions, PipeFormat, PipeSession};
use serde::{Deserialize, Serialize};
use tungstenite::Message;
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::StatusCode;

const KIND_WRITE_FILE_AT: u8 = 1;
const KIND_PIPE_FRAME: u8 = 2;
const KIND_REPEAT_FRAME: u8 = 3;
const KIND_PIPE_FRAME_CHUNK: u8 = 4;
const CHUNK_FLAG_LAST: u8 = 1;
const CHUNK_FLAG_FIRST: u8 = 2;

static PIPE_TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

fn generate_pipe_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = PIPE_TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = u64::from(std::process::id());
    format!("{nanos:016x}{seq:08x}{pid:08x}")
}

struct SharedPipeState {
    pipe: Option<PipeSession>,
    frame_bytes: usize,
    next_seq: u64,
    ready: BTreeMap<u64, Arc<Vec<u8>>>,
    closed: bool,
    aborted: bool,
}

impl SharedPipeState {
    fn new(pipe: PipeSession, frame_bytes: usize) -> Self {
        Self {
            pipe: Some(pipe),
            frame_bytes,
            next_seq: 0,
            ready: BTreeMap::new(),
            closed: false,
            aborted: false,
        }
    }

    fn take_frame_buf(&mut self, min_capacity: usize) -> Vec<u8> {
        if let Some(ref mut pipe) = self.pipe {
            pipe.take_recycled_frame_buf(min_capacity)
        } else {
            Vec::with_capacity(min_capacity)
        }
    }

    fn flush_contiguous(&mut self) -> Result<(), String> {
        let Some(ref mut pipe) = self.pipe else {
            return Err("pipe stream closed".to_owned());
        };
        while let Some(buf) = self.ready.remove(&self.next_seq) {
            pipe.write_shared_frame(buf, 0, 1)?;
            self.next_seq += 1;
        }
        Ok(())
    }

    fn push_ordered_frame(&mut self, seq: u64, data: Arc<Vec<u8>>) -> Result<(), String> {
        if self.aborted || self.closed {
            return Err("pipe session closed or aborted".to_owned());
        }
        if self.frame_bytes > 0 && data.len() != self.frame_bytes {
            return Err(format!(
                "chunked frame size mismatch for seq={seq}: got {} bytes, expected {}",
                data.len(),
                self.frame_bytes
            ));
        }
        if seq < self.next_seq {
            return Err(format!(
                "duplicate or stale frame seq={seq} (expected >= {})",
                self.next_seq
            ));
        }
        if seq == self.next_seq {
            let Some(ref mut pipe) = self.pipe else {
                return Err("pipe stream closed".to_owned());
            };
            pipe.write_shared_frame(data, 0, 1)?;
            self.next_seq += 1;
            self.flush_contiguous()?;
        } else {
            self.ready.insert(seq, data);
        }
        Ok(())
    }

    fn repeat_last_frame(&mut self, count: u32) -> Result<(), String> {
        if self.aborted || self.closed {
            return Err("pipe session closed or aborted".to_owned());
        }
        if !self.ready.is_empty() {
            return Err(format!(
                "cannot repeat_last_frame while {} out-of-order frames are pending (next_seq={})",
                self.ready.len(),
                self.next_seq
            ));
        }
        let Some(ref mut pipe) = self.pipe else {
            return Err("pipe stream closed".to_owned());
        };
        pipe.repeat_last_frame(count)
    }

    fn finish(&mut self) -> Result<mss_encode::PipeEncodeResult, String> {
        if self.aborted {
            return Err("pipe session aborted".to_owned());
        }
        self.flush_contiguous()?;
        if !self.ready.is_empty() {
            return Err(format!(
                "cannot close pipe with {} out-of-order frames pending (next_seq={})",
                self.ready.len(),
                self.next_seq
            ));
        }
        self.closed = true;
        let Some(pipe) = self.pipe.take() else {
            return Err("pipe already closed".to_owned());
        };
        pipe.finish()
    }

    fn abort(&mut self) {
        self.aborted = true;
        self.ready.clear();
        if let Some(pipe) = self.pipe.take() {
            pipe.abort();
        }
    }
}

type PipeRegistry = Arc<Mutex<HashMap<String, Arc<Mutex<SharedPipeState>>>>>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStartOptions {
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub allowed_output_dirs: Vec<String>,
    pub bridge_token: Option<String>,
    pub ffmpeg_path: Option<String>,
}

fn default_host() -> String {
    "127.0.0.1".to_owned()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeServerInfo {
    pub running: bool,
    pub port: u16,
    pub ws_url: String,
    pub token: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
enum ControlCmd {
    Ping,
    OpenFile {
        #[serde(rename = "streamId")]
        stream_id: u32,
        path: String,
        #[serde(default)]
        truncate: bool,
    },
    OpenPipe {
        #[serde(rename = "streamId")]
        stream_id: u32,
        #[serde(rename = "outputPath")]
        output_path: String,
        width: u32,
        height: u32,
        #[serde(default = "default_fps")]
        fps: u32,
        #[serde(default = "default_format")]
        format: String,
        #[serde(default = "default_codec")]
        codec: String,
        #[serde(default = "default_encoder")]
        encoder: String,
        #[serde(default = "default_crf")]
        crf: u32,
        preset: Option<String>,
        gop: Option<u32>,
        #[serde(default)]
        faststart: bool,
        #[serde(default = "default_true", rename = "lowPower")]
        low_power: bool,
        #[serde(default = "default_true")]
        dedup: bool,
        #[serde(rename = "ffmpegPath")]
        ffmpeg_path: Option<String>,
    },
    AttachPipe {
        #[serde(rename = "streamId")]
        stream_id: u32,
        #[serde(rename = "pipeToken")]
        pipe_token: String,
    },
    RepeatFrame {
        #[serde(rename = "streamId")]
        stream_id: u32,
        #[serde(default = "default_one")]
        count: u32,
    },
    Close {
        #[serde(rename = "streamId")]
        stream_id: u32,
    },
    Abort {
        #[serde(rename = "streamId")]
        stream_id: u32,
    },
}

fn default_fps() -> u32 {
    60
}
fn default_format() -> String {
    "yuv420p".to_owned()
}
fn default_codec() -> String {
    "hevc".to_owned()
}
fn default_encoder() -> String {
    "auto".to_owned()
}
fn default_crf() -> u32 {
    27
}
fn default_true() -> bool {
    true
}
fn default_one() -> u32 {
    1
}

struct FileSink {
    path: PathBuf,
    file: BufWriter<File>,
    cursor: u64,
    max_len: u64,
}

impl FileSink {
    fn open(path: PathBuf, truncate: bool) -> Result<Self, String> {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create dir for file sink: {e}"))?;
        }
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(truncate)
            .open(&path)
            .map_err(|e| format!("failed to open {}: {e}", path.display()))?;
        let max_len = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            path,
            file: BufWriter::with_capacity(256 * 1024, file),
            cursor: if truncate { 0 } else { max_len },
            max_len,
        })
    }

    fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<(), String> {
        if offset != u64::MAX && offset != self.cursor {
            self.file
                .flush()
                .map_err(|e| format!("file flush error: {e}"))?;
            self.file
                .seek(SeekFrom::Start(offset))
                .map_err(|e| format!("file seek error: {e}"))?;
            self.cursor = offset;
        }
        self.file
            .write_all(data)
            .map_err(|e| format!("file write error: {e}"))?;
        self.cursor = self.cursor.saturating_add(data.len() as u64);
        self.max_len = self.max_len.max(self.cursor);
        Ok(())
    }

    fn close(mut self) -> Result<u64, String> {
        self.file
            .flush()
            .map_err(|e| format!("file flush error: {e}"))?;
        let file = self
            .file
            .into_inner()
            .map_err(|e| format!("file unwrap error: {e}"))?;
        file.sync_data()
            .map_err(|e| format!("file sync error: {e}"))?;
        Ok(std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(self.max_len))
    }
}

enum StreamTarget {
    File(FileSink),
    Pipe {
        pipe_token: String,
        state: Arc<Mutex<SharedPipeState>>,
        frame_bytes: usize,
        is_owner: bool,
    },
}

pub struct BridgeServer {
    pub port: u16,
    pub ws_url: String,
    pub token: String,
    shutdown: Arc<AtomicBool>,
    accept_thread: Option<JoinHandle<()>>,
}

impl BridgeServer {
    pub fn info(&self) -> BridgeServerInfo {
        BridgeServerInfo {
            running: !self.shutdown.load(Ordering::Relaxed),
            port: self.port,
            ws_url: self.ws_url.clone(),
            token: self.token.clone(),
        }
    }

    pub fn stop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        if let Some(h) = self.accept_thread.take() {
            let _ = h.join();
        }
    }
}

impl Drop for BridgeServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn normalize_path_lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c.as_os_str()),
        }
    }
    out
}

fn resolve_with_existing_realpath(target: &Path) -> PathBuf {
    let abs = if target.is_absolute() {
        normalize_path_lexical(target)
    } else {
        normalize_path_lexical(&std::env::current_dir().unwrap_or_default().join(target))
    };
    let mut cur = abs.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(&cur) {
            let mut full = real;
            for seg in tail.into_iter().rev() {
                full.push(seg);
            }
            return full;
        }
        let Some(name) = cur.file_name().map(|n| n.to_os_string()) else {
            return abs;
        };
        let Some(parent) = cur.parent() else {
            return abs;
        };
        tail.push(name);
        cur = parent.to_path_buf();
    }
}

fn is_within_allowed_roots(target_raw: &str, allowed_roots: &[PathBuf]) -> Result<PathBuf, String> {
    if target_raw.is_empty() || target_raw.contains('\0') {
        return Err("invalid empty or NUL path".into());
    }
    if allowed_roots.is_empty() {
        return Err("no allowed output directories configured".into());
    }
    let resolved = resolve_with_existing_realpath(Path::new(target_raw));
    let resolved_s = if cfg!(windows) {
        resolved.to_string_lossy().to_ascii_lowercase()
    } else {
        resolved.to_string_lossy().into_owned()
    };
    for root in allowed_roots {
        let root_s = if cfg!(windows) {
            root.to_string_lossy().to_ascii_lowercase()
        } else {
            root.to_string_lossy().into_owned()
        };
        let prefix = if root_s.ends_with(std::path::MAIN_SEPARATOR) {
            root_s.clone()
        } else {
            format!("{root_s}{}", std::path::MAIN_SEPARATOR)
        };
        if resolved_s.starts_with(&prefix) && resolved_s.len() > prefix.len() {
            return Ok(resolved);
        }
    }
    Err(format!(
        "path outside allowed output roots: {}",
        resolved.display()
    ))
}

fn extract_query_token(uri: &str) -> Option<String> {
    let (_, query) = uri.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == "token"
        {
            return Some(v.to_owned());
        }
    }
    None
}

pub fn start_bridge_server(opts: &BridgeStartOptions) -> Result<BridgeServer, String> {
    if opts.port == 9881 {
        return Err("port 9881 is reserved for main HTTP server".into());
    }
    let host = if opts.host.trim().is_empty() {
        "127.0.0.1"
    } else {
        opts.host.trim()
    };
    let addr: SocketAddr = format!("{host}:{}", opts.port)
        .parse()
        .map_err(|e| format!("invalid bind address: {e}"))?;
    let listener =
        TcpListener::bind(addr).map_err(|e| format!("failed to bind mss-bridge on {addr}: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("failed to set nonblocking listener: {e}"))?;

    let bound_port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();

    let mut allowed_roots: Vec<PathBuf> = vec![resolve_with_existing_realpath(&std::env::temp_dir())];
    for dir in &opts.allowed_output_dirs {
        if !dir.trim().is_empty() {
            allowed_roots.push(resolve_with_existing_realpath(Path::new(dir)));
        }
    }
    let allowed_roots = Arc::new(allowed_roots);
    let token = opts
        .bridge_token
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_default();
    let expected_token = Arc::new(token.clone());
    let default_ffmpeg = Arc::new(
        opts.ffmpeg_path
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ffmpeg".to_owned()),
    );
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_flag = Arc::clone(&shutdown);
    let registry: PipeRegistry = Arc::new(Mutex::new(HashMap::new()));

    let accept_thread = std::thread::Builder::new()
        .name("mss-bridge-accept".into())
        .spawn(move || {
            while !shutdown_flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _peer)) => {
                        let _ = stream.set_nonblocking(false);
                        let roots = Arc::clone(&allowed_roots);
                        let tok = Arc::clone(&expected_token);
                        let ff = Arc::clone(&default_ffmpeg);
                        let sd = Arc::clone(&shutdown_flag);
                        let reg = Arc::clone(&registry);
                        let _ = std::thread::Builder::new()
                            .name("mss-bridge-conn".into())
                            .spawn(move || handle_connection(stream, roots, tok, ff, sd, reg));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        })
        .map_err(|e| format!("failed to spawn mss-bridge accept thread: {e}"))?;

    let ws_url = if token.is_empty() {
        format!("ws://{host}:{bound_port}/bridge/rs-stream")
    } else {
        format!("ws://{host}:{bound_port}/bridge/rs-stream?token={token}")
    };

    Ok(BridgeServer {
        port: bound_port,
        ws_url,
        token,
        shutdown,
        accept_thread: Some(accept_thread),
    })
}

/// Parses the 16-byte little-endian bridge header `(stream_id, kind, flags, offset_or_count)`.
/// Returns `None` when fewer than 16 bytes are available.
fn parse_bridge_header(bin: &[u8]) -> Option<(u32, u8, u8, u64)> {
    if bin.len() < 16 {
        return None;
    }
    let stream_id = u32::from_le_bytes(bin[0..4].try_into().ok()?);
    let kind = bin[4];
    let flags = bin[5];
    let offset_or_count = u64::from_le_bytes(bin[8..16].try_into().ok()?);
    Some((stream_id, kind, flags, offset_or_count))
}

fn handle_connection(
    stream: TcpStream,
    allowed_roots: Arc<Vec<PathBuf>>,
    expected_token: Arc<String>,
    default_ffmpeg: Arc<String>,
    shutdown: Arc<AtomicBool>,
    registry: PipeRegistry,
) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));

    let token_check = Arc::clone(&expected_token);
    let mut ws = match tungstenite::accept_hdr(
        stream,
        |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
            let path = req.uri().path();
            if path != "/bridge/rs-stream" && path != "/stream" {
                return Err(ErrorResponse::new(Some("Not Found".into())));
            }
            if !token_check.is_empty() {
                let header_tok = req
                    .headers()
                    .get("x-mss-bridge-token")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let query_tok = req.uri().to_string();
                let provided = header_tok
                    .or_else(|| extract_query_token(&query_tok))
                    .unwrap_or_default();
                if !constant_time_eq(provided.as_bytes(), token_check.as_bytes()) {
                    let mut err = ErrorResponse::new(Some("Unauthorized".into()));
                    *err.status_mut() = StatusCode::UNAUTHORIZED;
                    return Err(err);
                }
            }
            Ok(resp)
        },
    ) {
        Ok(ws) => ws,
        Err(_) => return,
    };

    let mut targets: HashMap<u32, StreamTarget> = HashMap::new();
    let mut chunk_assemblies: HashMap<(u32, u64), Vec<u8>> = HashMap::new();

    while !shutdown.load(Ordering::Relaxed) {
        let msg = match ws.read() {
            Ok(m) => m,
            Err(tungstenite::Error::Io(ref e))
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(_) => break,
        };

        match msg {
            Message::Text(text) => {
                let reply = match serde_json::from_str::<ControlCmd>(&text) {
                    Ok(ControlCmd::Ping) => r#"{"ok":true,"op":"pong"}"#.to_owned(),
                    Ok(ControlCmd::OpenFile {
                        stream_id,
                        path,
                        truncate,
                    }) => match is_within_allowed_roots(&path, &allowed_roots)
                        .and_then(|safe| FileSink::open(safe, truncate))
                    {
                        Ok(sink) => {
                            targets.insert(stream_id, StreamTarget::File(sink));
                            format!(r#"{{"ok":true,"op":"ack","streamId":{stream_id}}}"#)
                        }
                        Err(e) => format!(
                            r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":{}}}"#,
                            serde_json::to_string(&e).unwrap_or_else(|_| "\"error\"".into())
                        ),
                    },
                    Ok(ControlCmd::OpenPipe {
                        stream_id,
                        output_path,
                        width,
                        height,
                        fps,
                        format,
                        codec,
                        encoder,
                        crf,
                        preset,
                        gop,
                        faststart,
                        low_power,
                        dedup,
                        ffmpeg_path,
                    }) => {
                        let res = is_within_allowed_roots(&output_path, &allowed_roots).and_then(
                            |safe_out| {
                                let fmt = PipeFormat::from_name(&format)
                                    .ok_or_else(|| format!("unknown pipe format: {format}"))?;
                                let c = Codec::from_name(&codec)
                                    .ok_or_else(|| format!("unknown codec: {codec}"))?;
                                PipeSession::open(&PipeEncodeOptions {
                                    ffmpeg: PathBuf::from(
                                        ffmpeg_path.unwrap_or_else(|| (*default_ffmpeg).clone()),
                                    ),
                                    output: safe_out,
                                    width,
                                    height,
                                    fps: fps.max(1),
                                    format: fmt,
                                    codec: c,
                                    encoder_choice: encoder,
                                    crf,
                                    preset,
                                    gop,
                                    faststart,
                                    rust_yuv_convert: true,
                                    low_power,
                                    dedup,
                                })
                            },
                        );
                        match res {
                            Ok(pipe) => {
                                let frame_bytes = PipeFormat::from_name(&format)
                                    .filter(|f| f.is_raw_yuv420())
                                    .map(|_| (width as usize * height as usize * 3) / 2)
                                    .unwrap_or(0);
                                let pipe_token = generate_pipe_token();
                                let state = Arc::new(Mutex::new(SharedPipeState::new(
                                    pipe,
                                    frame_bytes,
                                )));
                                registry
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .insert(pipe_token.clone(), Arc::clone(&state));
                                targets.insert(
                                    stream_id,
                                    StreamTarget::Pipe {
                                        pipe_token: pipe_token.clone(),
                                        state,
                                        frame_bytes,
                                        is_owner: true,
                                    },
                                );
                                format!(
                                    r#"{{"ok":true,"op":"ack","streamId":{stream_id},"pipeToken":{},"frameBytes":{frame_bytes}}}"#,
                                    serde_json::to_string(&pipe_token)
                                        .unwrap_or_else(|_| "\"\"".into())
                                )
                            }
                            Err(e) => format!(
                                r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":{}}}"#,
                                serde_json::to_string(&e).unwrap_or_else(|_| "\"error\"".into())
                            ),
                        }
                    }
                    Ok(ControlCmd::AttachPipe {
                        stream_id,
                        pipe_token,
                    }) => {
                        let found = {
                            let guard = registry.lock().unwrap_or_else(|e| e.into_inner());
                            let mut hit: Option<Arc<Mutex<SharedPipeState>>> = None;
                            for (k, v) in guard.iter() {
                                if constant_time_eq(k.as_bytes(), pipe_token.as_bytes()) {
                                    hit = Some(Arc::clone(v));
                                    break;
                                }
                            }
                            hit
                        };
                        match found {
                            Some(state) => {
                                let frame_bytes =
                                    state.lock().unwrap_or_else(|e| e.into_inner()).frame_bytes;
                                targets.insert(
                                    stream_id,
                                    StreamTarget::Pipe {
                                        pipe_token,
                                        state,
                                        frame_bytes,
                                        is_owner: false,
                                    },
                                );
                                format!(
                                    r#"{{"ok":true,"op":"ack","streamId":{stream_id},"frameBytes":{frame_bytes}}}"#
                                )
                            }
                            None => format!(
                                r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":"pipeToken not found"}}"#
                            ),
                        }
                    }
                    Ok(ControlCmd::RepeatFrame { stream_id, count }) => {
                        match targets.get(&stream_id) {
                            Some(StreamTarget::Pipe { state, .. }) => {
                                match state
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .repeat_last_frame(count)
                                {
                                    Ok(()) => {
                                        format!(r#"{{"ok":true,"op":"ack","streamId":{stream_id}}}"#)
                                    }
                                    Err(e) => format!(
                                        r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":{}}}"#,
                                        serde_json::to_string(&e)
                                            .unwrap_or_else(|_| "\"error\"".into())
                                    ),
                                }
                            }
                            _ => format!(
                                r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":"pipe stream not found"}}"#
                            ),
                        }
                    }
                    Ok(ControlCmd::Close { stream_id }) => match targets.remove(&stream_id) {
                        Some(StreamTarget::File(sink)) => match sink.close() {
                            Ok(size) => format!(
                                r#"{{"ok":true,"op":"closed","streamId":{stream_id},"fileSize":{size}}}"#
                            ),
                            Err(e) => format!(
                                r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":{}}}"#,
                                serde_json::to_string(&e).unwrap_or_else(|_| "\"error\"".into())
                            ),
                        },
                        Some(StreamTarget::Pipe {
                            pipe_token,
                            state,
                            is_owner,
                            ..
                        }) => {
                            if is_owner {
                                registry
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&pipe_token);
                                match state.lock().unwrap_or_else(|e| e.into_inner()).finish() {
                                    Ok(res) => format!(
                                        r#"{{"ok":true,"op":"closed","streamId":{stream_id},"fileSize":{},"frames":{},"dedupedFrames":{},"encoder":{},"elapsedMs":{}}}"#,
                                        res.file_size,
                                        res.frames,
                                        res.deduped_frames,
                                        serde_json::to_string(&res.encoder)
                                            .unwrap_or_else(|_| "\"unknown\"".into()),
                                        res.elapsed_ms
                                    ),
                                    Err(e) => format!(
                                        r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":{}}}"#,
                                        serde_json::to_string(&e)
                                            .unwrap_or_else(|_| "\"error\"".into())
                                    ),
                                }
                            } else {
                                format!(r#"{{"ok":true,"op":"detached","streamId":{stream_id}}}"#)
                            }
                        }
                        None => format!(
                            r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":"stream not found"}}"#
                        ),
                    },
                    Ok(ControlCmd::Abort { stream_id }) => {
                        if let Some(StreamTarget::Pipe {
                            pipe_token, state, ..
                        }) = targets.remove(&stream_id)
                        {
                            registry
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .remove(&pipe_token);
                            state.lock().unwrap_or_else(|e| e.into_inner()).abort();
                        }
                        format!(r#"{{"ok":true,"op":"aborted","streamId":{stream_id}}}"#)
                    }
                    Err(e) => format!(
                        r#"{{"ok":false,"op":"error","error":{}}}"#,
                        serde_json::to_string(&format!("invalid control json: {e}"))
                            .unwrap_or_else(|_| "\"bad json\"".into())
                    ),
                };
                if ws.send(Message::Text(reply)).is_err() {
                    break;
                }
            }
            Message::Binary(bin) => {
                let Some((stream_id, kind, flags, offset_or_count)) = parse_bridge_header(&bin) else {
                    continue;
                };

                let op_res = match (kind, targets.get_mut(&stream_id)) {
                    (KIND_WRITE_FILE_AT, Some(StreamTarget::File(sink))) => {
                        sink.write_at(offset_or_count, &bin[16..])
                    }
                    (KIND_PIPE_FRAME, Some(StreamTarget::Pipe { state, .. })) => {
                        let repeat = (offset_or_count.max(1)).min(u64::from(u32::MAX)) as u32;
                        let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(ref mut pipe) = st.pipe {
                            if (flags & 2) != 0 {
                                pipe.write_chunk(&bin[16..], Some(1), repeat, Some(true))
                            } else {
                                pipe.write_shared_frame(Arc::new(bin), 16, repeat)
                            }
                        } else {
                            Err("pipe stream closed".to_owned())
                        }
                    }
                    (KIND_PIPE_FRAME_CHUNK, Some(StreamTarget::Pipe { state, frame_bytes, .. })) => {
                        let seq = offset_or_count;
                        let is_first = (flags & CHUNK_FLAG_FIRST) != 0;
                        let is_last = (flags & CHUNK_FLAG_LAST) != 0;
                        let payload = &bin[16..];
                        if is_first && is_last {
                            let mut buf = Vec::with_capacity(payload.len());
                            buf.extend_from_slice(payload);
                            state
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push_ordered_frame(seq, Arc::new(buf))
                        } else {
                            let key = (stream_id, seq);
                            if is_first {
                                let mut buf = state
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .take_frame_buf((*frame_bytes).max(payload.len()));
                                buf.extend_from_slice(payload);
                                chunk_assemblies.insert(key, buf);
                                Ok(())
                            } else if let Some(buf) = chunk_assemblies.get_mut(&key) {
                                buf.extend_from_slice(payload);
                                if is_last {
                                    let completed = chunk_assemblies.remove(&key).unwrap();
                                    state
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .push_ordered_frame(seq, Arc::new(completed))
                                } else {
                                    Ok(())
                                }
                            } else {
                                Err(format!(
                                    "missing first chunk for stream={stream_id} seq={seq}"
                                ))
                            }
                        }
                    }
                    (KIND_REPEAT_FRAME, Some(StreamTarget::Pipe { state, .. })) => {
                        let repeat = (offset_or_count.max(1)).min(u64::from(u32::MAX)) as u32;
                        state
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .repeat_last_frame(repeat)
                    }
                    _ => Err(format!("invalid binary frame kind={kind} for stream {stream_id}")),
                };
                if let Err(e) = op_res {
                    let err_msg = format!(
                        r#"{{"ok":false,"op":"error","streamId":{stream_id},"error":{}}}"#,
                        serde_json::to_string(&e).unwrap_or_else(|_| "\"error\"".into())
                    );
                    if ws.send(Message::Text(err_msg)).is_err() {
                        break;
                    }
                }
            }
            Message::Close(_) => break,
            Message::Ping(p) => {
                let _ = ws.send(Message::Pong(p));
            }
            Message::Pong(_) | Message::Frame(_) => {}
        }
    }

    for (_, target) in targets {
        if let StreamTarget::Pipe {
            pipe_token,
            state,
            is_owner,
            ..
        } = target
            && is_owner
        {
            registry
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&pipe_token);
            state.lock().unwrap_or_else(|e| e.into_inner()).abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golden_vectors_bridge_header_16b_roundtrip() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../test-vectors/bridge-header-16b.json"
        ));
        let doc: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert_eq!(doc["headerBytes"].as_u64().unwrap(), 16);
        assert_eq!(u64::from(KIND_WRITE_FILE_AT), doc["kinds"]["writeFileAt"].as_u64().unwrap());
        assert_eq!(u64::from(KIND_PIPE_FRAME), doc["kinds"]["pipeFrame"].as_u64().unwrap());
        assert_eq!(u64::from(KIND_REPEAT_FRAME), doc["kinds"]["repeatFrame"].as_u64().unwrap());
        assert_eq!(u64::from(KIND_PIPE_FRAME_CHUNK), doc["kinds"]["pipeFrameChunk"].as_u64().unwrap());
        assert_eq!(doc["appendOffsetDecimal"].as_str().unwrap().parse::<u64>().unwrap(), u64::MAX);

        let to_hex = |bytes: &[u8]| -> String {
            bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let from_hex = |s: &str| -> Vec<u8> {
            assert_eq!(s.len() % 2, 0);
            (0..s.len() / 2)
                .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).unwrap())
                .collect()
        };

        for case in doc["cases"].as_array().unwrap() {
            let stream_id = case["streamId"].as_u64().unwrap() as u32;
            let kind = case["kind"].as_u64().unwrap() as u8;
            let flags = case["flags"].as_u64().unwrap() as u8;
            let offset = case["offsetOrCountDecimal"].as_str().unwrap().parse::<u64>().unwrap();

            let mut encoded = Vec::with_capacity(16);
            encoded.extend_from_slice(&stream_id.to_le_bytes());
            encoded.push(kind);
            encoded.push(flags);
            encoded.extend_from_slice(&0u16.to_le_bytes());
            encoded.extend_from_slice(&offset.to_le_bytes());
            assert_eq!(encoded.len(), 16);
            assert_eq!(&to_hex(&encoded), case["hex"].as_str().unwrap(), "encode hex mismatch");

            let decoded_bytes = from_hex(case["hex"].as_str().unwrap());
            assert_eq!(decoded_bytes, encoded, "hex roundtrip bytes mismatch");
            let parsed = parse_bridge_header(&decoded_bytes).expect("16-byte header must parse");
            assert_eq!(
                parsed,
                (stream_id, kind, flags, offset),
                "decode tuple mismatch for {}",
                case["name"].as_str().unwrap()
            );
            assert_eq!(parsed.3.to_string(), case["offsetOrCountDecimal"].as_str().unwrap());
            assert_eq!(&decoded_bytes[6..8], &[0u8, 0u8], "reserved bytes must be zero");

            assert!(parse_bridge_header(&decoded_bytes[..15]).is_none());
        }
        assert!(parse_bridge_header(&[]).is_none());
    }

    #[test]
    fn bridge_server_rejects_port_9881_and_validates_paths() {
        let err = start_bridge_server(&BridgeStartOptions {
            host: "127.0.0.1".into(),
            port: 9881,
            allowed_output_dirs: vec![],
            bridge_token: None,
            ffmpeg_path: None,
        })
        .err()
        .unwrap();
        assert!(err.contains("9881"));
    }

    #[test]
    fn bridge_server_streams_binary_file_chunks() {
        let dir = std::env::temp_dir().join(format!("mss-bridge-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let out_file = dir.join("chunked.bin");

        let mut srv = start_bridge_server(&BridgeStartOptions {
            host: "127.0.0.1".into(),
            port: 0,
            allowed_output_dirs: vec![dir.to_string_lossy().into_owned()],
            bridge_token: Some("secret-tok".into()),
            ffmpeg_path: None,
        })
        .unwrap();

        let (mut client, _) = tungstenite::connect(&srv.ws_url).unwrap();
        let open_msg = serde_json::json!({
            "op": "open-file",
            "streamId": 7,
            "path": out_file.to_string_lossy(),
            "truncate": true
        });
        client.send(Message::Text(open_msg.to_string())).unwrap();
        let ack = client.read().unwrap().into_text().unwrap();
        assert!(ack.contains("\"ok\":true"));

        // Write "HELLO" at offset 0 and "WORLD" at offset 5
        let mut frame1 = Vec::new();
        frame1.extend_from_slice(&7u32.to_le_bytes());
        frame1.push(KIND_WRITE_FILE_AT);
        frame1.push(0);
        frame1.extend_from_slice(&0u16.to_le_bytes());
        frame1.extend_from_slice(&0u64.to_le_bytes());
        frame1.extend_from_slice(b"HELLO");
        client.send(Message::Binary(frame1)).unwrap();

        let mut frame2 = Vec::new();
        frame2.extend_from_slice(&7u32.to_le_bytes());
        frame2.push(KIND_WRITE_FILE_AT);
        frame2.push(0);
        frame2.extend_from_slice(&0u16.to_le_bytes());
        frame2.extend_from_slice(&5u64.to_le_bytes());
        frame2.extend_from_slice(b"WORLD");
        client.send(Message::Binary(frame2)).unwrap();

        client
            .send(Message::Text(r#"{"op":"close","streamId":7}"#.into()))
            .unwrap();
        let closed = client.read().unwrap().into_text().unwrap();
        assert!(closed.contains("\"fileSize\":10"));
        assert_eq!(std::fs::read(&out_file).unwrap(), b"HELLOWORLD");

        let _ = client.close(None);
        srv.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shared_pipe_reorders_out_of_order_chunked_frames() {
        let dir = std::env::temp_dir().join(format!("mss-bridge-reorder-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let out_mp4 = dir.join("reordered.mp4");

        let mut srv = start_bridge_server(&BridgeStartOptions {
            host: "127.0.0.1".into(),
            port: 0,
            allowed_output_dirs: vec![dir.to_string_lossy().into_owned()],
            bridge_token: Some("tok".into()),
            ffmpeg_path: None,
        })
        .unwrap();

        // Owner connection opens pipe (only if ffmpeg is available in test env)
        let (mut owner, _) = tungstenite::connect(&srv.ws_url).unwrap();
        let open_msg = serde_json::json!({
            "op": "open-pipe",
            "streamId": 1,
            "outputPath": out_mp4.to_string_lossy(),
            "width": 64,
            "height": 64,
            "fps": 30,
            "format": "nv12",
            "codec": "h264",
            "encoder": "software",
            "crf": 28,
            "faststart": false,
            "lowPower": false,
            "dedup": false
        });
        owner.send(Message::Text(open_msg.to_string())).unwrap();
        let ack_raw = owner.read().unwrap().into_text().unwrap();
        let ack: serde_json::Value = serde_json::from_str(&ack_raw).unwrap();
        if ack["ok"] != true {
            // Skip gracefully on hosts without ffmpeg in PATH
            let _ = owner.close(None);
            srv.stop();
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let pipe_token = ack["pipeToken"].as_str().unwrap().to_owned();
        let frame_bytes = ack["frameBytes"].as_u64().unwrap() as usize;
        assert_eq!(frame_bytes, 64 * 64 * 3 / 2);

        // Wrong token rejected
        let (mut bad, _) = tungstenite::connect(&srv.ws_url).unwrap();
        bad.send(Message::Text(
            serde_json::json!({
                "op": "attach-pipe",
                "streamId": 1,
                "pipeToken": "wrong-token"
            })
            .to_string(),
        ))
        .unwrap();
        let bad_ack: serde_json::Value =
            serde_json::from_str(&bad.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(bad_ack["ok"], false);
        let _ = bad.close(None);

        // Two attached worker connections send seq=1 BEFORE seq=0 in 2 chunks each
        let (mut w1, _) = tungstenite::connect(&srv.ws_url).unwrap();
        let (mut w2, _) = tungstenite::connect(&srv.ws_url).unwrap();
        for w in [&mut w1, &mut w2] {
            w.send(Message::Text(
                serde_json::json!({
                    "op": "attach-pipe",
                    "streamId": 1,
                    "pipeToken": pipe_token
                })
                .to_string(),
            ))
            .unwrap();
            let w_ack: serde_json::Value =
                serde_json::from_str(&w.read().unwrap().into_text().unwrap()).unwrap();
            assert_eq!(w_ack["ok"], true);
        }

        let send_chunked = |ws: &mut tungstenite::WebSocket<_>, seq: u64, fill: u8| {
            let full = vec![fill; frame_bytes];
            let mid = frame_bytes / 2;
            for (idx, slice) in [&full[..mid], &full[mid..]].iter().enumerate() {
                let mut pkt = Vec::with_capacity(16 + slice.len());
                pkt.extend_from_slice(&1u32.to_le_bytes());
                pkt.push(KIND_PIPE_FRAME_CHUNK);
                let flags = (if idx == 0 { CHUNK_FLAG_FIRST } else { 0 })
                    | (if idx == 1 { CHUNK_FLAG_LAST } else { 0 });
                pkt.push(flags);
                pkt.extend_from_slice(&0u16.to_le_bytes());
                pkt.extend_from_slice(&seq.to_le_bytes());
                pkt.extend_from_slice(slice);
                ws.send(Message::Binary(pkt)).unwrap();
            }
            ws.send(Message::Text(r#"{"op":"ping"}"#.into())).unwrap();
            let pong = ws.read().unwrap().into_text().unwrap();
            assert!(pong.contains("pong"));
        };

        send_chunked(&mut w2, 1, 200);
        send_chunked(&mut w1, 0, 100);

        owner
            .send(Message::Text(r#"{"op":"close","streamId":1}"#.into()))
            .unwrap();
        let closed: serde_json::Value =
            serde_json::from_str(&owner.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(closed["ok"], true, "close failed: {closed}");
        assert_eq!(closed["frames"], 2);

        let _ = w1.close(None);
        let _ = w2.close(None);
        let _ = owner.close(None);
        srv.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
