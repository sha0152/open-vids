use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;

use crate::error::{EngineError, Result};
use crate::frame::RgbaFrame;
use crate::media::{FrameEncoder, MediaProvider};
use crate::scene::{Layer, Scene, Source};

fn binary(name: &str) -> String {
    std::env::var(format!("OPENVIDS_{}", name.to_uppercase())).unwrap_or_else(|_| name.to_string())
}

pub fn ffmpeg_bin() -> String {
    binary("ffmpeg")
}

pub fn ffprobe_bin() -> String {
    binary("ffprobe")
}

fn command_available(bin: &str) -> bool {
    Command::new(bin)
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

pub fn ensure_ffmpeg() -> Result<()> {
    if command_available(&ffmpeg_bin()) && command_available(&ffprobe_bin()) {
        Ok(())
    } else {
        Err(EngineError::FfmpegMissing(format!(
            "install ffmpeg and ffprobe (or set OPENVIDS_FFMPEG / OPENVIDS_FFPROBE); looked for {:?} and {:?}",
            ffmpeg_bin(),
            ffprobe_bin()
        )))
    }
}

#[derive(Clone, Debug)]
pub struct MediaInfo {
    pub width: u32,
    pub height: u32,
    pub fps: Option<f64>,
    pub duration: Option<f64>,
}

fn parse_rate(value: &str) -> Option<f64> {
    let (num, den) = value.split_once('/')?;
    let num: f64 = num.parse().ok()?;
    let den: f64 = den.parse().ok()?;
    (den > 0.0 && num > 0.0).then_some(num / den)
}

pub fn probe_media(path: &Path) -> Result<MediaInfo> {
    let output = Command::new(ffprobe_bin())
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,r_frame_rate:format=duration",
            "-of",
            "default=noprint_wrappers=1",
        ])
        .arg(path)
        .output()
        .map_err(|source| EngineError::Probe {
            path: path.to_path_buf(),
            message: source.to_string(),
        })?;
    if !output.status.success() {
        return Err(EngineError::Probe {
            path: path.to_path_buf(),
            message: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        });
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut width = None;
    let mut height = None;
    let mut fps = None;
    let mut duration = None;
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key.trim() {
            "width" => width = value.trim().parse().ok(),
            "height" => height = value.trim().parse().ok(),
            "r_frame_rate" => fps = parse_rate(value.trim()),
            "duration" => duration = value.trim().parse().ok(),
            _ => {}
        }
    }
    match (width, height) {
        (Some(width), Some(height)) if width > 0 && height > 0 => Ok(MediaInfo {
            width,
            height,
            fps,
            duration,
        }),
        _ => Err(EngineError::Probe {
            path: path.to_path_buf(),
            message: "no video stream size in ffprobe output".into(),
        }),
    }
}

pub struct FfmpegVideoDecoder {
    path: PathBuf,
    child: Child,
    stderr_log: Arc<Mutex<String>>,
    stderr_thread: Option<JoinHandle<()>>,
    width: u32,
    height: u32,
    ended: bool,
}

impl FfmpegVideoDecoder {
    pub fn open(path: &Path, seek: f64, fps: f64) -> Result<Self> {
        let info = probe_media(path)?;
        let mut command = Command::new(ffmpeg_bin());
        command.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-an"]);
        if seek > 0.000_001 {
            command.args(["-ss", &format!("{seek:.6}")]);
        }
        command.args(["-i"]).arg(path);
        command.args([
            "-vf",
            &format!("fps={fps:.6},setpts=PTS-STARTPTS"),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "pipe:1",
        ]);
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(Stdio::null());
        let mut child = command.spawn().map_err(|source| EngineError::Decode {
            path: path.to_path_buf(),
            message: format!("start ffmpeg: {source}"),
        })?;
        let stderr = child.stderr.take();
        let stderr_log = Arc::new(Mutex::new(String::new()));
        let stderr_thread = stderr.map(|mut pipe| {
            let log = Arc::clone(&stderr_log);
            std::thread::spawn(move || {
                let mut text = String::new();
                let _ = pipe.read_to_string(&mut text);
                if let Ok(mut target) = log.lock() {
                    *target = text;
                }
            })
        });
        Ok(Self {
            path: path.to_path_buf(),
            child,
            stderr_log,
            stderr_thread,
            width: info.width,
            height: info.height,
            ended: false,
        })
    }

