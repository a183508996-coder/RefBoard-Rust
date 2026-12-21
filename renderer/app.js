'use strict'

/* ==========================================================================
   RefBoard — renderer
   ========================================================================== */

const $ = (sel) => document.querySelector(sel)

const viewport = $('#viewport')
const world = $('#world')
const selbox = $('#selbox')
const ocrbox = $('#ocrbox')
const emptyHint = $('#empty-hint')
const vidbar = $('#vidbar')
const ctxmenu = $('#ctxmenu')
const toastEl = $('#toast')
const ocrPanel = $('#ocr-panel')
const ocrTextEl = $('#ocr-text')
const ocrInfoEl = $('#ocr-info')
const textStyle = { fontSize: 28, color: '#ffffff' }

const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg', 'heic', 'heif']
const HEIC_EXT = ['heic', 'heif']
const VIDEO_EXT = ['mp4', 'mov', 'webm', 'm4v', 'ogv', 'insv']
const MAX_INITIAL_WIDTH = 760
const FOLDER_W = 260
const FOLDER_H = 150

const state = {
  cam: { x: 0, y: 0, zoom: 1 },
  items: [],
  sel: new Set(),
  prefs: { alwaysOnTop: false, frameless: true },
  projectPath: null,
  spaceDown: false,
  seeking: false,
  tool: 'select',
  ink: { color: '#ffffff', width: 5 }
}

const strokes = []
const inkSvg = $('#ink')
const SVG_NS = 'http://www.w3.org/2000/svg'

let uid = 1
let topZ = 1

/* --------------------------------------------------------------------------
   Utilities
   -------------------------------------------------------------------------- */

function basename(p) {
  const parts = String(p).split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function extOf(p) {
  const m = /\.([^./\\]+)$/.exec(String(p))
  return m ? m[1].toLowerCase() : ''
}

function mediaKind(p) {
  const ext = extOf(p)
  if (VIDEO_EXT.includes(ext)) return 'video'
  if (IMAGE_EXT.includes(ext)) return 'image'
  return null
}

function toFileURL(filePath) {
  return window.api.mediaUrl(filePath)
}

/* The Rust decoder returns a PNG. Its blob URL is shared by the canvas and the
   media viewers and is revoked when the item is hidden. */
function isHeic(p) {
  return HEIC_EXT.includes(extOf(p))
}

async function heicToObjectUrl(filePath) {
  return { url: URL.createObjectURL(await window.api.heicBlob(filePath)) }
}

// Point a board item's <img>/<video> at its file, decoding HEIC first if needed
function loadMedia(it) {
  if (!it || !it.media || it.hidden || it.disposed) return
  it.ready = new Promise(resolve => { it.resolveReady = resolve })
  if (it.type === 'video' || !isHeic(it.path)) {
    const ready = it.ready
    window.api.permitMedia(it.path).then(() => {
      if (!it.hidden && !it.disposed && it.ready === ready) it.media.src = toFileURL(it.path)
    }).catch(() => {
      if (!it.hidden && !it.disposed && it.ready === ready) it.media.dispatchEvent(new Event('error'))
    })
    return
  }
  if (it.disposed || it.heicPending) return
  it.heicPending = true
  heicToObjectUrl(it.path)
    .then(({ url }) => {
      it.heicPending = false
      if (it.hidden || it.disposed) {
        URL.revokeObjectURL(url)
        return
      }
      if (it.heicUrl) {
        try { URL.revokeObjectURL(it.heicUrl) } catch {}
      }
      it.heicUrl = url
      it.media.src = url
    })
    .catch((err) => {
      it.heicPending = false
      if (it.disposed || it.hidden) return
      it.resolveReady?.()
      it.missing = true
      it.el.classList.add('missing')
      console.error('HEIC 解码失败:', it.path, err && err.message)
    })
}

function releaseHeic(it) {
  if (!it || !it.heicUrl) return
  try { URL.revokeObjectURL(it.heicUrl) } catch {}
  it.heicUrl = null
}

// The full-screen viewer and the panorama viewer share this one decoder path
window.RefHeic = { isHeic, toObjectUrl: heicToObjectUrl }

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0
  const total = Math.floor(sec)
  const m = Math.floor(total / 60)
  const s = total % 60
  if (m >= 60) {
    const h = Math.floor(m / 60)
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return `${m}:${String(s).padStart(2, '0')}`
}

let toastTimer = null
function toast(msg) {
  toastEl.textContent = msg
  toastEl.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800)
}

function safePlay(media) {
  const p = media.play()
  if (p && typeof p.catch === 'function') p.catch(() => {})
}

/* --------------------------------------------------------------------------
   Camera
   -------------------------------------------------------------------------- */

function applyCamera() {
  world.style.transform =
    `translate(${state.cam.x}px, ${state.cam.y}px) scale(${state.cam.zoom})`
  document.documentElement.style.setProperty('--zoom', String(state.cam.zoom))
  updateFolderScale()
}

/* Folder content scales with its card. Small on-screen cards retain a readable
   icon and name instead of silently hiding the name. */
function updateFolderScale(only) {
  const z = Math.max(0.001, state.cam.zoom)
  const far = z < 0.6
  if (only) {
    if (only.glyphEl) sizeFolderGlyph(only, z)
    return
  }
  if (far !== document.body.classList.contains('far-zoom')) {
    document.body.classList.toggle('far-zoom', far)
  }
  for (const f of state.items) {
    if (f.type === 'folder') sizeFolderGlyph(f, z)
  }
}

function sizeFolderGlyph(f, z) {
  if (!f.glyphEl) return
  const key=f.w+','+f.h+','+z
  if(f.presentationKey===key)return
  f.presentationKey=key
  const unit = Math.max(.1, Math.min(f.w / FOLDER_W, f.h / FOLDER_H))
  const compact = Math.min(f.w, f.h) * z < 80
  const size = compact ? 26 / z : 34 * unit
  f.el.classList.toggle('folder-compact', compact)
  f.el.style.setProperty('--folder-unit', String(unit))
  f.el.style.setProperty('--folder-label-gap', Math.max(6/z,(size-f.h)/2+6/z)+'px')
  f.glyphSize = size
  f.glyphEl.style.width = size + 'px'; f.glyphEl.style.height = size + 'px'
}

function screenToWorld(clientX, clientY) {
  const r = viewport.getBoundingClientRect()
  return {
    x: (clientX - r.left - state.cam.x) / state.cam.zoom,
    y: (clientY - r.top - state.cam.y) / state.cam.zoom
  }
}

function viewportCenterWorld() {
  const r = viewport.getBoundingClientRect()
  return screenToWorld(r.left + r.width / 2, r.top + r.height / 2)
}

function zoomAt(clientX, clientY, factor) {
  const before = screenToWorld(clientX, clientY)
  const r = viewport.getBoundingClientRect()
  const z = Math.min(24, Math.max(0.001, state.cam.zoom * factor))
  state.cam.zoom = z
  state.cam.x = clientX - r.left - before.x * z
  state.cam.y = clientY - r.top - before.y * z
  applyCamera()
}

function fitAll() {
  fitItems(visibleItems())
}

function centerSelectedMedia() {
  const items = [...state.sel].filter(it => !it.hidden && ['image', 'video'].includes(it.type))
  if (!items.length) { toast('请先选中图片或视频，再按 H 居中显示'); return }
  fitItems(items.map(it => {
    const bounds = BoardCore.rotatedBounds(it)
    return { x: it.x + (it.w-bounds.w)/2, y: it.y + (it.h-bounds.h)/2, w: bounds.w, h: bounds.h }
  }))
}

function fitItems(list) {
  if (!list || !list.length) return
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const it of list) {
    minX = Math.min(minX, it.x)
    minY = Math.min(minY, it.y)
    maxX = Math.max(maxX, it.x + it.w)
    maxY = Math.max(maxY, it.y + it.h)
  }
  const bw = Math.max(1, maxX - minX)
  const bh = Math.max(1, maxY - minY)
  const r = viewport.getBoundingClientRect()
  const pad = 80
  const scale = Math.min(
    (r.width - pad * 2) / bw,
    (r.height - pad * 2) / bh
  )
  const z = Math.min(8, Math.max(0.001, scale))
  state.cam.zoom = z
  state.cam.x = (r.width - bw * z) / 2 - minX * z
  state.cam.y = (r.height - bh * z) / 2 - minY * z
  applyCamera()
}

function resetView() {
  state.cam = { x: 0, y: 0, zoom: 1 }
  applyCamera()
}

/* --------------------------------------------------------------------------
   Items
   -------------------------------------------------------------------------- */

function layout(it) {
  const { el } = it
  el.style.left = it.x + 'px'
  el.style.top = it.y + 'px'
  el.style.width = it.w + 'px'
  // Text boxes derive their height from the content
  if (it.type !== 'text') el.style.height = it.h + 'px'
  el.style.zIndex = String(it.z)
  const inner = el.firstElementChild
  if (inner) inner.style.transform = `rotate(${it.rot}deg)`
  if (it.type === 'folder') updateFolderScale(it)
}

function bringToFront(it) {
  if (it.z === topZ) return
  it.z = ++topZ
  layout(it)
}

function refreshItemMarks(it) {
  if (!it.media) return
  const inner = it.el.firstElementChild
  if (!it.tagEl) {
    it.tagEl = document.createElement('span')
    it.tagEl.className = 'item-tag'
    inner.appendChild(it.tagEl)
    it.anchorEl = document.createElement('span')
    it.anchorEl.className = 'item-anchor'
    it.anchorEl.setAttribute('aria-label', '对齐锚点')
    inner.appendChild(it.anchorEl)
  }
  it.tagEl.textContent = it.tag || ''
  it.tagEl.title = it.tag || ''
  it.tagEl.hidden = !it.tag
  it.anchorEl.hidden = !it.anchor
  if (it.anchor) {
    it.anchorEl.style.left = (it.anchor.x * 100) + '%'
    it.anchorEl.style.top = (it.anchor.y * 100) + '%'
  }
}

function markTargets() {
  return [...state.sel].filter(it => !it.hidden && it.media)
}

function applyTag(clear) {
  const list = markTargets()
  if (!list.length) { toast('请先选中图片或视频'); return }
  const tag = clear ? '' : BoardCore.label($('#tag-input').value)
  if (!clear && !tag) { toast('请输入标签'); return }
  for (const it of list) { it.tag = tag; refreshItemMarks(it) }
  toast(clear ? '已清除标签' : `已为 ${list.length} 个素材添加「${tag}」`)
}

function arrangeByTag() {
  const list = arrangeTargets().filter(it => it.media)
  if (list.length < 2) { toast('至少需要两个图片或视频'); return }
  const groups = new Map()
  for (const it of list) {
    const key = it.tag || ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(it)
  }
  const bounds = boundsOf(list)
  const ox = bounds.minX
  let y = bounds.minY
  const limit = Math.max(820, (viewport.clientWidth - 120) / Math.max(0.2, state.cam.zoom))
  const keys = [...groups.keys()].sort((a, b) => a === '' ? 1 : b === '' ? -1 : naturalCompare(a, b))
  for (const key of keys) {
    let x = ox, rowH = 0
    const items = groups.get(key).sort((a, b) => naturalCompare(basename(a.path), basename(b.path)))
    for (const it of items) {
      const b = BoardCore.rotatedBounds(it)
      if (x > ox && x + b.w > ox + limit) { x = ox; y += rowH + 20; rowH = 0 }
      placeItem(it, x + (b.w - it.w) / 2, y + (b.h - it.h) / 2)
      it.posSet = true
      x += b.w + 20
      rowH = Math.max(rowH, b.h)
    }
    y += rowH + 64
  }
  ensureVisible(list)
  toast(`已按 ${groups.size} 个标签组排布（无标签单列一组）`)
}

function arrangeAnchors(axis) {
  const list = (state.sel.size ? markTargets() : visibleItems().filter(it => it.media && !(it.folder && it.folder.open)))
    .filter(it => it.anchor)
    .sort((a, b) => axis === 'h' ? a.x - b.x || a.id - b.id : a.y - b.y || a.id - b.id)
  if (list.length < 2) { toast('至少需要两个已标记锚点的素材'); return }
  for (const p of BoardCore.anchorLayout(list, axis)) { placeItem(p.it, p.x, p.y); p.it.posSet = true }
  ensureVisible(list)
  toast(`已按锚点${axis === 'h' ? '水平' : '垂直'}排布 ${list.length} 个素材`)
}

