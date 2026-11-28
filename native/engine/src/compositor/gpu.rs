//! GPU compositor. wgpu selects Metal on macOS, D3D12 on Windows and Vulkan on
//! Linux. Layers live in a bounded per-layer texture cache that is evicted as
//! soon as a layer stops being active, and each output frame is read back once
//! for the encoder.

use std::collections::{HashMap, HashSet};

use bytemuck::{Pod, Zeroable};

use crate::compositor::{Compositor, LayerDraw, LayerImage};
use crate::error::{EngineError, Result};
use crate::frame::RgbaFrame;
use crate::scene::{Color, Scene, Transform};

const SHADER: &str = r#"
struct VertexInput {
    @location(0) position: vec2<f32>,
    @location(1) uv: vec2<f32>,
};

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(input: VertexInput) -> VertexOutput {
    var out: VertexOutput;
    out.position = vec4<f32>(input.position, 0.0, 1.0);
    out.uv = input.uv;
    return out;
}

struct Uniforms {
    opacity: f32,
    _pad: vec3<f32>,
};

@group(0) @binding(0) var layer_texture: texture_2d<f32>;
@group(0) @binding(1) var layer_sampler: sampler;
@group(0) @binding(2) var<uniform> uniforms: Uniforms;

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
    let color = textureSample(layer_texture, layer_sampler, input.uv);
    return vec4<f32>(color.rgb, color.a * uniforms.opacity);
}
"#;

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
struct Vertex {
    position: [f32; 2],
    uv: [f32; 2],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
struct Uniforms {
    opacity: f32,
    // WGSL places a vec3<f32> at offset 16, making the uniform 32 bytes.
    _pad: [f32; 7],
}

struct CachedLayer {
    texture: wgpu::Texture,
    bind_group: wgpu::BindGroup,
    vertex_buffer: wgpu::Buffer,
    uniform_buffer: wgpu::Buffer,
    width: u32,
    height: u32,
    color: Option<Color>,
}

pub struct GpuCompositor {
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    sampler: wgpu::Sampler,
    bind_group_layout: wgpu::BindGroupLayout,
    output_texture: wgpu::Texture,
    output_view: wgpu::TextureView,
    readback: wgpu::Buffer,
    padded_bytes_per_row: u32,
    width: u32,
    height: u32,
    layers: HashMap<String, CachedLayer>,
}

impl GpuCompositor {
    pub fn new(width: u32, height: u32) -> Result<Self> {
        if width == 0 || height == 0 {
            return Err(EngineError::Gpu("output size must be positive".into()));
        }
        let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor::default());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: false,
        }))
        .ok_or_else(|| EngineError::Gpu("no Metal/D3D12/Vulkan adapter found".into()))?;
        let (device, queue) = pollster::block_on(adapter.request_device(
            &wgpu::DeviceDescriptor {
                label: Some("openvids-native-compositor"),
                required_features: wgpu::Features::empty(),
                required_limits: wgpu::Limits::default(),
                memory_hints: wgpu::MemoryHints::Performance,
            },
            None,
        ))
        .map_err(|error| EngineError::Gpu(format!("request device: {error}")))?;

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("openvids-native-layer-shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let bind_group_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("openvids-native-layer-bindings"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("openvids-native-layer-pipeline-layout"),
            bind_group_layouts: &[&bind_group_layout],
            push_constant_ranges: &[],
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("openvids-native-layer-pipeline"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<Vertex>() as wgpu::BufferAddress,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[
                        wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        },
                        wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 8,
                            shader_location: 1,
                        },
                    ],
                }],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview: None,
            cache: None,
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("openvids-native-layer-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Nearest,
            min_filter: wgpu::FilterMode::Nearest,
            mipmap_filter: wgpu::FilterMode::Nearest,
            ..Default::default()
        });
        let output = create_output(&device, width, height);
        Ok(Self {
            device,
            queue,
            pipeline,
            sampler,
            bind_group_layout,
            output_texture: output.texture,
            output_view: output.view,
            readback: output.readback,
            padded_bytes_per_row: output.padded,
            width,
            height,
            layers: HashMap::new(),
        })
    }

    fn prepare_layer(&mut self, draw: &LayerDraw<'_>) -> Result<()> {
        let (width, height, quad_width, quad_height, color) = match &draw.image {
            LayerImage::Color(color) => (1, 1, self.width as f32, self.height as f32, Some(*color)),
            LayerImage::Rgba(frame) => (
                frame.width(),
                frame.height(),
                frame.width() as f32,
                frame.height() as f32,
                None,
            ),
        };
        let shape_changed = self.layers.get(draw.key).is_none_or(|layer| {
            layer.width != width
                || layer.height != height
                || layer.color != color
                || (color.is_some() && layer.color != color)
        });
        if shape_changed {
            let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("openvids-native-layer"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            let uniform_buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("openvids-native-layer-uniform"),
                size: std::mem::size_of::<Uniforms>() as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let vertex_buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("openvids-native-layer-vertices"),
                size: (std::mem::size_of::<Vertex>() * 6) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let bind_group = make_bind_group(
                &self.device,
                &self.bind_group_layout,
                &view,
                &self.sampler,
                &uniform_buffer,
            );
            self.layers.insert(
                draw.key.to_string(),
                CachedLayer {
                    texture,
                    bind_group,
                    vertex_buffer,
                    uniform_buffer,
                    width,
                    height,
                    color,
                },
            );
        }
        let layer = self.layers.get_mut(draw.key).expect("layer just inserted");
        if color.is_some() {
            let rgba = color.map(|c| [c.r, c.g, c.b, c.a]).unwrap_or([0; 4]);
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &layer.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
        } else if let LayerImage::Rgba(frame) = &draw.image {
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &layer.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                frame.pixels(),
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4 * frame.width()),
                    rows_per_image: Some(frame.height()),
                },
                wgpu::Extent3d {
                    width: frame.width(),
                    height: frame.height(),
                    depth_or_array_layers: 1,
                },
            );
        }
        self.queue.write_buffer(
            &layer.uniform_buffer,
            0,
            bytemuck::bytes_of(&Uniforms {
                opacity: draw.opacity,
                _pad: [0.0; 7],
            }),
        );
        let vertices = quad_vertices(
            draw.transform,
            quad_width,
            quad_height,
            self.width,
            self.height,
        );
        self.queue
            .write_buffer(&layer.vertex_buffer, 0, bytemuck::cast_slice(&vertices));
        Ok(())
    }

    fn rebuild_output(&mut self) {
        let output = create_output(&self.device, self.width, self.height);
        self.output_texture = output.texture;
        self.output_view = output.view;
        self.readback = output.readback;
        self.padded_bytes_per_row = output.padded;
    }
}

