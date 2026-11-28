# OpenVids native render engine

This is the native-only renderer for **new** OpenVids projects. It does not
render the old HTML/CSS/GSAP compositions; those stay on the browser renderer
until they are converted.

## What exists

- `engine/` — a standalone Rust crate and CLI, `openvids-render-native`.
- A versioned scene format (`scene.example.json`) with color, image, video and
  text layers, transforms, opacity, per-layer keyframes (`time`, `transform`,
  `opacity`, `easing`: `linear`, `ease_in`, `ease_out`, `ease_in_out`) and audio
  tracks.
- A bounded-memory frame loop: one decoded frame per active layer, one composed
  output frame, one encoder write. Nothing in the renderer grows with timeline
  duration.
- Two compositors:
  - CPU reference compositor (used for tests and as a fallback).
  - `wgpu` compositor, which selects **Metal on macOS**, **D3D12 on Windows**
    and Vulkan on Linux.
- Text rasterization with `fontdue` (TrueType/OpenType, word wrapping at
  `max_width`, left/centre/right alignment, system-font fallback when `font` is
  omitted). A text layer is rasterized once into a tightly cropped RGBA block
  and cached for the render, so a long title costs no per-frame text work.
- Native decode and encode through FFmpeg: `h264_videotoolbox` on macOS,
  `h264_mf`/`h264_nvenc` on Windows, `libx264` as the portable fallback. Audio
  is trimmed, delayed, gained and mixed by FFmpeg, then muxed with the video.
- The per-layer GPU texture cache is evicted as soon as a layer ends.

## Build and run

```bash
cargo build --release --manifest-path native/engine/Cargo.toml
native/engine/target/release/openvids-render-native \
  native/engine/scene.example.json \
  /tmp/out.mp4
```

The CLI tries the GPU compositor first and falls back to the CPU compositor with
a warning. `--cpu` and `--gpu` force one path. `--print-plan` validates a scene
without rendering it. `--progress-json` writes one JSON object per progress
event to stdout; Studio's native-render route reads those lines.

Studio finds a project's native scene at `native/scene.json`, shows a
**Native scene** card in the Renders panel, and runs it through the same
machine-wide render queue and progress stream as an HTML render. The desktop
build stages the binary at `<resources>/native/openvids-render-native` and
publishes its path as `OPENVIDS_NATIVE_ENGINE`. Override that variable to use a
different build.

Requirements:

- FFmpeg and ffprobe on `PATH` (the desktop app can point at its managed copy
  with `OPENVIDS_FFMPEG` / `OPENVIDS_FFPROBE`).
- A Metal, D3D12 or Vulkan adapter for the GPU path.

Environment:

- `OPENVIDS_FFMPEG`, `OPENVIDS_FFPROBE`
- `OPENVIDS_NATIVE_ENCODER` (for example `h264_videotoolbox`)

Run the tests:

```bash
cargo test --manifest-path native/engine/Cargo.toml
```

The end-to-end test skips when FFmpeg is not installed; a separate test skips
when no GPU adapter exists.

## Scene contract

```json
{
  "version": 1,
  "width": 1920,
  "height": 1080,
  "fps": 60,
  "duration": 720,
  "background": "#000000",
  "layers": [
    { "id": "bg", "start": 0, "duration": 720, "type": "color", "color": "#101020" },
    {
      "id": "a-roll",
      "start": 0,
      "duration": 12,
      "type": "video",
      "path": "assets/a.mp4",
      "in": 4.5
    },
    {
      "id": "logo",
      "start": 0,
      "duration": 720,
      "type": "image",
      "path": "assets/logo.png",
      "transform": { "x": 640, "y": -360, "scale_x": 0.4, "scale_y": 0.4 }
    },
    {
      "id": "title",
      "start": 0.2,
      "duration": 5,
      "type": "text",
      "text": "A long-form story",
      "font": "assets/Geist-Bold.ttf",
      "size": 72,
      "color": "#ffffff",
      "max_width": 1200,
      "align": "center",
      "keyframes": [
        { "time": 0, "opacity": 0, "transform": { "y": 24 } },
        { "time": 0.5, "opacity": 1, "transform": { "y": 0 }, "easing": "ease_out" }
      ]
    }
  ],
  "audio": [
    { "id": "music", "path": "assets/music.wav", "start": 0, "duration": 720, "gain": 0.25 }
  ]
}
```

Paths (including `font`) are relative to the scene file. `transform.x` /
`transform.y` are output pixels from the frame centre; `scale_x` / `scale_y`
are multipliers of the source size (or of the rasterized text block). Colors
accept `#RRGGBB` or `#RRGGBBAA`. A `keyframes` list replaces the layer's base
`transform` and `opacity`; times are seconds since the layer started and must
be strictly increasing.

## Not in this milestone

- Shapes, rotation, masks, transitions and effects.
- A native scene editor and an HTML-to-native converter (new native projects
  only, by design).

The renderer is deliberately a separate process. It can be bundled as a Tauri
sidecar and driven with scene JSON without putting decode, GPU and encode
buffers inside the Studio server.