function createItem(data) {
  const type = data.type || mediaKind(data.path) || 'image'
  if (type === 'text') return createTextItem(data)
  if (type === 'folder') return createFolderItem(data)

  const el = document.createElement('div')
  el.className = 'item ' + type
  el.dataset.id = String(data.id || uid)

  const inner = document.createElement('div')
  inner.className = 'inner'

  const media = document.createElement(type === 'video' ? 'video' : 'img')
  media.className = 'media'
  media.draggable = false
  media.crossOrigin = 'anonymous'

  if (data.defer) {
    // Restored inside a collapsed folder: no src yet, so nothing is decoded
  } else if (type === 'video') {
    media.muted = true
    media.loop = true
    media.preload = 'metadata'
    media.playsInline = true
    media.setAttribute('playsinline', '')
  } else {
    media.decoding = 'async'
    // HEIC is decoded through IPC, so its src is filled in right after the item
    // object exists (see loadMedia below)
  }

  if (type === 'video') {
    media.muted = data.video ? data.video.muted !== false : state.prefs.defaultVideoMuted !== false
    media.loop = data.video ? data.video.loop !== false : state.prefs.defaultVideoLoop !== false
    media.preload = 'metadata'
    media.playsInline = true
    media.playbackRate = Math.min(4, Math.max(0.1, Number(data.video?.rate ?? state.prefs.defaultVideoRate) || 1))
    media.defaultPlaybackRate = media.playbackRate
  }
  inner.appendChild(media)

  for (const pos of ['nw', 'ne', 'se', 'sw']) {
    const handle = document.createElement('div')
    handle.className = 'handle ' + pos
    handle.dataset.handle = pos
    inner.appendChild(handle)
  }

  el.appendChild(inner)
  world.appendChild(el)

  const it = {
    id: data.id || uid++,
    type,
    path: data.path,
    x: data.x || 0,
    y: data.y || 0,
    w: data.w || 320,
    h: data.h || 200,
    rot: data.rot || 0,
    z: data.z || ++topZ,
    sized: !!data.w && !!data.h && data.autoSize !== true,
    pinned: false,
    missing: false,
    hidden: false,
    folder: null,
    posSet: false,
    tag: BoardCore.label(data.tag),
    anchor: BoardCore.anchor(data.anchor),
    videoTime: Number(data.video?.time) || 0,
    videoHasTime: Number.isFinite(data.video?.time),
    el,
    media
  }
  uid = Math.max(uid, it.id + 1)

  el.__item = it
  state.items.push(it)
  topZ = Math.max(topZ, it.z)

  refreshItemMarks(it)

  // Natural size on first load
  it.ready = new Promise(resolve => { it.resolveReady = resolve })
  const onMeta = () => {
    if (it.disposed || it.hidden) return
    it.missing = false
    el.classList.remove('missing')
    const nw = media.naturalWidth || media.videoWidth || 0
    const nh = media.naturalHeight || media.videoHeight || 0
    if (!nw || !nh) return
    it.natW = nw
    it.natH = nh
    if (!it.sized) {
      const scale = nw > MAX_INITIAL_WIDTH ? MAX_INITIAL_WIDTH / nw : 1
      it.w = Math.round(nw * scale)
      it.h = Math.round(nh * scale)
      it.sized = true
      layout(it)
    }
    if (type === 'video') {
      const d = media.duration
      if (isFinite(d) && d > 0) it.duration = d
      if (extOf(it.path) === 'insv' || (nw >= 1024 && nw === nh * 2)) attachPanoBadge(it)
    } else {
      it.aspect = nw / nh
      updatePanoramaBadge(it)
    }
    refreshEmptyHint()
    it.resolveReady?.()
  }

  media.addEventListener(type === 'video' ? 'loadedmetadata' : 'load', onMeta)
  media.addEventListener('error', () => {
    if (it.hidden || it.disposed) return
    it.resolveReady?.()
    it.missing = true
    el.classList.add('missing')
    const err = media.error
    console.error('media error:', data.path, err ? `code=${err.code} ${err.message || ''}` : 'unknown')
  })
  if (!data.defer) loadMedia(it)

  // Videos never autoplay: a first frame is shown and an inline progress bar
  // sits on the bottom edge for scrubbing.
  if (type === 'video') {
    const bar = document.createElement('div')
    bar.className = 'vprogress'
    const fill = document.createElement('div')
    fill.className = 'vfill'
    bar.appendChild(fill)
    inner.appendChild(bar)

    it.vbar = bar
    it.vfill = fill
    bindVideoProgress(it, bar)

    // Snapshot the frame currently on screen into a new image item
    const shot = document.createElement('button')
    shot.className = 'pano-badge shot-badge'
    shot.textContent = '抓帧'
    shot.title = '把当前帧放到画布'
    shot.addEventListener('pointerdown', (e) => e.stopPropagation())
    shot.addEventListener('click', (e) => {
      e.stopPropagation()
      grabVideoFrame(it)
    })
    inner.appendChild(shot)

    // Double-click toggles playback; a single click only selects
    el.addEventListener('dblclick', (e) => {
      e.stopPropagation()
      togglePlay(it)
    })

    // Keep the inline bar in sync with playback and seeking
    media.addEventListener('timeupdate', () => {
      const d = media.duration
      if (isFinite(d) && d > 0) {
        fill.style.width = ((media.currentTime / d) * 100).toFixed(2) + '%'
      }
    })

    // Paint a representative frame instead of a possibly-black first frame
    media.addEventListener('loadedmetadata', () => {
      const d = media.duration
      if (!isFinite(d) || d <= 0) return
      const t = it.videoHasTime ? Math.min(it.videoTime, d) : Math.min(1, d * 0.1)
      try { media.currentTime = t } catch {}
    })
    for (const event of ['timeupdate', 'play', 'pause', 'ended', 'ratechange', 'volumechange', 'seeked']) {
      media.addEventListener(event, () => { if (currentVideo() === it) refreshVideoUI() })
    }
  }

  // A 360° equirectangular image opens in the panorama viewer on double click
  if (type === 'image') {
    el.addEventListener('dblclick', (e) => {
      e.stopPropagation()
      if (it.pano) openPanorama(it)
    })
    // Detect from fresh dimensions and metadata; do not trust old wide-image flags.
  }

  // Restored inside a collapsed folder: keep it off the board and unloaded
  if (data.defer) hideItem(it)

  return it
}

/* --------------------------------------------------------------------------
   Text items
   -------------------------------------------------------------------------- */

function createTextItem(data) {
  const el = document.createElement('div')
  el.className = 'item text'

  const inner = document.createElement('div')
  inner.className = 'inner'

  const box = document.createElement('div')
  box.className = 'textbox'
  box.contentEditable = 'true'
  box.spellcheck = false
  box.setAttribute('data-placeholder', '输入文字')
  box.textContent = data.text || ''
  box.style.fontSize = (data.fontSize || 28) + 'px'
  box.style.color = data.color || '#ffffff'
  inner.appendChild(box)

  for (const pos of ['nw', 'ne', 'se', 'sw']) {
    const handle = document.createElement('div')
    handle.className = 'handle ' + pos
    handle.dataset.handle = pos
    inner.appendChild(handle)
  }

  el.appendChild(inner)
  world.appendChild(el)

  const it = {
    id: data.id || uid++,
    type: 'text',
    path: data.path || '',
    x: data.x || 0,
    y: data.y || 0,
    w: data.w || 320,
    h: data.h || 40,
    rot: 0,
    z: data.z || ++topZ,
    sized: true,
    pinned: false,
    missing: false,
    hidden: false,
    folder: null,
    posSet: true,
    text: data.text || '',
    fontSize: data.fontSize || 28,
    color: data.color || '#ffffff',
    editing: false,
    el,
    media: null,
    box
  }
  uid = Math.max(uid, it.id + 1)

  el.__item = it
  state.items.push(it)
  topZ = Math.max(topZ, it.z)
  layout(it)
  measureText(it)

  box.addEventListener('input', () => {
    it.text = box.innerText
    measureText(it)
  })
  box.addEventListener('blur', e => commitTextEdit(it, !!e.relatedTarget?.closest('#textbar')))
  box.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      box.blur()
    }
  })

  el.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    startTextEdit(it)
  })

  return it
}

function measureText(it) {
  if (!it || it.type !== 'text') return
  it.h = Math.max(18, it.el.offsetHeight)
}

function setTextSize(it, size) {
  if (!it || it.type !== 'text' || !Number.isFinite(Number(size))) return
  it.fontSize = Math.min(400, Math.max(8, Number(size)))
  textStyle.fontSize = it.fontSize
  it.box.style.fontSize = it.fontSize + 'px'
  measureText(it)
  refreshTextUI()
}

function setTextColor(it, color) {
  if (!it || it.type !== 'text' || !/^#[\da-f]{6}$/i.test(color)) return
  it.color = color
  textStyle.color = color
  it.box.style.color = color
  refreshTextUI()
}

function startTextEdit(it) {
  if (!it || it.type !== 'text') return
  it.editing = true
  it.el.classList.add('editing')
  it.box.focus()
  const range = document.createRange()
  range.selectNodeContents(it.box)
  range.collapse(false)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
}

function commitTextEdit(it, keepEmpty = false) {
  if (!it || !it.editing) return
  it.editing = false
  it.el.classList.remove('editing')
  const text = it.box.innerText.replace(/\u00a0/g, ' ').replace(/\n+$/, '')
  it.text = text
  if (!text.trim() && !keepEmpty) {
    removeItem(it)
    return
  }
  if (it.box.innerText !== text) it.box.textContent = text
  measureText(it)
}

function commitAllTextEdits() {
  for (const it of [...state.items]) {
    if (it.type === 'text') {
      if (it.editing) it.box.blur()
      else if (!it.text.trim()) removeItem(it)
    }
    if (it.type === 'folder' && it.nameEl.isContentEditable) it.nameEl.blur()
  }
}

function createTextAt(clientX, clientY) {
  const p = screenToWorld(clientX, clientY)
  setTool('select')
  const it = createTextItem({ x: p.x, y: p.y - 18, w: 320, z: ++topZ, ...textStyle })
  selectOnly(it, false)
  startTextEdit(it)
  return it
}

/* --------------------------------------------------------------------------
   Ink strokes
   -------------------------------------------------------------------------- */

function strokeD(points) {
  if (!points.length) return ''
  if (points.length === 1) {
    const [x, y] = points[0]
    return `M ${x} ${y} l 0.01 0`
  }
  let d = `M ${points[0][0]} ${points[0][1]}`
  for (let i = 1; i < points.length - 1; i++) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[i + 1]
    d += ` Q ${x1} ${y1} ${(x1 + x2) / 2} ${(y1 + y2) / 2}`
  }
  const last = points[points.length - 1]
  d += ` L ${last[0]} ${last[1]}`
  return d
}

function strokeElement(stroke) {
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('stroke', stroke.color)
  path.setAttribute('stroke-width', String(stroke.width))
  path.setAttribute('d', strokeD(stroke.points))
  inkSvg.appendChild(path)
  stroke.el = path
  return path
}

