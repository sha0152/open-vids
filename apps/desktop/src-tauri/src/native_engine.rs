//! Where the native renderer lives.
//!
//! Studio starts `openvids-render-native` through its HTTP API; the shell only
//! publishes the binary's path in the sidecar's environment. Production puts it
//! at `<resources>/native/openvids-render-native[.exe]` (staged by
//! `stage-runtime.mjs`); a dev checkout prefers the release build, then debug.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

static PRODUCTION_BINARY: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Called once from setup with the resource-root path.
pub fn set_production_binary(path: PathBuf) {
    if let Ok(mut slot) = PRODUCTION_BINARY.lock() {
        *slot = Some(path);
    }
}

/// The path Studio should spawn, or `None` when this build has no native engine.
pub fn binary() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("OPENVIDS_NATIVE_ENGINE").map(PathBuf::from) {
        if path.is_file() {
            return Some(path);
        }
    }
    if let Some(path) = PRODUCTION_BINARY.lock().ok().and_then(|slot| slot.clone()) {
        if path.is_file() {
            return Some(path);
        }
    }
    dev_binary()
}

/// `native/engine/target/{release,debug}/openvids-render-native[.exe]`.
fn dev_binary() -> Option<PathBuf> {
    let workspace = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("..");
    let name = crate::platform::exe_name("openvids-render-native");
    ["release", "debug"]
        .into_iter()
        .map(|profile| {
            workspace
                .join("native")
                .join("engine")
                .join("target")
                .join(profile)
                .join(&name)
        })
        .find(|path: &PathBuf| path.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_explicit_environment_binary_wins_when_it_exists() {
        let dir = std::env::temp_dir().join(format!("openvids-native-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let engine = dir.join("engine");
        std::fs::write(&engine, "binary").unwrap();
        // The environment is process-wide; this test only reads a path that
        // cannot collide with the dev fallback and restores it afterwards.
        std::env::set_var("OPENVIDS_NATIVE_ENGINE", &engine);
        assert_eq!(binary(), Some(engine.clone()));
        std::env::remove_var("OPENVIDS_NATIVE_ENGINE");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