impl Compositor for GpuCompositor {
    fn compose(
        &mut self,
        scene: &Scene,
        layers: &[LayerDraw<'_>],
        output: &mut RgbaFrame,
    ) -> Result<()> {
        if output.width() != self.width || output.height() != self.height {
            self.width = output.width();
            self.height = output.height();
            self.rebuild_output();
        }
        let active: HashSet<&str> = layers.iter().map(|layer| layer.key).collect();
        self.layers.retain(|key, _| active.contains(key.as_str()));
        for layer in layers {
            self.prepare_layer(layer)?;
        }

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("openvids-native-compose"),
            });
        {
            let background = scene.background;
            let clear = wgpu::Color {
                r: background.r as f64 / 255.0,
                g: background.g as f64 / 255.0,
                b: background.b as f64 / 255.0,
                a: background.a as f64 / 255.0,
            };
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("openvids-native-render-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.output_view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(clear),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
            });
            pass.set_pipeline(&self.pipeline);
            for layer in layers {
                let Some(cached) = self.layers.get(layer.key) else {
                    continue;
                };
                pass.set_bind_group(0, &cached.bind_group, &[]);
                pass.set_vertex_buffer(0, cached.vertex_buffer.slice(..));
                pass.draw(0..6, 0..1);
            }
        }
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &self.output_texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &self.readback,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(self.padded_bytes_per_row),
                    rows_per_image: Some(self.height),
                },
            },
            wgpu::Extent3d {
                width: self.width,
                height: self.height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(Some(encoder.finish()));

        let slice = self.readback.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |result| {
            let _ = tx.send(result);
        });
        self.device.poll(wgpu::Maintain::Wait);
        rx.recv()
            .map_err(|_| EngineError::Gpu("readback callback was dropped".into()))?
            .map_err(|error| EngineError::Gpu(format!("map readback: {error}")))?;
        let view = slice.get_mapped_range();
        let row_bytes = self.width as usize * 4;
        for y in 0..self.height as usize {
            let src = y * self.padded_bytes_per_row as usize;
            let dst = y * row_bytes;
            output.pixels_mut()[dst..dst + row_bytes].copy_from_slice(&view[src..src + row_bytes]);
        }
        drop(view);
        self.readback.unmap();
        Ok(())
    }
}