function startStroke(e) {
  const p = screenToWorld(e.clientX, e.clientY)
  const stroke = {
    color: state.ink.color,
    width: state.ink.width,
    points: [[p.x, p.y]]
  }
  strokeElement(stroke)

  const move = (ev) => {
    const q = screenToWorld(ev.clientX, ev.clientY)
    const last = stroke.points[stroke.points.length - 1]
    if (Math.hypot(q.x - last[0], q.y - last[1]) < 1.2 / state.cam.zoom) return
    stroke.points.push([q.x, q.y])
    stroke.el.setAttribute('d', strokeD(stroke.points))
  }
  const up = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    strokes.push(stroke)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

function undoStroke() {
  const s = strokes.pop()
  if (!s) {
    toast('没有可撤销的笔迹')
    return
  }
  s.el.remove()
}

function clearInk() {
  for (const s of strokes) if (s.el) s.el.remove()
  strokes.length = 0
  while (inkSvg.firstChild) inkSvg.removeChild(inkSvg.firstChild)
}

function loadInk(list) {
  clearInk()
  for (const d of list || []) {
    if (!d || !Array.isArray(d.p) || !d.p.length) continue
    const stroke = {
      color: d.c || '#ffffff',
      width: Number(d.w) || 5,
      points: d.p.map((pt) => [Number(pt[0]) || 0, Number(pt[1]) || 0])
    }
    strokeElement(stroke)
    strokes.push(stroke)
  }
}

/* --------------------------------------------------------------------------
   Snapshots onto the board
   -------------------------------------------------------------------------- */

let pastingClipboard = false
async function pasteClipboardImage() {
  if (pastingClipboard || window.RefSettings?.isOpen() || window.FullView?.isOpen() || window.PanoView?.isOpen() || window.ColorPicker?.isPicking() || document.querySelector('dialog[open]')) return
  const boardItems = state.items
  const center = viewportCenterWorld()
  pastingClipboard = true
  try {
    const file = await window.api.pasteImage()
    if (state.items !== boardItems) return
    if (!file) { toast('剪贴板里没有图片，请先截图或复制图片'); return }
    const size = await probeSize(file)
    if (state.items !== boardItems) return
    if (!size || !size.w || !size.h) throw new Error('无法加载剪贴板图片')
    const scale = Math.min(1, 760/size.w, 520/size.h, Math.max(1,viewport.clientWidth-80)/state.cam.zoom/size.w, Math.max(1,viewport.clientHeight-80)/state.cam.zoom/size.h)
    const w = size.w*scale, h = size.h*scale
    const it = createItem({type:'image',path:file,x:center.x-w/2,y:center.y-h/2,w,h,z:++topZ})
    it.sized = true
    layout(it)
    selectOnly(it, false)
    refreshEmptyHint()
    toast('已粘贴剪贴板图片')
  } catch (err) { if (state.items === boardItems) toast('粘贴失败：'+err.message) }
  finally { pastingClipboard = false }
}

async function addSnapshot(dataUrl, source, aspect, label) {
  let saved = null
  try {
    saved = await window.api.saveCapture(dataUrl, label)
  } catch (err) {
    toast('保存图片失败：' + (err && err.message ? err.message : '未知错误'))
    return
  }
  if (!saved) return

  const w = Math.min(760, Math.max(240, source.w || 420))
  const ar = aspect > 0 ? aspect : 16 / 9
  const h = w / ar

  // Prefer the right neighbour; drop below the source when that leaves the view
  const r = viewport.getBoundingClientRect()
  const br = screenToWorld(r.right, r.bottom)
  let x = source.x + (source.w || 0) + 24
  let y = source.y
  if (x + w > br.x) {
    x = source.x
    y = source.y + Math.max(source.h || 0, 180) + 24
  }

  const it = createItem({
    type: 'image',
    path: saved,
    x,
    y,
    w,
    h,
    z: ++topZ
  })
  it.sized = true
  layout(it)
  selectOnly(it, false)
  revealItem(it)
  toast('已放到画布')
}

// Pan (without changing zoom) just enough to bring an item into view
function revealItem(it) {
  if (!it) return
  const r = viewport.getBoundingClientRect()
  const tl = screenToWorld(r.left, r.top)
  const br = screenToWorld(r.right, r.bottom)
  const pad = 28 / state.cam.zoom
  let dx = 0
  let dy = 0
  if (it.x + it.w > br.x - pad) dx = (br.x - pad) - (it.x + it.w)
  if (it.x < tl.x + pad) dx = (tl.x + pad) - it.x
  if (it.y + it.h > br.y - pad) dy = (br.y - pad) - (it.y + it.h)
  if (it.y < tl.y + pad) dy = (tl.y + pad) - it.y
  if (!dx && !dy) return
  state.cam.x += dx * state.cam.zoom
  state.cam.y += dy * state.cam.zoom
  applyCamera()
}

function grabVideoFrame(it) {
  if (!it || it.type !== 'video') return
  const v = it.media
  if (!v || !v.videoWidth) {
    toast('这一帧还没准备好')
    return
  }
  const c = window.FrameScale.render(v, Number($('#vb-grab-scale').value))
  let url = null
  try {
    url = c.toDataURL('image/png')
  } catch (err) {
    toast('截帧失败')
    return
  }
  addSnapshot(url, it, v.videoWidth / v.videoHeight, 'frame')
}

function attachPanoBadge(it) {
  if (it.pano || !['image', 'video'].includes(it.type)) return
  it.pano = true
  const badge = document.createElement('button')
  badge.className = 'pano-badge is360'
  badge.textContent = '360'
  badge.title = '全景查看（双击 / 右键菜单）'
  badge.addEventListener('pointerdown', (e) => e.stopPropagation())
  badge.addEventListener('click', (e) => {
    e.stopPropagation()
    openPanorama(it)
  })
  it.el.firstElementChild.appendChild(badge)
  it.badge = badge
}

async function updatePanoramaBadge(it) {
  if (it.hidden || it.disposed) return
  const request = (it.panoRequest || 0) + 1
  it.panoRequest = request
  const metadata = await window.api.panoramaInfo(it.path)
  if (it.hidden || it.disposed || request !== it.panoRequest) return
  if (BoardCore.isPanorama(it.natW, it.natH, metadata)) attachPanoBadge(it)
  else { it.pano = false; it.badge?.remove(); it.badge = null }
}

async function openPanorama(it, force = false) {
  if (!it || !['image','video'].includes(it.type)) return
  if (!it.pano && !force) {
    toast('这份素材未识别为全景，可从右键菜单手动打开')
    return
  }
  if (!window.PanoView) return
  if (it.type === 'video') {
    const options={time:it.media.currentTime,muted:it.media.muted,rate:it.media.playbackRate}
    it.media.pause()
    try { await window.PanoVideo.open(it.path,options) }
    catch(e) { toast('全景视频加载失败：'+e.message) }
    return
  }
  // HEIC has no native decoder; hand the viewer the already-decoded blob when
  // the board has one, otherwise let it decode through the same IPC path.
  window.PanoView.open(it.path, it.heicUrl || null)
}

/* --------------------------------------------------------------------------
   Folders
   A folder is a board item that owns other items. Collapsed means its
   contents are detached from the DOM and have no media src, so nothing is
   decoded or kept in GPU memory until the folder is opened.
   -------------------------------------------------------------------------- */

const FOLDER_GLYPH = 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'

function createFolderItem(data) {
  const el = document.createElement('div')
  el.className = 'item folder'
  el.dataset.id = String(data.id || uid)

  const inner = document.createElement('div')
  inner.className = 'inner'

  const card = document.createElement('div')
  card.className = 'folder-card'

  const head = document.createElement('div')
  head.className = 'folder-head'

  const glyph = document.createElementNS(SVG_NS, 'svg')
  glyph.setAttribute('class', 'folder-glyph')
  glyph.setAttribute('viewBox', '0 0 24 24')
  glyph.setAttribute('aria-hidden', 'true')
  const glyphPath = document.createElementNS(SVG_NS, 'path')
  glyphPath.setAttribute('d', FOLDER_GLYPH)
  glyph.appendChild(glyphPath)

  const count = document.createElement('span')
  count.className = 'folder-count'
  count.textContent = '0'

  head.appendChild(glyph)
  head.appendChild(count)

  const nameEl = document.createElement('div')
  nameEl.className = 'folder-name'
  nameEl.spellcheck = false
  nameEl.textContent = data.name || '新建文件夹'
  nameEl.title = '双击重命名文件夹'

  const meta = document.createElement('div')
  meta.className = 'folder-meta'

  card.appendChild(head)
  card.appendChild(nameEl)
  card.appendChild(meta)

  for (const pos of ['nw', 'ne', 'se', 'sw']) {
    const handle = document.createElement('div')
    handle.className = 'handle ' + pos
    handle.dataset.handle = pos
    inner.appendChild(handle)
  }

  inner.insertBefore(card, inner.firstChild)
  el.appendChild(inner)
  world.appendChild(el)

  const it = {
    id: data.id || uid++,
    type: 'folder',
    path: '',
    name: String(data.name || '新建文件夹'),
    open: !!data.open,
    children: [],
    x: data.x || 0,
    y: data.y || 0,
    w: data.w || FOLDER_W,
    h: data.h || FOLDER_H,
    rot: 0,
    z: data.z || ++topZ,
    sized: true,
    hidden: false,
    folder: null,
    posSet: true,
    el,
    media: null,
    nameEl,
    countEl: count,
    metaEl: meta,
    glyphEl: glyph
  }
  uid = Math.max(uid, it.id + 1)

  el.__item = it
  state.items.push(it)
  topZ = Math.max(topZ, it.z)
  layout(it)
  updateFolderMeta(it)

  nameEl.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    startFolderRename(it)
  })

  return it
}

function updateFolderMeta(f) {
  if (!f || f.type !== 'folder') return
  f.nameEl.title = f.name+' · 双击重命名'
  const kids = f.children.filter((k) => k && state.items.includes(k))
  if (kids.length !== f.children.length) f.children = kids
  f.countEl.textContent = String(kids.length)
  if (!kids.length) f.metaEl.textContent = '拖素材进来'
  else if (f.open) f.metaEl.textContent = `已展开 ${kids.length} 个素材`
  else f.metaEl.textContent = `${kids.length} 个素材 · 点击展开`
  f.el.classList.toggle('open', !!f.open)
}

// Detach without keeping a decoded frame or a network reader alive
function hideItem(it) {
  if (!it || it.hidden) return
  it.hidden = true
  it.panoRequest = (it.panoRequest || 0) + 1
  it.resolveReady?.()
  if (it.media) {
    if (it.type === 'video') {
      it.videoTime = Number.isFinite(it.media.currentTime) ? it.media.currentTime : (it.videoTime || 0)
      it.videoHasTime = true
      try { it.media.pause() } catch {}
    }
    try {
      it.media.removeAttribute('src')
      if (it.type === 'video') it.media.load()
    } catch {}
  }
  releaseHeic(it)
  it.el.remove()
  if (state.sel.has(it)) {
    state.sel.delete(it)
    it.el.classList.remove('selected')
  }
}

function showItem(it) {
  if (!it || !it.hidden) return
  it.hidden = false
  if (!world.contains(it.el)) world.appendChild(it.el)
  if (it.media && !it.media.getAttribute('src')) {
    loadMedia(it)
  }
  layout(it)
}

function folderAt(clientX, clientY) {
  const p = screenToWorld(clientX, clientY)
  const list = state.items
    .filter((it) => it.type === 'folder' && !it.hidden)
    .sort((a, b) => b.z - a.z)
  for (const f of list) {
    if (p.x >= f.x && p.x <= f.x + f.w && p.y >= f.y && p.y <= f.y + f.h) return f
    if (f.el.classList.contains('folder-compact')) {
      for (const node of [f.glyphEl, f.nameEl]) {
        const r=node.getBoundingClientRect()
        if(clientX>=r.left && clientX<=r.right && clientY>=r.top && clientY<=r.bottom)return f
      }
    }
  }
  return null
}

function addToFolder(f, it) {
  if (!f || f.type !== 'folder' || !it || it === f) return false
  if (it.type === 'folder') return false
  if (it.folder === f) return false
  if (it.folder) removeFromFolder(it)
  it.folder = f
  f.children.push(it)
  if (f.open) {
    it.posSet = false
    layoutFolderChildren(f)
    showItem(it)
  } else {
    hideItem(it)
  }
  updateFolderMeta(f)
  return true
}

function removeFromFolder(it) {
  const f = it && it.folder
  if (!f) return
  const i = f.children.indexOf(it)
  if (i >= 0) f.children.splice(i, 1)
  it.folder = null
  updateFolderMeta(f)
}

// First slot to the right of the folder, wrapping like the drop flow
function placeChild(f, it, cursor) {
  if (it.posSet && !cursor) return
  const startX = f.x + f.w + 28
  const startY = f.y
  const limit = Math.max(760, viewport.clientWidth / Math.max(0.2, state.cam.zoom))
  const c = cursor || { x: startX, y: startY, rowH: 0 }
  if (c.x > startX && c.x + it.w > startX + limit) {
    c.x = startX
    c.y += c.rowH + 16
    c.rowH = 0
  }
  it.x = c.x
  it.y = c.y
  it.posSet = true
  layout(it)
  c.x += it.w + 16
  c.rowH = Math.max(c.rowH, it.h)
  return c
}

function layoutFolderChildren(f) {
  const kids = f.children.filter((k) => k && state.items.includes(k))
  let cursor = { x: f.x + f.w + 28, y: f.y, rowH: 0 }
  const placed = kids.filter(k => k.posSet)
  if (placed.length) cursor.y = Math.max(...placed.map(k => k.y + k.h)) + 16
  for (const k of kids) {
    if (k.posSet) continue
    cursor = placeChild(f, k, cursor)
  }
}

function openFolder(f) {
  if (!f || f.type !== 'folder') return
  f.open = true
  const unsized=f.children.filter(k=>k&&!k.sized&&k.media)
  layoutFolderChildren(f)
  for (const k of f.children) if (k) showItem(k)
  const initial=unsized.map(it=>({it,x:it.x,y:it.y}))
  Promise.all(unsized.map(it=>it.ready)).then(()=>{
    if(!f.open||!state.items.includes(f)||!initial.length)return
    if(initial.some(({it,x,y})=>it.disposed||it.hidden||it.folder!==f||it.x!==x||it.y!==y))return
    for(const {it} of initial)it.posSet=false
    layoutFolderChildren(f)
  })
  updateFolderMeta(f)
  refreshEmptyHint()
}

function closeFolder(f) {
  if (!f || f.type !== 'folder') return
  f.open = false
  for (const k of f.children) if (k) hideItem(k)
  updateFolderMeta(f)
  refreshVideoUI()
  refreshEmptyHint()
}

function toggleFolder(f) {
  if (!f || f.type !== 'folder') return
  if (!f.children.length) {
    toast('文件夹是空的，把素材拖进来')
    return
  }
  if (f.open) {
    closeFolder(f)
    toast(`已收起 ${f.children.length} 个素材`)
  } else {
    openFolder(f)
    toast(`已展开 ${f.children.length} 个素材`)
  }
}

function startFolderRename(f) {
  const el = f.nameEl
  if (!el || el.isContentEditable) return
  const prev = f.name
  el.contentEditable = 'true'
  el.focus()

  const range = document.createRange()
  range.selectNodeContents(el)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)

  const finish = (commit) => {
    el.removeEventListener('blur', onBlur)
    el.removeEventListener('keydown', onKey)
    el.contentEditable = 'false'
    const text = el.textContent.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
    if (commit && text) {
      f.name = text.slice(0,120)
      el.textContent = f.name
    } else {
      el.textContent = prev
    }
    el.title = f.name+' · 双击重命名'
    updateFolderScale(f)
  }
  const onBlur = () => finish(true)
  const onKey = (e) => {
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      el.blur()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      finish(false)
      el.blur()
    }
  }
  el.addEventListener('blur', onBlur)
  el.addEventListener('keydown', onKey)
}

function newFolder(at) {
  commitAllTextEdits()
  const p = at || viewportCenterWorld()
  const f = createFolderItem({
    x: Math.round(p.x - FOLDER_W / 2),
    y: Math.round(p.y - FOLDER_H / 2),
    w: FOLDER_W,
    h: FOLDER_H,
    z: ++topZ
  })
  selectOnly(f, false)
  startFolderRename(f)
  refreshEmptyHint()
  return f
}

function visibleItems() {
  return state.items.filter((it) => !it.hidden)
}

