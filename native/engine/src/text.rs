use std::path::{Path, PathBuf};

use fontdue::{Font, FontSettings};

use crate::error::{EngineError, Result};
use crate::frame::RgbaFrame;
use crate::scene::{Color, TextAlign};

const MAX_TEXTURE_EDGE: u32 = 8_192;
const MAX_TEXTURE_PIXELS: u64 = 64 * 1024 * 1024;

pub struct TextRequest<'a> {
    pub text: &'a str,
    pub font: Option<&'a Path>,
    pub size: f32,
    pub color: Color,
    pub line_height: f32,
    pub max_width: Option<f32>,
    pub align: TextAlign,
}

/// Rasterizes a text layer into a tightly cropped RGBA block. The block is
/// centred by the layer transform, so a text layer needs no scene-size buffer.
pub fn rasterize_text(request: &TextRequest<'_>) -> Result<RgbaFrame> {
    let font = load_font(request.font)?;
    let size = request.size;
    let line_height = (request.line_height * size).max(1.0);
    let lines = layout_lines(&font, request.text, size, request.max_width);
    let block_width = lines
        .iter()
        .map(|line| measure_line(&font, line, size))
        .fold(0.0_f32, f32::max);
    let padding = (size * 0.15).ceil().max(2.0);
    let width = ((block_width + padding * 2.0).ceil() as u32).max(1);
    let height = (((lines.len() as f32) * line_height + padding * 2.0).ceil() as u32).max(1);
    if width > MAX_TEXTURE_EDGE
        || height > MAX_TEXTURE_EDGE
        || width as u64 * height as u64 > MAX_TEXTURE_PIXELS
    {
        return Err(EngineError::InvalidScene(format!(
            "text layer is too large to rasterize ({width}x{height})"
        )));
    }

    let mut frame = RgbaFrame::new(width, height);
    let ascent = font
        .horizontal_line_metrics(size)
        .map(|metrics| metrics.ascent)
        .unwrap_or(size * 0.8);
    for (index, line) in lines.iter().enumerate() {
        let line_width = measure_line(&font, line, size);
        let mut pen_x = padding
            + match request.align {
                TextAlign::Left => 0.0,
                TextAlign::Center => (block_width - line_width) * 0.5,
                TextAlign::Right => block_width - line_width,
            };
        let baseline = padding + index as f32 * line_height + ascent;
        for character in line.chars() {
            let (metrics, bitmap) = font.rasterize(character, size);
            if metrics.width > 0 && metrics.height > 0 {
                let left = (pen_x + metrics.xmin as f32).round() as i32;
                let top = (baseline - metrics.ymin as f32 - metrics.height as f32).round() as i32;
                draw_glyph(
                    &mut frame,
                    left,
                    top,
                    metrics.width,
                    metrics.height,
                    &bitmap,
                    request.color,
                );
            }
            pen_x += metrics.advance_width;
        }
    }
    Ok(frame)
}

fn load_font(requested: Option<&Path>) -> Result<Font> {
    let path = match requested {
        Some(path) => path.to_path_buf(),
        None => default_font_path().ok_or_else(|| {
            EngineError::InvalidScene(
                "text layer needs a font file: set `font` or install a system font".into(),
            )
        })?,
    };
    let bytes = std::fs::read(&path).map_err(|source| {
        EngineError::InvalidScene(format!("could not read font {}: {source}", path.display()))
    })?;
    let font = Font::from_bytes(bytes, FontSettings::default()).map_err(|error| {
        EngineError::InvalidScene(format!("could not parse font {}: {error}", path.display()))
    })?;
    Ok(font)
}

/// A predictable fallback list, checked in order. Native projects should still
/// name their font in the scene so a render is reproducible on another machine.
pub fn default_font_path() -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(target_os = "macos") {
        &[
            "/System/Library/Fonts/SFNS.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/Library/Fonts/Arial.ttf",
        ]
    } else if cfg!(target_os = "windows") {
        &[
            r"C:\Windows\Fonts\segoeui.ttf",
            r"C:\Windows\Fonts\arial.ttf",
            r"C:\Windows\Fonts\calibri.ttf",
        ]
    } else {
        &[
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
            "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        ]
    };
    candidates
        .iter()
        .map(PathBuf::from)
        .find(|path| path.is_file())
}

