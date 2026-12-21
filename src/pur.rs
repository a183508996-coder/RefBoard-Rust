//! Read-only PureRef 2.x container and scene import. Format notes and license:
//! docs/PUR-IMPORT.md and assets/licenses/LazyRef-MIT.txt.
use crate::project::MEDIA_LIMIT;
use md5::{Digest, Md5};
use regex::Regex;
use rusqlite::{Connection, DatabaseName, OpenFlags, Row, types::ValueRef};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    error::Error,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

type Fallible<T> = Result<T, Box<dyn Error>>;
type Matrix = [f64; 6];
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const ITEM_LIMIT: usize = 20_000;

fn unsigned32(bytes: &[u8], offset: usize) -> Fallible<u32> {
    Ok(u32::from_be_bytes(
        bytes
            .get(offset..offset + 4)
            .ok_or("PureRef 数据不完整")?
            .try_into()?,
    ))
}

fn float64(bytes: &[u8], offset: usize) -> Fallible<f64> {
    Ok(f64::from_be_bytes(
        bytes
            .get(offset..offset + 8)
            .ok_or("PureRef 数据不完整")?
            .try_into()?,
    ))
}

fn text_field(bytes: &[u8], offset: usize, max: usize) -> Fallible<(String, usize)> {
    let len = unsigned32(bytes, offset)? as usize;
    if len > max || len % 2 != 0 {
        return Err("PureRef 字符串长度无效".into());
    }
    let start = offset + 4;
    let end = start + len;
    let units = bytes
        .get(start..end)
        .ok_or("PureRef 文件头不完整")?
        .chunks_exact(2)
        .map(|ch| u16::from_be_bytes([ch[0], ch[1]]))
        .collect::<Vec<_>>();
    Ok((String::from_utf16(&units)?, end))
}

struct Header {
    version: String,
    app_version: String,
    db_size: u64,
    chunk: u64,
    hash_from: u64,
    checksum: String,
}

fn valid_md5(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|ch| ch.is_ascii_hexdigit())
}

fn header(bytes: &[u8], size: u64) -> Fallible<Header> {
    let (version, end) = text_field(bytes, 0, 32)?;
    if !matches!(version.as_str(), "2.0" | "2.1") {
        return Err("目前支持 PureRef 2.0 / 2.1 格式；旧版请先用 PureRef 2 另存为新格式".into());
    }
    let db_size = u64::from_be_bytes(
        bytes
            .get(end + 4..end + 12)
            .ok_or("PureRef 文件头不完整")?
            .try_into()?,
    );
    let (app_version, end) = text_field(bytes, end + 12, 64)?;
    let (checksum, hash_from) = text_field(bytes, end, 64)?;
    if !valid_md5(&checksum) {
        return Err("PureRef 校验字段无效".into());
    }
    let chunk = hash_from as u64 + 4 + u64::from(unsigned32(bytes, hash_from)?);
    if !(512..=8 * 1024 * 1024 * 1024).contains(&db_size)
        || chunk >= db_size
        || db_size + chunk != size
    {
        return Err("PureRef 文件大小或容器边界无效".into());
    }
    Ok(Header {
        version,
        app_version,
        db_size,
        chunk,
        hash_from: hash_from as u64,
        checksum: checksum.to_ascii_lowercase(),
    })
}

fn transform(bytes: Option<&[u8]>) -> Fallible<Matrix> {
    let Some(bytes) = bytes else {
        return Ok(IDENTITY);
    };
    if bytes.len() != 77 || unsigned32(bytes, 0)? != 80 {
        return Err("无法识别 PureRef 变换数据".into());
    }
    let mut m = [0.0; 9];
    for (i, value) in m.iter_mut().enumerate() {
        *value = float64(bytes, 5 + i * 8)?;
    }
    if !m.iter().all(|n| n.is_finite()) || m[2].abs() + m[5].abs() + (m[8] - 1.0).abs() > 1e-8 {
        return Err("不支持透视变换".into());
    }
    Ok([m[0], m[1], m[3], m[4], m[6], m[7]])
}

