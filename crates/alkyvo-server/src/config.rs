use std::env;
use std::path::PathBuf;
use std::time::Duration;
use tokio::net::TcpStream;

/// Runtime configuration for `alkyvo-server` hydrated from environment variables.
#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub port: u16,
    pub data_dir: PathBuf,
    pub max_workers: usize,
    pub queue_capacity: usize,
    pub ollama_url: Option<String>,
    pub ai_endpoint: Option<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            port: 3001,
            data_dir: PathBuf::from("./data"),
            max_workers: 4,
            queue_capacity: 128,
            ollama_url: None,
            ai_endpoint: None,
        }
    }
}

impl ServerConfig {
    pub fn from_env() -> Self {
        let port = env::var("ALKYVO_PORT")
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(3001);

        let data_dir = env::var("ALKYVO_DATA_DIR")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("./data"));

        let max_workers = env::var("ALKYVO_MAX_WORKERS")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&w| w > 0)
            .unwrap_or(4);

        let queue_capacity = env::var("ALKYVO_QUEUE_CAPACITY")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&q| q > 0)
            .unwrap_or(128);

        let ollama_url = env::var("ALKYVO_OLLAMA_URL")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        let ai_endpoint = env::var("ALKYVO_AI_ENDPOINT")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        Self {
            port,
            data_dir,
            max_workers,
            queue_capacity,
            ollama_url,
            ai_endpoint,
        }
    }

    pub fn storage_tmp_dir(&self) -> PathBuf {
        self.data_dir.join("storage").join("tmp")
    }

    pub fn storage_blobs_dir(&self) -> PathBuf {
        self.data_dir.join("storage").join("blobs")
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("alkyvo.db")
    }

    pub fn ensure_directories(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        std::fs::create_dir_all(self.storage_tmp_dir())?;
        std::fs::create_dir_all(self.storage_blobs_dir())?;
        Ok(())
    }
}

/// Probes `ALKYVO_OLLAMA_URL` ONLY when explicitly configured, bounded strictly to <= 120ms TCP check
/// so offline runs incur zero latency.
pub async fn probe_local_llm_available(ollama_url: &Option<String>) -> bool {
    let Some(raw_url) = ollama_url.as_deref() else {
        return false;
    };

    let stripped = raw_url
        .trim()
        .strip_prefix("http://")
        .or_else(|| raw_url.trim().strip_prefix("https://"))
        .unwrap_or(raw_url.trim());

    let authority = stripped.split('/').next().unwrap_or("").trim();
    if authority.is_empty() {
        return false;
    }

    let addr = if authority.contains(':') {
        authority.to_string()
    } else {
        format!("{}:11434", authority)
    };

    matches!(
        tokio::time::timeout(Duration::from_millis(120), TcpStream::connect(&addr)).await,
        Ok(Ok(_))
    )
}