fn layout_lines(font: &Font, text: &str, size: f32, max_width: Option<f32>) -> Vec<String> {
    let mut lines = Vec::new();
    for paragraph in text.split('\n') {
        let Some(max_width) = max_width.filter(|width| *width > 0.0) else {
            lines.push(paragraph.to_string());
            continue;
        };
        let mut current = String::new();
        for word in paragraph.split_whitespace() {
            let candidate = if current.is_empty() {
                word.to_string()
            } else {
                format!("{current} {word}")
            };
            if current.is_empty() || measure_line(font, &candidate, size) <= max_width {
                current = candidate;
            } else {
                lines.push(std::mem::take(&mut current));
                current = word.to_string();
            }
        }
        lines.push(current);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

fn measure_line(font: &Font, line: &str, size: f32) -> f32 {
    line.chars()
        .map(|character| font.metrics(character, size).advance_width)
        .sum()
}

fn draw_glyph(
    frame: &mut RgbaFrame,
    left: i32,
    top: i32,
    width: usize,
    height: usize,
    coverage: &[u8],
    color: Color,
) {
    for row in 0..height {
        let y = top + row as i32;
        if y < 0 || y >= frame.height() as i32 {
            continue;
        }
        for column in 0..width {
            let x = left + column as i32;
            if x < 0 || x >= frame.width() as i32 {
                continue;
            }
            let amount = coverage[row * width + column];
            if amount == 0 {
                continue;
            }
            let alpha = (amount as u16 * color.a as u16 / 255) as u8;
            blend(
                frame,
                x as u32,
                y as u32,
                [color.r, color.g, color.b, alpha],
            );
        }
    }
}

fn blend(frame: &mut RgbaFrame, x: u32, y: u32, source: [u8; 4]) {
    let offset = (y as usize * frame.width() as usize + x as usize) * 4;
    let pixels = frame.pixels_mut();
    let destination = [
        pixels[offset],
        pixels[offset + 1],
        pixels[offset + 2],
        pixels[offset + 3],
    ];
    let source_alpha = source[3] as f32 / 255.0;
    let destination_alpha = destination[3] as f32 / 255.0;
    let out_alpha = source_alpha + destination_alpha * (1.0 - source_alpha);
    if out_alpha <= 0.0 {
        return;
    }
    for channel in 0..3 {
        let value = (source[channel] as f32 * source_alpha
            + destination[channel] as f32 * destination_alpha * (1.0 - source_alpha))
            / out_alpha;
        pixels[offset + channel] = value.round().clamp(0.0, 255.0) as u8;
    }
    pixels[offset + 3] = (out_alpha * 255.0).round().clamp(0.0, 255.0) as u8;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::Color;

    fn test_font() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../registry/blocks/wireframe-portal-title/assets/fonts/Geist-Regular.ttf")
    }

    fn request<'a>(text: &'a str, max_width: Option<f32>) -> TextRequest<'a> {
        TextRequest {
            text,
            font: Some(Path::new("")),
            size: 48.0,
            color: Color::WHITE,
            line_height: 1.2,
            max_width,
            align: TextAlign::Left,
        }
    }

    #[test]
    fn rasterizes_visible_glyphs() {
        let font = test_font();
        let mut req = request("Hello, OpenVids", None);
        req.font = Some(font.as_path());
        let frame = rasterize_text(&req).unwrap();
        assert!(frame.width() > 20 && frame.height() > 20);
        let covered = frame
            .pixels()
            .chunks_exact(4)
            .filter(|pixel| pixel[3] > 0)
            .count();
        assert!(covered > 100, "only {covered} text pixels");
    }

    #[test]
    fn wrapping_splits_a_long_line() {
        let font = test_font();
        let mut req = request("one two three four five six", Some(120.0));
        req.font = Some(font.as_path());
        let wrapped = rasterize_text(&req).unwrap();
        let mut single = request("one two three four five six", None);
        single.font = Some(font.as_path());
        let unwrapped = rasterize_text(&single).unwrap();
        assert!(
            wrapped.height() > unwrapped.height(),
            "wrapped {} vs unwrapped {}",
            wrapped.height(),
            unwrapped.height()
        );
    }

    #[test]
    fn a_missing_font_is_reported() {
        let mut req = request("hello", None);
        req.font = Some(Path::new("/does/not/exist/font.ttf"));
        let error = rasterize_text(&req).unwrap_err();
        assert!(error.to_string().contains("could not read font"));
    }
}
