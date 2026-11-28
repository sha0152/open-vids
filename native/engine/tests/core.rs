use openvids_native_engine::{
    Color, Compositor, CpuCompositor, LayerDraw, LayerImage, RgbaFrame, Scene,
};

fn two_color_scene(background: &str, top: &str, opacity: f32) -> Scene {
    let json = format!(
        r##"{{
          "version": 1,
          "width": 8,
          "height": 4,
          "fps": 10,
          "duration": 1.0,
          "background": "{background}",
          "layers": [
            {{ "id": "base", "start": 0, "duration": 1, "type": "color", "color": "{background}" }},
            {{ "id": "top", "start": 0, "duration": 1, "opacity": {opacity}, "type": "color", "color": "{top}" }}
          ]
        }}"##
    );
    Scene::from_json(&json).expect("scene parses")
}

#[test]
fn hex_colors_accept_rgb_and_rgba() {
    assert_eq!(
        Color::from_hex("#ff8800"),
        Ok(Color {
            r: 255,
            g: 136,
            b: 0,
            a: 255
        })
    );
    assert_eq!(
        Color::from_hex("#ff880080"),
        Ok(Color {
            r: 255,
            g: 136,
            b: 0,
            a: 128
        })
    );
    assert!(Color::from_hex("#12345").is_err());
}

#[test]
fn scene_reports_frame_count_and_active_layers() {
    let scene = two_color_scene("#000000", "#ffffff", 1.0);
    assert_eq!(scene.frame_count(), 10);
    assert_eq!(scene.active_layers(0.0).len(), 2);
    assert_eq!(scene.active_layers(1.0).len(), 0);
    assert_eq!(scene.time_for_frame(5), 0.5);
}

#[test]
fn cpu_compositor_blends_in_order() {
    let scene = two_color_scene("#ff0000", "#00ff00", 0.5);
    let mut output = RgbaFrame::new(8, 4);
    let mut compositor = CpuCompositor;
    let draws = [
        LayerDraw {
            key: "base",
            transform: Default::default(),
            opacity: 1.0,
            image: LayerImage::Color(Color::from_hex("#ff0000").unwrap()),
        },
        LayerDraw {
            key: "top",
            transform: Default::default(),
            opacity: 0.5,
            image: LayerImage::Color(Color::from_hex("#00ff00").unwrap()),
        },
    ];
    compositor.compose(&scene, &draws, &mut output).unwrap();
    let px = &output.pixels()[0..4];
    assert!(px[0] > 120 && px[0] < 135, "red channel was {}", px[0]);
    assert!(px[1] > 120 && px[1] < 135, "green channel was {}", px[1]);
    assert_eq!(px[2], 0);
    assert_eq!(px[3], 255);
}

#[test]
fn a_zero_scale_is_refused() {
    let json = r##"{
      "version": 1, "width": 8, "height": 4, "fps": 10, "duration": 1,
      "layers": [{ "id": "a", "start": 0, "duration": 1, "type": "color", "color": "#fff", "transform": { "scale_x": 0 } }]
    }"##;
    assert!(Scene::from_json(json).is_err());
}

#[test]
fn gpu_compositor_uses_metal_or_d3d_when_available() {
    use openvids_native_engine::GpuCompositor;

    let mut gpu = match GpuCompositor::new(8, 4) {
        Ok(gpu) => gpu,
        Err(error) => {
            eprintln!("skipping GPU compositor test: {error}");
            return;
        }
    };
    let scene = two_color_scene("#ff0000", "#00ff00", 1.0);
    let mut output = RgbaFrame::new(8, 4);
    let draws = [LayerDraw {
        key: "top",
        transform: Default::default(),
        opacity: 1.0,
        image: LayerImage::Color(Color::from_hex("#00ff00").unwrap()),
    }];
    gpu.compose(&scene, &draws, &mut output).unwrap();
    let px = &output.pixels()[0..4];
    assert!(px[1] > 200, "green channel was {}", px[1]);
    assert!(px[0] < 40, "red channel was {}", px[0]);
}

