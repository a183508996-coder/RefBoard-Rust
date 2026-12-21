use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{io::Write, time::Duration};
use tauri::WebviewWindow;
use webview2_com::{
    CapturePreviewCompletedHandler,
    Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
};
use windows::{
    Graphics::Imaging::BitmapDecoder,
    Media::Ocr::OcrEngine,
    Storage::{FileAccessMode, StorageFile},
    Win32::{
        System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET},
        UI::Shell::SHCreateMemStream,
    },
    core::HSTRING,
};

fn read_preview(stream: &IStream) -> Result<Vec<u8>, String> {
    let mut stat = STATSTG::default();
    // The stream belongs to the UI apartment and is read only during the COM callback.
    unsafe {
        stream
            .Stat(&mut stat, STATFLAG_NONAME)
            .map_err(|e| e.to_string())?;
        if stat.cbSize == 0 || stat.cbSize > crate::project::MEDIA_LIMIT {
            return Err("画面暂时无法截图".into());
        }
        stream
            .Seek(0, STREAM_SEEK_SET, None)
            .map_err(|e| e.to_string())?;
        let mut bytes = vec![0; stat.cbSize as usize];
        let mut read = 0;
        stream
            .Read(
                bytes.as_mut_ptr().cast(),
                bytes.len() as u32,
                Some(&mut read),
            )
            .ok()
            .map_err(|e| e.to_string())?;
        if read as usize != bytes.len() {
            return Err("截图流不完整".into());
        }
        Ok(bytes)
    }
}

pub(crate) async fn preview(window: &WebviewWindow) -> Result<Vec<u8>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |view| {
            let start = || -> windows::core::Result<()> {
                // Tauri runs this closure on the thread which owns the WebView2 controller.
                let webview = unsafe { view.controller().CoreWebView2()? };
                let stream = unsafe { SHCreateMemStream(None) }
                    .ok_or(windows::Win32::Foundation::E_OUTOFMEMORY)?;
                let result_stream = stream.clone();
                let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
                    let result = status
                        .map_err(|e| e.to_string())
                        .and_then(|_| read_preview(&result_stream));
                    let _ = send.send(result);
                    Ok(())
                }));
                unsafe {
                    webview.CapturePreview(
                        COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                        &stream,
                        &handler,
                    )
                }
            };
            let _ = start();
        })
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(10), receive)
        .await
        .map_err(|_| "截图超时")?
        .map_err(|_| "画面暂时无法截图，请重试")?
}

pub(crate) fn data_url(png: &[u8]) -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(png))
}

pub(crate) fn recognize(bytes: Vec<u8>) -> Result<Value, Box<dyn std::error::Error>> {
    let mut temp = tempfile::Builder::new().suffix(".png").tempfile()?;
    temp.write_all(&bytes)?;
    temp.flush()?;
    let path = HSTRING::from(temp.path().as_os_str());
    let file = StorageFile::GetFileFromPathAsync(&path)?.join()?;
    let stream = file.OpenAsync(FileAccessMode::Read)?.join()?;
    let bitmap = BitmapDecoder::CreateAsync(&stream)?
        .join()?
        .GetSoftwareBitmapAsync()?
        .join()?;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()?;
    let result = engine.RecognizeAsync(&bitmap)?.join()?;
    let mut lines = Vec::new();
    let mut text = Vec::new();
    for line in result.Lines()? {
        let words = line.Words()?;
        if words.Size()? == 0 {
            continue;
        }
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        for word in words {
            let rect = word.BoundingRect()?;
            min_x = min_x.min(rect.X);
            min_y = min_y.min(rect.Y);
            max_x = max_x.max(rect.X + rect.Width);
            max_y = max_y.max(rect.Y + rect.Height);
        }
        let line_text = line.Text()?.to_string();
        lines.push(json!({
            "t": line_text, "x": min_x.round(), "y": min_y.round(),
            "w": (max_x - min_x).round(), "h": (max_y - min_y).round(),
        }));
        text.push(line_text);
    }
    Ok(json!({
        "ok": true, "lang": engine.RecognizerLanguage()?.LanguageTag()?.to_string(),
        "width": bitmap.PixelWidth()?, "height": bitmap.PixelHeight()?,
        "text": text.join("\n"), "lines": lines,
    }))
}
