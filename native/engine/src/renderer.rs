use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::compositor::cpu::CpuCompositor;
use crate::compositor::gpu::GpuCompositor;
use crate::compositor::{Compositor, LayerDraw, LayerImage};
use crate::error::{EngineError, Result};
use crate::frame::RgbaFrame;
use crate::media::ffmpeg::{
    ensure_ffmpeg, mux_audio, preferred_encoder, FfmpegEncoder, FfmpegMediaProvider,
};
use crate::media::{FrameEncoder, MediaProvider};
use crate::scene::{Color, Scene, Source, Transform};
use crate::text::{rasterize_text, TextRequest};

#[derive(Clone, Debug)]
pub struct RenderProgress {
    pub frame: u64,
    pub total_frames: u64,
    pub elapsed: Duration,
}

#[derive(Clone, Debug)]
pub struct RenderStats {
    pub frames: u64,
    pub elapsed: Duration,
    pub encoder: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
}

struct PreparedLayer {
    id: String,
    transform: Transform,
    opacity: f32,
    image: PreparedImage,
}

enum PreparedImage {
    Color(Color),
    Rgba(Arc<RgbaFrame>),
}

/// Render a scene with the CPU reference compositor. The frame loop is
/// synchronous on purpose: one decoder frame in, one composed frame out. Peak
/// memory is therefore `output + active decoders`, never the whole timeline.
pub fn render_scene<F>(
    scene: &Scene,
    output_path: &Path,
    encoder: Option<&str>,
    on_progress: F,
) -> Result<RenderStats>
where
    F: FnMut(RenderProgress),
{
    let mut compositor = CpuCompositor;
    render_scene_with(scene, output_path, encoder, &mut compositor, on_progress)
}

/// The GPU path: wgpu picks Metal on macOS and D3D12 on Windows. The frame
/// loop is still one frame in, one frame out; only the compositor changes.
pub fn render_scene_gpu<F>(
    scene: &Scene,
    output_path: &Path,
    encoder: Option<&str>,
    on_progress: F,
) -> Result<RenderStats>
where
    F: FnMut(RenderProgress),
{
    let mut compositor = GpuCompositor::new(scene.width, scene.height)?;
    render_scene_with(scene, output_path, encoder, &mut compositor, on_progress)
}

