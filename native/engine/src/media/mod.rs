use crate::error::Result;
use crate::frame::RgbaFrame;
use crate::scene::Layer;
use std::collections::HashSet;

pub mod ffmpeg;

pub trait MediaProvider {
    /// Returns the source frame for the layer at its source time. Video providers
    /// are sequential: call once per output frame while the layer is active.
    fn frame(
        &mut self,
        layer: &Layer,
        source_time: f64,
        output_fps: f64,
    ) -> Result<Option<RgbaFrame>>;
    /// Drop decoders for layers that are no longer active so their memory and
    /// child processes are released at the exact frame the layer ends.
    fn retire(&mut self, active_layer_ids: &HashSet<String>);
}

pub trait FrameEncoder {
    fn write_frame(&mut self, frame: &RgbaFrame) -> Result<()>;
    fn finish(&mut self) -> Result<()>;
}