function bindVideoProgress(it, bar) {
  const seekTo = (clientX) => {
    const rect = bar.getBoundingClientRect()
    if (!rect.width) return
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    const duration = it.media.duration
    if (isFinite(duration) && duration > 0) {
      it.media.currentTime = ratio * duration
      if (it.vfill) it.vfill.style.width = (ratio * 100) + '%'
    }
  }

  bar.addEventListener('pointerdown', (e) => {
    e.stopPropagation()
    e.preventDefault()
    bar.setPointerCapture(e.pointerId)
    seekTo(e.clientX)

    const move = (ev) => seekTo(ev.clientX)
    const up = () => {
      bar.removeEventListener('pointermove', move)
      bar.removeEventListener('pointerup', up)
      refreshVideoUI()
    }
    bar.addEventListener('pointermove', move)
    bar.addEventListener('pointerup', up)
  })
}

function togglePlay(it) {
  if (!it || it.type !== 'video') return
  if (it.media.paused) safePlay(it.media)
  else it.media.pause()
  refreshVideoUI()
}

// Lay a batch out left-to-right using real sizes so wide items never overlap
function flowPlace(list, start) {
  const limit = Math.max(820, (viewport.clientWidth - 120) / Math.max(0.2, state.cam.zoom))
  let x = start.x
  let y = start.y
  let rowH = 0
  for (const it of list) {
    if (x > start.x && x + it.w > start.x + limit) {
      x = start.x
      y += rowH + 16
      rowH = 0
    }
    it.x = x
    it.y = y
    layout(it)
    x += it.w + 16
    rowH = Math.max(rowH, it.h)
  }
}

function addPaths(paths, at) {
  if (!paths || !paths.length) return
  const wasEmpty = state.items.length === 0
  const start = at || viewportCenterWorld()
  const added = []
  const batch = new Set(paths.map(p=>p.toLowerCase()))
  for (const p of paths) {
    if (/_10_[^\\/]+\.insv$/i.test(p) && batch.has(p.replace(/_10_([^\\/]+\.insv)$/i,'_00_$1').toLowerCase())) continue
    const kind = mediaKind(p)
    if (!kind) {
      toast(`不支持的文件：${basename(p)}`)
      continue
    }
    const it = createItem({
      type: kind,
      path: p,
      x: start.x,
      y: start.y,
      z: ++topZ
    })
    it.z = topZ
    layout(it)
    added.push(it)
  }
  refreshEmptyHint()

  if (!added.length) return

  // Sizes are only known after the media decodes; re-flow once they are
  flowPlace(added, start)
  const initial = added.map(it => ({ it, x: it.x, y: it.y }))
  Promise.all(added.map(it => new Promise(resolve => {
    const timer = setTimeout(resolve, 15000)
    it.ready.then(() => { clearTimeout(timer); resolve() })
  })))
    .then(() => {
      const live = initial.filter(({ it, x, y }) => !it.disposed && !it.folder && it.x === x && it.y === y).map(e => e.it)
      // Reflow only an untouched batch; never undo a user's drag or grouping.
      if (live.length === added.length) {
        flowPlace(live, start)
        if (wasEmpty && !at) fitItems(live)
      }
    })

  // Dropped files stay where they land; files added without a position
  // (dialog / command line) are framed once their natural size is known.

}

// Read intrinsic dimensions without keeping the element around: a file dropped
// into a closed folder never gets decoded by the board itself.
// Every branch settles at most once and always within a few seconds — a probe
// that never fires would stall the whole drop loop (it is awaited per file).
async function probeSize(filePath) {
  try { await window.api.permitMedia(filePath) } catch { return null }
  return new Promise((resolve) => {
    const kind = mediaKind(filePath)
    if (isHeic(filePath)) {
      window.api.heicBlob(filePath)
        .then(blob => createImageBitmap(blob))
        .then(image => {
          resolve({ w: image.width, h: image.height })
          image.close()
        })
        .catch(() => resolve(null))
      return
    }

    let settled = false
    let timer = 0
    const settle = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }
    timer = setTimeout(() => settle(null), 8000)

    if (kind === 'video') {
      const v = document.createElement('video')
      v.preload = 'metadata'
      v.muted = true
      const done = (val) => {
        try {
          v.removeAttribute('src')
          v.load()
        } catch {}
        settle(val)
      }
      v.onloadedmetadata = () => done({ w: v.videoWidth, h: v.videoHeight })
      v.onerror = () => done(null)
      v.src = toFileURL(filePath)
      return
    }
    const img = new Image()
    img.onload = () => settle({ w: img.naturalWidth, h: img.naturalHeight })
    img.onerror = () => settle(null)
    img.src = toFileURL(filePath)
  })
}

async function addPathsToFolder(f, paths) {
  if (!f || f.type !== 'folder' || !paths || !paths.length) return
  let n = 0
  for (const p of paths) {
    const kind = mediaKind(p)
    if (!kind) {
      toast(`不支持的文件：${basename(p)}`)
      continue
    }
    const size = f.open ? await probeSize(p) : null
    if (!state.items.includes(f)) return
    let w = 320
    let h = 200
    if (size && size.w && size.h) {
      const s = size.w > MAX_INITIAL_WIDTH ? MAX_INITIAL_WIDTH / size.w : 1
      w = Math.round(size.w * s)
      h = Math.round(size.h * s)
    }
    const it = createItem({
      type: kind,
      path: p,
      x: f.x,
      y: f.y,
      ...(size ? {w,h} : {}),
      z: ++topZ,
      defer: true
    })
    it.sized = !!size
    it.posSet = false
    it.natW = size ? size.w : null
    it.natH = size ? size.h : null
    addToFolder(f, it)
    n++
  }
  if (n) {
    toast(`已放入「${f.name}」${n} 个素材`)
    refreshEmptyHint()
  }
}

function refreshEmptyHint() {
  emptyHint.classList.toggle('hidden', state.items.some((it) => !it.hidden))
}

/* --------------------------------------------------------------------------
   Selection
   -------------------------------------------------------------------------- */

function clearSelectionVisual() {
  for (const it of state.sel) it.el.classList.remove('selected')
  state.sel.clear()
}

function selectOnly(item, additive = false) {
  if (!additive) clearSelectionVisual()
  if (!item) {
    refreshVideoUI()
    return
  }
  if (additive && state.sel.has(item)) {
    state.sel.delete(item)
    item.el.classList.remove('selected')
  } else {
    state.sel.add(item)
    item.el.classList.add('selected')
    bringToFront(item)
  }
  refreshVideoUI()
}

function selectMany(list, additive = false) {
  if (!additive) clearSelectionVisual()
  for (const it of list) {
    state.sel.add(it)
    it.el.classList.add('selected')
  }
  refreshVideoUI()
}

function removeItem(it) {
  if (!it || it.disposed) return
  it.disposed = true
  it.resolveReady?.()

  // Deleting a folder releases its contents back onto the board
  if (it.type === 'folder') {
    const kids = it.children.slice()
    it.children.length = 0
    const orphans = kids.filter((k) => k && state.items.includes(k))
    let cursor = { x: it.x, y: it.y + it.h + 24, rowH: 0 }
    for (const k of orphans) {
      k.folder = null
      if (!k.posSet) {
        cursor = placeChild(it, k, cursor)
        k.posSet = true
      }
      if (k.hidden) showItem(k)
    }
  }

  if (it.folder) removeFromFolder(it)
  releaseHeic(it)

  if (it.type === 'video' && it.media) {
    try { it.media.pause() } catch {}
    it.media.removeAttribute('src')
    it.media.load()
  }
  it.el.remove()
  const i = state.items.indexOf(it)
  if (i >= 0) state.items.splice(i, 1)
  state.sel.delete(it)
  refreshVideoUI()
  refreshEmptyHint()
}

function deleteSelection() {
  for (const it of [...state.sel]) removeItem(it)
  state.sel.clear()
  refreshVideoUI()
  refreshEmptyHint()
}

/* --------------------------------------------------------------------------
   Pointer interactions
   -------------------------------------------------------------------------- */

let drag = null

function startPan(e) {
  document.body.classList.add('panning')
  const ox = state.cam.x
  const oy = state.cam.y
  const sx = e.clientX
  const sy = e.clientY
  const move = (ev) => {
    state.cam.x = ox + (ev.clientX - sx)
    state.cam.y = oy + (ev.clientY - sy)
    applyCamera()
  }
  const up = () => {
    document.body.classList.remove('panning')
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
  }
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

function startMove(e, clickedItem) {
  const origin = screenToWorld(e.clientX, e.clientY)
  const sx = e.clientX
  const sy = e.clientY

  // An open folder carries its contents along when it is dragged
  const moving = new Set(state.sel)
  for (const it of state.sel) {
    if (it.type === 'folder') {
      for (const k of it.children) if (k && (!k.hidden || k.posSet)) moving.add(k)
    }
  }

  const targets = [...moving].map((it) => ({ it, x: it.x, y: it.y }))
  const movers = [...state.sel].filter((it) => it.type !== 'folder')
  let moved = false
  let dropTarget = null

  const markFolder = (f) => {
    if (dropTarget === f) return
    if (dropTarget) dropTarget.el.classList.remove('drop-target')
    dropTarget = f
    if (dropTarget) dropTarget.el.classList.add('drop-target')
  }

  const move = (ev) => {
    if (!moved && (Math.abs(ev.clientX - sx) > 3 || Math.abs(ev.clientY - sy) > 3)) {
      moved = true
    }
    if (!moved) return
    const now = screenToWorld(ev.clientX, ev.clientY)
    const dx = now.x - origin.x
    const dy = now.y - origin.y
    for (const t of targets) {
      t.it.x = t.x + dx
      t.it.y = t.y + dy
      layout(t.it)
    }
    // While dragging media, highlight the folder it would land in
    if (movers.length && ![...state.sel].some((it) => it.type === 'folder')) {
      const f = folderAt(ev.clientX, ev.clientY)
      markFolder(f && !movers.includes(f) ? f : null)
    }
  }

  const up = (ev) => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    const folder = dropTarget
    markFolder(null)

    if (moved && folder && movers.length) {
      let n = 0
      for (const it of movers) if (addToFolder(folder, it)) n++
      if (n) {
        toast(`已放入「${folder.name}」${folder.open ? '' : '，点击文件夹展开'}`)
        refreshEmptyHint()
      }
      return
    }

    // A click (no drag) on a folder opens or closes it
    if (!moved && clickedItem && clickedItem.type === 'folder' && !ev.shiftKey && !ev.ctrlKey && !e.target.closest('.folder-name')) {
      toggleFolder(clickedItem)
    }
  }
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

function startResize(e, it, pos) {
  const start = screenToWorld(e.clientX, e.clientY)
  const o = { x: it.x, y: it.y, w: it.w, h: it.h, ratio: it.w / it.h, fontSize: it.fontSize }

  const anchors = {
    se: [o.x, o.y],
    nw: [o.x + o.w, o.y + o.h],
    ne: [o.x, o.y + o.h],
    sw: [o.x + o.w, o.y]
  }
  const [ax, ay] = anchors[pos]

  const move = (ev) => {
    const now = screenToWorld(ev.clientX, ev.clientY)
    let w = Math.max(24, Math.abs(now.x - ax))
    let h = Math.max(24, Math.abs(now.y - ay))

    // Proportional by default; hold Alt for free resize
    if (!ev.altKey) {
      if (w / h > o.ratio) w = h * o.ratio
      else h = w / o.ratio
    }

    it.w = w
    it.h = h

    if (pos === 'se') { it.x = ax; it.y = ay }
    else if (pos === 'nw') { it.x = ax - w; it.y = ay - h }
    else if (pos === 'ne') { it.x = ax; it.y = ay - h }
    else { it.x = ax - w; it.y = ay }

    if(it.type==='text'&&!ev.altKey)setTextSize(it,o.fontSize*w/o.w)
    layout(it)
    if (it.type === 'text') measureText(it)
  }

  const up = () => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
  }
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
  void start
}

function startMarquee(e) {
  document.body.classList.add('marquee')
  const sx = e.clientX
  const sy = e.clientY
  selbox.classList.add('active')

  const move = (ev) => {
    const x1 = Math.min(sx, ev.clientX)
    const y1 = Math.min(sy, ev.clientY)
    const x2 = Math.max(sx, ev.clientX)
    const y2 = Math.max(sy, ev.clientY)
    selbox.style.left = x1 + 'px'
    selbox.style.top = y1 + 'px'
    selbox.style.width = (x2 - x1) + 'px'
    selbox.style.height = (y2 - y1) + 'px'
  }

  const up = (ev) => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    selbox.classList.remove('active')
    document.body.classList.remove('marquee')

    const x1 = Math.min(sx, ev.clientX)
    const y1 = Math.min(sy, ev.clientY)
    const x2 = Math.max(sx, ev.clientX)
    const y2 = Math.max(sy, ev.clientY)

    if (x2 - x1 < 3 && y2 - y1 < 3) return

    const a = screenToWorld(x1, y1)
    const b = screenToWorld(x2, y2)
    const hits = state.items.filter((it) =>
      !it.hidden &&
      !(it.x > b.x || it.x + it.w < a.x || it.y > b.y || it.y + it.h < a.y)
    )
    selectMany(hits, ev.shiftKey || ev.ctrlKey)
  }

  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

