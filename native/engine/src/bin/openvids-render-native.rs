use std::path::PathBuf;
use std::process::ExitCode;

use openvids_native_engine::{describe_plan, render_scene, render_scene_gpu, Scene};

fn usage() -> &'static str {
    "openvids-render-native <scene.json> <output.mp4> [--encoder NAME] [--print-plan]\n\
     [--progress-json] [--cpu | --gpu]\n\
     \n\
     Environment:\n\
       OPENVIDS_FFMPEG           ffmpeg binary (default: ffmpeg)\n\
       OPENVIDS_FFPROBE          ffprobe binary (default: ffprobe)\n\
       OPENVIDS_NATIVE_ENCODER   force an ffmpeg encoder (e.g. h264_videotoolbox)\n\
     \n\
     The renderer is bounded-memory: it decodes only the active layers, composites\n\
     one frame at a time and pipes it to the native encoder."
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("openvids-render-native: {message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let Some(scene_path) = args.next() else {
        return Err(usage().into());
    };
    let scene_path = PathBuf::from(scene_path);
    let mut output = None;
    let mut encoder = None;
    let mut print_plan = false;
    let mut cpu = false;
    let mut gpu = false;
    let mut progress_json = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--encoder" => {
                encoder = Some(args.next().ok_or("--encoder needs a name")?);
            }
            "--print-plan" => print_plan = true,
            "--progress-json" => progress_json = true,
            "--cpu" => cpu = true,
            "--gpu" => gpu = true,
            "-h" | "--help" => {
                println!("{}", usage());
                return Ok(());
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown option {other}\n\n{}", usage()))
            }
            other => output = Some(PathBuf::from(other)),
        }
    }
    let scene = Scene::load(&scene_path).map_err(|error| error.to_string())?;
    if print_plan {
        println!("{}", describe_plan(&scene));
        return Ok(());
    }
    let output = output.ok_or_else(|| format!("missing output path\n\n{}", usage()))?;
    if cpu && gpu {
        return Err("--cpu and --gpu are mutually exclusive".into());
    }
    let report = |progress: openvids_native_engine::RenderProgress| {
        let percent = progress.frame as f64 / progress.total_frames as f64 * 100.0;
        if progress_json {
            println!(
                "{}",
                serde_json::json!({
                    "type": "progress",
                    "frame": progress.frame,
                    "total": progress.total_frames,
                    "percent": percent,
                })
            );
        } else {
            eprintln!(
                "[native-render] {}/{} frames ({percent:.1}%) in {:.1}s",
                progress.frame,
                progress.total_frames,
                progress.elapsed.as_secs_f64()
            );
        }
    };
    let stats = if gpu {
        render_scene_gpu(&scene, &output, encoder.as_deref(), report)
    } else if cpu {
        render_scene(&scene, &output, encoder.as_deref(), report)
    } else {
        match render_scene_gpu(&scene, &output, encoder.as_deref(), report) {
            Ok(stats) => Ok(stats),
            Err(error) => {
                eprintln!(
                    "[native-render] GPU unavailable ({error}); falling back to the CPU compositor"
                );
                render_scene(&scene, &output, encoder.as_deref(), report)
            }
        }
    }
    .map_err(|error| error.to_string())?;
    if progress_json {
        println!(
            "{}",
            serde_json::json!({
                "type": "complete",
                "width": stats.width,
                "height": stats.height,
                "fps": stats.fps,
                "frames": stats.frames,
                "elapsedSeconds": stats.elapsed.as_secs_f64(),
                "encoder": stats.encoder,
                "output": output.display().to_string(),
            })
        );
    } else {
        println!(
            "rendered {}x{} @ {:.3} fps, {} frames in {:.1}s with {} -> {}",
            stats.width,
            stats.height,
            stats.fps,
            stats.frames,
            stats.elapsed.as_secs_f64(),
            stats.encoder,
            output.display()
        );
    }
    Ok(())
}
