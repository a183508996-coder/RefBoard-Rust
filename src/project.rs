use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read, Write},
    path::Path,
};

pub(crate) const MEDIA_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg", "heic", "heif", "mp4", "mov",
    "webm", "m4v", "ogv", "insv",
];
pub(crate) const MEDIA_LIMIT: u64 = 320 * 1024 * 1024;

pub(crate) fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

pub(crate) fn read_limited(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit {
        return Err(io::Error::other("文件过大或不是普通文件"));
    }
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err(io::Error::other("文件过大"));
    }
    Ok(data)
}

pub(crate) fn save_atomic(target: &Path, data: &Value) -> Result<(), String> {
    let parent = target.parent().ok_or("保存路径无效")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut tmp, data).map_err(|e| e.to_string())?;
    tmp.flush()
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    tmp.persist(target).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn validate_board(data: &Value) -> Result<(), String> {
    let items = data
        .get("items")
        .and_then(Value::as_array)
        .ok_or("工程缺少素材列表")?;
    if data["version"].as_f64().unwrap_or(0.0) > 4.0 {
        return Err("请使用更新版本打开此工程".into());
    }
    if items.len() > 20_000 {
        return Err("工程素材数量过多".into());
    }
    let mut ids = HashSet::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let values = item.as_object().ok_or("工程包含无效素材")?;
        let id = match values.get("id") {
            Some(id) if !id.is_null() => id.as_u64().ok_or("素材编号无效")?,
            _ => index as u64 + 1,
        };
        if id == 0 || id > 9_007_199_254_740_991 || !ids.insert(id) {
            return Err("素材编号无效或重复".into());
        }
        match values
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("image")
        {
            "text" | "folder" => {}
            "image" | "video" => {
                if values
                    .get("path")
                    .and_then(Value::as_str)
                    .is_none_or(str::is_empty)
                {
                    return Err("素材缺少文件路径".into());
                }
            }
            _ => return Err("未知素材类型".into()),
        }
    }
    if !data["ink"].is_null() {
        let ink = data["ink"].as_array().ok_or("工程笔迹格式错误")?;
        for stroke in ink {
            let points = stroke["p"].as_array().ok_or("工程笔迹格式错误")?;
            if points.iter().any(|point| {
                point
                    .as_array()
                    .is_none_or(|v| v.len() != 2 || !v.iter().all(Value::is_number))
            }) {
                return Err("工程笔迹坐标错误".into());
            }
        }
    }
    Ok(())
}

pub(crate) fn prefs(values: &Value) -> Value {
    let mut out = Map::new();
    for (key, default) in [
        ("alwaysOnTop", false),
        ("frameless", true),
        ("defaultVideoMuted", true),
        ("defaultVideoLoop", true),
    ] {
        out.insert(key.into(), json!(values[key].as_bool().unwrap_or(default)));
    }
    let rate = values["defaultVideoRate"]
        .as_f64()
        .filter(|v| [0.1, 0.25, 0.5, 1.0, 1.5, 2.0, 4.0].contains(v))
        .unwrap_or(1.0);
    let frame_rate = values["frameRate"]
        .as_u64()
        .filter(|v| [24, 25, 30, 50, 60].contains(v));
    out.insert("defaultVideoRate".into(), json!(rate));
    out.insert("frameRate".into(), json!(frame_rate.unwrap_or(30)));
    out.insert(
        "shortcuts".into(),
        values["shortcuts"]
            .as_object()
            .cloned()
            .map(Value::Object)
            .unwrap_or(json!({})),
    );
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_legacy_and_rejects_duplicate_future_or_damaged_boards() {
        assert!(
            validate_board(&json!({
                "version": 2, "items": [{"path": "C:/fixtures/old.png"}]
            }))
            .is_ok()
        );
        for invalid in [
            json!({"version": 5, "items": []}),
            json!({"items": [{"id": 1, "type": "folder"}, {"id": 1, "type": "text"}]}),
            json!({"items": [{"type": "video"}]}),
            json!({"items": [], "ink": [{"p": [[0, "no"]]}]}),
        ] {
            assert!(validate_board(&invalid).is_err());
        }
    }

    #[test]
    fn replacing_a_project_does_not_leave_partial_files() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("test.refboard");
        save_atomic(&path, &json!({"version": 3, "items": []})).unwrap();
        let new = json!({"version": 4, "items": [{"type": "text", "text": "设计标注"}]});
        save_atomic(&path, &new).unwrap();
        let actual: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(actual, new);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn preferences_validate_range_and_preserve_shortcuts() {
        let values = prefs(&json!({
            "alwaysOnTop": true, "defaultVideoRate": 3, "frameRate": 60, "shortcuts": {"board.text": "Shift+T"}
        }));
        assert_eq!(values["alwaysOnTop"], true);
        assert_eq!(values["defaultVideoRate"], 1.0);
        assert_eq!(values["frameRate"], 60);
        assert_eq!(values["shortcuts"]["board.text"], "Shift+T");
    }
}