viewport.addEventListener('mousedown', (e) => {
  ctxmenu.classList.add('hidden')

  // The inline video progress bar owns its own pointer gestures
  if (e.target.closest('.vprogress, button')) return

  // While a text box is being edited, clicks belong to the caret
  if (e.target.closest('.textbox')) return

  // Same for a folder name that is being renamed
  if (e.target.isContentEditable) return

  // Anywhere else on the board ends the current text edit
  commitAllTextEdits()

  if (e.button === 1 || (e.button === 0 && state.spaceDown)) {
    e.preventDefault()
    startPan(e)
    return
  }
  if (e.button !== 0) return

  if (state.tool === 'anchor') {
    e.preventDefault()
    const it = e.target.closest('.item')?.__item
    if (it && ['image', 'video'].includes(it.type)) {
      it.anchor = BoardCore.anchorFromWorld(it, screenToWorld(e.clientX, e.clientY))
      refreshItemMarks(it)
      toast('已标记锚点，可继续标记；Esc 返回选择')
    }
    return
  }
  if (state.tool === 'pen') {
    e.preventDefault()
    startStroke(e)
    return
  }
  if (state.tool === 'text') {
    e.preventDefault()
    createTextAt(e.clientX, e.clientY)
    return
  }
  if (state.tool === 'ocr') {
    e.preventDefault()
    startOcrSelect(e)
    return
  }

  const itemEl = e.target.closest('.item')
  const handleEl = e.target.closest('.handle')

  if (itemEl && handleEl) {
    const it = itemEl.__item
    if (!state.sel.has(it)) selectOnly(it, false)
    startResize(e, it, handleEl.dataset.handle)
    return
  }

  if (itemEl) {
    const it = itemEl.__item
    const additive = e.shiftKey || e.ctrlKey
    if (additive) selectOnly(it, true)
    else if (!state.sel.has(it)) selectOnly(it, false)
    else bringToFront(it)
    if (state.sel.has(it)) startMove(e, it)
    return
  }

  selectOnly(null, false)
  startMarquee(e)
})

// Wheel: zoom / rotate / scale selection
viewport.addEventListener('wheel', (e) => {
  e.preventDefault()

  if (e.altKey && state.sel.size) {
    const delta = Math.sign(e.deltaY) * 2
    for (const it of state.sel) {
      it.rot += delta
      layout(it)
    }
    return
  }

  if (e.shiftKey && state.sel.size) {
    const f = Math.exp(-e.deltaY * 0.0015)
    for (const it of state.sel) {
      if (it.type === 'text') {
        setTextSize(it, it.fontSize * f)
        layout(it)
        continue
      }
      it.w = Math.max(16, it.w * f)
      it.h = Math.max(16, it.h * f)
      layout(it)
    }
    return
  }

  zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015))
}, { passive: false })

/* --------------------------------------------------------------------------
   Drag & drop
   -------------------------------------------------------------------------- */

let dragDepth = 0

window.addEventListener('dragenter', (e) => {
  e.preventDefault()
  dragDepth++
  document.body.classList.add('dragging')
})

window.addEventListener('dragover', (e) => {
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
})

window.addEventListener('dragleave', (e) => {
  e.preventDefault()
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) document.body.classList.remove('dragging')
})

let webDropTasks = 0
async function importWebDrop(payloads, at, folder) {
  const boardItems=state.items,valid=[],failures=[]
  webDropTasks++
  try {
    for (let i=0;i<payloads.length;i++) {
      if(state.items!==boardItems || (folder&&!state.items.includes(folder)))break
      toast(`正在导入网页图片 ${i+1} / ${payloads.length}…`)
      let saved
      try {
        const source=payloads[i]
        const payload=source.file?{bytes:new Uint8Array(await source.file.arrayBuffer())}:{url:source.url}
        saved=await window.api.saveWebImage(payload)
        if(state.items!==boardItems || (folder&&!state.items.includes(folder))){await window.api.discardWebImage(saved);break}
        const size=await probeSize(saved)
        if(!size)throw Error('图片数据无法解码，请改用复制图片后 Ctrl+V')
        valid.push(saved)
      }catch(error){failures.push(error.message);if(saved)await window.api.discardWebImage(saved).catch(()=>{})}
    }
    if(state.items!==boardItems || (folder&&!state.items.includes(folder))){for(const file of valid)await window.api.discardWebImage(file).catch(()=>{});return}
    if(valid.length){
      if(folder)await addPathsToFolder(folder,valid)
      else{const before=new Set(state.items);addPaths(valid,at);selectMany(state.items.filter(it=>!before.has(it)),false)}
      toast(`已导入 ${valid.length} 张网页图片`+(failures.length?`；${failures.length} 张失败，可尝试复制图片后 Ctrl+V`:''))
    }else if(failures.length)toast(failures[0])
  }finally{webDropTasks--}
}

window.addEventListener('drop', (e) => {
  e.preventDefault()
  dragDepth = 0
  document.body.classList.remove('dragging')

  if(window.RefSettings?.isOpen() || window.FullView?.isOpen() || window.PanoView?.isOpen() || window.ColorPicker?.isPicking() || document.querySelector('dialog[open]'))return

  const files = Array.from(e.dataTransfer ? e.dataTransfer.files : [])
  const paths = files
    .map((f) => {
      try { return window.api.getPathForFile(f) } catch { return '' }
    })
    .filter(Boolean)

  if (!paths.length) {
    const images=files.filter(f=>f.type.startsWith('image/')||/\.(png|jpe?g|gif|webp|avif|bmp|svg|heic|heif)$/i.test(f.name)).slice(0,DropSources.MAX_SOURCES)
    if(images.some(f=>f.size>64*1024*1024)){toast('网页图片超过 64 MB，请先保存到本地再导入');return}
    const sources=DropSources.collect({html:e.dataTransfer?.getData('text/html'),uri:e.dataTransfer?.getData('text/uri-list'),plain:e.dataTransfer?.getData('text/plain'),moz:e.dataTransfer?.getData('text/x-moz-url-data')||e.dataTransfer?.getData('text/x-moz-url')},document)
    const payloads=images.length?images.map(file=>({file})):sources.urls.map(url=>({url}))
    if(payloads.length)importWebDrop(payloads,screenToWorld(e.clientX,e.clientY),folderAt(e.clientX,e.clientY))
    else toast(sources.blob?'网页只提供临时图片地址，请复制图片后按 Ctrl+V':'没有可导入的图片，请直接拖动网页图片或复制图片后按 Ctrl+V')
    return
  }
  dropLocalPaths(paths, e.clientX, e.clientY)
})

function dropLocalPaths(paths, clientX, clientY) {
  dragDepth = 0
  document.body.classList.remove('dragging')
  if (window.RefSettings?.isOpen() || window.FullView?.isOpen() || window.PanoView?.isOpen() || window.ColorPicker?.isPicking() || document.querySelector('dialog[open]')) return
  const at = screenToWorld(clientX, clientY)
  if (paths.some(p => /\.(refboard|pur)$/i.test(p))) {
    handleIncomingPaths(paths, at)
    return
  }

  // Dropping onto a folder files it away instead of scattering it on the board
  const folder = folderAt(clientX, clientY)
  if (folder) {
    addPathsToFolder(folder, paths)
    return
  }

  addPaths(paths, at)
}

window.api.onNativeDrop(({ paths, web, x, y }) => {
  if (paths.length) {
    dropLocalPaths(paths, x, y)
    return
  }
  if (!web || window.RefSettings?.isOpen() || window.FullView?.isOpen() || window.PanoView?.isOpen() ||
      window.ColorPicker?.isPicking() || document.querySelector('dialog[open]')) return
  const sources = DropSources.collect(web, document)
  if (sources.urls.length) {
    importWebDrop(sources.urls.map(url => ({ url })), screenToWorld(x, y), folderAt(x, y))
  } else {
    toast('没有可导入的图片，请直接拖动网页图片或复制图片后按 Ctrl+V')
  }
})
window.api.onNativeDrag(active => document.body.classList.toggle('dragging', active))

/* --------------------------------------------------------------------------
   Arrange & align
   -------------------------------------------------------------------------- */

function boundsOf(list) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const it of list) {
    minX = Math.min(minX, it.x)
    minY = Math.min(minY, it.y)
    maxX = Math.max(maxX, it.x + it.w)
    maxY = Math.max(maxY, it.y + it.h)
  }
  return { minX, minY, maxX, maxY }
}

// Selection wins; with nothing selected the whole board is arranged.
// Contents of an expanded folder are not separate cells — they travel with
// their folder, so they are skipped here (an explicit selection still wins).
function arrangeTargets() {
  if (state.sel.size) return [...state.sel]
  return visibleItems().filter((it) => !(it.folder && it.folder.open))
}

function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), 'zh-Hans-CN', {
    numeric: true,
    sensitivity: 'base'
  })
}

function median(nums) {
  if (!nums.length) return 0
  const s = nums.slice().sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

// Intrinsic size under the same width cap used when an item is first added
function baseSize(it) {
  if (it.natW && it.natH) {
    const s = it.natW > MAX_INITIAL_WIDTH ? MAX_INITIAL_WIDTH / it.natW : 1
    return { w: it.natW * s, h: it.natH * s }
  }
  return { w: it.w, h: it.h }
}

// Move an item to an absolute spot. Folders carry their open contents along,
// exactly like dragging one does — otherwise arranging the board would leave
// the children of an expanded folder floating where they used to be.
function placeItem(it, x, y) {
  const dx = x - it.x
  const dy = y - it.y
  it.x = x
  it.y = y
  layout(it)
  if (it.type !== 'folder' || (!dx && !dy)) return
  for (const k of it.children) {
    if (!k || (k.hidden && !k.posSet)) continue
    k.x += dx
    k.y += dy
    layout(k)
  }
}

function ensureVisible(list) {
  if (!list.length) return
  const b = boundsOf(list)
  const r = viewport.getBoundingClientRect()
  const tl = screenToWorld(r.left, r.top)
  const br = screenToWorld(r.right, r.bottom)
  const margin = 24 / state.cam.zoom
  const inside =
    b.minX >= tl.x + margin &&
    b.minY >= tl.y + margin &&
    b.maxX <= br.x - margin &&
    b.maxY <= br.y - margin
  if (!inside) fitItems(list)
}

// PureRef-style grid: same cell size, aspect preserved, sorted by file name
function arrangeByName() {
  const list = arrangeTargets()
  if (list.length < 2) {
    toast('至少需要 2 个素材')
    return
  }

  const sorted = list
    .slice()
    .sort((a, b) => naturalCompare(basename(a.path), basename(b.path)))

  const before = boundsOf(list)

  // Cell size comes from the intrinsic size, so repeating "arrange" is stable
  // instead of shrinking the grid a little on every run.
  const bases = list.map(baseSize)
  const cellW = Math.min(1100, Math.max(140, median(bases.map((b) => b.w))))
  const cellH = Math.min(900, Math.max(100, median(bases.map((b) => b.h))))
  const gap = 16

  const vw = Math.max(1, viewport.clientWidth)
  const vh = Math.max(1, viewport.clientHeight)
  const vAspect = vw / vh

  let cols = Math.round(Math.sqrt(sorted.length * vAspect * (cellH / cellW)))
  cols = Math.min(sorted.length, Math.max(1, cols))
  const rows = Math.ceil(sorted.length / cols)

  const gridW = cols * cellW + (cols - 1) * gap
  const gridH = rows * cellH + (rows - 1) * gap
  const cx = (before.minX + before.maxX) / 2
  const cy = (before.minY + before.maxY) / 2
  const ox = cx - gridW / 2
  const oy = cy - gridH / 2

  sorted.forEach((it, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    if (it.type === 'text' || it.type === 'folder') {
      // Text and folders keep their own size, they only get placed in the cell
      if (it.type === 'text') measureText(it)
      placeItem(
        it,
        ox + col * (cellW + gap) + Math.max(0, (cellW - it.w) / 2),
        oy + row * (cellH + gap) + Math.max(0, (cellH - it.h) / 2)
      )
      return
    }
    const base = baseSize(it)
    const scale = Math.min(cellW / base.w, cellH / base.h)
    it.w = Math.max(16, base.w * scale)
    it.h = Math.max(16, base.h * scale)
    placeItem(
      it,
      ox + col * (cellW + gap) + (cellW - it.w) / 2,
      oy + row * (cellH + gap) + (cellH - it.h) / 2
    )
  })

  ensureVisible(sorted)
  toast(`已按名称排布 ${sorted.length} 个素材`)
}

function alignItems(mode) {
  const list = arrangeTargets()
  if (list.length < 2) {
    toast('至少需要 2 个素材')
    return
  }
  const b = boundsOf(list)
  const cx = (b.minX + b.maxX) / 2
  const cy = (b.minY + b.maxY) / 2

  for (const it of list) {
    let nx = it.x
    let ny = it.y
    if (mode === 'left') nx = b.minX
    else if (mode === 'right') nx = b.maxX - it.w
    else if (mode === 'top') ny = b.minY
    else if (mode === 'bottom') ny = b.maxY - it.h
    else if (mode === 'cx') nx = cx - it.w / 2
    else if (mode === 'cy') ny = cy - it.h / 2
    placeItem(it, nx, ny)
  }
  ensureVisible(list)
}

// Equal gaps between neighbours, outermost items stay put
function distributeItems(axis) {
  const list = arrangeTargets()
  if (list.length < 3) {
    toast('等距分布至少需要 3 个素材')
    return
  }

  if (axis === 'h') {
    list.sort((a, b) => (a.x + a.w / 2) - (b.x + b.w / 2))
    const first = list[0]
    const last = list[list.length - 1]
    const start = first.x + first.w
    const end = last.x
    const used = list.slice(1, -1).reduce((s, it) => s + it.w, 0)
    const gap = (end - start - used) / (list.length - 1)
    let cursor = start + gap
    for (let i = 1; i < list.length - 1; i++) {
      placeItem(list[i], cursor, list[i].y)
      cursor += list[i].w + gap
    }
  } else {
    list.sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2))
    const first = list[0]
    const last = list[list.length - 1]
    const start = first.y + first.h
    const end = last.y
    const used = list.slice(1, -1).reduce((s, it) => s + it.h, 0)
    const gap = (end - start - used) / (list.length - 1)
    let cursor = start + gap
    for (let i = 1; i < list.length - 1; i++) {
      placeItem(list[i], list[i].x, cursor)
      cursor += list[i].h + gap
    }
  }
  ensureVisible(list)
}

