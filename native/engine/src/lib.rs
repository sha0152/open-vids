pub mod compositor;
pub mod error;
pub mod frame;
pub mod media;
pub mod renderer;
pub mod scene;
pub mod text;

pub use compositor::cpu::CpuCompositor;
pub use compositor::gpu::GpuCompositor;
pub use compositor::{Compositor, LayerDraw, LayerImage};
pub use error::{EngineError, Result};
pub use frame::{FrameRing, RgbaFrame};
pub use media::ffmpeg::{
    ensure_ffmpeg, preferred_encoder, probe_media, FfmpegEncoder, FfmpegMediaProvider, MediaInfo,
};
pub use media::{FrameEncoder, MediaProvider};
pub use renderer::{
    describe_plan, render_scene, render_scene_gpu, render_scene_with, RenderProgress, RenderStats,
};
pub use scene::{
    ActiveLayer, AudioTrack, Color, Layer, Scene, Source, Transform, SCENE_FORMAT_VERSION,
};
