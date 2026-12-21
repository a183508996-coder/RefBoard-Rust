'use strict'

/* ==========================================================================
   RefBoard — full-screen image viewer
   Space on a selected image opens it here. Deliberately minimal: fit / 1:1,
   wheel zoom around the cursor, drag to pan, arrows to walk the image list.
   ========================================================================== */

;(function () {
  const root = document.getElementById('fullview')
  const stage = document.getElementById('fv-stage')
  const img = document.getElementById('fv-img')
  const nameEl = document.getElementById('fv-name')
  const metaEl = document.getElementById('fv-meta')
  const btnFit = document.getElementById('fv-fit')
  const btnActual = document.getElementById('fv-actual')
  const btnPrev = document.getElementById('fv-prev')
  const btnNext = document.getElementById('fv-next')
  const btnClose = document.getElementById('fv-close')

  let open = false
  let list = []
  let idx = 0
  let scale = 1
  let tx = 0
  let ty = 0
  let ownUrl = null
  let loadToken = 0

  let dragging = false
  let pointerId = null
  let downX = 0
  let downY = 0
  let moved = 0
  let closeTimer = 0

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v))

  function applyTransform() {
    img.style.transform =
      `translate(-50%, -50%) translate(${tx}px, ${ty}px) scale(${scale})`
  }

  function stageSize() {
    return { w: stage.clientWidth, h: stage.clientHeight }
  }

  function fit() {
    const nw = img.naturalWidth || 1
    const nh = img.naturalHeight || 1
    const { w, h } = stageSize()
    scale = Math.min(w / nw, h / nh)
    tx = 0
    ty = 0
    applyTransform()
    updateMeta(nw, nh)
  }

  function actual() {
    scale = 1
    tx = 0
    ty = 0
    applyTransform()
    updateMeta(img.naturalWidth, img.naturalHeight)
  }

  function updateMeta(nw, nh) {
    const pct = Math.round(scale * 100)
    metaEl.textContent = `${nw} × ${nh} · ${pct}%`
  }

  function revokeOwn() {
    if (!ownUrl) return
    try { URL.revokeObjectURL(ownUrl) } catch {}
    ownUrl = null
  }

  async function loadCurrent() {
    const entry = list[idx]
    if (!entry) return
    const token = ++loadToken
    nameEl.textContent = entry.name || ''
    metaEl.textContent = ''
    revokeOwn()
    img.classList.remove('ready')
    img.removeAttribute('src')

    let url = entry.url || null
    if (!url && window.RefHeic && window.RefHeic.isHeic(entry.path)) {
      try {
        const decoded = await window.RefHeic.toObjectUrl(entry.path)
        if (token !== loadToken || !open) { URL.revokeObjectURL(decoded.url); return }
        url = decoded.url
        ownUrl = url
      } catch (err) {
        if (token !== loadToken || !open) return
        console.error('HEIC 解码失败:', entry.path, err && err.message)
        nameEl.textContent = '这张图解码失败'
        img.removeAttribute('src')
        return
      }
      if (token !== loadToken) return
    }
    if (!url) url = entry.fileUrl
    img.src = url
    // A cached image may already be complete, in which case no 'load' fires
    if (img.complete && img.naturalWidth) fit()
  }

  function syncButtons() {
    btnPrev.disabled = idx <= 0
    btnNext.disabled = idx >= list.length - 1
    btnPrev.style.opacity = idx <= 0 ? 0.35 : 1
    btnNext.style.opacity = idx >= list.length - 1 ? 0.35 : 1
  }

  function openView(entries, startIndex) {
    if (!entries || !entries.length) return
    list = entries
    idx = clamp(Number(startIndex) || 0, 0, entries.length - 1)
    open = true
    root.classList.remove('hidden')
    document.body.classList.add('fullview-open')
    syncButtons()
    loadCurrent()
  }

  function close() {
    if (!open) return
    open = false
    clearTimeout(closeTimer)
    loadToken++
    root.classList.add('hidden')
    document.body.classList.remove('fullview-open')
    img.removeAttribute('src')
    revokeOwn()
  }

  function step(delta) {
    clearTimeout(closeTimer)
    const next = idx + delta
    if (next < 0 || next >= list.length) return
    idx = next
    syncButtons()
    tx = 0
    ty = 0
    loadCurrent()
  }

  img.addEventListener('load', () => {
    fit()
    img.classList.add('ready')
  })
  img.addEventListener('error', () => {
    img.classList.remove('ready')
    if (open) nameEl.textContent = '这张图打不开'
  })

  stage.addEventListener('wheel', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const r = stage.getBoundingClientRect()
    const cx = e.clientX - r.left - r.width / 2
    const cy = e.clientY - r.top - r.height / 2
    const factor = Math.exp(-e.deltaY * 0.0015)
    const next = clamp(scale * factor, 0.02, 24)
    if (next === scale) return
    // keep the pixel under the cursor pinned while scaling
    tx = cx - (next / scale) * (cx - tx)
    ty = cy - (next / scale) * (cy - ty)
    scale = next
    applyTransform()
    updateMeta(img.naturalWidth, img.naturalHeight)
  }, { passive: false })

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    dragging = true
    pointerId = e.pointerId
    downX = e.clientX
    downY = e.clientY
    moved = 0
    stage.setPointerCapture(pointerId)
    stage.classList.add('grabbing')
    e.preventDefault()
  })

  stage.addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerId !== pointerId) return
    const dx = e.clientX - downX
    const dy = e.clientY - downY
    moved += Math.abs(dx) + Math.abs(dy)
    tx += dx
    ty += dy
    downX = e.clientX
    downY = e.clientY
    applyTransform()
  })

  function endDrag(e) {
    if (!dragging || (e && e.pointerId !== pointerId)) return
    dragging = false
    stage.classList.remove('grabbing')
    try { stage.releasePointerCapture(pointerId) } catch {}
    // A click that never turned into a drag closes the viewer
    if (moved < 4 && e?.type !== 'pointercancel') {
      clearTimeout(closeTimer)
      closeTimer = setTimeout(close, 600)
    }
  }

  stage.addEventListener('pointerup', endDrag)
  stage.addEventListener('pointercancel', endDrag)

  stage.addEventListener('dblclick', (e) => {
    e.preventDefault()
    clearTimeout(closeTimer)
    if (Math.abs(scale - 1) < 0.02) fit()
    else actual()
  })

  btnFit.addEventListener('click', fit)
  btnActual.addEventListener('click', actual)
  btnPrev.addEventListener('click', () => step(-1))
  btnNext.addEventListener('click', () => step(1))
  btnClose.addEventListener('click', close)
  root.addEventListener('contextmenu', (e) => e.preventDefault())

  window.addEventListener('keydown', (e) => {
    if (!open) return
    const tag = (e.target && e.target.tagName) || ''
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return

    let handled = true
    switch (Shortcuts.action('全屏看图', e)) {
      case 'image.close':
      case 'image.escape':
        close()
        break
      case 'image.prev':
        step(-1)
        break
      case 'image.next':
        step(1)
        break
      case 'image.fit':
        fit()
        break
      case 'image.actual':
        actual()
        break
      case 'image.zoomIn':
        scale = clamp(scale * 1.2, 0.02, 24)
        applyTransform()
        break
      case 'image.zoomOut':
        scale = clamp(scale / 1.2, 0.02, 24)
        applyTransform()
        break
      default:
        handled = false
    }
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
  }, true)

  window.addEventListener('resize', () => {
    if (!open) return
    const keep = scale
    fit()
    // keep the current magnification if the user had zoomed in
    if (keep > 1.01) {
      scale = keep
      applyTransform()
    }
  })

  window.FullView = {
    open: openView,
    close,
    isOpen: () => open
  }
})()