/* --------------------------------------------------------------------------
   Arrange panel
   -------------------------------------------------------------------------- */

const arrangePanel = $('#arrange-panel')

function showArrangePanel(anchor) {
  arrangePanel.classList.remove('hidden')
  const rect = arrangePanel.getBoundingClientRect()
  let x
  let y
  if (anchor && typeof anchor.x === 'number') {
    x = anchor.x
    y = anchor.y
  } else {
    const b = $('#btn-arrange').getBoundingClientRect()
    x = b.left
    y = b.bottom + 6
  }
  x = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))
  y = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))
  arrangePanel.style.left = x + 'px'
  arrangePanel.style.top = y + 'px'
}

function hideArrangePanel() {
  arrangePanel.classList.add('hidden')
}

function runArrangeAction(act) {
  switch (act) {
    case 'arrange-name': arrangeByName(); break
    case 'arrange-tag': arrangeByTag(); break
    case 'anchor-h': arrangeAnchors('h'); break
    case 'anchor-v': arrangeAnchors('v'); break
    case 'set-anchor': setTool('anchor'); toast('在图片中点击要对齐的位置，Esc 退出'); break
    case 'clear-anchor': for (const it of markTargets()) { it.anchor = null; refreshItemMarks(it) }; break
    case 'apply-tag': applyTag(false); break
    case 'clear-tag': applyTag(true); break
    case 'align-left': alignItems('left'); break
    case 'align-right': alignItems('right'); break
    case 'align-top': alignItems('top'); break
    case 'align-bottom': alignItems('bottom'); break
    case 'align-cx': alignItems('cx'); break
    case 'align-cy': alignItems('cy'); break
    case 'dist-h': distributeItems('h'); break
    case 'dist-v': distributeItems('v'); break
    default: break
  }
}

arrangePanel.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]')
  if (!btn) return
  runArrangeAction(btn.dataset.act)
})

$('#arrange-close').addEventListener('click', hideArrangePanel)
$('#btn-arrange').addEventListener('click', (e) => {
  e.stopPropagation()
  if (arrangePanel.classList.contains('hidden')) showArrangePanel()
  else hideArrangePanel()
})

/* --------------------------------------------------------------------------
   OCR panel wiring
   -------------------------------------------------------------------------- */

$('#ocr-close').addEventListener('click', hideOcrPanel)

$('#ocr-copy').addEventListener('click', async () => {
  const text = ocrTextEl.value
  if (!text.trim()) {
    toast('没有可复制的文字')
    return
  }
  try {
    await window.api.copyText(text)
    toast('已复制')
  } catch (err) {
    toast('复制失败')
  }
})

ocrTextEl.addEventListener('keydown', (e) => {
  e.stopPropagation()
  if (e.key === 'Escape') {
    e.preventDefault()
    ocrTextEl.blur()
    hideOcrPanel()
  }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault()
    $('#ocr-copy').click()
  }
})

/* --------------------------------------------------------------------------
   Text recognition (Windows OCR through the main process)
   -------------------------------------------------------------------------- */

function hideOcrPanel() {
  ocrPanel.classList.add('hidden')
}

function placeOcrPanel(clientX, clientY) {
  const rect = ocrPanel.getBoundingClientRect()
  let x = (clientX == null ? window.innerWidth / 2 + 20 : clientX) + 16
  let y = (clientY == null ? window.innerHeight / 2 - 60 : clientY) + 16
  x = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))
  y = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))
  ocrPanel.style.left = Math.round(x) + 'px'
  ocrPanel.style.top = Math.round(y) + 'px'
}

