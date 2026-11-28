use std::collections::HashSet;
use std::fmt;
use std::path::{Path, PathBuf};

use serde::de::{self, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::error::{EngineError, Result};

pub const SCENE_FORMAT_VERSION: u32 = 1;
pub const MAX_FRAME_EDGE: u32 = 8_192;
const MAX_FRAME_PIXELS: u64 = 8_192 * 8_192;
const MAX_FPS: f64 = 240.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Color {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Color {
    pub const TRANSPARENT: Self = Self {
        r: 0,
        g: 0,
        b: 0,
        a: 0,
    };
    pub const BLACK: Self = Self {
        r: 0,
        g: 0,
        b: 0,
        a: 255,
    };
    pub const WHITE: Self = Self {
        r: 255,
        g: 255,
        b: 255,
        a: 255,
    };

    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self { r, g, b, a }
    }

    pub fn from_hex(value: &str) -> std::result::Result<Self, String> {
        let hex = value.strip_prefix('#').unwrap_or(value);
        if !hex.is_ascii() {
            return Err(format!("invalid color {value:?}"));
        }
        let parse = |range: std::ops::Range<usize>| {
            u8::from_str_radix(&hex[range], 16).map_err(|_| format!("invalid color {value:?}"))
        };
        match hex.len() {
            6 => Ok(Self {
                r: parse(0..2)?,
                g: parse(2..4)?,
                b: parse(4..6)?,
                a: 255,
            }),
            8 => Ok(Self {
                r: parse(0..2)?,
                g: parse(2..4)?,
                b: parse(4..6)?,
                a: parse(6..8)?,
            }),
            _ => Err(format!("expected #RRGGBB or #RRGGBBAA, got {value:?}")),
        }
    }

    pub fn to_hex(self) -> String {
        if self.a == 255 {
            format!("#{:02x}{:02x}{:02x}", self.r, self.g, self.b)
        } else {
            format!("#{:02x}{:02x}{:02x}{:02x}", self.r, self.g, self.b, self.a)
        }
    }

    pub fn to_linear_rgba(self) -> [f32; 4] {
        fn channel(v: u8) -> f32 {
            let s = v as f32 / 255.0;
            if s <= 0.04045 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        }
        [
            channel(self.r),
            channel(self.g),
            channel(self.b),
            self.a as f32 / 255.0,
        ]
    }
}

impl Serialize for Color {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_hex())
    }
}

impl<'de> Deserialize<'de> for Color {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct ColorVisitor;
        impl Visitor<'_> for ColorVisitor {
            type Value = Color;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a hex color like \"#ff8800\" or \"#ff880080\"")
            }
            fn visit_str<E: de::Error>(self, value: &str) -> std::result::Result<Color, E> {
                Color::from_hex(value).map_err(E::custom)
            }
        }
        deserializer.deserialize_str(ColorVisitor)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct Transform {
    /// Output pixels from the frame centre.
    pub x: f32,
    pub y: f32,
    pub scale_x: f32,
    pub scale_y: f32,
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
        }
    }
}

