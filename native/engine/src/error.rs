use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error("invalid scene: {0}")]
    InvalidScene(String),
    #[error("scene file {path}: {source}")]
    SceneIo {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("scene json: {0}")]
    SceneJson(#[from] serde_json::Error),
    #[error("media probe failed for {path}: {message}")]
    Probe { path: PathBuf, message: String },
    #[error("media decode failed for {path}: {message}")]
    Decode { path: PathBuf, message: String },
    #[error("encoder failed: {0}")]
    Encode(String),
    #[error("gpu compositor unavailable: {0}")]
    Gpu(String),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("ffmpeg is not available: {0}")]
    FfmpegMissing(String),
}

pub type Result<T> = std::result::Result<T, EngineError>;