struct Output {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    readback: wgpu::Buffer,
    padded: u32,
}

fn create_output(device: &wgpu::Device, width: u32, height: u32) -> Output {
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("openvids-native-output"),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    let padded = (width * 4).div_ceil(256) * 256;
    let readback = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("openvids-native-readback"),
        size: padded as u64 * height as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    Output {
        texture,
        view,
        readback,
        padded,
    }
}

fn make_bind_group(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    view: &wgpu::TextureView,
    sampler: &wgpu::Sampler,
    uniform: &wgpu::Buffer,
) -> wgpu::BindGroup {
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("openvids-native-layer-bind-group"),
        layout,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(view),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::Sampler(sampler),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: uniform.as_entire_binding(),
            },
        ],
    })
}

fn quad_vertices(
    transform: Transform,
    source_width: f32,
    source_height: f32,
    output_width: u32,
    output_height: u32,
) -> [Vertex; 6] {
    let width = source_width * transform.scale_x.abs();
    let height = source_height * transform.scale_y.abs();
    let left = (output_width as f32 - width) / 2.0 + transform.x;
    let top = (output_height as f32 - height) / 2.0 + transform.y;
    let right = left + width;
    let bottom = top + height;
    let to_ndc_x = |x: f32| x / output_width as f32 * 2.0 - 1.0;
    let to_ndc_y = |y: f32| 1.0 - y / output_height as f32 * 2.0;
    let (l, r, t, b) = (
        to_ndc_x(left),
        to_ndc_x(right),
        to_ndc_y(top),
        to_ndc_y(bottom),
    );
    let (u0, u1) = if transform.scale_x < 0.0 {
        (1.0, 0.0)
    } else {
        (0.0, 1.0)
    };
    let (v0, v1) = if transform.scale_y < 0.0 {
        (1.0, 0.0)
    } else {
        (0.0, 1.0)
    };
    let vertex = |position: [f32; 2], uv: [f32; 2]| Vertex { position, uv };
    [
        vertex([l, t], [u0, v0]),
        vertex([r, t], [u1, v0]),
        vertex([r, b], [u1, v1]),
        vertex([l, t], [u0, v0]),
        vertex([r, b], [u1, v1]),
        vertex([l, b], [u0, v1]),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_transform_centres_a_smaller_source() {
        let vertices = quad_vertices(Transform::default(), 64.0, 36.0, 160, 90);
        assert!((vertices[0].position[0] - -0.4).abs() < 1e-5);
        assert!((vertices[0].position[1] - 0.4).abs() < 1e-5);
        assert!((vertices[4].position[0] - 0.4).abs() < 1e-5);
        assert!((vertices[4].position[1] - -0.4).abs() < 1e-5);
    }

    #[test]
    fn a_full_frame_color_covers_the_whole_clip_space() {
        let vertices = quad_vertices(Transform::default(), 160.0, 90.0, 160, 90);
        assert!((vertices[0].position[0] - -1.0).abs() < 1e-5);
        assert!((vertices[0].position[1] - 1.0).abs() < 1e-5);
        assert!((vertices[4].position[0] - 1.0).abs() < 1e-5);
        assert!((vertices[4].position[1] - -1.0).abs() < 1e-5);
    }
}
