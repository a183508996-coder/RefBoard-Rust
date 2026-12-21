//! One Windows drop target handles Explorer paths and browser image drags.
//! Registering Wry's file-only target blocks browser HTML and URL drops.
use serde_json::{Value, json};
use std::{cell::Cell, ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf, ptr};
use tauri::{Emitter, WebviewWindow};
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, POINT, POINTL},
        Graphics::Gdi::ScreenToClient,
        System::{
            Com::{DVASPECT_CONTENT, FORMATETC, IDataObject, STGMEDIUM, TYMED_HGLOBAL},
            DataExchange::RegisterClipboardFormatW,
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
            Ole::{
                CF_HDROP, CF_UNICODETEXT, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
                IDropTarget, IDropTarget_Impl, RegisterDragDrop, ReleaseStgMedium, RevokeDragDrop,
            },
            SystemServices::MODIFIERKEYS_FLAGS,
        },
        UI::{
            Shell::{DragQueryFileW, HDROP},
            WindowsAndMessaging::EnumChildWindows,
        },
    },
    core::{BOOL, Ref, implement, w},
};

struct DropData(STGMEDIUM);

impl Drop for DropData {
    fn drop(&mut self) {
        // IDataObject::GetData transfers ownership of the returned storage medium.
        unsafe { ReleaseStgMedium(&mut self.0) }
    }
}

fn format(id: u16) -> FORMATETC {
    FORMATETC {
        cfFormat: id,
        ptd: ptr::null_mut(),
        dwAspect: DVASPECT_CONTENT.0 as u32,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    }
}

fn get(data: &IDataObject, id: u16) -> Option<DropData> {
    if id == 0 {
        return None;
    }
    // The descriptor requests only HGLOBAL storage.
    unsafe { data.GetData(&format(id)).ok().map(DropData) }
}

fn files(data: &IDataObject) -> Vec<PathBuf> {
    let Some(data) = get(data, CF_HDROP.0) else {
        return Vec::new();
    };
    // The drop handle is valid until its owning DropData releases it.
    unsafe {
        let handle = HDROP(data.0.u.hGlobal.0);
        let count = DragQueryFileW(handle, u32::MAX, None).min(20_000);
        (0..count)
            .filter_map(|index| {
                let len = DragQueryFileW(handle, index, None);
                if len == 0 || len > 32767 {
                    return None;
                }
                let mut name = vec![0u16; len as usize + 1];
                let copied = DragQueryFileW(handle, index, Some(&mut name));
                Some(PathBuf::from(OsString::from_wide(&name[..copied as usize])))
            })
            .collect()
    }
}

fn text(data: &IDataObject, id: u16, unicode: bool) -> Option<String> {
    let data = get(data, id)?;
    unsafe {
        let handle = data.0.u.hGlobal;
        let size = GlobalSize(handle);
        if size == 0 || size > 8 * 1024 * 1024 {
            return None;
        }
        let start = GlobalLock(handle);
        if start.is_null() {
            return None;
        }
        let value = if unicode {
            let contents = std::slice::from_raw_parts(start.cast::<u16>(), size / 2);
            String::from_utf16_lossy(contents.split(|ch| *ch == 0).next().unwrap_or_default())
        } else {
            let contents = std::slice::from_raw_parts(start.cast::<u8>(), size);
            String::from_utf8_lossy(contents.split(|ch| *ch == 0).next().unwrap_or_default())
                .into_owned()
        };
        let _ = GlobalUnlock(handle);
        Some(value)
    }
}

#[implement(IDropTarget)]
struct Target {
    parent: HWND,
    window: WebviewWindow,
    html: u16,
    url: u16,
    active: Cell<bool>,
}

impl Target {
    fn emit(&self, point: &POINTL, paths: Vec<PathBuf>, web: Value) {
        let mut point = POINT {
            x: point.x,
            y: point.y,
        };
        let _ = unsafe { ScreenToClient(self.parent, &mut point) };
        let scale = self.window.scale_factor().unwrap_or(1.0);
        let _ = self.window.emit(
            "refboard:drop",
            json!({
                "paths": paths, "web": web,
                "x": f64::from(point.x) / scale, "y": f64::from(point.y) / scale,
            }),
        );
    }
}

#[allow(non_snake_case)]
impl IDropTarget_Impl for Target_Impl {
    fn DragEnter(
        &self,
        data: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        _: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        let accepted = data.as_ref().is_some_and(|data| {
            [CF_HDROP.0, self.html, self.url, CF_UNICODETEXT.0]
                .into_iter()
                .any(|id| id != 0 && unsafe { data.QueryGetData(&format(id)).is_ok() })
        });
        self.active.set(accepted);
        if accepted {
            let _ = self.window.emit("refboard:drag-active", true);
        }
        unsafe {
            *effect = if accepted {
                DROPEFFECT_COPY
            } else {
                DROPEFFECT_NONE
            }
        };
        Ok(())
    }

    fn DragOver(
        &self,
        _keys: MODIFIERKEYS_FLAGS,
        _: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        unsafe {
            *effect = if self.active.get() {
                DROPEFFECT_COPY
            } else {
                DROPEFFECT_NONE
            }
        };
        Ok(())
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        self.active.set(false);
        let _ = self.window.emit("refboard:drag-active", false);
        Ok(())
    }

    fn Drop(
        &self,
        data: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        point: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        self.DragLeave()?;
        let Some(data) = data.as_ref() else {
            unsafe { *effect = DROPEFFECT_NONE };
            return Ok(());
        };
        let paths = files(data);
        let web = if paths.is_empty() {
            json!({ "html": text(data, self.html, false), "uri": text(data, self.url, true),
                "plain": text(data, CF_UNICODETEXT.0, true) })
        } else {
            Value::Null
        };
        self.emit(point, paths, web);
        unsafe { *effect = DROPEFFECT_COPY };
        Ok(())
    }
}

pub(crate) fn install(window: &WebviewWindow) -> tauri::Result<()> {
    let target_window = window.clone();
    window.with_webview(move |view| {
        let mut parent = HWND::default();
        if unsafe { view.controller().ParentWindow(&mut parent) }.is_err() {
            return;
        }
        let mut handles = vec![parent];
        unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
            unsafe { (*(data.0 as *mut Vec<HWND>)).push(hwnd) };
            true.into()
        }
        // EnumChildWindows invokes the callback synchronously with this live Vec.
        unsafe {
            let _ = EnumChildWindows(
                Some(parent),
                Some(collect),
                LPARAM((&mut handles as *mut Vec<HWND>) as isize),
            );
        }
        let html = unsafe { RegisterClipboardFormatW(w!("HTML Format")) } as u16;
        let url = unsafe { RegisterClipboardFormatW(w!("UniformResourceLocatorW")) } as u16;
        for hwnd in handles {
            let target: IDropTarget = Target {
                parent,
                window: target_window.clone(),
                html,
                url,
                active: Cell::new(false),
            }
            .into();
            unsafe {
                let _ = RevokeDragDrop(hwnd);
                let _ = RegisterDragDrop(hwnd, &target);
            }
        }
    })
}
