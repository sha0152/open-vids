use crate::compositor::{Compositor, LayerDraw, LayerImage};
use crate::error::Result;
use crate::frame::RgbaFrame;
use crate::scene::{Color, Scene, Transform};

#[derive(Default)]
pub struct CpuCompositor;

impl Compositor for CpuCompositor {
    fn compose(
        &mut self,
        scene: &Scene,
        layers: &[LayerDraw<'_>],
        output: &mut RgbaFrame,
    ) -> Result<()> {
        fill(output, scene.background);
        for layer in layers {
            match &layer.image {
                LayerImage::Color(color) => {
                    let rect = dest_rect(
                        output.width() as f32,
                        output.height() as f32,
                        scene.width as f32,
                        scene.height as f32,
                        layer.transform,
                    );
                    draw_color(output, *color, layer.opacity, rect);
                }
                LayerImage::Rgba(frame) => {
                    let rect = dest_rect(
                        output.width() as f32,
                        output.height() as f32,
                        frame.width() as f32,
                        frame.height() as f32,
                        layer.transform,
                    );
                    draw_rgba(output, frame, layer.opacity, rect);
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug)]
struct Rect {
    left: f32,
    top: f32,
    width: f32,
    height: f32,
    flip_x: bool,
    flip_y: bool,
}

fn dest_rect(
    output_width: f32,
    output_height: f32,
    source_width: f32,
    source_height: f32,
    transform: Transform,
) -> Rect {
    let width = source_width * transform.scale_x.abs();
    let height = source_height * transform.scale_y.abs();
    Rect {
        left: (output_width - width) / 2.0 + transform.x,
        top: (output_height - height) / 2.0 + transform.y,
        width,
        height,
        flip_x: transform.scale_x < 0.0,
        flip_y: transform.scale_y < 0.0,
    }
}

fn fill(output: &mut RgbaFrame, color: Color) {
    let px = [color.r, color.g, color.b, color.a];
    for chunk in output.pixels_mut().chunks_exact_mut(4) {
        chunk.copy_from_slice(&px);
    }
}

fn draw_color(output: &mut RgbaFrame, color: Color, opacity: f32, rect: Rect) {
    let bounds = clip_rect(output.width(), output.height(), rect);
    let src = [color.r, color.g, color.b, color.a];
    for y in bounds.top..bounds.bottom {
        for x in bounds.left..bounds.right {
            blend_pixel(output, x, y, src, opacity);
        }
    }
}

fn draw_rgba(output: &mut RgbaFrame, source: &RgbaFrame, opacity: f32, rect: Rect) {
    let bounds = clip_rect(output.width(), output.height(), rect);
    let sw = source.width() as f32;
    let sh = source.height() as f32;
    let source_pixels = source.pixels();
    for y in bounds.top..bounds.bottom {
        let v = y as f32 + 0.5;
        let mut local_y = (v - rect.top) / rect.height;
        if !(0.0..1.0).contains(&local_y) {
            continue;
        }
        if rect.flip_y {
            local_y = 1.0 - local_y;
        }
        let sy = (local_y * sh).floor().min(sh - 1.0) as usize;
        for x in bounds.left..bounds.right {
            let mut local_x = ((x as f32 + 0.5) - rect.left) / rect.width;
            if !(0.0..1.0).contains(&local_x) {
                continue;
            }
            if rect.flip_x {
                local_x = 1.0 - local_x;
            }
            let sx = (local_x * sw).floor().min(sw - 1.0) as usize;
            let offset = (sy * source.width() as usize + sx) * 4;
            let px = [
                source_pixels[offset],
                source_pixels[offset + 1],
                source_pixels[offset + 2],
                source_pixels[offset + 3],
            ];
            blend_pixel(output, x, y, px, opacity);
        }
    }
}

#[derive(Clone, Copy)]
struct Bounds {
    left: u32,
    top: u32,
    right: u32,
    bottom: u32,
}

fn clip_rect(width: u32, height: u32, rect: Rect) -> Bounds {
    let left = rect.left.floor().max(0.0) as u32;
    let top = rect.top.floor().max(0.0) as u32;
    let right = (rect.left + rect.width).ceil().min(width as f32) as u32;
    let bottom = (rect.top + rect.height).ceil().min(height as f32) as u32;
    Bounds {
        left,
        top,
        right,
        bottom,
    }
}

fn blend_pixel(output: &mut RgbaFrame, x: u32, y: u32, src: [u8; 4], opacity: f32) {
    if x >= output.width() || y >= output.height() || opacity <= 0.0 {
        return;
    }
    let offset = (y as usize * output.width() as usize + x as usize) * 4;
    let pixels = output.pixels_mut();
    let dst = [
        pixels[offset],
        pixels[offset + 1],
        pixels[offset + 2],
        pixels[offset + 3],
    ];
    let sa = (src[3] as f32 / 255.0) * opacity.clamp(0.0, 1.0);
    if sa <= 0.0 {
        return;
    }
    let da = dst[3] as f32 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        pixels[offset..offset + 4].copy_from_slice(&[0, 0, 0, 0]);
        return;
    }
    for channel in 0..3 {
        let blended = (src[channel] as f32 * sa + dst[channel] as f32 * da * (1.0 - sa)) / out_a;
        pixels[offset + channel] = blended.round().clamp(0.0, 255.0) as u8;
    }
    pixels[offset + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}