// Windows OCR separates CJK glyphs with spaces; glue them back together but
// keep Latin word spacing and line breaks intact.
function tidyOcrText(text) {
  return String(text || '')
    .replace(/\r/g, '')
    .replace(/([\u3000-\u303f\u4e00-\u9fff\uff01-\uff60])[ \t]+(?=[\u3000-\u303f\u4e00-\u9fff\uff01-\uff60])/g, '$1')
    .replace(/[ \t]+([，。、；：？！）」』】》])/g, '$1')
    .replace(/([（「『【《])[ \t]+/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function showOcrPanel(result, clientX, clientY) {
  ocrTextEl.value = tidyOcrText(result.text)
  const lines = (result.lines || []).length
  const bits = []
  if (lines) bits.push(`${lines} 行`)
  if (result.lang) bits.push(result.lang)
  ocrInfoEl.textContent = bits.join(' · ')
  ocrPanel.classList.remove('hidden')
  placeOcrPanel(clientX, clientY)
  ocrTextEl.focus()
  ocrTextEl.select()
}

// World rect -> source-image pixels, honouring the item's rotation
function screenRectToImage(it, a, b) {
  const media = it.media || {}
  const natW = it.natW || media.naturalWidth || media.videoWidth || it.w
  const natH = it.natH || media.naturalHeight || media.videoHeight || it.h
  const cx = it.x + it.w / 2
  const cy = it.y + it.h / 2
  const ang = (-it.rot * Math.PI) / 180
  const cos = Math.cos(ang)
  const sin = Math.sin(ang)

  const toImage = (wx, wy) => {
    const dx = wx - cx
    const dy = wy - cy
    return {
      x: ((dx * cos - dy * sin + it.w / 2) / it.w) * natW,
      y: ((dx * sin + dy * cos + it.h / 2) / it.h) * natH
    }
  }

  const pts = [toImage(a.x, a.y), toImage(b.x, a.y), toImage(a.x, b.y), toImage(b.x, b.y)]
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  return {
    x1: Math.max(0, Math.min(...xs)),
    y1: Math.max(0, Math.min(...ys)),
    x2: Math.min(natW, Math.max(...xs)),
    y2: Math.min(natH, Math.max(...ys))
  }
}

async function runOcr(it, a, b, at) {
  const r = screenRectToImage(it, a, b)
  const sw = Math.round(r.x2 - r.x1)
  const sh = Math.round(r.y2 - r.y1)
  if (sw < 8 || sh < 8) {
    toast('框太小了')
    return
  }

  // Windows OCR does best around 2x on screenshots: 1x splits Latin words,
  // 2.6x starts breaking CJK glyphs apart. Big crops are pulled back so the
  // engine never sees more than ~2600 px on a side.
  const maxSide = 2600
  let scale = 2
  if (sw * scale > maxSide) scale = maxSide / sw
  if (sh * scale > maxSide) scale = Math.min(scale, maxSide / sh)

  const dw = Math.max(1, Math.round(sw * scale))
  const dh = Math.max(1, Math.round(sh * scale))

  const c = document.createElement('canvas')
  c.width = dw
  c.height = dh
  const g = c.getContext('2d')
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'

  let url = null
  try {
    g.drawImage(it.media, r.x1, r.y1, sw, sh, 0, 0, dw, dh)
    url = c.toDataURL('image/png')
  } catch (err) {
    toast('没法读取这张图的画面')
    return
  }

  toast('正在识别文字…')
  let res = null
  try {
    res = await window.api.ocr(url)
  } catch (err) {
    res = { ok: false, error: String(err && err.message) }
  }

  if (!res || !res.ok) {
    toast('识别失败：' + (res && res.error ? String(res.error).slice(0, 60) : '未知错误'))
    return
  }
  if (!tidyOcrText(res.text)) {
    toast('这个范围里没识别到文字，框大一点试试')
    return
  }
  showOcrPanel(res, at && at.clientX, at && at.clientY)
}

function itemAt(clientX, clientY) {
  const el = document.elementFromPoint(clientX, clientY)
  const itemEl = el && el.closest ? el.closest('.item') : null
  return itemEl ? itemEl.__item : null
}

function startOcrSelect(e) {
  const sx = e.clientX
  const sy = e.clientY
  const startItem = itemAt(sx, sy)

  ocrbox.classList.add('active')
  document.body.classList.add('marquee')
  ocrbox.style.left = sx + 'px'
  ocrbox.style.top = sy + 'px'
  ocrbox.style.width = '0px'
  ocrbox.style.height = '0px'

  const move = (ev) => {
    ocrbox.style.left = Math.min(sx, ev.clientX) + 'px'
    ocrbox.style.top = Math.min(sy, ev.clientY) + 'px'
    ocrbox.style.width = Math.abs(ev.clientX - sx) + 'px'
    ocrbox.style.height = Math.abs(ev.clientY - sy) + 'px'
  }

  const up = (ev) => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    ocrbox.classList.remove('active')
    document.body.classList.remove('marquee')

    const target = startItem || itemAt(ev.clientX, ev.clientY)
    if (!target || !target.media) {
      toast('请在图片上框选文字')
      return
    }

    const tiny = Math.abs(ev.clientX - sx) < 6 && Math.abs(ev.clientY - sy) < 6
    const a = tiny
      ? { x: target.x, y: target.y }
      : screenToWorld(Math.min(sx, ev.clientX), Math.min(sy, ev.clientY))
    const b = tiny
      ? { x: target.x + target.w, y: target.y + target.h }
      : screenToWorld(Math.max(sx, ev.clientX), Math.max(sy, ev.clientY))

    runOcr(target, a, b, { clientX: ev.clientX, clientY: ev.clientY })
  }

  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

/* --------------------------------------------------------------------------
   Tools: select / text / pen
   -------------------------------------------------------------------------- */

const toolbar = $('#toolbar')
const brushbar = $('#brushbar')

function setTool(tool) {
  commitAllTextEdits()
  state.tool = tool
  document.body.classList.toggle('tool-text', tool === 'text')
  document.body.classList.toggle('tool-pen', tool === 'pen')
  document.body.classList.toggle('tool-ocr', tool === 'ocr')
  document.body.classList.toggle('tool-anchor', tool === 'anchor')
  for (const b of toolbar.querySelectorAll('.tool[data-tool]')) {
    b.classList.toggle('on', b.dataset.tool === tool)
  }
  brushbar.classList.toggle('hidden', tool !== 'pen')
}

// The folder button gets an outline version of the folder glyph, which reads
// far better than a solid shape at 17 px
;(function paintFolderButton() {
  const btn = toolbar.querySelector('[data-act="folder"]')
  if (!btn) return
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '18')
  svg.setAttribute('height', '18')
  const p = document.createElementNS(SVG_NS, 'path')
  p.setAttribute('d', FOLDER_GLYPH)
  p.setAttribute('fill', 'none')
  p.setAttribute('stroke', 'currentColor')
  p.setAttribute('stroke-width', '1.7')
  p.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(p)
  btn.appendChild(svg)
})()

function refreshBrushUI() {
  for (const b of brushbar.querySelectorAll('.swatch')) {
    b.classList.toggle('on', b.dataset.color === state.ink.color)
  }
  for (const b of brushbar.querySelectorAll('.bsize')) {
    b.classList.toggle('on', Number(b.dataset.width) === state.ink.width)
  }
}

toolbar.addEventListener('click', (e) => {
  const btn = e.target.closest('.tool')
  if (!btn) return
  if (btn.dataset.act === 'folder') {
    newFolder()
    return
  }
  if (btn.dataset.tool) setTool(btn.dataset.tool)
})

brushbar.addEventListener('click', (e) => {
  const sw = e.target.closest('.swatch')
  if (sw) {
    state.ink.color = sw.dataset.color
    refreshBrushUI()
    for (const it of state.sel) {
      if (it.type === 'text') setTextColor(it, state.ink.color)
    }
    return
  }
  const sz = e.target.closest('.bsize')
  if (sz) {
    state.ink.width = Number(sz.dataset.width) || 5
    refreshBrushUI()
    return
  }
  const act = e.target.closest('[data-act]')
  if (!act) return
  if (act.dataset.act === 'undo') undoStroke()
  else if (act.dataset.act === 'clear') {
    clearInk()
    toast('已清空笔迹')
  }
})

/* --------------------------------------------------------------------------
   Video control bar
   -------------------------------------------------------------------------- */

const vb = {
  play: $('#vb-play'),
  prev: $('#vb-prev'),
  next: $('#vb-next'),
  time: $('#vb-time'),
  loop: $('#vb-loop'),
  rate: $('#vb-rate'),
  fps: $('#vb-fps'),
  mute: $('#vb-mute'),
  grab: $('#vb-grab'),
  dismiss: $('#vb-dismiss')
}

function currentVideo() {
  let last = null
  for (const it of state.sel) if (it.type === 'video' && !it.hidden) last = it
  return last
}

// Space on a selected image opens the full-screen viewer, starting on the most
// recently selected one; ←→ then walks through the board's visible images.
function openFullViewForSelection() {
  if (!window.FullView) return false
  const picked = [...state.sel].filter((it) => it.type === 'image' && !it.hidden)
  if (!picked.length) return false
  const current = picked[picked.length - 1]

  const list = visibleItems().filter((it) => it.type === 'image')
  if (!list.includes(current)) list.push(current)
  const entries = list.map((it) => ({
    path: it.path,
    name: basename(it.path),
    url: it.heicUrl || (isHeic(it.path) ? null : toFileURL(it.path))
  }))
  window.FullView.open(entries, list.indexOf(current))
  return true
}

function refreshVideoUI() {
  refreshTextUI()
  const it = currentVideo()
  if (!it) {
    vidbar.classList.add('hidden')
    return
  }
  vidbar.classList.remove('hidden')
  vb.play.textContent = it.media.paused ? '\u25B6' : '\u23F8'
  vb.loop.classList.toggle('on', it.media.loop)
  vb.mute.classList.toggle('on', it.media.muted)
  vb.rate.value = String(it.media.playbackRate)
  vb.time.textContent = `${fmtTime(it.media.currentTime)} / ${fmtTime(it.media.duration || 0)}`
}

function selectedTexts() { return [...state.sel].filter(it=>it.type==='text'&&!it.hidden&&!it.disposed) }
function refreshTextUI() {
  const bar=$('#textbar'),list=selectedTexts()
  bar.classList.toggle('hidden',!list.length)
  bar.classList.toggle('with-video',!!currentVideo())
  if(!list.length)return
  const size=$('#text-size'),color=$('#text-color'),hex=$('#text-color-hex')
  if(document.activeElement!==size)size.value=list.every(it=>it.fontSize===list[0].fontSize)?String(Math.round(list[0].fontSize*100)/100):''
  size.placeholder='多种'
  const rgb=getComputedStyle(list[0].box).color.match(/[\d.]+/g)
  const value=rgb&&rgb.length>=3?'#'+rgb.slice(0,3).map(n=>Math.round(Number(n)).toString(16).padStart(2,'0')).join(''):'#ffffff'
  if(document.activeElement!==color)color.value=value
  if(document.activeElement!==hex)hex.value=value
}
function applyTextSize(value) { for(const it of selectedTexts())setTextSize(it,value) }
$('#text-size').addEventListener('input',e=>{const n=Number(e.target.value);if(n>=8&&n<=400)applyTextSize(n)})
$('#text-size').addEventListener('change',e=>{const n=Number(e.target.value);if(Number.isFinite(n)&&n>0)applyTextSize(n);e.target.value=selectedTexts()[0]?.fontSize||textStyle.fontSize})
for(const [id,factor] of [['text-smaller',1/1.125],['text-larger',1.125]])$('#'+id).addEventListener('click',()=>{for(const it of selectedTexts())setTextSize(it,Math.round(it.fontSize*factor))})
$('#text-color').addEventListener('input',e=>{for(const it of selectedTexts())setTextColor(it,e.target.value)})
$('#text-color-hex').addEventListener('change',e=>{const value=e.target.value.trim();if(/^#[\da-f]{6}$/i.test(value)){for(const it of selectedTexts())setTextColor(it,value)}else{toast('请输入六位十六进制颜色，例如 #4a9eff');e.target.value=selectedTexts()[0]?.color||textStyle.color}})

function stepFrame(dir) {
  const it = currentVideo()
  if (!it) return
  const media = it.media
  media.pause()
  const fps = Number(vb.fps.value) || 30
  const next = Math.min(
    Math.max(0, media.duration || 0),
    Math.max(0, media.currentTime + dir / fps)
  )
  media.currentTime = next
  refreshVideoUI()
}

vb.play.addEventListener('click', () => {
  const it = currentVideo()
  if (!it) return
  if (it.media.paused) safePlay(it.media)
  else it.media.pause()
  refreshVideoUI()
})

vb.prev.addEventListener('click', () => stepFrame(-1))
vb.next.addEventListener('click', () => stepFrame(1))

vb.loop.addEventListener('click', () => {
  const it = currentVideo()
  if (!it) return
  it.media.loop = !it.media.loop
  vb.loop.classList.toggle('on', it.media.loop)
})

vb.rate.addEventListener('change', () => {
  const it = currentVideo()
  if (!it) return
  it.media.playbackRate = Number(vb.rate.value)
  it.media.defaultPlaybackRate = it.media.playbackRate
})

vb.mute.addEventListener('click', () => {
  const it = currentVideo()
  if (!it) return
  it.media.muted = !it.media.muted
  vb.mute.classList.toggle('on', it.media.muted)
})

vb.dismiss.addEventListener('click', () => {
  clearSelectionVisual()
  refreshVideoUI()
})

vb.grab.addEventListener('click', () => {
  const it = currentVideo()
  if (it) grabVideoFrame(it)
})
$('#vb-pano').addEventListener('click', () => { const it=currentVideo();if(it)openPanorama(it,true) })

/* --------------------------------------------------------------------------
   Project I/O
   -------------------------------------------------------------------------- */

function serialize() {
  const parentOf = (it) => (it.folder ? it.folder.id : undefined)
  return {
    version: 4,
    camera: { ...state.cam },
    items: state.items.map((it) => {
      if (it.type === 'text') {
        return {
          id: it.id,
          type: 'text',
          text: it.text,
          fontSize: Math.round(it.fontSize * 100) / 100,
          color: it.color,
          x: Math.round(it.x),
          y: Math.round(it.y),
          w: Math.round(it.w),
          z: it.z,
          folder: parentOf(it)
        }
      }
      if (it.type === 'folder') {
        return {
          id: it.id,
          type: 'folder',
          name: it.name,
          open: !!it.open,
          x: Math.round(it.x),
          y: Math.round(it.y),
          w: Math.round(it.w),
          h: Math.round(it.h),
          z: it.z
        }
      }
      return {
        id: it.id,
        type: it.type,
        path: it.path,
        autoSize: !it.sized || undefined,
        tag: it.tag || undefined,
        anchor: it.anchor || undefined,
        video: it.type === 'video' ? { time: it.hidden ? it.videoTime : it.media.currentTime, rate: it.media.playbackRate, muted: it.media.muted, loop: it.media.loop } : undefined,
        x: Math.round(it.x),
        y: Math.round(it.y),
        w: Math.round(it.w),
        h: Math.round(it.h),
        rot: Math.round(it.rot * 100) / 100,
        z: it.z,
        folder: parentOf(it)
      }
    }),
    ink: strokes.map((s) => ({
      c: s.color,
      w: s.width,
      p: s.points.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10])
    }))
  }
}

function setProjectLabel(p) {
  const label = $('#tb-project')
  label.textContent = p ? basename(p) : ''
  document.title = p ? `${basename(p)} — RefBoard` : 'RefBoard'
}

async function saveProject(saveAs = false) {
  try {
    commitAllTextEdits()
    const snapshot = serialize()
    const fingerprint = boardFingerprint(snapshot)
    const saved = await window.api.saveProject(snapshot, state.projectPath, saveAs)
    if (!saved) return
    state.projectPath = saved
    savedBoardJSON = fingerprint
    setProjectLabel(saved)
    toast('已保存')
  } catch (err) { toast('保存失败：' + err.message) }
}

async function newBoard() {
  try {
    commitAllTextEdits()
    if (hasUnsavedChanges() && !(await window.api.confirmDiscard())) return false
    await window.api.newProject()
    await loadBoard({ version: 4, items: [], ink: [], camera: { x: 0, y: 0, zoom: 1 } })
    state.projectPath = null
    setProjectLabel(null)
    toast('已新建画布')
    return true
  } catch (err) { toast('新建失败：' + err.message); return false }
}

async function openProject(filePath) {
  if (typeof filePath==='string' && /\.pur$/i.test(filePath)) return window.PurImport.open(filePath)
  try {
    commitAllTextEdits()
    if (hasUnsavedChanges() && !(await window.api.confirmDiscard())) return
    const result = await window.api.openProject(filePath)
    if (!result) return
    if (result.purPath) return window.PurImport.open(result.purPath, true)
    await loadBoard(result.data)
    state.projectPath = result.path
    setProjectLabel(result.path)
    toast('已打开')
    return true
  } catch (err) {
    toast('打开失败：' + (err && err.message ? err.message : '格式错误'))
  }
}

let boardLoadId = 0
let savedBoardJSON = null
function boardFingerprint(data = serialize()) {
  return JSON.stringify({ items: data.items.map(it => {
    if (!it.video) return it
    return { ...it, video: { ...it.video, time: 0 } }
  }), ink: data.ink })
}
function hasUnsavedChanges() {
  if (savedBoardJSON === null) return state.items.length > 0 || strokes.length > 0
  return boardFingerprint() !== savedBoardJSON
}
window.addEventListener('beforeunload', e => {
  if (hasUnsavedChanges()) { e.preventDefault(); e.returnValue = '' }
})
async function loadBoard(data) {
  data = BoardCore.validateBoard(data)
  window.FullView?.close()
  window.PanoView?.close()
  const loadId = ++boardLoadId

  for (const it of state.items) {
    it.disposed = true
    it.resolveReady?.()
    if (it.type === 'video' && it.media) {
      try { it.media.pause() } catch {}
      it.media.removeAttribute('src')
      it.media.load()
    }
    // Opening another board must not leave decoded HEIC blobs behind
    releaseHeic(it)
    it.el.remove()
  }
  state.items = []
  state.sel.clear()
  clearInk()
  hideOcrPanel()
  topZ = 1
  uid = 1

  state.cam = {
    x: Number(data.camera && data.camera.x) || 0,
    y: Number(data.camera && data.camera.y) || 0,
    zoom: Number(data.camera && data.camera.zoom) || 1
  }
  applyCamera()

  const list = (data.items || []).filter(Boolean)
  const byId = new Map()
  const folders = []
  const rest = []

  // Folders first: their children reference them by id
  for (const d of list) {
    if (d.type === 'folder') {
      const f = createFolderItem({
        id: d.id,
        name: d.name,
        open: d.open,
        x: d.x,
        y: d.y,
        w: d.w,
        h: d.h,
        z: d.z
      })
      byId.set(f.id, f)
      folders.push(f)
    } else {
      rest.push(d)
    }
  }

  const collapsed = new Set(folders.filter((f) => !f.open).map((f) => f.id))
  const missing = []

  for (const d of rest) {
    if (d.type === 'text') {
      if (!d.text) continue
      const it = createTextItem({
        id: d.id,
        text: d.text,
        fontSize: d.fontSize,
        color: d.color,
        x: d.x,
        y: d.y,
        w: d.w,
        z: d.z
      })
      layout(it)
      measureText(it)
      if (d.id != null) byId.set(d.id, it)
      continue
    }
    if (!d.path) continue
    const defer = d.folder != null && collapsed.has(d.folder)
    const it = createItem({
      id: d.id,
      type: d.type || mediaKind(d.path),
      path: d.path,
      x: d.x,
      y: d.y,
      w: d.w,
      h: d.h,
      rot: d.rot,
      z: d.z,
      tag: d.tag,
      anchor: d.anchor,
      video: d.video,
      autoSize: d.autoSize,
      defer
    })
    it.sized = d.autoSize !== true
    it.posSet = d.autoSize !== true
    layout(it)
    missing.push(d.path)
    if (d.id != null) byId.set(d.id, it)
  }

  // Wire children back into their folders
  for (const d of rest) {
    if (d.folder == null) continue
    const f = byId.get(d.folder)
    const it = byId.get(d.id)
    if (!f || !it || it.type === 'folder') continue
    it.folder = f
    if (!f.children.includes(it)) f.children.push(it)
    if (!f.open) hideItem(it)
  }
  for (const f of folders) updateFolderMeta(f)

  loadInk(data.ink)

  refreshEmptyHint()
  refreshVideoUI()

  savedBoardJSON = boardFingerprint()
  // Flag files that no longer exist
  if (missing.length && window.api.filesExist) {
    const exists = await window.api.filesExist(missing)
    if (loadId !== boardLoadId) return
    for (const it of state.items) {
      if (exists[it.path] === false) {
        it.missing = true
        it.el.classList.add('missing')
      }
    }
  }
}

/* --------------------------------------------------------------------------
   Preferences & window chrome
   -------------------------------------------------------------------------- */

function applyChrome() {
  document.body.classList.toggle('frameless', state.prefs.frameless)
  document.body.classList.toggle('framed', !state.prefs.frameless)
  document.body.classList.toggle('ontop', !!state.prefs.alwaysOnTop)

  const pin = $('#btn-pin')
  pin.classList.toggle('on', !!state.prefs.alwaysOnTop)
  pin.textContent = state.prefs.alwaysOnTop ? '置顶中' : '置顶'

  const frameBtn = $('#btn-frame')
  frameBtn.textContent = state.prefs.frameless ? '边框：无' : '边框：有'
  frameBtn.title = state.prefs.frameless ? '点击切换为有边框' : '点击切换为无边框'
  window.RefSettings?.sync()
}

async function togglePin() {
  state.prefs.alwaysOnTop = !state.prefs.alwaysOnTop
  await window.api.setPrefs({ alwaysOnTop: state.prefs.alwaysOnTop })
  applyChrome()
  toast(state.prefs.alwaysOnTop ? '窗口已置顶' : '已取消置顶')
}

async function toggleFrame() {
  const next = !state.prefs.frameless
  state.prefs.frameless = (await window.api.setFrameless(next)).frameless
  applyChrome()
}

/* --------------------------------------------------------------------------
   Keyboard
   -------------------------------------------------------------------------- */

// Global fullscreen is available inside viewers and editable fields too.
let fullscreenBusy = false
async function setAppFullscreen(value) {
  if (fullscreenBusy) return
  fullscreenBusy = true
  try {
    state.fullscreen = await window.api.setFullscreen(value)
    document.body.classList.toggle('app-fullscreen', state.fullscreen)
    window.RefSettings?.sync()
  } catch (err) { toast('切换全屏失败：' + err.message) }
  finally { fullscreenBusy = false }
}
window.api.onFullscreen(value => {
  state.fullscreen = value
  document.body.classList.toggle('app-fullscreen', value)
  window.RefSettings?.sync()
})
window.addEventListener('keydown', e => {
  if (!Shortcuts.matches('global.fullscreen', e)) return
  e.preventDefault(); e.stopImmediatePropagation()
  if (!e.repeat) setAppFullscreen()
}, true)

window.addEventListener('keydown', e => {
  if (window.RefSettings?.isOpen()) return
  if (document.querySelector('dialog[open]')) return
  const tag = e.target?.tagName || ''
  if (['SELECT','TEXTAREA'].includes(tag) || (tag === 'INPUT' && !e.target.readOnly) || e.target?.isContentEditable) {
    if (e.key === 'Escape') { e.target.blur(); setTool('select') }
    return
  }
  const action = Shortcuts.action('画布', e)
  if (!action) return
  e.preventDefault()
  if (e.repeat && !['board.prevFrame','board.nextFrame','board.zoomIn','board.zoomOut'].includes(action)) return
  switch (action) {
    case 'board.pin': togglePin(); break
    case 'board.undo': undoStroke(); break
    case 'board.folder': newFolder(); break
    case 'board.save': saveProject(); break
    case 'board.saveAs': saveProject(true); break
    case 'board.add': openAddDialog(); break
    case 'board.pasteImage': pasteClipboardImage(); break
    case 'board.open': openProject(); break
    case 'board.new': newBoard(); break
    case 'board.reset': resetView(); break
    case 'board.zoomIn': zoomAt(window.innerWidth/2,window.innerHeight/2,1.2); break
    case 'board.zoomOut': zoomAt(window.innerWidth/2,window.innerHeight/2,1/1.2); break
    case 'board.primary':
      if (currentVideo()) togglePlay(currentVideo())
      else if (!openFullViewForSelection()) { state.spaceDown=true; state.panKey=Shortcuts.keyOf(e) }
      break
    case 'board.prevFrame': if (currentVideo()) stepFrame(-1); break
    case 'board.nextFrame': if (currentVideo()) stepFrame(1); break
    case 'board.delete': if (state.sel.size) deleteSelection(); break
    case 'board.fit': fitAll(); break
    case 'board.center': centerSelectedMedia(); break
    case 'board.text': setTool('text'); break
    case 'board.pen': setTool('pen'); break
    case 'board.ocr': setTool('ocr'); break
    case 'board.select': setTool('select'); break
    case 'board.arrange': if (arrangePanel.classList.contains('hidden')) showArrangePanel(); else hideArrangePanel(); break
    case 'board.pano': {
      const it=[...state.sel].find(i=>['image','video'].includes(i.type)&&i.pano)
      if(it)openPanorama(it);else toast('请先选中全景图片或全景视频')
      break
    }
    case 'board.escape':
      ctxmenu.classList.add('hidden');hideArrangePanel();hideOcrPanel()
      if(state.tool!=='select')setTool('select')
      clearSelectionVisual();refreshVideoUI();break
    case 'board.all': selectMany(visibleItems(),false);break
  }
})

window.addEventListener('keyup', (e) => {
  if (e.key === ' ' || Shortcuts.keyOf(e) === state.panKey) state.spaceDown = false
})

window.addEventListener('blur', () => {
  state.spaceDown = false
})

/* --------------------------------------------------------------------------
   Window dragging with the right mouse button
   -------------------------------------------------------------------------- */

// Anything that owns the right button itself: controls, text, fly-out panels.
const NO_WIN_DRAG =
  'button, input, textarea, select, option, [contenteditable="true"],' +
  ' .panel, .rail, .ctxmenu, .pano, .fullview, .textbar'

let ctxSuppressedUntil = 0

function startWindowDrag(e) {
  const sx = e.screenX
  const sy = e.screenY
  let origin = null
  let moved = false
  let done = false

  document.body.classList.add('win-moving')

  const stop = () => {
    if (done) return
    done = true
    window.removeEventListener('mousemove', move, true)
    window.removeEventListener('mouseup', stop, true)
    window.removeEventListener('blur', stop)
    document.body.classList.remove('win-moving')
    window.api.endWindowDrag()
    // The native contextmenu arrives right after mouseup on Windows; a drag
    // must not pop the menu open at the drop position.
    if (moved) ctxSuppressedUntil = performance.now() + 400
  }

  const move = (ev) => {
    if (done) return
    if (!moved && (Math.abs(ev.screenX - sx) > 2 || Math.abs(ev.screenY - sy) > 2)) {
      moved = true
    }
    if (!moved || !origin) return
    window.api.moveWindow(origin.x + (ev.screenX - sx), origin.y + (ev.screenY - sy))
  }

  window.addEventListener('mousemove', move, true)
  window.addEventListener('mouseup', stop, true)
  window.addEventListener('blur', stop)

  window.api.beginWindowDrag().then((b) => {
    if (!b) {
      // Maximised or full-screen: nowhere to drag to, bail out quietly.
      stop()
      ctxSuppressedUntil = 0
      return
    }
    origin = b
  })
}

document.addEventListener('mousedown', (e) => {
  if (e.button !== 2) return
  if (e.target.closest && e.target.closest(NO_WIN_DRAG)) return
  startWindowDrag(e)
})

/* --------------------------------------------------------------------------
   Title bar buttons
   -------------------------------------------------------------------------- */

$('#btn-pin').addEventListener('click', togglePin)
$('#btn-frame').addEventListener('click', toggleFrame)
$('#btn-min').addEventListener('click', () => window.api.minimize())
$('#btn-max').addEventListener('click', () => window.api.toggleMaximize())
$('#btn-close').addEventListener('click', () => window.api.close())
$('#titlebar').addEventListener('mousedown', event => {
  if (event.button === 0 && !event.target.closest('button, input, select') &&
      !state.fullscreen && state.prefs.frameless) window.api.startTitleDrag()
})

/* --------------------------------------------------------------------------
   Context menu
   -------------------------------------------------------------------------- */

let ctxTarget = null
let ctxPos = { x: 0, y: 0 }

viewport.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  if (performance.now() < ctxSuppressedUntil) {
    ctxmenu.classList.add('hidden')
    return
  }
  const menu = ctxmenu
  menu.classList.remove('hidden')

  const hitEl = e.target.closest('.item')
  ctxTarget = hitEl ? hitEl.__item : null
  ctxPos = { x: e.clientX, y: e.clientY }

  const w = 180
  const h = menu.offsetHeight || 190
  menu.style.left = Math.min(e.clientX, window.innerWidth - w - 8) + 'px'
  menu.style.top = Math.min(e.clientY, window.innerHeight - h - 8) + 'px'

  const pinBtn = menu.querySelector('[data-act="pin"]')
  pinBtn.textContent = state.prefs.alwaysOnTop ? '取消置顶' : '窗口置顶'
  const frameBtn = menu.querySelector('[data-act="frame"]')
  frameBtn.textContent = state.prefs.frameless ? '切换为有边框' : '切换为无边框'

  const panoBtn = menu.querySelector('[data-act="pano"]')
  const panoReady = !!ctxTarget && ['image','video'].includes(ctxTarget.type)
  panoBtn.disabled = !panoReady
  panoBtn.textContent = panoReady ? '全景查看' : '全景查看（需图片或视频）'
  menu.querySelector('[data-act="upscale"]').disabled = !ctxTarget || ctxTarget.type!=='image' || !ctxTarget.media?.naturalWidth

  const ocrBtn = menu.querySelector('[data-act="ocr"]')
  const ocrReady = !!ctxTarget && !!ctxTarget.media
  ocrBtn.disabled = !ocrReady
  ocrBtn.textContent = ocrReady ? '框选取字…' : '框选取字（需图片）'

  const folderBtn = menu.querySelector('[data-act="toggle-folder"]')
  menu.querySelector('[data-act="rename-folder"]').style.display = ctxTarget?.type==='folder' ? '' : 'none'
  folderBtn.style.display = ctxTarget && ctxTarget.type === 'folder' ? '' : 'none'
  if (ctxTarget && ctxTarget.type === 'folder') {
    folderBtn.textContent = ctxTarget.open ? '收起文件夹' : `展开文件夹（${ctxTarget.children.length}）`
  }
})