impl Transform {
    fn validate(&self, layer_id: &str) -> Result<()> {
        for value in [self.x, self.y, self.scale_x, self.scale_y] {
            if !value.is_finite() {
                return Err(EngineError::InvalidScene(format!(
                    "layer {layer_id:?} has a non-finite transform value"
                )));
            }
        }
        if self.scale_x == 0.0 || self.scale_y == 0.0 {
            return Err(EngineError::InvalidScene(format!(
                "layer {layer_id:?} has a zero scale"
            )));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Source {
    Color {
        color: Color,
    },
    Video {
        path: PathBuf,
        /// Source in-point in seconds.
        #[serde(default, rename = "in")]
        in_point: f64,
    },
    Image {
        path: PathBuf,
    },
}

fn default_opacity() -> f32 {
    1.0
}

fn default_gain() -> f32 {
    1.0
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Layer {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    /// Timeline start in seconds.
    pub start: f64,
    pub duration: f64,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    #[serde(default)]
    pub transform: Transform,
    #[serde(flatten)]
    pub source: Source,
}

impl Layer {
    pub fn end(&self) -> f64 {
        self.start + self.duration
    }

    fn validate(&self) -> Result<()> {
        if self.id.trim().is_empty() {
            return Err(EngineError::InvalidScene("a layer has an empty id".into()));
        }
        if !self.start.is_finite() || self.start < 0.0 {
            return Err(EngineError::InvalidScene(format!(
                "layer {:?} has an invalid start",
                self.id
            )));
        }
        if !self.duration.is_finite() || self.duration <= 0.0 {
            return Err(EngineError::InvalidScene(format!(
                "layer {:?} has an invalid duration",
                self.id
            )));
        }
        if !(0.0..=1.0).contains(&self.opacity) || !self.opacity.is_finite() {
            return Err(EngineError::InvalidScene(format!(
                "layer {:?} opacity must be between 0 and 1",
                self.id
            )));
        }
        self.transform.validate(&self.id)?;
        match &self.source {
            Source::Video { in_point, .. } if !in_point.is_finite() || *in_point < 0.0 => {
                return Err(EngineError::InvalidScene(format!(
                    "layer {:?} has an invalid in-point",
                    self.id
                )));
            }
            Source::Video { path, .. } | Source::Image { path } if path.as_os_str().is_empty() => {
                return Err(EngineError::InvalidScene(format!(
                    "layer {:?} has an empty path",
                    self.id
                )));
            }
            _ => {}
        }
        Ok(())
    }
}

fn default_background() -> Color {
    Color::BLACK
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AudioTrack {
    pub id: String,
    pub path: PathBuf,
    #[serde(default)]
    pub start: f64,
    #[serde(default, rename = "in")]
    pub in_point: f64,
    /// Track length on the timeline. Missing means "until the scene ends".
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default = "default_gain")]
    pub gain: f32,
}

impl AudioTrack {
    fn validate(&self) -> Result<()> {
        if self.id.trim().is_empty() {
            return Err(EngineError::InvalidScene(
                "an audio track has an empty id".into(),
            ));
        }
        if !self.start.is_finite() || self.start < 0.0 {
            return Err(EngineError::InvalidScene(format!(
                "audio track {:?} has an invalid start",
                self.id
            )));
        }
        if !self.in_point.is_finite() || self.in_point < 0.0 {
            return Err(EngineError::InvalidScene(format!(
                "audio track {:?} has an invalid in-point",
                self.id
            )));
        }
        if let Some(duration) = self.duration {
            if !duration.is_finite() || duration <= 0.0 {
                return Err(EngineError::InvalidScene(format!(
                    "audio track {:?} has an invalid duration",
                    self.id
                )));
            }
        }
        if !self.gain.is_finite() || self.gain < 0.0 {
            return Err(EngineError::InvalidScene(format!(
                "audio track {:?} has an invalid gain",
                self.id
            )));
        }
        if self.path.as_os_str().is_empty() {
            return Err(EngineError::InvalidScene(format!(
                "audio track {:?} has an empty path",
                self.id
            )));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Scene {
    pub version: u32,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    /// Timeline duration in seconds.
    pub duration: f64,
    #[serde(default = "default_background")]
    pub background: Color,
    #[serde(default)]
    pub layers: Vec<Layer>,
    #[serde(default)]
    pub audio: Vec<AudioTrack>,
}

impl Scene {
    pub fn load(path: &Path) -> Result<Self> {
        let bytes = std::fs::read(path).map_err(|source| EngineError::SceneIo {
            path: path.to_path_buf(),
            source,
        })?;
        let mut scene: Scene = serde_json::from_slice(&bytes)?;
        let base = path.parent().unwrap_or_else(|| Path::new("."));
        scene.resolve_paths(base);
        scene.validate()?;
        Ok(scene)
    }

    pub fn from_json(json: &str) -> Result<Self> {
        let scene: Scene = serde_json::from_str(json)?;
        scene.validate()?;
        Ok(scene)
    }

    pub fn to_json_pretty(&self) -> Result<String> {
        Ok(serde_json::to_string_pretty(self)?)
    }

    fn resolve_paths(&mut self, base: &Path) {
        for layer in &mut self.layers {
            match &mut layer.source {
                Source::Video { path, .. } | Source::Image { path } => {
                    if path.is_relative() {
                        *path = base.join(&*path);
                    }
                }
                Source::Color { .. } => {}
            }
        }
        for track in &mut self.audio {
            if track.path.is_relative() {
                track.path = base.join(&track.path);
            }
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.version != SCENE_FORMAT_VERSION {
            return Err(EngineError::InvalidScene(format!(
                "unsupported version {} (expected {SCENE_FORMAT_VERSION})",
                self.version
            )));
        }
        if self.width == 0
            || self.height == 0
            || self.width > MAX_FRAME_EDGE
            || self.height > MAX_FRAME_EDGE
            || self.width as u64 * self.height as u64 > MAX_FRAME_PIXELS
        {
            return Err(EngineError::InvalidScene(format!(
                "frame size {}x{} is outside the supported range",
                self.width, self.height
            )));
        }
        if !self.fps.is_finite() || self.fps < 1.0 || self.fps > MAX_FPS {
            return Err(EngineError::InvalidScene(format!(
                "fps {} is outside 1..={MAX_FPS}",
                self.fps
            )));
        }
        if !self.duration.is_finite() || self.duration <= 0.0 {
            return Err(EngineError::InvalidScene(
                "duration must be positive".into(),
            ));
        }
        let mut ids = HashSet::new();
        for layer in &self.layers {
            layer.validate()?;
            if !ids.insert(layer.id.as_str()) {
                return Err(EngineError::InvalidScene(format!(
                    "duplicate layer id {:?}",
                    layer.id
                )));
            }
        }
        let mut audio_ids = HashSet::new();
        for track in &self.audio {
            track.validate()?;
            if track.start >= self.duration {
                return Err(EngineError::InvalidScene(format!(
                    "audio track {:?} starts at or after the scene end",
                    track.id
                )));
            }
            if !audio_ids.insert(track.id.as_str()) {
                return Err(EngineError::InvalidScene(format!(
                    "duplicate audio track id {:?}",
                    track.id
                )));
            }
        }
        Ok(())
    }

    pub fn frame_count(&self) -> u64 {
        (self.duration * self.fps).round().max(1.0) as u64
    }

    pub fn time_for_frame(&self, frame: u64) -> f64 {
        frame as f64 / self.fps
    }

    pub fn active_layers(&self, time: f64) -> Vec<ActiveLayer<'_>> {
        const EPSILON: f64 = 1e-9;
        self.layers
            .iter()
            .filter(|layer| time + EPSILON >= layer.start && time < layer.end() - EPSILON)
            .map(|layer| ActiveLayer {
                layer,
                local_time: time - layer.start,
                source_time: match &layer.source {
                    Source::Video { in_point, .. } => in_point + (time - layer.start),
                    _ => time - layer.start,
                },
            })
            .collect()
    }
}

#[derive(Clone, Debug)]
pub struct ActiveLayer<'a> {
    pub layer: &'a Layer,
    /// Seconds since the layer started.
    pub local_time: f64,
    /// Seconds into the source file (video in-point applied).
    pub source_time: f64,
}

impl ActiveLayer<'_> {
    pub fn opacity(&self) -> f32 {
        self.layer.opacity
    }
}
