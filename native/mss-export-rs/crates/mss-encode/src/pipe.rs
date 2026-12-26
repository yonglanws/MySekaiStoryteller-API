//! High-throughput frame pipe (in-process session + CLI stdin) & atomic remux/transcode engine.
//! Features:
//! - Bounded ring-buffer channel with zero-alloc buffer recycling
//! - Rayon BT.709 RGBA -> YUV420p conversion
//! - Duplicate/static-frame skip & explicit `repeat_last_frame(count)` without re-converting RGBA->YUV
//! - Intel QSV `-low_power 1` VDENC fast path with automatic standard-QSV & software fallback

use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::color;
use crate::hardware::{Codec, EncoderSpec, resolve_encoder};

const QUEUED_FRAMES: usize = 8;
/// Bounded stderr tail retained for error diagnostics (64 KiB).
const STDERR_TAIL_MAX_BYTES: usize = 64 * 1024;

enum PipeBuf {
    Owned(Vec<u8>),
    Shared { data: Arc<Vec<u8>>, offset: usize },
}

impl PipeBuf {
    fn as_slice(&self) -> &[u8] {
        match self {
            Self::Owned(v) => v.as_slice(),
            Self::Shared { data, offset } => &data[*offset..],
        }
    }

    fn clone_shared(&self) -> Option<Self> {
        match self {
            Self::Shared { data, offset } => Some(Self::Shared {
                data: Arc::clone(data),
                offset: *offset,
            }),
            Self::Owned(_) => None,
        }
    }
}

pub fn partial_output_path(output: &Path) -> PathBuf {
    match output.extension() {
        Some(ext) => output.with_extension(format!("partial.{}", ext.to_string_lossy())),
        None => output.with_extension("partial"),
    }
}

pub fn audio_truncation_args(frame_count: Option<u32>, fps: u32) -> Vec<String> {
    if let Some(frames) = frame_count.filter(|&f| f > 0)
        && fps > 0
    {
        return vec![
            "-t".to_owned(),
            format!("{:.6}", f64::from(frames) / f64::from(fps)),
        ];
    }
    Vec::new()
}

