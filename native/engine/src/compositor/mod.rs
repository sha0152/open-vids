use crate::error::Result;
use crate::frame::RgbaFrame;
use crate::scene::{Color, Scene, Transform};

pub mod cpu;
pub mod gpu;

#[derive(Clone, Debug)]
pub enum LayerImage<'a> {
    Color(Color),
    Rgba(&'a RgbaFrame),
}

#[derive(Clone, Debug)]
pub struct LayerDraw<'a> {
    /// Stable layer id used by the GPU texture cache.
    pub key: &'a str,
    pub transform: Transform,
    pub opacity: f32,
    pub image: LayerImage<'a>,
}

pub trait Compositor {
    fn compose(
        &mut self,
        scene: &Scene,
        layers: &[LayerDraw<'_>],
        output: &mut RgbaFrame,
    ) -> Result<()>;
}