    pub fn next_frame(&mut self) -> Result<Option<RgbaFrame>> {
        if self.ended {
            return Ok(None);
        }
        let expected = self.width as usize * self.height as usize * 4;
        let mut bytes = vec![0u8; expected];
        let stdout = self
            .child
            .stdout
            .as_mut()
            .ok_or_else(|| EngineError::Decode {
                path: self.path.clone(),
                message: "decoder has no stdout".into(),
            })?;
        let mut read = 0usize;
        while read < expected {
            match stdout.read(&mut bytes[read..]) {
                Ok(0) => {
                    self.ended = true;
                    let status = self.child.wait();
                    if let Some(handle) = self.stderr_thread.take() {
                        let _ = handle.join();
                    }
                    if let Ok(status) = status {
                        if !status.success() {
                            let text = self
                                .stderr_log
                                .lock()
                                .map(|text| text.trim().to_string())
                                .unwrap_or_default();
                            let message = if text.is_empty() {
                                format!("decoder exited with {status}")
                            } else {
                                text
                            };
                            return Err(EngineError::Decode {
                                path: self.path.clone(),
                                message,
                            });
                        }
                    }
                    return Ok(None);
                }
                Ok(n) => read += n,
                Err(source) => {
                    return Err(EngineError::Decode {
                        path: self.path.clone(),
                        message: source.to_string(),
                    })
                }
            }
        }
        Ok(RgbaFrame::from_rgba(self.width, self.height, bytes))
    }
}

impl Drop for FfmpegVideoDecoder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(handle) = self.stderr_thread.take() {
            let _ = handle.join();
        }
    }
}

struct DecoderEntry {
    decoder: FfmpegVideoDecoder,
}

pub struct FfmpegMediaProvider {
    decoders: HashMap<String, DecoderEntry>,
    images: HashMap<PathBuf, RgbaFrame>,
    layer_images: HashMap<String, PathBuf>,
}

impl Default for FfmpegMediaProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl FfmpegMediaProvider {
    pub fn new() -> Self {
        Self {
            decoders: HashMap::new(),
            images: HashMap::new(),
            layer_images: HashMap::new(),
        }
    }