pub fn write_output_atomically<T>(
    output: &Path,
    write_fn: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    if let Some(parent) = output.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create output dir: {e}"))?;
    }
    let partial = partial_output_path(output);
    let _ = std::fs::remove_file(&partial);
    match write_fn(&partial) {
        Ok(val) => {
            if !partial.exists() {
                return Err(format!(
                    "encoder reported success but wrote no output: {}",
                    partial.display()
                ));
            }
            if output.exists() {
                let _ = std::fs::remove_file(output);
            }
            std::fs::rename(&partial, output)
                .map_err(|e| format!("failed to rename partial output: {e}"))?;
            Ok(val)
        }
        Err(err) => {
            let _ = std::fs::remove_file(&partial);
            Err(err)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipeFormat {
    Yuv420p,
    Nv12,
    Rgba,
    Mjpeg,
}

impl PipeFormat {
    pub fn from_name(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "yuv420p" | "rawvideo" | "i420" => Some(Self::Yuv420p),
            "nv12" => Some(Self::Nv12),
            "rgba" => Some(Self::Rgba),
            "mjpeg" | "jpeg" => Some(Self::Mjpeg),
            _ => None,
        }
    }

    pub fn is_raw_yuv420(self) -> bool {
        matches!(self, Self::Yuv420p | Self::Nv12)
    }

    pub fn raw_pix_fmt(self) -> Option<&'static str> {
        match self {
            Self::Yuv420p => Some("yuv420p"),
            Self::Nv12 => Some("nv12"),
            Self::Rgba => Some("rgba"),
            Self::Mjpeg => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PipeEncodeOptions {
    pub ffmpeg: PathBuf,
    pub output: PathBuf,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub format: PipeFormat,
    pub codec: Codec,
    pub encoder_choice: String,
    pub crf: u32,
    pub preset: Option<String>,
    pub gop: Option<u32>,
    pub faststart: bool,
    pub rust_yuv_convert: bool,
    pub low_power: bool,
    pub dedup: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipeEncodeResult {
    pub ok: bool,
    pub output_path: String,
    pub frames: u64,
    pub deduped_frames: u64,
    pub file_size: u64,
    pub encoder: String,
    pub elapsed_ms: u128,
}

fn write_frames_loop(
    mut pipe: impl Write,
    rx: mpsc::Receiver<PipeBuf>,
    recycle_tx: mpsc::SyncSender<Vec<u8>>,
) -> io::Result<u64> {
    let mut written_chunks: u64 = 0;
    for buf in rx {
        pipe.write_all(buf.as_slice())?;
        written_chunks += 1;
        // Recycle Owned buffers and solely-owned offset-0 Shared buffers into the bounded pool
        // (try_send drops excess immediately when full, eliminating 3.11MB mmap/munmap churn without leaking).
        match buf {
            PipeBuf::Owned(v) => {
                let _ = recycle_tx.try_send(v);
            }
            PipeBuf::Shared { data, offset: 0 } => {
                if let Ok(mut v) = Arc::try_unwrap(data) {
                    v.clear();
                    let _ = recycle_tx.try_send(v);
                }
            }
            PipeBuf::Shared { .. } => {}
        }
    }
    pipe.flush()?;
    Ok(written_chunks)
}

fn kill_child_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        // On Windows Child::kill only terminates the direct process (e.g. a wrapper cmd.exe),
        // leaving its children alive holding inherited stdin/stderr pipe handles open so reader
        // threads never see EOF. taskkill /T /F terminates the whole process tree.
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

#[derive(Clone)]
pub struct PipeAbortHandle {
    child: Arc<Mutex<Option<Child>>>,
    aborted: Arc<AtomicBool>,
}

impl PipeAbortHandle {
    pub fn for_test(aborted: Arc<AtomicBool>) -> Self {
        Self {
            child: Arc::new(Mutex::new(None)),
            aborted,
        }
    }

    pub fn abort_now(&self) {
        self.aborted.store(true, Ordering::Release);
        if let Ok(mut guard) = self.child.lock()
            && let Some(ref mut child) = *guard
        {
            kill_child_tree(child);
        }
    }

    pub fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::Acquire)
    }
}

/// Reusable in-process FFmpeg streaming pipe session with bounded ring-buffer recycling,
/// rayon RGBA->BT.709 conversion, and zero-conversion duplicate/static-frame repeat.
pub struct PipeSession {
    output: PathBuf,
    partial: PathBuf,
    format: PipeFormat,
    width: u32,
    height: u32,
    convert_in_rust: bool,
    dedup_default: bool,
    encoder_label: String,
    started: Instant,
    child: Arc<Mutex<Option<Child>>>,
    aborted: Arc<AtomicBool>,
    stderr_tail: Arc<Mutex<Vec<u8>>>,
    stderr_handle: Option<JoinHandle<()>>,
    tx: Option<mpsc::SyncSender<PipeBuf>>,
    recycle_rx: mpsc::Receiver<Vec<u8>>,
    spare: Vec<Vec<u8>>,
    writer: Option<JoinHandle<io::Result<u64>>>,
    frames: u64,
    deduped_frames: u64,
    last_in_hash: Option<u64>,
    last_in_frame: Vec<u8>,
    last_out_buf: Option<PipeBuf>,
}

impl PipeSession {
    pub fn open(opts: &PipeEncodeOptions) -> Result<Self, String> {
        color::check_encode_size(opts.width, opts.height)?;
        let started = Instant::now();
        let gop = opts.gop.or(Some(opts.fps.saturating_mul(4)));
        let spec = resolve_encoder(
            &opts.ffmpeg,
            &opts.encoder_choice,
            opts.codec,
            opts.crf,
            opts.preset.as_deref(),
            gop,
            opts.low_power,
        );

        let convert_in_rust = opts.format == PipeFormat::Rgba && opts.rust_yuv_convert;
        let ffmpeg_receives_yuv = opts.format.is_raw_yuv420() || convert_in_rust;
        let input_pix_fmt = if opts.format == PipeFormat::Nv12 {
            Some("nv12")
        } else {
            None
        };
        let filters = spec.filter_chain_for_input(input_pix_fmt, !ffmpeg_receives_yuv, None);

        if let Some(parent) = opts.output.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create output dir: {e}"))?;
        }
        let partial = partial_output_path(&opts.output);
        let _ = std::fs::remove_file(&partial);

        let mut cmd = Command::new(&opts.ffmpeg);
        cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error", "-nostats", "-y"])
            .args(spec.global_args());

        match opts.format {
            PipeFormat::Yuv420p | PipeFormat::Nv12 => {
                cmd.args([
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    opts.format.raw_pix_fmt().unwrap_or("yuv420p"),
                    "-s",
                    &format!("{}x{}", opts.width, opts.height),
                ])
                .args(color::tag_args())
                .args(["-r", &opts.fps.to_string(), "-i", "pipe:0"]);
            }
            PipeFormat::Rgba if convert_in_rust => {
                cmd.args([
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "yuv420p",
                    "-s",
                    &format!("{}x{}", opts.width, opts.height),
                ])
                .args(color::tag_args())
                .args(["-r", &opts.fps.to_string(), "-i", "pipe:0"]);
            }
            PipeFormat::Rgba => {
                cmd.args([
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "rgba",
                    "-s",
                    &format!("{}x{}", opts.width, opts.height),
                    "-r",
                    &opts.fps.to_string(),
                    "-i",
                    "pipe:0",
                ]);
            }
            PipeFormat::Mjpeg => {
                cmd.args([
                    "-f",
                    "image2pipe",
                    "-vcodec",
                    "mjpeg",
                    "-framerate",
                    &opts.fps.to_string(),
                    "-i",
                    "pipe:0",
                ]);
            }
        }

        cmd.args(spec.output_args(&filters));
        if opts.faststart {
            cmd.args(["-movflags", "+faststart"]);
        }
        cmd.arg(&partial)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn ffmpeg pipe encoder: {e}"))?;
        let child_stdin = child
            .stdin
            .take()
            .ok_or_else(|| "ffmpeg child stdin unavailable".to_owned())?;

        // Drain ffmpeg stderr concurrently from spawn time so OS pipe buffers never fill
        // (a full stderr pipe would block ffmpeg on write -> block on stdin -> deadlock writer).
        // Keep only a bounded 64 KiB tail for error diagnostics.
        let stderr_tail = Arc::new(Mutex::new(Vec::new()));
        let stderr_handle = match child.stderr.take() {
            Some(mut stderr_pipe) => {
                let tail_buf = Arc::clone(&stderr_tail);
                match std::thread::Builder::new()
                    .name("mss-export-stderr".into())
                    .spawn(move || {
                        let mut chunk = [0u8; 8192];
                        loop {
                            match stderr_pipe.read(&mut chunk) {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    if let Ok(mut guard) = tail_buf.lock() {
                                        guard.extend_from_slice(&chunk[..n]);
                                        if guard.len() > STDERR_TAIL_MAX_BYTES {
                                            let excess = guard.len() - STDERR_TAIL_MAX_BYTES;
                                            guard.drain(..excess);
                                        }
                                    }
                                }
                            }
                        }
                    }) {
                    Ok(handle) => Some(handle),
                    Err(_) => None,
                }
            }
            None => None,
        };

        let (tx, rx) = mpsc::sync_channel::<PipeBuf>(QUEUED_FRAMES);
        let (recycle_tx, recycle_rx) = mpsc::sync_channel::<Vec<u8>>(QUEUED_FRAMES + 2);
        let writer = std::thread::Builder::new()
            .name("mss-export-writer".into())
            .spawn(move || write_frames_loop(child_stdin, rx, recycle_tx))
            .map_err(|e| format!("failed to spawn writer thread: {e}"))?;

        Ok(Self {
            output: opts.output.clone(),
            partial,
            format: opts.format,
            width: opts.width,
            height: opts.height,
            convert_in_rust,
            dedup_default: opts.dedup,
            encoder_label: spec.label(),
            started,
            child: Arc::new(Mutex::new(Some(child))),
            aborted: Arc::new(AtomicBool::new(false)),
            stderr_tail,
            stderr_handle,
            tx: Some(tx),
            recycle_rx,
            spare: Vec::with_capacity(QUEUED_FRAMES + 1),
            writer: Some(writer),
            frames: 0,
            deduped_frames: 0,
            last_in_hash: None,
            last_in_frame: Vec::new(),
            last_out_buf: None,
        })
    }

    pub fn abort_handle(&self) -> PipeAbortHandle {
        PipeAbortHandle {
            child: Arc::clone(&self.child),
            aborted: Arc::clone(&self.aborted),
        }
    }

    pub fn frame_count(&self) -> u64 {
        self.frames
    }

    pub fn deduped_frame_count(&self) -> u64 {
        self.deduped_frames
    }

    fn take_recycled_buf(&mut self) -> Vec<u8> {
        while let Ok(b) = self.recycle_rx.try_recv() {
            if self.spare.len() < QUEUED_FRAMES + 2 {
                self.spare.push(b);
            }
        }
        self.spare.pop().unwrap_or_default()
    }

    /// Returns a cleared, pre-allocated frame buffer from the bounded recycle pool
    /// (avoiding per-frame 3.11 MB `mmap`/`munmap` and zero-page faults under `MALLOC_MMAP_THRESHOLD_=131072`).
    pub fn take_recycled_frame_buf(&mut self, min_capacity: usize) -> Vec<u8> {
        let mut buf = self.take_recycled_buf();
        buf.clear();
        if buf.capacity() < min_capacity {
            buf.reserve(min_capacity - buf.capacity());
        }
        buf
    }

    fn enqueue_out_buf(&mut self, buf: PipeBuf) -> Result<(), String> {
        if self.aborted.load(Ordering::Acquire) {
            return Err("pipe session aborted".to_owned());
        }
        let tx = self
            .tx
            .as_ref()
            .ok_or_else(|| "pipe session already finished".to_owned())?;
        tx.send(buf)
            .map_err(|_| "ffmpeg pipe writer closed unexpectedly".to_owned())
    }

    fn set_last_owned_slice(&mut self, data: &[u8]) {
        let mut owned = match self.last_out_buf.take() {
            Some(PipeBuf::Owned(v)) => v,
            Some(PipeBuf::Shared { data: arc, .. }) => Arc::try_unwrap(arc).unwrap_or_default(),
            None => Vec::new(),
        };
        owned.clear();
        owned.extend_from_slice(data);
        self.last_out_buf = Some(PipeBuf::Owned(owned));
    }

    pub fn repeat_last_frame(&mut self, count: u32) -> Result<(), String> {
        if self.aborted.load(Ordering::Acquire) {
            return Err("pipe session aborted".to_owned());
        }
        if count == 0 {
            return Ok(());
        }
        let Some(ref last) = self.last_out_buf else {
            return Err("cannot repeat_last_frame before any frame was written".into());
        };
        if last.as_slice().is_empty() {
            return Err("cannot repeat_last_frame before any frame was written".into());
        }
        for _ in 0..count {
            let next_buf = if let Some(shared) = self.last_out_buf.as_ref().and_then(PipeBuf::clone_shared) {
                shared
            } else {
                let mut buf = self.take_recycled_buf();
                buf.clear();
                buf.extend_from_slice(self.last_out_buf.as_ref().unwrap().as_slice());
                PipeBuf::Owned(buf)
            };
            self.enqueue_out_buf(next_buf)?;
            self.frames += 1;
            self.deduped_frames += 1;
        }
        Ok(())
    }

    /// Zero-copy fast path for WebSocket-owned binary frames (e.g. tungstenite `Message::Binary(Vec<u8>)`).
    /// Skips both `last_out_frame` and queue-buffer `extend_from_slice` copies for single-frame pushes.
    pub fn write_shared_frame(
        &mut self,
        data: Arc<Vec<u8>>,
        offset: usize,
        repeat_count: u32,
    ) -> Result<(), String> {
        if self.aborted.load(Ordering::Acquire) {
            return Err("pipe session aborted".to_owned());
        }
        if offset >= data.len() {
            return Ok(());
        }
        let repeat = repeat_count.max(1);
        let payload_len = data.len() - offset;
        if self.format.is_raw_yuv420() {
            let frame_bytes = (self.width as usize * self.height as usize * 3) / 2;
            if payload_len % frame_bytes != 0 {
                return Err(format!(
                    "Invalid {} chunk: {} bytes is not a multiple of {frame_bytes}",
                    self.format.raw_pix_fmt().unwrap_or("yuv420p"),
                    payload_len
                ));
            }
            let n_frames = (payload_len / frame_bytes) as u64;
            let last_offset = if payload_len == frame_bytes {
                offset
            } else {
                data.len() - frame_bytes
            };
            if let Some(PipeBuf::Shared { data: prev_arc, offset: 0 }) = self.last_out_buf.replace(
                PipeBuf::Shared {
                    data: Arc::clone(&data),
                    offset: last_offset,
                },
            ) && let Ok(mut v) = Arc::try_unwrap(prev_arc)
                && self.spare.len() < QUEUED_FRAMES + 2
            {
                v.clear();
                self.spare.push(v);
            }
            for r in 0..repeat {
                self.enqueue_out_buf(PipeBuf::Shared {
                    data: Arc::clone(&data),
                    offset,
                })?;
                self.frames += n_frames;
                if r > 0 {
                    self.deduped_frames += n_frames;
                }
            }
            return Ok(());
        }
        self.write_chunk(&data[offset..], Some(1), repeat, None)
    }

    /// Push one frame (or chunk of rawvideo frames, or MJPEG frame(s)) with optional duplicate-skip
    /// and repeat count.
    pub fn write_chunk(
        &mut self,
        data: &[u8],
        frames_in_chunk: Option<u32>,
        repeat_count: u32,
        dedup_override: Option<bool>,
    ) -> Result<(), String> {
        if self.aborted.load(Ordering::Acquire) {
            return Err("pipe session aborted".to_owned());
        }
        if data.is_empty() {
            return Ok(());
        }
        let repeat = repeat_count.max(1);
        let dedup = dedup_override.unwrap_or(self.dedup_default);

        match self.format {
            PipeFormat::Yuv420p | PipeFormat::Nv12 => {
                let frame_bytes = (self.width as usize * self.height as usize * 3) / 2;
                if data.len() % frame_bytes != 0 {
                    return Err(format!(
                        "Invalid {} chunk: {} bytes is not a multiple of {frame_bytes}",
                        self.format.raw_pix_fmt().unwrap_or("yuv420p"),
                        data.len()
                    ));
                }
                let n_frames = (data.len() / frame_bytes) as u64;
                let last_start = data.len() - frame_bytes;
                self.set_last_owned_slice(&data[last_start..]);
                for r in 0..repeat {
                    let mut buf = self.take_recycled_buf();
                    buf.clear();
                    buf.extend_from_slice(data);
                    self.enqueue_out_buf(PipeBuf::Owned(buf))?;
                    self.frames += n_frames;
                    if r > 0 {
                        self.deduped_frames += n_frames;
                    }
                }
                Ok(())
            }
            PipeFormat::Rgba => {
                let rgba_bytes = self.width as usize * self.height as usize * 4;
                if data.len() % rgba_bytes != 0 {
                    return Err(format!(
                        "Invalid rgba chunk: {} bytes is not a multiple of {rgba_bytes}",
                        data.len()
                    ));
                }
                for frame_slice in data.chunks_exact(rgba_bytes) {
                    if self.convert_in_rust {
                        let hash = if dedup {
                            Some(color::fast_frame_hash(frame_slice))
                        } else {
                            None
                        };
                        let last_has_data = self
                            .last_out_buf
                            .as_ref()
                            .is_some_and(|b| !b.as_slice().is_empty());
                        let is_dup = dedup
                            && hash == self.last_in_hash
                            && last_has_data
                            && self.last_in_frame == frame_slice;

                        if is_dup {
                            self.repeat_last_frame(repeat)?;
                            continue;
                        }

                        let mut out_buf = self.take_recycled_buf();
                        color::rgba_to_yuv420p_bt709_tv(
                            frame_slice,
                            self.width,
                            self.height,
                            &mut out_buf,
                        )?;
                        if dedup || repeat > 1 {
                            self.last_in_hash = hash;
                            self.last_in_frame.clear();
                            self.last_in_frame.extend_from_slice(frame_slice);
                            self.set_last_owned_slice(&out_buf);
                        }
                        self.enqueue_out_buf(PipeBuf::Owned(out_buf))?;
                        self.frames += 1;
                        if repeat > 1 {
                            self.repeat_last_frame(repeat - 1)?;
                        }
                    } else {
                        for r in 0..repeat {
                            let mut buf = self.take_recycled_buf();
                            buf.clear();
                            buf.extend_from_slice(frame_slice);
                            self.enqueue_out_buf(PipeBuf::Owned(buf))?;
                            self.frames += 1;
                            if r > 0 {
                                self.deduped_frames += 1;
                            }
                        }
                    }
                }
                Ok(())
            }
            PipeFormat::Mjpeg => {
                let n = u64::from(frames_in_chunk.unwrap_or(1));
                if repeat > 1 || dedup {
                    self.set_last_owned_slice(data);
                }
                for r in 0..repeat {
                    let mut buf = self.take_recycled_buf();
                    buf.clear();
                    buf.extend_from_slice(data);
                    self.enqueue_out_buf(PipeBuf::Owned(buf))?;
                    self.frames += n;
                    if r > 0 {
                        self.deduped_frames += n;
                    }
                }
                Ok(())
            }
        }
    }

    pub fn finish(mut self) -> Result<PipeEncodeResult, String> {
        self.tx.take();
        let writer_res = self
            .writer
            .take()
            .map(|w| {
                w.join()
                    .unwrap_or_else(|_| Err(io::Error::other("writer thread panicked")))
            })
            .unwrap_or(Ok(0));

        let mut child = self
            .child
            .lock()
            .ok()
            .and_then(|mut g| g.take())
            .ok_or_else(|| "ffmpeg child missing".to_owned())?;
        if self.aborted.load(Ordering::Acquire) || writer_res.is_err() {
            kill_child_tree(&mut child);
        }
        // stderr is continuously drained by stderr_handle; just wait for exit then join drain thread
        // (child exit closes stderr write end -> thread reaches EOF -> join never blocks).
        let status = child
            .wait()
            .map_err(|e| format!("failed to wait on ffmpeg: {e}"))?;
        if let Some(handle) = self.stderr_handle.take() {
            let _ = handle.join();
        }
        let stderr = self.stderr_tail_text();

        if self.aborted.load(Ordering::Acquire) {
            let _ = std::fs::remove_file(&self.partial);
            return Err("pipe session aborted".to_owned());
        }

        if let Err(e) = writer_res {
            let _ = std::fs::remove_file(&self.partial);
            return Err(format!("ffmpeg stdin write error: {e}\n{}", stderr.trim()));
        }
        if !status.success() {
            let _ = std::fs::remove_file(&self.partial);
            return Err(format!(
                "ffmpeg pipe-encode exited with {}: {}",
                status,
                stderr.trim()
            ));
        }
        if !self.partial.exists() {
            return Err(format!(
                "encoder reported success but wrote no output: {}",
                self.partial.display()
            ));
        }
        if self.aborted.load(Ordering::Acquire) {
            let _ = std::fs::remove_file(&self.partial);
            return Err("pipe session aborted".to_owned());
        }
        if self.output.exists() {
            let _ = std::fs::remove_file(&self.output);
        }
        std::fs::rename(&self.partial, &self.output)
            .map_err(|e| format!("failed to rename partial output: {e}"))?;

        let file_size = std::fs::metadata(&self.output)
            .map(|m| m.len())
            .map_err(|e| format!("failed to stat output: {e}"))?;
        Ok(PipeEncodeResult {
            ok: true,
            output_path: self.output.to_string_lossy().into_owned(),
            frames: self.frames,
            deduped_frames: self.deduped_frames,
            file_size,
            encoder: self.encoder_label.clone(),
            elapsed_ms: self.started.elapsed().as_millis(),
        })
    }

    fn stderr_tail_text(&self) -> String {
        self.stderr_tail
            .lock()
            .map(|g| String::from_utf8_lossy(&g[..]).into_owned())
            .unwrap_or_default()
    }

    pub fn abort(mut self) {
        self.aborted.store(true, Ordering::Release);
        self.tx.take();
        if let Some(mut child) = self.child.lock().ok().and_then(|mut g| g.take()) {
            kill_child_tree(&mut child);
            let _ = child.wait();
        }
        if let Some(w) = self.writer.take() {
            let _ = w.join();
        }
        if let Some(h) = self.stderr_handle.take() {
            let _ = h.join();
        }
        let _ = std::fs::remove_file(&self.partial);
        let _ = std::fs::remove_file(&self.output);
    }
}