pub fn render_scene_with<F>(
    scene: &Scene,
    output_path: &Path,
    encoder: Option<&str>,
    compositor: &mut dyn Compositor,
    mut on_progress: F,
) -> Result<RenderStats>
where
    F: FnMut(RenderProgress),
{
    ensure_ffmpeg()?;
    scene.validate()?;
    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let codec = encoder
        .map(str::to_string)
        .unwrap_or_else(preferred_encoder);
    let has_audio = !scene.audio.is_empty();
    let video_path = if has_audio {
        output_path.with_extension("video-only.mp4")
    } else {
        output_path.to_path_buf()
    };
    let mut media = FfmpegMediaProvider::new();
    let mut encoder = FfmpegEncoder::new(
        &video_path,
        scene.width,
        scene.height,
        scene.fps,
        Some(&codec),
    )?;
    let mut output_frame = RgbaFrame::new(scene.width, scene.height);

    let total_frames = scene.frame_count();
    let started = Instant::now();
    let mut last_report = started;
    let mut active_ids = HashSet::new();
    let mut text_layers: HashMap<String, Arc<RgbaFrame>> = HashMap::new();

    for frame_index in 0..total_frames {
        let time = scene.time_for_frame(frame_index);
        let active = scene.active_layers(time);
        active_ids.clear();
        for layer in &active {
            active_ids.insert(layer.layer.id.clone());
        }
        media.retire(&active_ids);
        text_layers.retain(|id, _| active_ids.contains(id));

        let mut prepared = Vec::with_capacity(active.len());
        for layer in &active {
            match &layer.layer.source {
                Source::Color { color } => prepared.push(PreparedLayer {
                    id: layer.layer.id.clone(),
                    transform: layer.transform(),
                    opacity: layer.opacity(),
                    image: PreparedImage::Color(*color),
                }),
                Source::Video { .. } | Source::Image { .. } => {
                    if let Some(frame) = media.frame(layer.layer, layer.source_time, scene.fps)? {
                        prepared.push(PreparedLayer {
                            id: layer.layer.id.clone(),
                            transform: layer.transform(),
                            opacity: layer.opacity(),
                            image: PreparedImage::Rgba(Arc::new(frame)),
                        });
                    }
                }
                Source::Text {
                    text,
                    font,
                    size,
                    color,
                    line_height,
                    max_width,
                    align,
                } => {
                    let frame = match text_layers.get(&layer.layer.id) {
                        Some(frame) => Arc::clone(frame),
                        None => {
                            let frame = Arc::new(rasterize_text(&TextRequest {
                                text,
                                font: font.as_deref(),
                                size: *size,
                                color: *color,
                                line_height: *line_height,
                                max_width: *max_width,
                                align: *align,
                            })?);
                            text_layers.insert(layer.layer.id.clone(), Arc::clone(&frame));
                            frame
                        }
                    };
                    prepared.push(PreparedLayer {
                        id: layer.layer.id.clone(),
                        transform: layer.transform(),
                        opacity: layer.opacity(),
                        image: PreparedImage::Rgba(frame),
                    });
                }
            }
        }

        let draws: Vec<LayerDraw<'_>> = prepared
            .iter()
            .map(|layer| LayerDraw {
                key: &layer.id,
                transform: layer.transform,
                opacity: layer.opacity,
                image: match &layer.image {
                    PreparedImage::Color(color) => LayerImage::Color(*color),
                    PreparedImage::Rgba(frame) => LayerImage::Rgba(frame),
                },
            })
            .collect();
        compositor.compose(scene, &draws, &mut output_frame)?;
        encoder.write_frame(&output_frame)?;

        if last_report.elapsed() >= Duration::from_secs(1) {
            last_report = Instant::now();
            on_progress(RenderProgress {
                frame: frame_index + 1,
                total_frames,
                elapsed: started.elapsed(),
            });
        }
    }

    encoder.finish()?;
    if has_audio {
        let muxed = mux_audio(scene, &video_path, output_path);
        let _ = std::fs::remove_file(&video_path);
        muxed?;
    }
    if !output_path.exists() {
        return Err(EngineError::Encode(format!(
            "render finished but {} does not exist",
            output_path.display()
        )));
    }
    Ok(RenderStats {
        frames: total_frames,
        elapsed: started.elapsed(),
        encoder: codec,
        width: scene.width,
        height: scene.height,
        fps: scene.fps,
    })
}

/// A cheap structural pass used by the CLI's `--print-plan` flag and by tests.
pub fn describe_plan(scene: &Scene) -> String {
    let mut lines = vec![format!(
        "{}x{} @ {:.3} fps, {:.3}s, {} frames",
        scene.width,
        scene.height,
        scene.fps,
        scene.duration,
        scene.frame_count()
    )];
    for layer in &scene.layers {
        let kind = match &layer.source {
            Source::Color { .. } => "color",
            Source::Video { .. } => "video",
            Source::Image { .. } => "image",
            Source::Text { .. } => "text",
        };
        lines.push(format!(
            "  {} [{}] {:.3}-{:.3}s opacity {:.2}",
            layer.id,
            kind,
            layer.start,
            layer.end(),
            layer.opacity
        ));
    }
    for track in &scene.audio {
        lines.push(format!(
            "  {} [audio] {:.3}-{:.3}s gain {:.2}",
            track.id,
            track.start,
            track.start + track.duration.unwrap_or(scene.duration - track.start),
            track.gain
        ));
    }
    lines.join("\n")
}
