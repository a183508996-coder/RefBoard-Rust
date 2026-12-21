use image::{ImageFormat, ImageReader};
use rmcp::schemars::{self, JsonSchema};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, Metadata},
    io::{BufReader, Read, Write},
    path::{Path, PathBuf},
};

const IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg", "heic", "heif",
];
const MAX_IMAGES: usize = 5000;
const MAX_ENTRIES: usize = 30_000;
const MAX_DIMENSION_READ: u64 = 16 * 1024 * 1024;
const DEFAULT_TAG: &str = "未分类";
const BOARD_WIDTH: u32 = 960;
const CARD_GAP: u32 = 20;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ListArgs {
    /// Absolute path of the folder selected by the user.
    directory: String,
    /// Include subfolders. Default false.
    #[serde(default)]
    recursive: bool,
    /// Zero-based index for pagination. Use next_offset from the previous result.
    #[serde(default)]
    offset: usize,
    /// Page size between 1 and 200. Default 100.
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct KeywordRule {
    /// Label applied to matching images.
    tag: String,
    /// Match any of these non-empty words in the relative path, ignoring case.
    keywords: Vec<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateArgs {
    /// Absolute path of the folder selected by the user.
    directory: String,
    /// A new absolute .refboard file path in an existing folder.
    output_path: String,
    /// Include subfolders. Default false.
    #[serde(default)]
    recursive: bool,
    /// Number of columns between 1 and 8. Default 3.
    columns: Option<u32>,
    /// Exact labels by relative image path as returned by list_images. These take priority.
    #[serde(default)]
    tags: BTreeMap<String, String>,
    /// Ordered keyword rules. The first matching rule wins.
    #[serde(default)]
    keyword_rules: Vec<KeywordRule>,
    /// Use the containing subfolder's name for remaining images. Default false.
    #[serde(default)]
    tag_by_folder: bool,
    /// Label for remaining images. Default 未分类.
    default_tag: Option<String>,
}

struct Entry {
    relative_path: String,
    path: PathBuf,
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn reparse_point(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes junctions and other redirecting reparse points.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

fn collect_images(directory: &str, recursive: bool) -> Result<Vec<Entry>, String> {
    let directory = Path::new(directory);
    if !directory.is_absolute() {
        return Err("请输入素材文件夹的绝对路径。".into());
    }
    let root =
        dunce::canonicalize(directory).map_err(|error| format!("无法打开素材文件夹：{error}"))?;
    if !root.is_dir() {
        return Err("素材路径必须是文件夹。".into());
    }
    let mut pending = vec![root.clone()];
    let mut images = Vec::new();
    let mut visited = 0;
    while let Some(folder) = pending.pop() {
        let entries =
            fs::read_dir(folder).map_err(|error| format!("读取素材文件夹失败：{error}"))?;
        for entry in entries {
            visited += 1;
            if visited > MAX_ENTRIES {
                return Err(format!(
                    "目录条目超过 {MAX_ENTRIES} 个，请选择更小的素材文件夹。"
                ));
            }
            let entry = entry.map_err(|error| error.to_string())?;
            let metadata = fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
            if reparse_point(&metadata) {
                continue;
            }
            let path = entry.path();
            if recursive && metadata.is_dir() {
                pending.push(path);
            } else if metadata.is_file() && IMAGE_EXTENSIONS.contains(&extension(&path).as_str()) {
                let relative = path
                    .strip_prefix(&root)
                    .map_err(|error| error.to_string())?;
                let relative_path = relative
                    .to_str()
                    .ok_or("素材路径包含无法写入工程的字符。")?
                    .replace('\\', "/");
                images.push(Entry {
                    relative_path,
                    path,
                });
                if images.len() > MAX_IMAGES {
                    return Err(format!("图片超过 {MAX_IMAGES} 张，请缩小素材范围。"));
                }
            }
        }
    }
    images.sort_by_cached_key(|item| {
        (
            item.relative_path.to_lowercase(),
            item.relative_path.clone(),
        )
    });
    Ok(images)
}

pub(crate) fn list_images(args: ListArgs) -> Result<Value, String> {
    let limit = args.limit.unwrap_or(100);
    if !(1..=200).contains(&limit) {
        return Err("limit 必须在 1 到 200 之间。".into());
    }
    let images = collect_images(&args.directory, args.recursive)?;
    let total = images.len();
    let end = args.offset.saturating_add(limit).min(total);
    let page: Vec<_> = images
        .iter()
        .skip(args.offset)
        .take(limit)
        .map(|entry| &entry.relative_path)
        .collect();
    Ok(json!({ "total": total, "images": page, "next_offset": (end < total).then_some(end) }))
}

fn label(text: &str) -> Result<String, String> {
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.encode_utf16().count() > 80
        || trimmed.chars().any(char::is_control)
    {
        return Err("标签须为 1 至 80 个字符的单行文字。".into());
    }
    Ok(trimmed.to_owned())
}

fn svg_dimensions(file: File) -> Result<(u32, u32), String> {
    let mut xml = String::new();
    file.take(MAX_DIMENSION_READ + 1)
        .read_to_string(&mut xml)
        .map_err(|error| error.to_string())?;
    if xml.len() as u64 > MAX_DIMENSION_READ {
        return Err("SVG 超过 16 MiB。".into());
    }
    let document = roxmltree::Document::parse(&xml).map_err(|error| error.to_string())?;
    let root = document.root_element();
    if root.tag_name().name() != "svg" {
        return Err("缺少 SVG 根节点。".into());
    }
    let length = |name| {
        root.attribute(name)?
            .trim()
            .trim_end_matches("px")
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite() && *value > 0.0)
    };
    let view_box = root.attribute("viewBox").and_then(|text| {
        let values = text
            .split(|ch: char| ch.is_ascii_whitespace() || ch == ',')
            .filter(|part| !part.is_empty())
            .map(str::parse::<f64>)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        match values.as_slice() {
            [_, _, width, height]
                if width.is_finite() && height.is_finite() && *width > 0.0 && *height > 0.0 =>
            {
                Some((*width, *height))
            }
            _ => None,
        }
    });
    let (width, height) = match (length("width"), length("height"), view_box) {
        (Some(width), Some(height), _) => (width, height),
        (Some(width), None, Some((w, h))) => (width, width * h / w),
        (None, Some(height), Some((w, h))) => (height * w / h, height),
        (_, _, Some((width, height))) => (width, height),
        (width, height, _) => (width.unwrap_or(300.0), height.unwrap_or(150.0)),
    };
    if width > f64::from(u32::MAX) || height > f64::from(u32::MAX) {
        return Err("SVG 尺寸超出范围。".into());
    }
    Ok((
        width.round().max(1.0) as u32,
        height.round().max(1.0) as u32,
    ))
}

fn image_dimensions(path: &Path) -> Result<(u32, u32), String> {
    let file = File::open(path).map_err(|error| error.to_string())?;
    if file.metadata().map_err(|error| error.to_string())?.len() > 320 * 1024 * 1024 {
        return Err("图片超过 320 MiB。".into());
    }
    let format = extension(path);
    match format.as_str() {
        "svg" => svg_dimensions(file),
        "heic" | "heif" | "avif" => {
            let mut decoder = zune_heic::HeifDecoder::new(BufReader::new(file));
            decoder
                .decode_headers()
                .map_err(|error| error.to_string())?;
            let width = decoder
                .width()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or("图片宽度无法识别。")?;
            let height = decoder
                .height()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or("图片高度无法识别。")?;
            Ok((width, height))
        }
        _ => {
            let format = ImageFormat::from_extension(format).ok_or("未知图片格式。")?;
            ImageReader::with_format(BufReader::new(file), format)
                .into_dimensions()
                .map_err(|error| error.to_string())
        }
    }
}

fn fit((width, height): (u32, u32), cell_width: u32) -> (u32, u32) {
    let scale = (f64::from(cell_width) / f64::from(width))
        .min(220.0 / f64::from(height))
        .min(1.0);
    (
        (f64::from(width) * scale).round().max(16.0) as u32,
        (f64::from(height) * scale).round().max(16.0) as u32,
    )
}

fn save_new(path: &Path, board: &Value) -> Result<(), String> {
    let folder = path.parent().ok_or("输出路径无效。")?;
    let mut tmp = tempfile::NamedTempFile::new_in(folder)
        .map_err(|error| format!("无法在输出目录创建文件：{error}"))?;
    serde_json::to_writer_pretty(&mut tmp, board).map_err(|error| error.to_string())?;
    tmp.write_all(b"\n")
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    tmp.persist_noclobber(path)
        .map_err(|error| match error.error.kind() {
            std::io::ErrorKind::AlreadyExists => "该工程已存在，请指定新的文件名。".into(),
            _ => format!("保存工程失败：{}", error.error),
        })?;
    Ok(())
}

struct PlacedImage {
    path: PathBuf,
    width: u32,
    height: u32,
}

pub(crate) fn create_project(args: CreateArgs) -> Result<Value, String> {
    let requested_output = Path::new(&args.output_path);
    if !requested_output.is_absolute() || extension(requested_output) != "refboard" {
        return Err("输出必须是一个以 .refboard 结尾的绝对文件路径。".into());
    }
    let parent = requested_output.parent().ok_or("输出目录无效。")?;
    let output = dunce::canonicalize(parent)
        .map_err(|error| format!("输出目录不可用：{error}"))?
        .join(requested_output.file_name().ok_or("输出文件名无效。")?);
    if fs::symlink_metadata(&output).is_ok() {
        return Err("该工程已存在，请指定新的文件名。".into());
    }
    let columns = args.columns.unwrap_or(3);
    if !(1..=8).contains(&columns) {
        return Err("columns 必须在 1 到 8 之间。".into());
    }
    let fallback = label(args.default_tag.as_deref().unwrap_or(DEFAULT_TAG))?;
    let images = collect_images(&args.directory, args.recursive)?;
    let known: HashSet<_> = images
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    let mut exact = BTreeMap::new();
    for (relative, tag) in args.tags {
        let key = relative.replace('\\', "/");
        if !known.contains(key.as_str()) {
            return Err(format!(
                "未找到标签指定的图片：{relative}。请使用 list_images 返回的相对路径。"
            ));
        }
        if exact.insert(key, label(&tag)?).is_some() {
            return Err(format!("图片被重复指定标签：{relative}。"));
        }
    }
    let rules = args
        .keyword_rules
        .into_iter()
        .map(|rule| {
            let words: Vec<_> = rule
                .keywords
                .into_iter()
                .map(|word| word.trim().to_lowercase())
                .collect();
            if words.is_empty() || words.iter().any(String::is_empty) {
                return Err("关键词规则必须包含至少一个非空关键词。".into());
            }
            Ok((label(&rule.tag)?, words))
        })
        .collect::<Result<Vec<_>, String>>()?;
    let cell_width = (BOARD_WIDTH - (columns - 1) * CARD_GAP) / columns;
    let mut grouped = BTreeMap::<String, Vec<PlacedImage>>::new();
    let mut skipped = 0;
    let mut warnings = Vec::new();
    for entry in images {
        let relative = entry.relative_path.to_lowercase();
        let tag = exact
            .get(&entry.relative_path)
            .cloned()
            .or_else(|| {
                rules
                    .iter()
                    .find(|(_, words)| words.iter().any(|word| relative.contains(word)))
                    .map(|(tag, _)| tag.clone())
            })
            .or_else(|| {
                if !args.tag_by_folder {
                    return None;
                }
                let (folder, _) = entry.relative_path.rsplit_once('/')?;
                label(folder.rsplit('/').next().unwrap_or(folder)).ok()
            })
            .unwrap_or_else(|| fallback.clone());
        match image_dimensions(&entry.path) {
            Ok((width, height)) if width > 0 && height > 0 => {
                let (width, height) = fit((width, height), cell_width);
                grouped.entry(tag).or_default().push(PlacedImage {
                    path: entry.path,
                    width,
                    height,
                });
            }
            _ => {
                skipped += 1;
                if warnings.len() < 20 {
                    warnings.push(entry.relative_path);
                }
            }
        }
    }
    if grouped.is_empty() {
        return Err(if skipped == 0 {
            "指定目录中没有受支持的图片。".into()
        } else {
            format!("找到 {skipped} 张图片，但无法读取它们的尺寸，未生成工程。")
        });
    }
    let report: Vec<_> = grouped
        .iter()
        .map(|(tag, images)| json!({"tag": tag, "count": images.len()}))
        .collect();
    let count = grouped.values().map(Vec::len).sum::<usize>();
    let board = layout(grouped, columns, cell_width);
    save_new(&output, &board)?;
    Ok(json!({
        "project_path": output, "image_count": count, "groups": report,
        "skipped_count": skipped, "unreadable_examples": warnings,
    }))
}

fn layout(groups: BTreeMap<String, Vec<PlacedImage>>, columns: u32, cell_width: u32) -> Value {
    let mut y = 44;
    let mut items = Vec::new();
    for (tag, group) in groups {
        let id = items.len() + 1;
        items.push(json!({
            "id":id, "type":"text", "text":tag, "x":52, "y":y, "w":BOARD_WIDTH, "h":44,
            "fontSize":30, "color":"#f1f5f9", "z":id,
        }));
        y += 62;
        for row in group.chunks(columns as usize) {
            let row_height = row.iter().map(|image| image.height).max().unwrap_or(0);
            for (column, image) in row.iter().enumerate() {
                let id = items.len() + 1;
                let x =
                    52 + column as u32 * (cell_width + CARD_GAP) + (cell_width - image.width) / 2;
                let item_y = y + (row_height - image.height) / 2;
                items.push(json!({
                    "id":id, "type":"image", "path":image.path, "x":x, "y":item_y,
                    "w":image.width, "h":image.height, "rot":0, "z":id, "tag":tag,
                }));
            }
            y += row_height + CARD_GAP;
        }
        y += 52;
    }
    json!({"version":4, "camera":{"x":0, "y":0, "zoom":1}, "items":items, "ink":[]})
}