impl Drop for PipeSession {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(mut child) = self.child.lock().ok().and_then(|mut g| g.take()) {
            kill_child_tree(&mut child);
            let _ = child.wait();
        }
        if let Some(w) = self.writer.take() {
            let _ = w.join();
        }
        if let Some(h) = self.stderr_handle.take() {
            let _ = h.join();
        }
        if let Some(w) = self.writer.take() {
            let _ = w.join();
        }
        if self.aborted.load(Ordering::Acquire) {
            let _ = std::fs::remove_file(&self.output);
        }
        // `finish` success already renamed `.partial` -> `output` (so this is a no-op);
        // any `.partial` still on disk is an interrupted/failed/aborted leftover and must be removed.
        let _ = std::fs::remove_file(&self.partial);
    }
}

/// CLI stdin pipe encoder backed by `PipeSession`.
pub fn run_pipe_encode(opts: &PipeEncodeOptions) -> Result<PipeEncodeResult, String> {
    let mut session = PipeSession::open(opts)?;
    let mut stdin = io::stdin().lock();

    let read_res: Result<(), String> = match opts.format {
        PipeFormat::Yuv420p | PipeFormat::Nv12 => {
            let frame_bytes = (opts.width as usize * opts.height as usize * 3) / 2;
            let mut buf = vec![0u8; frame_bytes];
            loop {
                let n = read_exact_or_eof(&mut stdin, &mut buf)
                    .map_err(|e| format!("stdin read error: {e}"))?;
                if n == 0 {
                    break;
                }
                if n != frame_bytes {
                    return Err(format!(
                        "truncated rawvideo yuv420p frame: got {n} bytes, expected {frame_bytes}"
                    ));
                }
                session.write_chunk(&buf, Some(1), 1, None)?;
            }
            Ok(())
        }
        PipeFormat::Rgba => {
            let rgba_bytes = opts.width as usize * opts.height as usize * 4;
            let mut buf = vec![0u8; rgba_bytes];
            loop {
                let n = read_exact_or_eof(&mut stdin, &mut buf)
                    .map_err(|e| format!("stdin read error: {e}"))?;
                if n == 0 {
                    break;
                }
                if n != rgba_bytes {
                    return Err(format!(
                        "truncated rawvideo rgba frame: got {n} bytes, expected {rgba_bytes}"
                    ));
                }
                session.write_chunk(&buf, Some(1), 1, None)?;
            }
            Ok(())
        }
        PipeFormat::Mjpeg => {
            let mut buf = vec![0u8; 256 * 1024];
            loop {
                let n = stdin
                    .read(&mut buf)
                    .map_err(|e| format!("stdin read error: {e}"))?;
                if n == 0 {
                    break;
                }
                session.write_chunk(&buf[..n], Some(1), 1, Some(false))?;
            }
            Ok(())
        }
    };

    if let Err(err) = read_res {
        session.abort();
        return Err(err);
    }
    session.finish()
}