    fn image(&mut self, path: &Path) -> Result<RgbaFrame> {
        if let Some(frame) = self.images.get(path) {
            return Ok(frame.clone());
        }
        let info = probe_media(path)?;
        let output = Command::new(ffmpeg_bin())
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-i"])
            .arg(path)
            .args([
                "-frames:v",
                "1",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgba",
                "pipe:1",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|source| EngineError::Decode {
                path: path.to_path_buf(),
                message: source.to_string(),
            })?;
        if !output.status.success() {
            return Err(EngineError::Decode {
                path: path.to_path_buf(),
                message: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }
        let frame =
            RgbaFrame::from_rgba(info.width, info.height, output.stdout).ok_or_else(|| {
                EngineError::Decode {
                    path: path.to_path_buf(),
                    message: "image decoded to an unexpected byte count".into(),
                }
            })?;
        self.images.insert(path.to_path_buf(), frame.clone());
        Ok(frame)
    }

    fn image_for_layer(&mut self, layer_id: &str, path: &Path) -> Result<RgbaFrame> {
        self.layer_images
            .insert(layer_id.to_string(), path.to_path_buf());
        self.image(path)
    }
}

impl MediaProvider for FfmpegMediaProvider {
    fn frame(
        &mut self,
        layer: &Layer,
        source_time: f64,
        output_fps: f64,
    ) -> Result<Option<RgbaFrame>> {
        match &layer.source {
            Source::Color { .. } | Source::Text { .. } => Ok(None),
            Source::Image { path } => self.image_for_layer(&layer.id, path).map(Some),
            Source::Video { path, .. } => {
                let entry = match self.decoders.get_mut(&layer.id) {
                    Some(entry) => entry,
                    None => {
                        let decoder = FfmpegVideoDecoder::open(path, source_time, output_fps)?;
                        self.decoders
                            .insert(layer.id.clone(), DecoderEntry { decoder });
                        self.decoders.get_mut(&layer.id).expect("inserted decoder")
                    }
                };
                entry.decoder.next_frame()
            }
        }
    }

    fn retire(&mut self, active_layer_ids: &HashSet<String>) {
        self.decoders.retain(|id, _| active_layer_ids.contains(id));
        let active_paths: HashSet<PathBuf> = active_layer_ids
            .iter()
            .filter_map(|id| self.layer_images.get(id).cloned())
            .collect();
        self.images.retain(|path, _| active_paths.contains(path));
        self.layer_images
            .retain(|id, _| active_layer_ids.contains(id));
    }
}

fn encoder_table() -> &'static str {
    static TABLE: OnceLock<String> = OnceLock::new();
    TABLE.get_or_init(|| {
        Command::new(ffmpeg_bin())
            .args(["-hide_banner", "-encoders"])
            .output()
            .ok()
            .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
            .unwrap_or_default()
    })
}

pub fn preferred_encoder() -> String {
    if let Ok(explicit) = std::env::var("OPENVIDS_NATIVE_ENCODER") {
        if !explicit.trim().is_empty() {
            return explicit;
        }
    }
    let candidates: &[&str] = if cfg!(target_os = "macos") {
        &["h264_videotoolbox", "hevc_videotoolbox", "libx264"]
    } else if cfg!(target_os = "windows") {
        &["h264_mf", "h264_nvenc", "libx264"]
    } else {
        &["libx264", "h264_vaapi"]
    };
    let table = encoder_table();
    candidates
        .iter()
        .find(|name| table.contains(**name))
        .copied()
        .unwrap_or("libx264")
        .to_string()
}

fn encoder_args(codec: &str) -> Vec<String> {
    let mut args = vec!["-c:v".into(), codec.into()];
    if codec == "libx264" {
        args.extend([
            "-preset".into(),
            "medium".into(),
            "-crf".into(),
            "18".into(),
        ]);
    } else {
        args.extend(["-b:v".into(), "20M".into()]);
    }
    args.extend(["-pix_fmt".into(), "yuv420p".into()]);
    args
}

pub struct FfmpegEncoder {
    path: PathBuf,
    child: Option<Child>,
    stdin: Option<std::process::ChildStdin>,
    width: u32,
    height: u32,
    finished: bool,
}

impl FfmpegEncoder {
    pub fn new(
        path: &Path,
        width: u32,
        height: u32,
        fps: f64,
        codec: Option<&str>,
    ) -> Result<Self> {
        ensure_ffmpeg()?;
        let codec = codec.map(str::to_string).unwrap_or_else(preferred_encoder);
        let mut command = Command::new(ffmpeg_bin());
        command.args(["-hide_banner", "-loglevel", "error", "-y", "-nostdin"]);
        command.args([
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            &format!("{width}x{height}"),
            "-r",
            &format!("{fps:.6}"),
            "-i",
            "pipe:0",
            "-an",
        ]);
        command.args(encoder_args(&codec));
        command.args(["-movflags", "+faststart"]).arg(path);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|source| EngineError::Encode(source.to_string()))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| EngineError::Encode("encoder has no stdin".into()))?;
        Ok(Self {
            path: path.to_path_buf(),
            child: Some(child),
            stdin: Some(stdin),
            width,
            height,
            finished: false,
        })
    }
}

