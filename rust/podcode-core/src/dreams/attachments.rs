use super::*;
use serde_json::json;
use std::{
    io::Write,
    sync::{Arc, LazyLock},
};
pub const MAX_IMAGE_BYTES: usize = 3_750_000;
pub const MAX_IMAGES_PER_MESSAGE: usize = 4;
static STORED: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|gif|webp)$",
    )
    .unwrap()
});
pub fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}
pub(crate) fn extension(media: &str) -> &'static str {
    match media {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => "",
    }
}
fn media(id: &str) -> &'static str {
    match id.rsplit('.').next().unwrap_or("") {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        _ => "image/webp",
    }
}
fn decoded(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
pub fn display_name(raw: &Value, fallback: &str) -> String {
    let s = raw.as_str().unwrap_or("");
    let s = decoded(s).unwrap_or_else(|| s.into()).replace('\\', "/");
    let s = s
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !matches!(c, '\0'..='\u{1f}' | '\u{7f}'))
        .collect::<String>();
    let s = slice(trim(&s), 120);
    if s.is_empty() {
        fallback.into()
    } else {
        s
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    pub id: String,
    pub name: String,
    pub media_type: String,
    pub size: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Resolved {
    pub attachment: Image,
    pub path: PathBuf,
}
pub struct Attachments {
    pub root: PathBuf,
    pub runtime: Arc<dyn Runtime>,
}
impl Attachments {
    pub fn folder(&self, id: &str) -> Result<PathBuf> {
        child(&self.root, id)
    }
    pub fn save(&self, agent_id: &str, bytes: &[u8], name: &Value) -> Result<Image> {
        if bytes.is_empty() {
            return Err(Error::new(400, "Choose an image to attach."));
        }
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(Error::new(413, "Images can be up to 3.75 MB."));
        }
        let media = sniff_image(bytes)
            .ok_or_else(|| Error::new(415, "Attach a PNG, JPEG, GIF or WebP image."))?;
        let ext = extension(media);
        let id = format!("{}.{ext}", self.runtime.uuid());
        if !STORED.is_match(&id) {
            return Err(Error::new(500, "The host returned an invalid image id."));
        }
        let dir = self.folder(agent_id)?;
        fs::create_dir_all(&dir)?;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.join(&id))?
            .write_all(bytes)?;
        Ok(Image {
            id,
            name: display_name(name, &format!("image.{ext}")),
            media_type: media.into(),
            size: bytes.len() as u64,
        })
    }
    pub fn file(&self, agent_id: &str, id: &str) -> Result<(PathBuf, &'static str, u64)> {
        if !STORED.is_match(id) {
            return Err(Error::new(404, "Image not found."));
        }
        let path = self.folder(agent_id)?.join(id);
        let size = fs::metadata(&path)
            .map_err(|_| Error::new(404, "Image not found."))?
            .len();
        Ok((path, media(id), size))
    }
    pub fn resolve(&self, agent_id: &str, input: &Value) -> Result<Vec<Resolved>> {
        if input.is_null() {
            return Ok(vec![]);
        }
        let list = input
            .as_array()
            .ok_or_else(|| Error::new(400, "Images must be a list."))?;
        if list.len() > 4 {
            return Err(Error::new(400, "Attach up to 4 images per message."));
        }
        list.iter()
            .map(|v| {
                let id = if v.is_object() {
                    v["id"].as_str()
                } else {
                    v.as_str()
                }
                .unwrap_or("");
                let (path, media, size) = self.file(agent_id, id).map_err(|_| {
                    Error::new(
                        400,
                        "An attached image is no longer available. Attach it again.",
                    )
                })?;
                Ok(Resolved {
                    attachment: Image {
                        id: id.into(),
                        name: display_name(&v.get("name").cloned().unwrap_or(Value::Null), id),
                        media_type: media.into(),
                        size,
                    },
                    path,
                })
            })
            .collect()
    }
    pub fn adopt(&self, agent_id: &str, image: &Resolved) -> Result<Resolved> {
        if !STORED.is_match(&image.attachment.id) {
            return Err(Error::new(
                400,
                "An attached image is no longer available. Attach it again.",
            ));
        }
        let dir = self.folder(agent_id)?;
        fs::create_dir_all(&dir)?;
        let target = dir.join(&image.attachment.id);
        match copy_exclusive(&image.path, &target) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        Ok(Resolved {
            attachment: image.attachment.clone(),
            path: target,
        })
    }
    pub fn remove(&self, agent_id: &str) -> Result<()> {
        let dir = self.folder(agent_id)?;
        match fs::remove_dir_all(dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
    pub fn file_view(&self, agent_id: &str, id: &str) -> Result<Value> {
        let (path, media, size) = self.file(agent_id, id)?;
        Ok(json!({"path":path,"mediaType":media,"size":size}))
    }
}
pub(crate) fn copy_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    let mut src = fs::File::open(from)?;
    let mut dest = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(to)?;
    if let Err(e) = io::copy(&mut src, &mut dest) {
        drop(dest);
        let _ = fs::remove_file(to);
        return Err(e);
    }
    Ok(())
}