fn read_exact_or_eof(reader: &mut impl Read, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(filled)
}

pub fn bt709_vui_bsf(codec: Codec) -> &'static str {
    match codec {
        Codec::H264 => {
            "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0"
        }
        Codec::Hevc => {
            "hevc_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0"
        }
    }
}

pub fn detect_video_codec(ffmpeg: &Path, video: &Path) -> Option<Codec> {
    let out = Command::new(ffmpeg)
        .args(["-hide_banner", "-i"])
        .arg(video)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .ok()?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    for line in stderr.lines() {
        if let Some(pos) = line.find("Video:") {
            let after = line[pos + 6..].trim_start().to_ascii_lowercase();
            if after.starts_with("hevc") || after.starts_with("h265") {
                return Some(Codec::Hevc);
            }
            if after.starts_with("h264") || after.starts_with("avc") {
                return Some(Codec::H264);
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
pub struct RemuxOptions {
    pub ffmpeg: PathBuf,
    pub video: PathBuf,
    pub audio: Option<PathBuf>,
    pub output: PathBuf,
    pub audio_bitrate: String,
    pub frame_count: Option<u32>,
    pub fps: u32,
    pub start_frame: u32,
    pub transcode: bool,
    pub codec: Codec,
    pub input_codec: Option<Codec>,
    pub encoder_choice: String,
    pub crf: u32,
    pub preset: Option<String>,
    pub width: u32,
    pub height: u32,
    pub input_width: u32,
    pub input_height: u32,
    pub gop: Option<u32>,
    pub max_mbps: f64,
    pub low_power: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemuxResult {
    pub ok: bool,
    pub output_path: String,
    pub file_size: u64,
    pub transcoded: bool,
    pub encoder: String,
    pub elapsed_ms: u128,
}

pub fn run_remux(opts: &RemuxOptions) -> Result<RemuxResult, String> {
    let started = Instant::now();
    let input_bytes = std::fs::metadata(&opts.video)
        .map(|m| m.len())
        .map_err(|e| format!("input video unreadable: {e}"))?;

    let mut need_transcode = opts.transcode;
    if !need_transcode
        && opts.max_mbps > 0.0
        && let Some(frames) = opts.frame_count.filter(|&f| f > 0)
        && opts.fps > 0
    {
        let duration_sec = f64::from(frames) / f64::from(opts.fps);
        if duration_sec >= 2.0 {
            let actual_mbps = (input_bytes as f64 * 8.0) / (duration_sec * 1_000_000.0);
            if actual_mbps > opts.max_mbps {
                need_transcode = true;
            }
        }
    }

    let has_audio = opts.audio.as_ref().is_some_and(|p| p.exists());
    let truncation = audio_truncation_args(opts.frame_count, opts.fps);
    let mut used_encoder = "copy".to_owned();

    if !need_transcode {
        let detected_codec = opts
            .input_codec
            .or_else(|| detect_video_codec(&opts.ffmpeg, &opts.video));
        let run_copy = |with_bsf: bool, partial: &Path| -> Result<(), String> {
            let mut cmd = Command::new(&opts.ffmpeg);
            cmd.args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error"])
                .arg("-i")
                .arg(&opts.video);
            if let Some(audio_path) = opts.audio.as_ref().filter(|_| has_audio) {
                if opts.start_frame > 0 && opts.fps > 0 {
                    cmd.args([
                        "-ss",
                        &format!("{:.6}", f64::from(opts.start_frame) / f64::from(opts.fps)),
                    ]);
                }
                cmd.arg("-i").arg(audio_path);
                cmd.args(["-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy"]);
                if with_bsf && let Some(stream_codec) = detected_codec {
                    cmd.args(["-bsf:v", bt709_vui_bsf(stream_codec)]);
                    if stream_codec == Codec::Hevc {
                        cmd.args(["-tag:v", "hvc1"]);
                    }
                }
                let audio_is_aac = audio_path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "m4a" | "aac"));
                if audio_is_aac && opts.start_frame == 0 {
                    cmd.args(["-c:a", "copy"]);
                } else {
                    cmd.args(["-c:a", "aac", "-b:a", &opts.audio_bitrate]);
                }
            } else {
                cmd.args(["-c:v", "copy"]);
                if with_bsf && let Some(stream_codec) = detected_codec {
                    cmd.args(["-bsf:v", bt709_vui_bsf(stream_codec)]);
                    if stream_codec == Codec::Hevc {
                        cmd.args(["-tag:v", "hvc1"]);
                    }
                }
            }
            cmd.args(&truncation)
                .args(["-movflags", "+faststart"])
                .arg(partial);
            let out = cmd
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("failed to spawn ffmpeg remux: {e}"))?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr);
                return Err(format!(
                    "ffmpeg remux exited with {}: {}",
                    out.status,
                    err.trim()
                ));
            }
            Ok(())
        };

        write_output_atomically(&opts.output, |partial| {
            if detected_codec.is_some() {
                match run_copy(true, partial) {
                    Ok(()) => {
                        used_encoder = "copy+bt709".to_owned();
                        Ok(())
                    }
                    Err(_) => {
                        let _ = std::fs::remove_file(partial);
                        run_copy(false, partial)
                    }
                }
            } else {
                run_copy(false, partial)
            }
        })?;
    } else {
        color::check_encode_size(opts.width, opts.height)?;
        let gop = opts.gop.or(Some(opts.fps.saturating_mul(4)));
        let primary = resolve_encoder(
            &opts.ffmpeg,
            &opts.encoder_choice,
            opts.codec,
            opts.crf,
            opts.preset.as_deref(),
            gop,
            opts.low_power,
        );
        let resize = if opts.input_width != opts.width || opts.input_height != opts.height {
            Some((opts.width, opts.height))
        } else {
            None
        };

        let run_once = |spec: &EncoderSpec, partial: &Path| -> Result<(), String> {
            let filters = spec.filter_chain(true, resize);
            let mut cmd = Command::new(&opts.ffmpeg);
            cmd.args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error"])
                .args(spec.global_args())
                .arg("-i")
                .arg(&opts.video);
            if let Some(audio_path) = opts.audio.as_ref().filter(|_| has_audio) {
                if opts.start_frame > 0 && opts.fps > 0 {
                    cmd.args([
                        "-ss",
                        &format!("{:.6}", f64::from(opts.start_frame) / f64::from(opts.fps)),
                    ]);
                }
                cmd.arg("-i").arg(audio_path);
            }
            cmd.args(spec.output_args(&filters));
            if has_audio {
                cmd.args([
                    "-c:a",
                    "aac",
                    "-b:a",
                    &opts.audio_bitrate,
                    "-map",
                    "0:v:0",
                    "-map",
                    "1:a:0",
                ]);
            }
            cmd.args(["-r", &opts.fps.to_string()])
                .args(&truncation)
                .args(["-movflags", "+faststart"])
                .arg(partial);

            let out = cmd
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("failed to spawn ffmpeg transcode: {e}"))?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr);
                return Err(format!(
                    "ffmpeg transcode ({}) exited with {}: {}",
                    spec.label(),
                    out.status,
                    err.trim()
                ));
            }
            Ok(())
        };

        write_output_atomically(&opts.output, |partial| match run_once(&primary, partial) {
            Ok(()) => {
                used_encoder = primary.label();
                Ok(())
            }
            Err(first_err) => {
                let second = primary.fallback_spec();
                let sw = primary.fallback_software();
                if second != primary && second != sw && run_once(&second, partial).is_ok() {
                    used_encoder = second.label();
                    return Ok(());
                }
                if sw != primary {
                    run_once(&sw, partial)?;
                    used_encoder = sw.label();
                    return Ok(());
                }
                Err(first_err)
            }
        })?;
    }

    let file_size = std::fs::metadata(&opts.output)
        .map(|m| m.len())
        .map_err(|e| format!("failed to stat output: {e}"))?;
    Ok(RemuxResult {
        ok: true,
        output_path: opts.output.to_string_lossy().into_owned(),
        file_size,
        transcoded: need_transcode,
        encoder: used_encoder,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writer_loop_preserves_order_and_recycles_buffers() {
        let (tx, rx) = mpsc::sync_channel(4);
        let (rtx, rrx) = mpsc::sync_channel(4);
        tx.send(PipeBuf::Owned(vec![1u8, 2])).unwrap();
        tx.send(PipeBuf::Owned(vec![3u8, 4])).unwrap();
        tx.send(PipeBuf::Shared {
            data: Arc::new(vec![9u8, 5, 6]),
            offset: 1,
        })
        .unwrap();
        drop(tx);
        let mut sink = Vec::new();
        let count = write_frames_loop(&mut sink, rx, rtx).unwrap();
        assert_eq!(count, 3);
        assert_eq!(sink, vec![1, 2, 3, 4, 5, 6]);
        let recycled: Vec<Vec<u8>> = rrx.iter().collect();
        // Shared WS frame must NOT leak into recycle channel
        assert_eq!(recycled, vec![vec![1, 2], vec![3, 4]]);
    }

    #[test]
    fn partial_path_keeps_extension() {
        assert_eq!(
            partial_output_path(Path::new("out/ep.mp4")),
            PathBuf::from("out/ep.partial.mp4")
        );
    }

    #[test]
    fn bt709_vui_bsf_matches_h264_and_hevc() {
        assert_eq!(
            bt709_vui_bsf(Codec::H264),
            "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0"
        );
        assert_eq!(
            bt709_vui_bsf(Codec::Hevc),
            "hevc_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0"
        );
    }

    #[test]
    fn non_qsv_lp_fallback_spec_equals_fallback_software_avoiding_duplicate_pass() {
        use crate::hardware::{Backend, EncoderSpec};
        let nvenc = EncoderSpec::Hardware {
            backend: Backend::Nvenc,
            codec: Codec::H264,
            crf: 23,
            gop: Some(60),
            low_power: true,
        };
        assert_eq!(nvenc.fallback_spec(), nvenc.fallback_software());

        let qsv_lp = EncoderSpec::Hardware {
            backend: Backend::Qsv,
            codec: Codec::Hevc,
            crf: 27,
            gop: Some(120),
            low_power: true,
        };
        assert_ne!(qsv_lp.fallback_spec(), qsv_lp.fallback_software());
    }

    #[test]
    fn yuv420p_retains_last_frame_for_repeat_even_when_dedup_is_false() {
        let width = 4u32;
        let height = 4u32;
        let frame_bytes = (width as usize * height as usize * 3) / 2;
        let (tx, rx) = mpsc::sync_channel::<PipeBuf>(16);
        let (_recycle_tx, recycle_rx) = mpsc::channel::<Vec<u8>>();
        let mut session = PipeSession {
            output: PathBuf::from("test.mp4"),
            partial: PathBuf::from("test.partial.mp4"),
            format: PipeFormat::Yuv420p,
            width,
            height,
            convert_in_rust: false,
            dedup_default: false,
            encoder_label: "test".into(),
            started: Instant::now(),
            child: Arc::new(Mutex::new(None)),
            aborted: Arc::new(AtomicBool::new(false)),
            stderr_tail: Arc::new(Mutex::new(Vec::new())),
            stderr_handle: None,
            tx: Some(tx),
            recycle_rx,
            spare: Vec::new(),
            writer: None,
            frames: 0,
            deduped_frames: 0,
            last_in_hash: None,
            last_in_frame: Vec::new(),
            last_out_buf: None,
        };

        // Single-frame write with dedup=false followed by repeat_last_frame(2)
        let frame_a = vec![0x11u8; frame_bytes];
        session.write_chunk(&frame_a, Some(1), 1, Some(false)).unwrap();
        session.repeat_last_frame(2).unwrap();

        // Multi-frame write with dedup=false should retain only the trailing frame
        let mut batch = vec![0x22u8; frame_bytes];
        batch.extend(std::iter::repeat_n(0x33u8, frame_bytes));
        session.write_chunk(&batch, Some(2), 1, Some(false)).unwrap();
        session.repeat_last_frame(1).unwrap();

        assert_eq!(session.frame_count(), 6);
        assert_eq!(session.deduped_frame_count(), 3);

        session.tx.take();
        let emitted: Vec<Vec<u8>> = rx.iter().map(|b| b.as_slice().to_vec()).collect();
        assert_eq!(emitted.len(), 5);
        assert_eq!(emitted[0], vec![0x11u8; frame_bytes]);
        assert_eq!(emitted[1], vec![0x11u8; frame_bytes]);
        assert_eq!(emitted[2], vec![0x11u8; frame_bytes]);
        assert_eq!(emitted[3], batch);
        assert_eq!(emitted[4], vec![0x33u8; frame_bytes]);
    }

    #[test]
    fn nv12_zero_copy_shared_frame_skips_header_and_repeats_via_arc() {
        use crate::hardware::{Backend, EncoderSpec};
        assert_eq!(PipeFormat::from_name("nv12"), Some(PipeFormat::Nv12));
        let qsv = EncoderSpec::Hardware {
            backend: Backend::Qsv,
            codec: Codec::Hevc,
            crf: 27,
            gop: Some(120),
            low_power: true,
        };
        assert!(!qsv.filter_chain_for_input(Some("nv12"), false, None).contains("format=nv12"));
        let vaapi = EncoderSpec::Hardware {
            backend: Backend::Vaapi,
            codec: Codec::Hevc,
            crf: 27,
            gop: Some(120),
            low_power: false,
        };
        let vaapi_f = vaapi.filter_chain_for_input(Some("nv12"), false, None);
        assert!(!vaapi_f.contains("format=nv12"));
        assert!(vaapi_f.ends_with("hwupload"));
        let sw = EncoderSpec::Software {
            codec: Codec::Hevc,
            crf: 27,
            preset: "medium".into(),
            gop: Some(120),
        };
        assert!(sw.filter_chain_for_input(Some("nv12"), false, None).contains("format=yuv420p"));

        let width = 4u32;
        let height = 4u32;
        let frame_bytes = (width as usize * height as usize * 3) / 2;
        let (tx, rx) = mpsc::sync_channel::<PipeBuf>(8);
        let (_recycle_tx, recycle_rx) = mpsc::channel::<Vec<u8>>();
        let mut session = PipeSession {
            output: PathBuf::from("test.mp4"),
            partial: PathBuf::from("test.partial.mp4"),
            format: PipeFormat::Nv12,
            width,
            height,
            convert_in_rust: false,
            dedup_default: false,
            encoder_label: "test".into(),
            started: Instant::now(),
            child: Arc::new(Mutex::new(None)),
            aborted: Arc::new(AtomicBool::new(false)),
            stderr_tail: Arc::new(Mutex::new(Vec::new())),
            stderr_handle: None,
            tx: Some(tx),
            recycle_rx,
            spare: Vec::new(),
            writer: None,
            frames: 0,
            deduped_frames: 0,
            last_in_hash: None,
            last_in_frame: Vec::new(),
            last_out_buf: None,
        };
        let mut ws_pkt = vec![0xAAu8; 16];
        ws_pkt.extend(std::iter::repeat_n(0x42u8, frame_bytes));
        let shared = Arc::new(ws_pkt);
        let ptr = shared.as_ptr();
        session.write_shared_frame(Arc::clone(&shared), 16, 1).unwrap();
        session.repeat_last_frame(2).unwrap();
        assert_eq!(session.frame_count(), 3);
        assert_eq!(session.deduped_frame_count(), 2);
        session.tx.take();
        let out: Vec<PipeBuf> = rx.iter().collect();
        assert_eq!(out.len(), 3);
        for item in &out {
            match item {
                PipeBuf::Shared { data, offset } => {
                    assert_eq!(*offset, 16);
                    assert_eq!(data.as_ptr(), ptr); // zero copy!
                    assert_eq!(item.as_slice(), &vec![0x42u8; frame_bytes][..]);
                }
                PipeBuf::Owned(_) => panic!("expected zero-copy PipeBuf::Shared"),
            }
        }
    }

    struct TempTestDir(PathBuf);

    impl TempTestDir {
        fn new(tag: &str) -> Self {
            static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
            let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "mss-pipe-rs-test-{}-{}-{}",
                std::process::id(),
                tag,
                seq
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_fake_ffmpeg(dir: &Path, name: &str, js_source: &str) -> PathBuf {
        let js_path = dir.join(format!("{name}.js"));
        std::fs::write(&js_path, js_source).expect("write fake ffmpeg js");
        #[cfg(windows)]
        {
            let cmd_path = dir.join(format!("{name}.cmd"));
            let cmd_body = format!("@echo off\r\nnode \"{}\" %*\r\n", js_path.display());
            std::fs::write(&cmd_path, cmd_body).expect("write cmd wrapper");
            cmd_path
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let sh_path = dir.join(format!("{name}.sh"));
            let sh_body = format!("#!/bin/sh\nexec node \"{}\" \"$@\"\n", js_path.display());
            std::fs::write(&sh_path, sh_body).expect("write sh wrapper");
            let mut perms = std::fs::metadata(&sh_path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&sh_path, perms).unwrap();
            sh_path
        }
    }

    fn fake_pipe_opts(ffmpeg: PathBuf, output: PathBuf) -> PipeEncodeOptions {
        PipeEncodeOptions {
            ffmpeg,
            output,
            width: 64,
            height: 64,
            fps: 30,
            format: PipeFormat::Yuv420p,
            codec: Codec::H264,
            encoder_choice: "libx264".to_owned(),
            crf: 23,
            preset: None,
            gop: Some(120),
            faststart: false,
            rust_yuv_convert: false,
            low_power: false,
            dedup: false,
        }
    }

    fn assert_no_partial_files(dir: &Path) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            assert!(!name.contains(".partial"), "unexpected partial file left: {path:?}");
        }
    }

    #[test]
    fn fake_ffmpeg_5mb_stderr_flood_does_not_deadlock_and_keeps_stderr_tail() {
        let dir_guard = TempTestDir::new("flood-fail");
        let dir = dir_guard.0.clone();
        let js = r#"
const fs = require('node:fs');
const out = process.argv[process.argv.length - 1];
const chunk = Buffer.alloc(65536, 'x');
chunk.write('ffmpeg warning spam line\n');
for (let i = 0; i < 80; i += 1) {
  fs.writeSync(2, chunk);
}
fs.writeSync(2, '\nFLOOD_TAIL_SENTINEL_7f3a\n');
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  try { fs.writeFileSync(out, 'partial-garbage'); } catch (e) {}
  process.exit(1);
});
process.stdin.resume();
"#;
        let ffmpeg = write_fake_ffmpeg(&dir, "flood_fail", js);
        let output = dir.join("out.mp4");
        let partial = partial_output_path(&output);
        let opts = fake_pipe_opts(ffmpeg, output.clone());

        let mut session = PipeSession::open(&opts).expect("open fake ffmpeg pipe");
        let frame = vec![0x42u8; (64 * 64 * 3) / 2];
        for _ in 0..16 {
            session
                .write_chunk(&frame, Some(1), 1, Some(false))
                .expect("push frame while stderr floods");
        }
        let err = session
            .finish()
            .expect_err("fake ffmpeg exits 1 after draining stdin");
        assert!(err.contains("exited with"), "unexpected error message: {err}");
        assert!(
            err.contains("FLOOD_TAIL_SENTINEL_7f3a"),
            "stderr tail must be retained after 5MB of stderr spam; err prefix = {}",
            &err[..err.len().min(120)]
        );
        assert!(
            err.len() <= STDERR_TAIL_MAX_BYTES + 256,
            "stderr tail buffer must stay bounded (~64 KiB), got err len {}",
            err.len()
        );
        assert!(!partial.exists(), "failed finish must not leave .partial");
        assert!(!output.exists(), "failed finish must not leave output");
        assert_no_partial_files(&dir);
    }

    #[test]
    fn fake_ffmpeg_5mb_stderr_flood_success_keeps_output_and_removes_partial() {
        let dir_guard = TempTestDir::new("flood-ok");
        let dir = dir_guard.0.clone();
        let js = r#"
const fs = require('node:fs');
const out = process.argv[process.argv.length - 1];
const chunk = Buffer.alloc(65536, 'x');
for (let i = 0; i < 80; i += 1) {
  fs.writeSync(2, chunk);
}
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  try { fs.writeFileSync(out, 'valid-mp4'); } catch (e) { process.exit(2); }
  process.exit(0);
});
process.stdin.resume();
"#;
        let ffmpeg = write_fake_ffmpeg(&dir, "flood_ok", js);
        let output = dir.join("ok.mp4");
        let partial = partial_output_path(&output);
        let opts = fake_pipe_opts(ffmpeg, output.clone());

        let mut session = PipeSession::open(&opts).expect("open fake ffmpeg pipe");
        let frame = vec![0x11u8; (64 * 64 * 3) / 2];
        for _ in 0..16 {
            session.write_chunk(&frame, Some(1), 1, Some(false)).unwrap();
        }
        let res = session.finish().expect("finish succeeds after 5MB stderr flood");
        assert!(res.ok);
        assert_eq!(res.file_size, 9);
        assert_eq!(std::fs::read(&output).unwrap(), b"valid-mp4");
        assert!(!partial.exists(), "rename moved .partial out of existence");
        assert!(output.exists(), "Drop after successful finish must keep output");
        assert_no_partial_files(&dir);
    }

    #[test]
    fn drop_before_finish_removes_partial_unconditionally_and_abort_cleans_up() {
        let dir_guard = TempTestDir::new("drop-partial");
        let dir = dir_guard.0.clone();
        let js = r#"
const fs = require('node:fs');
const out = process.argv[process.argv.length - 1];
fs.writeFileSync(out, 'in-progress-partial');
process.stdin.on('data', () => {});
process.stdin.resume();
setInterval(() => {}, 1000);
"#;
        let ffmpeg = write_fake_ffmpeg(&dir, "partial_hold", js);
        let output = dir.join("dropped.mp4");
        let partial = partial_output_path(&output);
        let opts = fake_pipe_opts(ffmpeg.clone(), output.clone());

        let session = PipeSession::open(&opts).expect("open fake ffmpeg pipe");
        let mut appeared = false;
        for _ in 0..500 {
            if partial.exists() {
                appeared = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(appeared, "fake ffmpeg should create .partial before Drop");
        assert!(!session.aborted.load(Ordering::Acquire));
        // Plain Drop WITHOUT abort() and WITHOUT finish(): .partial must still be removed.
        drop(session);
        assert!(!partial.exists(), "Drop before finish must remove .partial");
        assert!(!output.exists(), "Drop before finish must not create output");
        assert_no_partial_files(&dir);

        // abort() path also removes both partial and output.
        let output2 = dir.join("aborted.mp4");
        let partial2 = partial_output_path(&output2);
        let opts2 = fake_pipe_opts(ffmpeg, output2.clone());
        let session2 = PipeSession::open(&opts2).expect("open second fake ffmpeg pipe");
        let mut appeared2 = false;
        for _ in 0..500 {
            if partial2.exists() {
                appeared2 = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(appeared2);
        session2.abort();
        assert!(!partial2.exists());
        assert!(!output2.exists());
        assert_no_partial_files(&dir);
    }
}