fn multiply(a: Matrix, b: Matrix) -> Matrix {
    let [ax, ay] = point(a, b[4], b[5]);
    [
        a[0] * b[0] + a[2] * b[1],
        a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3],
        a[1] * b[2] + a[3] * b[3],
        ax,
        ay,
    ]
}

fn point(m: Matrix, x: f64, y: f64) -> [f64; 2] {
    [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

fn inverse(m: Matrix) -> Fallible<Matrix> {
    let d = m[0] * m[3] - m[1] * m[2];
    if d.abs() < 1e-12 {
        return Err("变换比例为零".into());
    }
    Ok([
        m[3] / d,
        -m[1] / d,
        -m[2] / d,
        m[0] / d,
        (m[2] * m[5] - m[3] * m[4]) / d,
        (m[1] * m[4] - m[0] * m[5]) / d,
    ])
}

#[derive(Clone, Copy)]
struct Rect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn crop_rect(bytes: Option<&[u8]>, matrix: Matrix, width: f64, height: f64) -> Fallible<Rect> {
    let full = Rect {
        x: 0.0,
        y: 0.0,
        w: width,
        h: height,
    };
    let Some(bytes) = bytes else { return Ok(full) };
    if !matches!(unsigned32(bytes, 0)?, 1024 | 65536) {
        return Err("未知裁剪类型".into());
    }
    let type_len = unsigned32(bytes, 5)? as usize;
    if type_len > 128 || bytes.get(9..9 + type_len) != Some(b"QPainterPath\0") {
        return Err("未知裁剪类型".into());
    }
    let mut offset = 9 + type_len;
    let count = unsigned32(bytes, offset)?;
    offset += 4;
    if count == 0 {
        return Ok(full);
    }
    if count != 5 || offset + 108 > bytes.len() {
        return Err("暂不支持非矩形裁剪".into());
    }
    let inv = inverse(matrix)?;
    let mut points = [[0.0; 2]; 5];
    for (i, p) in points.iter_mut().enumerate() {
        if unsigned32(bytes, offset)? != u32::from(i != 0) {
            return Err("暂不支持曲线裁剪".into());
        }
        *p = point(
            inv,
            float64(bytes, offset + 4)?,
            float64(bytes, offset + 12)?,
        );
        if !p.iter().all(|n| n.is_finite()) {
            return Err("裁剪坐标无效".into());
        }
        offset += 20;
    }
    let x = points.iter().map(|p| p[0]).fold(f64::INFINITY, f64::min);
    let y = points.iter().map(|p| p[1]).fold(f64::INFINITY, f64::min);
    let r = points
        .iter()
        .map(|p| p[0])
        .fold(f64::NEG_INFINITY, f64::max);
    let b = points
        .iter()
        .map(|p| p[1])
        .fold(f64::NEG_INFINITY, f64::max);
    if points.iter().any(|p| {
        (p[0] - x).abs() > 1e-4 && (p[0] - r).abs() > 1e-4
            || (p[1] - y).abs() > 1e-4 && (p[1] - b).abs() > 1e-4
    }) {
        return Err("暂不支持斜裁剪".into());
    }
    if x < -0.01
        || y < -0.01
        || r > width + 0.01
        || b > height + 0.01
        || r - x < 0.01
        || b - y < 0.01
    {
        return Err("裁剪范围超出图片".into());
    }
    let x = x.max(0.0);
    let y = y.max(0.0);
    Ok(Rect {
        x,
        y,
        w: r.min(width) - x,
        h: b.min(height) - y,
    })
}

struct Item {
    parent: Option<i64>,
    transform: Option<Vec<u8>>,
    z: f64,
    opacity: f64,
    locked: bool,
}

struct Asset {
    path: PathBuf,
    width: f64,
    height: f64,
}

fn world(
    id: i64,
    items: &HashMap<i64, Item>,
    cache: &mut HashMap<i64, (Matrix, f64)>,
    chain: &mut HashSet<i64>,
) -> Fallible<(Matrix, f64)> {
    if let Some(data) = cache.get(&id) {
        return Ok(*data);
    }
    if chain.len() > 256 || !chain.insert(id) {
        return Err("PureRef 分组关系存在循环".into());
    }
    let item = items.get(&id).ok_or("PureRef 分组引用不存在")?;
    let mut matrix = transform(item.transform.as_deref())?;
    let mut opacity = item.opacity;
    if !(0.0..=1.0).contains(&opacity) {
        return Err("透明度无效".into());
    }
    if let Some(parent) = item.parent.filter(|id| *id != -1) {
        let (transform, parent_opacity) = world(parent, items, cache, chain)?;
        matrix = multiply(transform, matrix);
        opacity *= parent_opacity;
    }
    cache.insert(id, (matrix, opacity));
    Ok((matrix, opacity))
}

fn row_bytes(row: &Row<'_>, col: usize, max: usize) -> rusqlite::Result<Option<Vec<u8>>> {
    Ok(match row.get_ref(col)? {
        ValueRef::Null => None,
        ValueRef::Blob(bytes) if bytes.len() <= max => Some(bytes.to_vec()),
        ValueRef::Text(bytes) if bytes.len() <= max * 2 => {
            let latin1 = std::str::from_utf8(bytes).ok().and_then(|text| {
                text.chars()
                    .map(|ch| u8::try_from(ch as u32).ok())
                    .collect::<Option<Vec<_>>>()
            });
            Some(latin1.unwrap_or_else(|| bytes.to_vec()))
        }
        _ => Some(Vec::new()),
    })
}

fn cancel_check(cancel: &AtomicBool) -> Fallible<()> {
    if cancel.load(Ordering::Acquire) {
        Err("已取消导入".into())
    } else {
        Ok(())
    }
}

fn put_image(
    db: &Connection,
    row: &Row<'_>,
    scene: &Path,
    images: &Path,
    cancel: &AtomicBool,
) -> Fallible<(i64, Asset)> {
    let id: i64 = row.get(0)?;
    let (width, height): (f64, f64) = (row.get(1)?, row.get(2)?);
    if width < 1.0
        || height < 1.0
        || !width.is_finite()
        || !height.is_finite()
        || width * height > 150_000_000.0
    {
        return Err("图片尺寸无效或过大".into());
    }
    let ext = match row.get::<_, String>(3)?.to_ascii_lowercase().as_str() {
        "png" => "png",
        "jpeg" | "jpg" => "jpg",
        "webp" => "webp",
        "gif" => "gif",
        "bmp" => "bmp",
        "avif" => "avif",
        "svg" => "svg",
        "heic" => "heic",
        "heif" => "heif",
        _ => return Err("不支持的图片格式".into()),
    };
    let size: Option<u64> = row.get(4)?;
    let target = images.join(format!("image-{id}.{ext}"));
    if let Some(size) = size.filter(|size| *size > 0) {
        if size > MEDIA_LIMIT {
            return Err("单张图片超过 320 MB".into());
        }
        let checksum: Option<String> = row.get(6)?;
        let mut blob = db.blob_open(DatabaseName::Main, "images", "data", id, true)?;
        let mut out = tempfile::NamedTempFile::new_in(images)?;
        let mut buffer = vec![0_u8; 128 * 1024];
        let mut hash = Md5::new();
        loop {
            cancel_check(cancel)?;
            let len = blob.read(&mut buffer)?;
            if len == 0 {
                break;
            }
            hash.update(&buffer[..len]);
            out.write_all(&buffer[..len])?;
        }
        if let Some(sum) = checksum.filter(|sum| valid_md5(sum)) {
            if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&sum) {
                return Err("图片校验失败".into());
            }
        }
        out.persist_noclobber(&target)?;
    } else {
        let source = PathBuf::from(row.get::<_, Option<String>>(5)?.unwrap_or_default());
        let nearby = scene.with_file_name(source.file_name().unwrap_or_default());
        let local = [source, nearby]
            .into_iter()
            .find(|path| {
                path.is_absolute()
                    && !path.to_string_lossy().starts_with(r"\\")
                    && fs::metadata(path)
                        .is_ok_and(|meta| meta.is_file() && (1..=MEDIA_LIMIT).contains(&meta.len()))
            })
            .ok_or("找不到外链图片")?;
        fs::copy(local, &target)?;
    }
    Ok((
        id,
        Asset {
            path: target,
            width,
            height,
        },
    ))
}

fn image_item(
    row: &Row<'_>,
    source: &Asset,
    items: &HashMap<i64, Item>,
    cache: &mut HashMap<i64, (Matrix, f64)>,
) -> Fallible<Value> {
    let id = row.get::<_, i64>(0)?;
    let item = items.get(&id).ok_or("图片对象没有基础数据")?;
    let (matrix, opacity) = world(id, items, cache, &mut HashSet::new())?;
    let source_matrix = transform(row_bytes(row, 2, 77)?.as_deref())?;
    let crop_data = row_bytes(row, 3, 4096)?;
    let crop = crop_rect(
        crop_data.as_deref(),
        source_matrix,
        source.width,
        source.height,
    )?;
    let m = multiply(matrix, source_matrix);
    let sx = m[0].hypot(m[1]);
    let sy = (m[0] * m[3] - m[1] * m[2]) / sx;
    if !sy.is_finite()
        || sx < 1e-9
        || sy.abs() < 1e-9
        || (m[0] * m[2] + m[1] * m[3]).abs() > sx * m[2].hypot(m[3]) * 1e-6
    {
        return Err("暂不支持倾斜或零比例变换".into());
    }
    let [x, y] = point(m, crop.x + crop.w / 2.0, crop.y + crop.h / 2.0);
    let (w, h) = (crop.w * sx, crop.h * sy.abs());
    if ![x, y, w, h].iter().all(|n| n.is_finite())
        || !(16.0..=1e6).contains(&w)
        || !(16.0..=1e6).contains(&h)
        || x.abs() > 9e7
        || y.abs() > 9e7
    {
        return Err("素材尺寸或位置超出画布范围".into());
    }
    let mut item = json!({
        "id": safe_id(id)?, "type": "image", "path": source.path, "x": x - w/2.0, "y": y - h/2.0,
        "w": w, "h": h, "rot": m[1].atan2(m[0]).to_degrees(), "z": item.z,
    });
    if sy < 0.0
        || opacity != 1.0
        || crop.x.abs()
            + crop.y.abs()
            + (crop.w - source.width).abs()
            + (crop.h - source.height).abs()
            > 0.001
    {
        item["purRaster"] = json!({ "x": crop.x, "y": crop.y, "w": crop.w, "h": crop.h, "flipY": sy < 0.0, "opacity": opacity });
    }
    Ok(item)
}

fn safe_id(id: i64) -> Fallible<i64> {
    if !(0..9_007_199_254_740_991).contains(&id) {
        return Err("素材编号无效".into());
    }
    Ok(id + 1)
}

fn plain_text(html: &str) -> String {
    static BLOCK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)<style\b[^>]*>.*?</style>|<script\b[^>]*>.*?</script>").unwrap()
    });
    static BREAK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<br\s*/?\s*>|</p\s*>|</div\s*>").unwrap());
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").unwrap());
    static ENTITY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);").unwrap());
    let without_blocks = BLOCK.replace_all(html, "");
    let with_breaks = BREAK.replace_all(&without_blocks, "\n");
    let without_tags = TAG.replace_all(&with_breaks, "");
    ENTITY
        .replace_all(&without_tags, |capture: &regex::Captures<'_>| {
            let key = capture[1].to_ascii_lowercase();
            match key.as_str() {
                "amp" => "&",
                "lt" => "<",
                "gt" => ">",
                "quot" => "\"",
                "apos" => "'",
                "nbsp" => " ",
                key if key.starts_with("#x") => {
                    return u32::from_str_radix(&key[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                        .map(String::from)
                        .unwrap_or_default();
                }
                key => {
                    return key[1..]
                        .parse::<u32>()
                        .ok()
                        .and_then(char::from_u32)
                        .map(String::from)
                        .unwrap_or_default();
                }
            }
            .to_owned()
        })
        .trim()
        .chars()
        .take(200_000)
        .collect()
}

