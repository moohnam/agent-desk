use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use url::Url;

const MAX_BYTES: u64 = 20 * 1024 * 1024;
const MAX_PENDING: usize = 32;
const LIFETIME: Duration = Duration::from_secs(60);

struct Ticket { file: File, created: Instant }
#[derive(Default)]
struct Pending { next: u64, files: HashMap<String, Ticket> }

/// Only files from an explicit native drop can be consumed, once, by the app page.
#[derive(Clone)]
pub struct DroppedImages { hub: Url, pending: Arc<Mutex<Pending>> }

impl DroppedImages {
    pub fn new(hub: Url) -> Self { Self { hub, pending: Arc::default() } }

    pub fn permits(&self, url: &Url) -> bool {
        url.origin() == self.hub.origin()
            && (url.path() == self.hub.path() || self.hub.path() == "/" && url.path() == "/index.html")
    }

    pub fn clear(&self) {
        if let Ok(mut pending) = self.pending.lock() { pending.files.clear(); }
    }

    pub fn register(&self, paths: &[PathBuf]) -> Vec<serde_json::Value> {
        let Ok(mut pending) = self.pending.lock() else { return vec![]; };
        pending.files.retain(|_, ticket| ticket.created.elapsed() < LIFETIME);
        let mut images = vec![];
        for path in paths {
            let mime = match path.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
                "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "webp" => "image/webp",
                _ => continue,
            };
            if !std::fs::metadata(path).map(|info| info.is_file()).unwrap_or(false) { continue; }
            let Ok(file) = File::open(path) else { continue; };
            let Ok(metadata) = file.metadata() else { continue; };
            if !metadata.is_file() { continue; }
            pending.next += 1;
            let id = pending.next.to_string();
            // Keep the batch metadata even when too large, so the page can explain its limit.
            if metadata.len() <= MAX_BYTES {
                if pending.files.len() == MAX_PENDING {
                    if let Some(oldest) = pending.files.iter().min_by_key(|(_, ticket)| ticket.created).map(|(id, _)| id.clone()) {
                        pending.files.remove(&oldest);
                    }
                }
                pending.files.insert(id.clone(), Ticket { file, created: Instant::now() });
            }
            images.push(serde_json::json!({"id":id,"path":path.to_string_lossy(),
                "name":path.file_name().unwrap_or_default().to_string_lossy(),"size":metadata.len(),"type":mime}));
        }
        images
    }

    pub fn take(&self, id: &str) -> Result<Vec<u8>, String> {
        let ticket = {
            let mut pending = self.pending.lock().map_err(|_| "이미지 읽기를 준비하지 못했습니다")?;
            pending.files.retain(|_, ticket| ticket.created.elapsed() < LIFETIME);
            pending.files.remove(id).ok_or("이미지 읽기 요청이 만료됐습니다. 제거 후 다시 첨부해 주세요.")?
        };
        let mut bytes = Vec::new();
        ticket.file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|_| "이미지를 읽지 못했습니다. 다시 첨부해 주세요.")?;
        if bytes.len() as u64 > MAX_BYTES { return Err("이미지는 파일마다 최대 20 MiB까지 첨부할 수 있습니다".into()); }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn fixture(name: &str) -> (DroppedImages, PathBuf) {
        let path = std::env::temp_dir().join(format!("desk-drop-{}-{name}.png", std::process::id()));
        std::fs::write(&path, b"pixels").unwrap();
        (DroppedImages::new(Url::parse("https://desk.example/").unwrap()), path)
    }
    #[test]
    fn only_registered_images_can_be_read_once() {
        let (images, path) = fixture("once");
        assert!(images.take(path.to_str().unwrap()).is_err());
        let metadata = images.register(&[path.clone()]);
        let id = metadata[0]["id"].as_str().unwrap();
        assert_eq!(images.take(id).unwrap(), b"pixels");
        assert!(images.take(id).is_err());
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn page_changes_and_expiry_invalidate_tickets() {
        let (images, path) = fixture("clear");
        let metadata = images.register(&[path.clone()]);
        let id = metadata[0]["id"].as_str().unwrap();
        images.pending.lock().unwrap().files.get_mut(id).unwrap().created = Instant::now() - LIFETIME;
        assert!(images.take(id).is_err());
        let metadata = images.register(&[path.clone()]);
        images.clear();
        assert!(images.take(metadata[0]["id"].as_str().unwrap()).is_err());
        assert!(images.permits(&Url::parse("https://desk.example/?openTask=t0").unwrap()));
        assert!(!images.permits(&Url::parse("https://desk.example/_preview/report.html").unwrap()));
        assert!(!images.permits(&Url::parse("https://other.example/").unwrap()));
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn byte_limit_is_checked_again_after_registration() {
        let (images, path) = fixture("growth");
        let metadata = images.register(&[path.clone()]);
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.set_len(MAX_BYTES + 1).unwrap(); file.flush().unwrap();
        assert!(images.take(metadata[0]["id"].as_str().unwrap()).unwrap_err().contains("20 MiB"));
        std::fs::remove_file(path).unwrap();
    }
}
