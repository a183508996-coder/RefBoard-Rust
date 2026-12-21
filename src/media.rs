use crate::project::{MEDIA_LIMIT, extension, read_limited};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};
use regex::Regex;
use reqwest::blocking::Client;
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};
use uuid::Uuid;

const WEB_LIMIT: usize = 64 * 1024 * 1024;

pub(crate) fn png_data(url: &str) -> Result<Vec<u8>, String> {
    let payload = url
        .strip_prefix("data:image/png;base64,")
        .ok_or("无效的截图数据")?;
    if payload.len() > MEDIA_LIMIT as usize * 4 / 3 + 4 {
        return Err("截图数据过大".into());
    }
    let data = STANDARD.decode(payload).map_err(|e| e.to_string())?;
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("无效的 PNG 数据".into());
    }
    Ok(data)
}

fn write_image(root: &Path, label: &str, ext: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let name = format!("{label}-{}.{ext}", Uuid::new_v4());
    let target = root.join(name);
    let mut tmp = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    tmp.write_all(bytes).map_err(|e| e.to_string())?;
    tmp.persist_noclobber(&target).map_err(|e| e.to_string())?;
    Ok(target)
}

pub(crate) fn save_capture(root: &Path, url: &str, label: &str) -> Result<PathBuf, String> {
    let label: String = label
        .chars()
        .take(40)
        .map(|ch| {
            if ch.is_ascii_alphanumeric()
                || matches!(ch, '_' | '-')
                || ('\u{4e00}'..='\u{9fa5}').contains(&ch)
            {
                ch
            } else {
                '_'
            }
        })
        .collect();
    write_image(&root.join("captures"), &label, "png", &png_data(url)?)
}

pub(crate) fn paste_image(root: &Path) -> Result<Option<PathBuf>, String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    let image = match clipboard.get_image() {
        Ok(image) => image,
        Err(arboard::Error::ContentNotAvailable) => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if image.width.saturating_mul(image.height) > 150_000_000 {
        return Err("剪贴板图片过大".into());
    }
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(
            &image.bytes,
            image.width as u32,
            image.height as u32,
            ExtendedColorType::Rgba8,
        )
        .map_err(|e| e.to_string())?;
    write_image(&root.join("captures"), "clipboard", "png", &png).map(Some)
}

pub(crate) fn decode_heic(path: &Path) -> Result<Vec<u8>, String> {
    use zune_heic::{
        HeifDecoder,
        zune_core::{bytestream::ZCursor, colorspace::ColorSpace},
    };
    let data = read_limited(path, MEDIA_LIMIT).map_err(|e| e.to_string())?;
    let mut decoder = HeifDecoder::new(ZCursor::new(data.as_slice()));
    decoder.decode_headers().map_err(|e| e.to_string())?;
    let (width, height) = (
        decoder.width().ok_or("HEIC 图片宽度无效")?,
        decoder.height().ok_or("HEIC 图片高度无效")?,
    );
    if width.saturating_mul(height) > 150_000_000 {
        return Err("HEIC 图片过大".into());
    }
    let pixels = decoder.decode().map_err(|e| e.to_string())?;
    let color = match decoder.colorspace() {
        Some(ColorSpace::RGB) => ExtendedColorType::Rgb8,
        Some(ColorSpace::RGBA) => ExtendedColorType::Rgba8,
        Some(ColorSpace::Luma) => ExtendedColorType::L8,
        Some(ColorSpace::LumaA) => ExtendedColorType::La8,
        _ => return Err("不支持的 HEIC 色彩格式".into()),
    };
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(&pixels, width as u32, height as u32, color)
        .map_err(|e| e.to_string())?;
    Ok(png)
}