fn unpack(
    file: &mut File,
    output: &mut File,
    header: &Header,
    size: u64,
    cancel: &AtomicBool,
    mut report: impl FnMut(&str, u64, u64),
) -> Fallible<()> {
    let buffer = &mut [0_u8; 128 * 1024];
    file.seek(SeekFrom::Start(header.hash_from))?;
    let mut hash = Md5::new();
    let mut count = 0;
    loop {
        cancel_check(cancel)?;
        let read = file.read(buffer)?;
        if read == 0 {
            break;
        }
        count += read as u64;
        hash.update(&buffer[..read]);
        report("校验文件", count, size - header.hash_from);
    }
    if format!("{:x}", hash.finalize()) != header.checksum {
        return Err("PureRef 文件校验失败，文件可能损坏或尚未保存完成".into());
    }
    for (from, end) in [(header.db_size, size), (header.chunk, header.db_size)] {
        file.seek(SeekFrom::Start(from))?;
        let mut remaining = end - from;
        while remaining > 0 {
            cancel_check(cancel)?;
            let len = remaining.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..len])?;
            output.write_all(&buffer[..len])?;
            remaining -= len as u64;
        }
    }
    output.flush()?;
    output.seek(SeekFrom::Start(0))?;
    let mut signature = [0_u8; 16];
    output.read_exact(&mut signature)?;
    if &signature != b"SQLite format 3\0" {
        return Err("PureRef 内部数据库无效".into());
    }
    Ok(())
}

