use std::path::Path;
use std::process::Command;

use openvids_native_engine::{probe_media, render_scene, render_scene_gpu, EngineError, Scene};

fn ffmpeg_available() -> bool {
    Command::new("ffmpeg")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn run(cwd: &Path, args: &[&str]) {
    let output = Command::new("ffmpeg")
        .current_dir(cwd)
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .args(args)
        .output()
        .expect("ffmpeg starts");
    assert!(
        output.status.success(),
        "ffmpeg failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn fixture(dir: &Path) -> Scene {
    run(
        dir,
        &[
            "-f",
            "lavfi",
            "-i",
            "color=c=red:size=64x36:rate=10:duration=1",
            "-pix_fmt",
            "yuv420p",
            "source.mp4",
        ],
    );
    run(
        dir,
        &[
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "music.wav",
        ],
    );
    std::fs::write(
        dir.join("scene.json"),
        r##"{
          "version": 1,
          "width": 160,
          "height": 90,
          "fps": 10,
          "duration": 1.0,
          "background": "#101020",
          "layers": [
            { "id": "bg", "start": 0, "duration": 1, "type": "color", "color": "#101020" },
            { "id": "clip", "start": 0.2, "duration": 0.5, "type": "video", "path": "source.mp4", "in": 0.1 }
          ],
          "audio": [
            { "id": "music", "path": "music.wav", "start": 0.1, "duration": 0.8, "gain": 0.5 }
          ]
        }"##,
    )
    .unwrap();
    Scene::load(&dir.join("scene.json")).unwrap()
}

fn assert_output(output: &Path) {
    let info = probe_media(output).unwrap();
    assert_eq!(info.width, 160);
    assert_eq!(info.height, 90);
    let duration = info.duration.unwrap_or(0.0);
    assert!((duration - 1.0).abs() < 0.25, "duration was {duration}");

    let audio = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "csv=p=0",
        ])
        .arg(output)
        .output()
        .unwrap();
    assert!(audio.status.success());
    assert_eq!(String::from_utf8_lossy(&audio.stdout).trim(), "aac");

    let frame = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-ss", "0.4", "-i"])
        .arg(output)
        .args([
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "pipe:1",
        ])
        .output()
        .unwrap();
    assert!(frame.status.success());
    assert_eq!(frame.stdout.len(), 160 * 90 * 4);
    let center = (45 * 160 + 80) * 4;
    let pixel = &frame.stdout[center..center + 4];
    assert!(
        pixel[0] > 120 && pixel[1] < 90 && pixel[2] < 90,
        "the video layer was not composited at the centre: {pixel:?}"
    );
}

#[test]
fn cpu_renders_a_scene_with_video_and_audio_end_to_end() {
    if !ffmpeg_available() {
        eprintln!("skipping: ffmpeg is not installed");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let scene = fixture(dir.path());
    let output = dir.path().join("out.mp4");
    let stats = render_scene(&scene, &output, Some("libx264"), |_| {}).unwrap();
    assert_eq!(stats.frames, 10);
    assert_output(&output);
}

#[test]
fn gpu_renders_the_same_scene_when_an_adapter_exists() {
    if !ffmpeg_available() {
        eprintln!("skipping: ffmpeg is not installed");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let scene = fixture(dir.path());
    let output = dir.path().join("out-gpu.mp4");
    let stats = match render_scene_gpu(&scene, &output, Some("libx264"), |_| {}) {
        Ok(stats) => stats,
        Err(EngineError::Gpu(error)) => {
            eprintln!("skipping GPU render: {error}");
            return;
        }
        Err(error) => panic!("GPU render failed: {error}"),
    };
    assert_eq!(stats.frames, 10);
    assert_output(&output);
}

#[test]
fn renders_an_image_layer_end_to_end() {
    if !ffmpeg_available() {
        eprintln!("skipping: ffmpeg is not installed");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    run(
        dir.path(),
        &[
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:size=32x32:duration=1",
            "-frames:v",
            "1",
            "logo.png",
        ],
    );
    std::fs::write(
        dir.path().join("scene.json"),
        r##"{
          "version": 1, "width": 160, "height": 90, "fps": 10, "duration": 0.2,
          "background": "#000000",
          "layers": [
            { "id": "logo", "start": 0, "duration": 0.2, "type": "image", "path": "logo.png" }
          ]
        }"##,
    )
    .unwrap();
    let scene = Scene::load(&dir.path().join("scene.json")).unwrap();
    let output = dir.path().join("out.mp4");
    render_scene(&scene, &output, Some("libx264"), |_| {}).unwrap();
    let frame = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-i"])
        .arg(&output)
        .args([
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "pipe:1",
        ])
        .output()
        .unwrap();
    assert!(frame.status.success());
    let center = (45 * 160 + 80) * 4;
    let pixel = &frame.stdout[center..center + 4];
    assert!(pixel[2] > 200 && pixel[0] < 40, "image pixel was {pixel:?}");
}

#[test]
fn renders_a_text_layer_end_to_end() {
    if !ffmpeg_available() {
        eprintln!("skipping: ffmpeg is not installed");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let font = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../registry/blocks/wireframe-portal-title/assets/fonts/Geist-Regular.ttf");
    let scene = serde_json::json!({
        "version": 1,
        "width": 320,
        "height": 180,
        "fps": 10,
        "duration": 0.2,
        "background": "#000000",
        "layers": [{
            "id": "title",
            "start": 0,
            "duration": 0.2,
            "type": "text",
            "text": "OpenVids",
            "font": font,
            "size": 64,
            "color": "#ffffff"
        }]
    });
    std::fs::write(
        dir.path().join("scene.json"),
        serde_json::to_string_pretty(&scene).unwrap(),
    )
    .unwrap();
    let scene = Scene::load(&dir.path().join("scene.json")).unwrap();
    let output = dir.path().join("out.mp4");
    render_scene(&scene, &output, Some("libx264"), |_| {}).unwrap();
    let frame = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-i"])
        .arg(&output)
        .args([
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "pipe:1",
        ])
        .output()
        .unwrap();
    assert!(frame.status.success());
    let bright = frame
        .stdout
        .chunks_exact(4)
        .filter(|pixel| pixel[0] > 100 && pixel[1] > 100 && pixel[2] > 100)
        .count();
    assert!(bright > 100, "only {bright} text pixels");
}