#[test]
fn scene_roundtrips_with_audio_and_sources() {
    let json = r##"{
      "version": 1, "width": 8, "height": 4, "fps": 10, "duration": 1,
      "background": "#112233",
      "layers": [
        { "id": "a", "start": 0, "duration": 1, "type": "color", "color": "#ff0000" },
        { "id": "b", "start": 0, "duration": 1, "type": "video", "path": "b.mp4", "in": 0.5 }
      ],
      "audio": [
        { "id": "music", "path": "music.wav", "start": 0.1, "duration": 0.5, "gain": 0.25 }
      ]
    }"##;
    let scene = Scene::from_json(json).unwrap();
    let encoded = scene.to_json_pretty().unwrap();
    let decoded = Scene::from_json(&encoded).unwrap();
    assert_eq!(scene, decoded);
    assert_eq!(decoded.audio.len(), 1);
    assert_eq!(decoded.audio[0].gain, 0.25);
}

#[test]
fn non_ascii_colors_are_refused_without_panicking() {
    assert!(Color::from_hex("#éééééé").is_err());
}

#[test]
fn gpu_scaled_color_layer_stays_centred_and_blends() {
    use openvids_native_engine::{GpuCompositor, Transform};

    let mut gpu = match GpuCompositor::new(16, 16) {
        Ok(gpu) => gpu,
        Err(error) => {
            eprintln!("skipping GPU compositor test: {error}");
            return;
        }
    };
    let scene = two_color_scene("#000000", "#000000", 1.0);
    let mut output = RgbaFrame::new(16, 16);
    let draws = [
        LayerDraw {
            key: "red",
            transform: Transform {
                scale_x: 0.5,
                scale_y: 0.5,
                ..Default::default()
            },
            opacity: 1.0,
            image: LayerImage::Color(Color::from_hex("#ff0000").unwrap()),
        },
        LayerDraw {
            key: "green",
            transform: Transform {
                scale_x: 0.25,
                scale_y: 0.25,
                ..Default::default()
            },
            opacity: 0.5,
            image: LayerImage::Color(Color::from_hex("#00ff00").unwrap()),
        },
    ];
    gpu.compose(&scene, &draws, &mut output).unwrap();
    let pixel = |x: usize, y: usize| {
        let offset = (y * 16 + x) * 4;
        output.pixels()[offset..offset + 4].to_vec()
    };
    let centre = pixel(8, 8);
    assert!(
        centre[0] > 100 && centre[0] < 150,
        "centre red was {centre:?}"
    );
    assert!(
        centre[1] > 100 && centre[1] < 150,
        "centre green was {centre:?}"
    );
    let corner = pixel(0, 0);
    assert!(corner[0] < 10 && corner[1] < 10, "corner was {corner:?}");
}

#[test]
fn keyframes_interpolate_transform_and_opacity() {
    let json = r##"{
      "version": 1, "width": 16, "height": 16, "fps": 30, "duration": 2,
      "layers": [
        {
          "id": "fade", "start": 0, "duration": 2, "type": "color", "color": "#ff0000",
          "keyframes": [
            { "time": 0, "transform": { "scale_x": 0.5, "scale_y": 0.5 }, "opacity": 0 },
            { "time": 1, "transform": { "scale_x": 1, "scale_y": 1, "x": 10 }, "opacity": 1, "easing": "ease_in_out" },
            { "time": 2, "transform": { "scale_x": 0.25, "scale_y": 0.25 }, "opacity": 0.25 }
          ]
        }
      ]
    }"##;
    let scene = Scene::from_json(json).unwrap();
    let layer = &scene.layers[0];
    let (at_start, opacity_start) = layer.sample(0.0);
    assert_eq!(at_start.scale_x, 0.5);
    assert_eq!(opacity_start, 0.0);
    let (middle, opacity_middle) = layer.sample(0.5);
    assert!((middle.scale_x - 0.75).abs() < 1e-5);
    assert!((middle.x - 5.0).abs() < 1e-5);
    assert!((opacity_middle - 0.5).abs() < 1e-5);
    let (at_end, opacity_end) = layer.sample(2.0);
    assert_eq!(at_end.scale_x, 0.25);
    assert_eq!(opacity_end, 0.25);
}

#[test]
fn unordered_keyframes_are_refused() {
    let json = r##"{
      "version": 1, "width": 8, "height": 8, "fps": 10, "duration": 1,
      "layers": [
        {
          "id": "a", "start": 0, "duration": 1, "type": "color", "color": "#000000",
          "keyframes": [
            { "time": 0.5, "opacity": 0 },
            { "time": 0.25, "opacity": 1 }
          ]
        }
      ]
    }"##;
    assert!(Scene::from_json(json).is_err());
}