ctxmenu.addEventListener('click', async (e) => {
  const btn = e.target.closest('button')
  if (!btn || btn.disabled) return
  ctxmenu.classList.add('hidden')
  switch (btn.dataset.act) {
    case 'settings': window.RefSettings.open(); break
    case 'mark': if (ctxTarget) selectOnly(ctxTarget, false); showArrangePanel({ x: ctxPos.x, y: ctxPos.y }); $('#tag-input').focus(); break
    case 'arrange': showArrangePanel({ x: ctxPos.x, y: ctxPos.y }); break
    case 'pano': openPanorama(ctxTarget, true); break
    case 'open-project': openProject(); break
    case 'new-project': newBoard(); break
    case 'upscale': {
      const source=ctxTarget
      try { if(source?.type==='image')FrameScale.open(source.media,url=>addSnapshot(url,source,source.natW/source.natH,'upscale')) }
      catch(e){toast(e.message)}
      break
    }
    case 'ocr': {
      if (ctxTarget) selectOnly(ctxTarget, false)
      setTool('ocr')
      toast('在图片上拖一个框，松手后识别文字')
      break
    }
    case 'folder': newFolder(screenToWorld(ctxPos.x, ctxPos.y)); break
    case 'rename-folder': if(ctxTarget?.type==='folder'){selectOnly(ctxTarget,false);startFolderRename(ctxTarget)};break
    case 'toggle-folder': toggleFolder(ctxTarget); break
    case 'fit': fitAll(); break
    case 'reset': resetView(); break
    case 'pin': await togglePin(); break
    case 'frame': await toggleFrame(); break
    case 'capture': {
      const saved = await window.api.capture()
      if (saved) toast('截图已保存')
      break
    }
    case 'open': openAddDialog(); break
    case 'import-pur': window.PurImport.open(); break
    case 'paste-image': pasteClipboardImage(); break
    default: break
  }
})

document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#ctxmenu') && !e.target.closest('#viewport')) {
    ctxmenu.classList.add('hidden')
  }
  // Arrange is a persistent tool panel. Selection and canvas interactions must
  // keep it open; the close button, arrange toggle and Escape dismiss it.
})

async function openAddDialog() {
  const paths = await window.api.openFiles()
  if (paths && paths.length) await handleIncomingPaths(paths, viewportCenterWorld())
}

async function handleIncomingPaths(paths, at) {
  const projects = paths.filter(p => /\.(refboard|pur)$/i.test(p))
  if (projects.length > 1) { toast('请一次打开一个工程'); return }
  if (projects.length && !(await openProject(projects[0]))) return
  const media = paths.filter(p => !/\.(refboard|pur)$/i.test(p))
  if (media.length) addPaths(media, at)
}
$('#btn-open-project').addEventListener('click', () => openProject())
$('#btn-new-project').addEventListener('click', () => newBoard())
window.api.onOpenProject(filePath => openProject(filePath))

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */

window.api.onRestore((payload) => {
  if (!payload) return
  if (payload.projectPath) {
    state.projectPath = payload.projectPath
    setProjectLabel(payload.projectPath)
  }
  if (payload.data) {
    loadBoard(payload.data).then(() => {
      if ('savedBoardJSON' in payload) savedBoardJSON = payload.savedBoardJSON
      toast('窗口模式已切换')
    }).catch(err => toast('恢复失败：' + err.message))
  }
})

if (window.api.onDemo) {
  window.api.onDemo((p) => {
    if (!p) return
    addPaths(Array.isArray(p) ? p : [p])
  })
}

;(async function boot() {
  try {
    const prefs = await window.api.getPrefs()
    Object.assign(state.prefs, prefs)
    Shortcuts.configure(prefs.shortcuts)
    state.fullscreen = !!prefs.fullscreen
    document.body.classList.toggle('app-fullscreen', state.fullscreen)
    vb.fps.value = String(prefs.frameRate || 30)
    if (prefs.projectPath) {
      state.projectPath = prefs.projectPath
      setProjectLabel(prefs.projectPath)
    }
  } catch {}
  applyChrome()
  refreshEmptyHint()
  applyCamera()
  refreshBrushUI()
  setTool('select')

  if (window.PanoView && window.PanoView.onGrab) {
    window.PanoView.onGrab((shot) => {
      const src = state.items.find((i) => i.path === shot.path)
      const fallback = { x: viewportCenterWorld().x, y: 0, w: 480 }
      addSnapshot(shot.url, src || fallback, shot.width / shot.height, 'pano')
    })
  }

  // Video controls update from media events; idle boards schedule no video RAF.
})()