fn web_format(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok("png");
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Ok("jpg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Ok("gif");
    }
    if bytes.starts_with(b"BM") {
        return Ok("bmp");
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Ok("webp");
    }
    if bytes.get(4..8) == Some(b"ftyp") {
        let brands = &bytes[8..bytes.len().min(64)];
        if brands.windows(4).any(|v| matches!(v, b"avif" | b"avis")) {
            return Ok("avif");
        }
        if brands
            .windows(4)
            .any(|v| matches!(v, b"heic" | b"heix" | b"hevc" | b"hevx"))
        {
            return Ok("heic");
        }
    }
    static SVG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)^\s*(?:<\?xml[^>]*>\s*)?(?:<!--.*?-->\s*)*<svg(?:\s|>)").unwrap()
    });
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(8192)]);
    if SVG.is_match(head.trim_start_matches('\u{feff}')) {
        return Ok("svg");
    }
    Err("拖入的内容不是受支持的图片，请直接拖动网页图片，或复制图片后按 Ctrl+V".into())
}

fn take_web_bytes(url: &str) -> Result<Vec<u8>, String> {
    static DATA: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)^image/(?:png|jpeg|jpg|gif|webp|bmp|avif|svg\+xml|heic|heif)(?:;charset=[\w-]+)?(;base64)?$"
    ).unwrap()
    });
    if url.len() > WEB_LIMIT * 4 / 3 + 4096 {
        return Err("网页图片超过 64 MB".into());
    }
    if let Some(data) = url.strip_prefix("data:") {
        let (header, body) = data.split_once(',').ok_or("内嵌图片数据无效")?;
        let parts = DATA.captures(header).ok_or("不支持这类内嵌图片")?;
        return if parts.get(1).is_some() {
            let body = percent_encoding::percent_decode_str(body).collect::<Vec<u8>>();
            STANDARD
                .decode(&body)
                .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(&body))
                .map_err(|e| e.to_string())
        } else {
            Ok(percent_encoding::percent_decode_str(body).collect())
        };
    }
    let url = reqwest::Url::parse(url).map_err(|_| "图片地址无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("仅支持网页图片地址或图片数据".into());
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(url)
        .header("Accept", "image/avif,image/webp,image/*,*/*;q=0.5")
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                "图片下载超时"
            } else {
                "无法下载网页图片，请检查网络或复制图片后按 Ctrl+V"
            }
        })?;
    if !response.status().is_success() {
        return Err(format!(
            "图片下载失败（HTTP {}），可尝试复制图片后按 Ctrl+V",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|size| size > WEB_LIMIT as u64)
    {
        return Err("网页图片超过 64 MB".into());
    }
    let mut data = Vec::new();
    response
        .take(WEB_LIMIT as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    Ok(data)
}

pub(crate) fn save_web_image(root: &Path, payload: &Value) -> Result<PathBuf, String> {
    let data = if let Some(value) = payload["base64"].as_str() {
        if value.len() > WEB_LIMIT * 4 / 3 + 4 {
            return Err("网页图片超过 64 MB".into());
        }
        STANDARD.decode(value).map_err(|e| e.to_string())?
    } else {
        take_web_bytes(payload["url"].as_str().ok_or("没有可读取的图片数据")?)?
    };
    if data.len() > WEB_LIMIT {
        return Err("网页图片超过 64 MB".into());
    }
    write_image(&root.join("web-images"), "web", web_format(&data)?, &data)
}

pub(crate) fn discard_web_image(root: &Path, file: &Path) -> Result<(), String> {
    let filename = file
        .file_stem()
        .and_then(|p| p.to_str())
        .unwrap_or_default();
    if file.parent() != Some(root.join("web-images").as_path())
        || filename
            .strip_prefix("web-")
            .is_none_or(|id| Uuid::parse_str(id).is_err())
        || !matches!(
            extension(file).as_str(),
            "png" | "jpg" | "gif" | "webp" | "bmp" | "avif" | "svg" | "heic"
        )
    {
        return Err("临时图片路径无效".into());
    }
    match fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn panorama_sources(file: &Path) -> Result<Vec<PathBuf>, String> {
    if !file.is_absolute() {
        return Err("需要本地素材绝对路径".into());
    }
    if extension(file) != "insv" {
        return Ok(vec![file.into()]);
    }
    static LENS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(.*)_(?:00|10)_([^/\\]+)\.insv$").unwrap());
    let name = file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let parts = LENS
        .captures(name)
        .ok_or("此 INSV 命名暂不支持，请先导出 2:1 全景 MP4")?;
    ["00", "10"]
        .into_iter()
        .map(|lens| {
            let name = format!("{}_{lens}_{}.insv", &parts[1], &parts[2]);
            let file = file.with_file_name(&name);
            if file.is_file() {
                Ok(file)
            } else {
                Err(format!("缺少配套镜头文件：{name}，请把两份放在同一文件夹"))
            }
        })
        .collect()
}

pub(crate) fn panorama_metadata(file: &Path) -> Value {
    let mut data = Vec::new();
    if File::open(file)
        .and_then(|file| file.take(256 * 1024).read_to_end(&mut data))
        .is_err()
    {
        return json!({});
    }
    static NAMESPACE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"xmlns:([\w-]+)\s*=\s*["']http://ns\.google\.com/photos/1\.0/panorama/["']"#)
            .unwrap()
    });
    let text = String::from_utf8_lossy(&data);
    let prefixes = std::iter::once("GPano").chain(
        NAMESPACE
            .captures_iter(&text)
            .take(16)
            .map(|m| m.get(1).unwrap().as_str()),
    );
    let mut result = json!({});
    for prefix in prefixes {
        for key in [
            "ProjectionType",
            "UsePanoramaViewer",
            "FullPanoWidthPixels",
            "FullPanoHeightPixels",
            "CroppedAreaImageWidthPixels",
            "CroppedAreaImageHeightPixels",
            "CroppedAreaLeftPixels",
            "CroppedAreaTopPixels",
        ] {
            if !result[key].is_null() {
                continue;
            }
            let qualified = format!("{}:{key}", regex::escape(prefix));
            let pattern = format!(
                r#"{qualified}\s*=\s*["']([^"']+)["']|<{qualified}(?:\s[^>]*)?>([^<]+)</{qualified}>"#
            );
            if let Some(m) = Regex::new(&pattern).unwrap().captures(&text) {
                if let Some(value) = m.get(1).or_else(|| m.get(2)) {
                    result[key] = json!(value.as_str().trim());
                }
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_gpano_namespace_and_does_not_require_full_image_read() {
        let mut input = tempfile::NamedTempFile::new().unwrap();
        input.write_all(br#"<rdf xmlns:p="http://ns.google.com/photos/1.0/panorama/" p:UsePanoramaViewer="False"><p:ProjectionType>equirectangular</p:ProjectionType></rdf>"#).unwrap();
        let output = panorama_metadata(input.path());
        assert_eq!(output["UsePanoramaViewer"], "False");
        assert_eq!(output["ProjectionType"], "equirectangular");
    }

    #[test]
    fn dual_video_requires_both_lenses() {
        let dir = tempfile::tempdir().unwrap();
        let front = dir.path().join("VID_TEST_00_001.insv");
        let back = dir.path().join("VID_TEST_10_001.insv");
        File::create(&back).unwrap();
        assert!(
            panorama_sources(&back)
                .unwrap_err()
                .contains("VID_TEST_00_001.insv")
        );
        File::create(&front).unwrap();
        assert_eq!(panorama_sources(&back).unwrap(), [front, back]);
    }

    #[test]
    fn web_images_are_verified_and_cleanup_is_scoped() {
        let dir = tempfile::tempdir().unwrap();
        let saved = save_web_image(dir.path(), &json!({"url":"data:image/gif,GIF89a"})).unwrap();
        assert_eq!(fs::read(&saved).unwrap(), b"GIF89a");
        assert!(save_web_image(dir.path(), &json!({"url":"data:image/png,%3Chtml%3E"})).is_err());
        assert!(discard_web_image(dir.path(), &dir.path().join("unrelated.gif")).is_err());
        discard_web_image(dir.path(), &saved).unwrap();
        assert!(!saved.exists());
    }
}
