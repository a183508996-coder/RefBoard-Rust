'use strict'

// Shared, DOM-free project validation and geometry. No media files are executed.
;(function (root) {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
  const finite = (v, fallback = 0) => Number.isFinite(Number(v)) ? Number(v) : fallback
  const label = (v) => typeof v === 'string' ? v.trim().slice(0, 80) : ''
  function anchor(v) {
    return v && Number.isFinite(v.x) && Number.isFinite(v.y)
      ? { x: clamp(v.x, 0, 1), y: clamp(v.y, 0, 1) } : null
  }
  function validateBoard(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error('工程缺少素材列表')
    if (data.version > 4) throw new Error('请使用更新版本打开此工程')
    if (data.items.length > 20000) throw new Error('工程素材数量过多')
    const ids = new Set()
    const items = data.items.map((d, i) => {
      if (!d || typeof d !== 'object') throw new Error('工程包含无效素材')
      const id = d.id == null ? i + 1 : d.id
      if (!Number.isSafeInteger(id) || id < 1 || ids.has(id)) throw new Error('素材编号无效或重复')
      ids.add(id)
      const type = d.type || (/\.(mp4|mov|webm|m4v|ogv|insv)$/i.test(d.path || '') ? 'video' : 'image')
      if (!['image', 'video', 'text', 'folder'].includes(type)) throw new Error('未知素材类型')
      if (['image', 'video'].includes(type) && (typeof d.path !== 'string' || !d.path)) throw new Error('素材缺少文件路径')
      return { ...d, id, type, x: clamp(finite(d.x), -1e8, 1e8), y: clamp(finite(d.y), -1e8, 1e8),
        w: clamp(finite(d.w, 320), 16, 1e6), h: clamp(finite(d.h, 200), 16, 1e6),
        z: clamp(finite(d.z, i + 1), 1, 1e9), rot: finite(d.rot) % 360,
        fontSize: clamp(finite(d.fontSize, 28), 8, 400), text: typeof d.text === 'string' ? d.text : '',
        tag: label(d.tag), anchor: anchor(d.anchor) }
    })
    if (data.ink != null && !Array.isArray(data.ink)) throw new Error('工程笔迹格式错误')
    for (const s of data.ink || []) {
      if (!s || !Array.isArray(s.p) || s.p.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))) throw new Error('工程笔迹坐标错误')
    }
    return { ...data, items, camera: { x: finite(data.camera?.x), y: finite(data.camera?.y), zoom: clamp(finite(data.camera?.zoom, 1), 0.001, 24) } }
  }
  function anchorOffset(it) {
    const a = anchor(it.anchor) || { x: 0.5, y: 0.5 }
    const r = finite(it.rot) * Math.PI / 180
    const x = (a.x - 0.5) * it.w, y = (a.y - 0.5) * it.h
    return { x: it.w / 2 + x * Math.cos(r) - y * Math.sin(r), y: it.h / 2 + x * Math.sin(r) + y * Math.cos(r) }
  }
  function anchorFromWorld(it, p) {
    const r = -finite(it.rot) * Math.PI / 180
    const dx = p.x - it.x - it.w / 2, dy = p.y - it.y - it.h / 2
    return anchor({ x: (dx * Math.cos(r) - dy * Math.sin(r)) / it.w + 0.5,
      y: (dx * Math.sin(r) + dy * Math.cos(r)) / it.h + 0.5 })
  }
  function rotatedBounds(it) {
    const r = finite(it.rot) * Math.PI / 180
    return { w: Math.abs(it.w * Math.cos(r)) + Math.abs(it.h * Math.sin(r)),
      h: Math.abs(it.w * Math.sin(r)) + Math.abs(it.h * Math.cos(r)) }
  }
  function anchorLayout(items, axis = 'h', gap = 24) {
    if (!items.length) return []
    const first = items[0], ref = anchorOffset(first)
    const target = axis === 'h' ? first.y + ref.y : first.x + ref.x
    let cursor = axis === 'h' ? first.x + first.w / 2 - rotatedBounds(first).w / 2 : first.y + first.h / 2 - rotatedBounds(first).h / 2
    return items.map(it => {
      const a = anchorOffset(it), b = rotatedBounds(it)
      const x = axis === 'h' ? cursor + (b.w - it.w) / 2 : target - a.x
      const y = axis === 'h' ? target - a.y : cursor + (b.h - it.h) / 2
      cursor += (axis === 'h' ? b.w : b.h) + gap
      return { it, x, y }
    })
  }
  function isPanorama(width, height, meta = {}) {
    if (!width || !height) return false
    const projection = String(meta.ProjectionType || '').toLowerCase()
    if (projection && projection !== 'equirectangular') return false
    if (String(meta.UsePanoramaViewer || '').toLowerCase() === 'false') return false
    // Cropped spheres require a crop-aware renderer. Do not label those as a
    // complete 360x180 sphere or stretch them through the full-sphere viewer.
    const fw=Number(meta.FullPanoWidthPixels),fh=Number(meta.FullPanoHeightPixels)
    const cw=Number(meta.CroppedAreaImageWidthPixels),ch=Number(meta.CroppedAreaImageHeightPixels)
    if ((fw&&cw&&fw!==cw)||(fh&&ch&&fh!==ch)||Number(meta.CroppedAreaLeftPixels)>0||Number(meta.CroppedAreaTopPixels)>0) return false
    if (projection === 'equirectangular') return Math.abs(width / height - 2) <= .02
    // Conservative fallback for files without GPano metadata. Aspect alone
    // cannot prove a picture is spherical; right-click remains available.
    return width >= 1024 && height >= 512 && Math.abs(width - height * 2) <= 2
  }
  const api = { clamp, label, anchor, validateBoard, anchorOffset, anchorFromWorld, rotatedBounds, anchorLayout, isPanorama }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.BoardCore = api
})(typeof window === 'undefined' ? globalThis : window)