pub(crate) fn import(
    file: &Path,
    root: &Path,
    cancel: &AtomicBool,
    progress: impl FnMut(Value),
) -> Result<Value, String> {
    import_inner(file, root, cancel, progress).map_err(|err| err.to_string())
}

fn import_inner(
    scene: &Path,
    root: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(Value),
) -> Fallible<Value> {
    let mut file = File::open(scene)?;
    let size = file.metadata()?.len();
    if size < 128 {
        return Err("PureRef 文件过小".into());
    }
    let mut first = vec![0; size.min(4096) as usize];
    file.read_exact(&mut first)?;
    let header = header(&first, size)?;
    fs::create_dir_all(root)?;
    let job = tempfile::Builder::new().prefix("scene-").tempdir_in(root)?;
    let mut db_file = tempfile::NamedTempFile::new_in(root)?;
    let mut last = Instant::now() - Duration::from_secs(1);
    let mut report = |phase: &str, done: u64, total: u64| {
        if last.elapsed() >= Duration::from_millis(100) || done == total {
            progress(json!({ "phase": phase, "done": done, "total": total }));
            last = Instant::now();
        }
    };
    unpack(
        &mut file,
        db_file.as_file_mut(),
        &header,
        size,
        cancel,
        &mut report,
    )?;
    let db = Connection::open_with_flags(db_file.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    let tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND rootpage>0")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    for required in ["images", "items", "items_images"] {
        if !tables.contains(required) {
            return Err("PureRef 场景缺少必要数据表".into());
        }
    }

    let mut base =
        db.prepare("SELECT id,parent,transform,z,opacity,locked FROM items LIMIT 20001")?;
    let by_id = base
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                Item {
                    parent: row.get(1)?,
                    transform: row_bytes(row, 2, 77)?,
                    z: row
                        .get::<_, Option<f64>>(3)?
                        .filter(|n| n.is_finite() && *n != 0.0)
                        .unwrap_or(1.0),
                    opacity: row.get::<_, Option<f64>>(4)?.unwrap_or(1.0),
                    locked: row.get::<_, Option<i64>>(5)?.unwrap_or(0) != 0,
                },
            ))
        })?
        .collect::<Result<HashMap<_, _>, _>>()?;
    if by_id.len() > ITEM_LIMIT {
        return Err("PureRef 场景素材过多".into());
    }

    let mut warnings = BTreeMap::<String, u32>::new();
    let mut warn = |message: &str| *warnings.entry(message.to_owned()).or_default() += 1;
    let asset_dir = job.path().join("assets");
    fs::create_dir(&asset_dir)?;
    let total: u64 = db.query_row("SELECT COUNT(*) FROM images", [], |row| row.get(0))?;
    if total > ITEM_LIMIT as u64 {
        return Err("PureRef 场景图片过多".into());
    }
    let mut assets = HashMap::new();
    let mut statement =
        db.prepare("SELECT id,width,height,format,length(data),source,checksum FROM images")?;
    let mut rows = statement.query([])?;
    let mut done = 0;
    while let Some(row) = rows.next()? {
        cancel_check(cancel)?;
        match put_image(&db, row, scene, &asset_dir, cancel) {
            Ok((id, asset)) => {
                assets.insert(id, asset);
            }
            Err(err) => warn(&err.to_string()),
        }
        done += 1;
        report("提取图片", done, total);
    }
    let mut items = Vec::new();
    let mut cache = HashMap::new();
    let mut statement =
        db.prepare("SELECT id,image,image_transform,image_bounds FROM items_images LIMIT 20001")?;
    let mut rows = statement.query([])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        cancel_check(cancel)?;
        count += 1;
        if count > ITEM_LIMIT {
            return Err("PureRef 场景图片对象过多".into());
        }
        let image = row.get::<_, i64>(1)?;
        let Some(asset) = assets.get(&image) else {
            warn("图片素材缺失");
            continue;
        };
        match image_item(row, asset, &by_id, &mut cache) {
            Ok(item) => {
                if by_id
                    .get(&row.get::<_, i64>(0)?)
                    .is_some_and(|base| base.locked)
                {
                    warn("素材锁定状态未保留");
                }
                items.push(item);
            }
            Err(err) => warn(&format!("跳过特殊图片：{err}")),
        }
    }
    if tables.contains("items_notes") {
        static FONT: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)font-size:\s*([\d.]+)pt").unwrap());
        static COLOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#[\da-fA-F]{6}$").unwrap());
        let mut statement = db.prepare("SELECT id,text,text_color FROM items_notes LIMIT 20001")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            cancel_check(cancel)?;
            let id = row.get::<_, i64>(0)?;
            let html = row.get::<_, Option<String>>(1)?.unwrap_or_default();
            let text = plain_text(&html);
            if text.is_empty() {
                continue;
            }
            let (matrix, _) = match world(id, &by_id, &mut cache, &mut HashSet::new()) {
                Ok(result) => result,
                Err(err) => {
                    warn(&format!("跳过特殊文字：{err}"));
                    continue;
                }
            };
            let [x, y] = point(matrix, 0.0, 0.0);
            let font = FONT
                .captures(&html)
                .and_then(|m| m[1].parse::<f64>().ok())
                .unwrap_or(18.0);
            let color = row
                .get::<_, Option<String>>(2)?
                .filter(|v| COLOR.is_match(v))
                .unwrap_or("#ffffff".into());
            items.push(json!({
                "id": safe_id(id)?, "type": "text", "text": text, "x": x, "y": y, "w": 600,
                "fontSize": (font * 4.0/3.0 * matrix[0].hypot(matrix[1])).clamp(8.0,400.0),
                "color": color, "z": by_id.get(&id).map(|it| it.z).unwrap_or(1.0),
            }));
            warn("文字已转为纯文本，富文本样式未保留");
        }
    }
    for (table, message) in [
        ("items_groups", "分组已展开为平面素材，保留世界坐标"),
        ("items_drawings", "手绘笔迹暂不支持导入"),
    ] {
        if tables.contains(table)
            && db.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
                [],
                |row| row.get::<_, bool>(0),
            )?
        {
            warn(message);
        }
    }
    cancel_check(cancel)?;
    if items.is_empty() {
        return Err("没有可导入的图片或文字".into());
    }
    items.sort_by(|a, b| {
        a["z"]
            .as_f64()
            .unwrap_or(1.0)
            .total_cmp(&b["z"].as_f64().unwrap_or(1.0))
            .then_with(|| a["id"].as_i64().cmp(&b["id"].as_i64()))
    });
    for (index, item) in items.iter_mut().enumerate() {
        item["z"] = json!(index + 1);
    }
    let image_items = items.iter().filter(|it| it["type"] == "image").count();
    let summary = json!({
        "version": header.version, "appVersion": header.app_version, "imageAssets": assets.len(),
        "imageItems": image_items, "notes": items.len() - image_items, "totalItems": by_id.len(),
        "warnings": warnings.into_iter().map(|(message,count)| json!({ "message": message, "count": count })).collect::<Vec<_>>(),
    });
    let data =
        json!({ "version": 4, "items": items, "ink": [], "camera": { "x": 0, "y": 0, "zoom": 1 } });
    crate::project::validate_board(&data)?;
    let _ = job.keep();
    Ok(json!({ "data": data, "summary": summary }))
}