impl FrameEncoder for FfmpegEncoder {
    fn write_frame(&mut self, frame: &RgbaFrame) -> Result<()> {
        if frame.width() != self.width || frame.height() != self.height {
            return Err(EngineError::Encode(format!(
                "encoder expects {}x{}, got {}x{}",
                self.width,
                self.height,
                frame.width(),
                frame.height()
            )));
        }
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| EngineError::Encode("encoder is closed".into()))?;
        stdin
            .write_all(frame.pixels())
            .map_err(|source| EngineError::Encode(source.to_string()))
    }

    fn finish(&mut self) -> Result<()> {
        if self.finished {
            return Ok(());
        }
        self.finished = true;
        drop(self.stdin.take());
        let Some(mut child) = self.child.take() else {
            return Ok(());
        };
        let mut stderr = String::new();
        if let Some(mut pipe) = child.stderr.take() {
            let _ = pipe.read_to_string(&mut stderr);
        }
        let status = child
            .wait()
            .map_err(|source| EngineError::Encode(source.to_string()))?;
        if !status.success() {
            return Err(EngineError::Encode(format!(
                "ffmpeg exited with {status}: {}",
                stderr.trim()
            )));
        }
        if !self.path.exists() {
            return Err(EngineError::Encode(
                "ffmpeg reported success but wrote no file".into(),
            ));
        }
        Ok(())
    }
}

impl Drop for FfmpegEncoder {
    fn drop(&mut self) {
        let _ = self.finish();
    }
}

/// Mux the scene's audio tracks onto the already-rendered video. This is a
/// second bounded pass: video is stream-copied, audio is trimmed, delayed,
/// gained and mixed by ffmpeg; no frame is decoded into this process.
pub fn mux_audio(scene: &Scene, video: &Path, output: &Path) -> Result<()> {
    ensure_ffmpeg()?;
    if video == output {
        return Err(EngineError::Encode(
            "the audio mux output must differ from its video input".into(),
        ));
    }
    if scene.audio.is_empty() {
        if video != output {
            std::fs::copy(video, output)?;
        }
        return Ok(());
    }
    let mut command = Command::new(ffmpeg_bin());
    command.args(["-hide_banner", "-loglevel", "error", "-y", "-nostdin", "-i"]);
    command.arg(video);
    let mut filters = Vec::new();
    for (index, track) in scene.audio.iter().enumerate() {
        let input = index + 1;
        let duration = track
            .duration
            .unwrap_or_else(|| (scene.duration - track.start).max(0.0));
        command.args(["-ss", &format!("{:.6}", track.in_point)]);
        command.args(["-t", &format!("{duration:.6}")]);
        command.arg("-i").arg(&track.path);
        let delay_ms = (track.start.max(0.0) * 1000.0).round() as u64;
        filters.push(format!(
            "[{input}:a]atrim=start=0:duration={duration:.6},asetpts=PTS-STARTPTS,volume={:.6},adelay={delay_ms}:all=1[a{input}]",
            track.gain
        ));
    }
    let inputs: Vec<String> = (1..=scene.audio.len())
        .map(|index| format!("[a{index}]"))
        .collect();
    if inputs.len() == 1 {
        filters.push(format!("{}anull[aout]", inputs[0]));
    } else {
        filters.push(format!(
            "{}amix=inputs={}:duration=longest:normalize=0[aout]",
            inputs.join(""),
            inputs.len()
        ));
    }
    command.args(["-filter_complex", &filters.join(";")]);
    command.args([
        "-map",
        "0:v:0",
        "-map",
        "[aout]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-t",
        &format!("{:.6}", scene.duration),
        "-movflags",
        "+faststart",
    ]);
    command.arg(output);
    command.stdout(Stdio::null()).stderr(Stdio::piped());
    let result = command
        .output()
        .map_err(|source| EngineError::Encode(source.to_string()))?;
    if !result.status.success() {
        return Err(EngineError::Encode(format!(
            "audio mux failed: {}",
            String::from_utf8_lossy(&result.stderr).trim()
        )));
    }
    Ok(())
}
