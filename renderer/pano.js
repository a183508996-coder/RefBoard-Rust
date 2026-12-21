'use strict'

/* ==========================================================================
   RefBoard — panorama viewer
   Renders an equirectangular image onto an inner sphere with WebGL.
   The image is read through IPC and handed to the GPU as a blob URL so the
   canvas is never tainted by file:// origins.
   ========================================================================== */

;(function () {
  const root = document.getElementById('pano')
  const canvas = document.getElementById('pano-canvas')
  const titleEl = document.getElementById('pano-title')
  const autoBtn = document.getElementById('pano-auto')

  const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`

  const FRAG = `
precision highp float;
uniform sampler2D uTex;
uniform vec2 uRes;
uniform vec4 uUvRect;    // sub-rect of the frame this draw covers (tiles)
uniform float uAspect;   // frame aspect (never the tile aspect)
uniform float uYaw;
uniform float uPitch;
uniform float uFov;
varying vec2 vUv;
const float PI = 3.141592653589793;

void main() {
  // Tiles remap their own 0..1 space back onto the slice of the frame they own,
  // so every tile is a geometrically exact piece of one big perspective render.
  vec2 sc = mix(uUvRect.xy, uUvRect.zw, vUv);
  vec2 p = sc * 2.0 - 1.0;
  p.x *= uAspect;
  float t = tan(uFov * 0.5);
  vec3 dir = normalize(vec3(p.x * t, p.y * t, -1.0));

  float cp = cos(uPitch), sp = sin(uPitch);
  dir = vec3(dir.x, dir.y * cp - dir.z * sp, dir.y * sp + dir.z * cp);

  float cy = cos(uYaw), sy = sin(uYaw);
  dir = vec3(dir.x * cy + dir.z * sy, dir.y, -dir.x * sy + dir.z * cy);

  float lon = atan(dir.x, -dir.z);
  float lat = asin(clamp(dir.y, -1.0, 1.0));

  vec2 uv;
  uv.x = fract(lon / (2.0 * PI) + 0.5);
  uv.y = clamp(0.5 - lat / PI, 0.0005, 0.9995);
  gl_FragColor = texture2D(uTex, uv);
}`

  let gl = null
  let program = null
  let tex = null
  let uRes, uAspect, uUvRect, uYaw, uPitch, uFov

  // Separate context used only for stills: it renders tile by tile so a still
  // is no longer limited by one drawable buffer (which is what forced the old
  // single-pass code to drop supersampling exactly on large captures).
  let sgl = null
  let sprogram = null
  let stex = null
  let sU = null
  let snapCanvas = null
  let srcEl = null
  let liveSource = null

  let open = false
  let raf = 0
  let lastT = 0
  // Bumped on every open/close so an async texture load that finishes after the
  // viewer was dismissed cannot resurrect it or swap the picture underneath.
  let loadToken = 0

  let yaw = 0
  let pitch = 0
  let fov = 1.15
  let vx = 0
  let vy = 0
  let autoRotate = false
  let dragging = false
  let pointerId = null
  let startX = 0
  let startY = 0
  let lastX = 0
  let lastY = 0
  let objectUrl = null
  let currentPath = null
  let grabHandler = null
  let texW = 0
  let texH = 0
  let maxTex = 4096

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v))

  function compile(g, type, src) {
    const sh = g.createShader(type)
    g.shaderSource(sh, src)
    g.compileShader(sh)
    if (!g.getShaderParameter(sh, g.COMPILE_STATUS)) {
      console.error('shader error:', g.getShaderInfoLog(sh))
      return null
    }
    return sh
  }

  function buildProgram(g) {
    const vs = compile(g, g.VERTEX_SHADER, VERT)
    const fs = compile(g, g.FRAGMENT_SHADER, FRAG)
    if (!vs || !fs) return null
    const p = g.createProgram()
    g.attachShader(p, vs)
    g.attachShader(p, fs)
    g.linkProgram(p)
    if (!g.getProgramParameter(p, g.LINK_STATUS)) {
      console.error('link error:', g.getProgramInfoLog(p))
      return null
    }
    return p
  }

  function bindQuad(g, p) {
    const buf = g.createBuffer()
    g.bindBuffer(g.ARRAY_BUFFER, buf)
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW)
    const aPos = g.getAttribLocation(p, 'aPos')
    g.enableVertexAttribArray(aPos)
    g.vertexAttribPointer(aPos, 2, g.FLOAT, false, 0, 0)
  }

  function makeTex(g) {
    const t = g.createTexture()
    g.bindTexture(g.TEXTURE_2D, t)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR)
    return t
  }

  function initGL() {
    if (gl) return true
    gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      preserveDrawingBuffer: true
    })
    if (!gl) return false

    program = buildProgram(gl)
    if (!program) return false
    gl.useProgram(program)
    bindQuad(gl, program)

    uRes = gl.getUniformLocation(program, 'uRes')
    uAspect = gl.getUniformLocation(program, 'uAspect')
    uUvRect = gl.getUniformLocation(program, 'uUvRect')
    uYaw = gl.getUniformLocation(program, 'uYaw')
    uPitch = gl.getUniformLocation(program, 'uPitch')
    uFov = gl.getUniformLocation(program, 'uFov')
    gl.uniform1i(gl.getUniformLocation(program, 'uTex'), 0)
    gl.uniform4f(uUvRect, 0, 0, 1, 1)

    tex = makeTex(gl)
    return true
  }

  function initSnapGL() {
    if (sgl) return true
    if (!srcEl) return false
    snapCanvas = document.createElement('canvas')
    snapCanvas.width = 64
    snapCanvas.height = 64
    sgl = snapCanvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      preserveDrawingBuffer: true
    })
    if (!sgl) return false

    sprogram = buildProgram(sgl)
    if (!sprogram) { sgl = null; return false }
    sgl.useProgram(sprogram)
    bindQuad(sgl, sprogram)

    sU = {
      res: sgl.getUniformLocation(sprogram, 'uRes'),
      aspect: sgl.getUniformLocation(sprogram, 'uAspect'),
      uvRect: sgl.getUniformLocation(sprogram, 'uUvRect'),
      yaw: sgl.getUniformLocation(sprogram, 'uYaw'),
      pitch: sgl.getUniformLocation(sprogram, 'uPitch'),
      fov: sgl.getUniformLocation(sprogram, 'uFov')
    }
    sgl.uniform1i(sgl.getUniformLocation(sprogram, 'uTex'), 0)

    stex = makeTex(sgl)
    sgl.pixelStorei(sgl.UNPACK_FLIP_Y_WEBGL, false)
    sgl.texImage2D(sgl.TEXTURE_2D, 0, sgl.RGBA, sgl.RGBA, sgl.UNSIGNED_BYTE, srcEl)
    return true
  }

  function mimeFor(p) {
    const ext = (/\.([^./\\]+)$/.exec(p) || [])[1]
    const map = {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
      webp: 'image/webp', avif: 'image/avif', gif: 'image/gif', bmp: 'image/bmp'
    }
    return map[String(ext || '').toLowerCase()] || 'image/png'
  }

  function isHeicPath(p) {
    const ext = (/\.([^./\\]+)$/.exec(String(p || '')) || [])[1]
    const e = String(ext || '').toLowerCase()
    return e === 'heic' || e === 'heif'
  }

  // Chromium cannot decode HEIC, so the main process does it and we wrap the
  // RGBA in a canvas to get a blob URL the texture upload accepts.
  async function heicObjectUrl(path) {
    return URL.createObjectURL(await window.api.heicBlob(path))
  }

  async function loadTexture(path, srcUrl, token) {
    let url = srcUrl || null
    if (!url) {
      if (isHeicPath(path)) {
        url = await heicObjectUrl(path)
      } else {
        await window.api.permitMedia(path)
        url = window.api.mediaUrl(path)
      }
    }
    const owned = !srcUrl && url.startsWith('blob:')
    const stale = () => token !== loadToken
    if (stale()) { if (owned) URL.revokeObjectURL(url); return null }
    const img = new Image()
    img.crossOrigin = 'anonymous'
    try {
      await new Promise((resolve, reject) => {
        img.onload = resolve
        img.onerror = () => reject(new Error('图片解码失败'))
        img.src = url
      })
    } catch (err) { if (owned) URL.revokeObjectURL(url); throw err }
    if (stale()) { if (owned) URL.revokeObjectURL(url); return null }
    if (objectUrl) URL.revokeObjectURL(objectUrl)
    objectUrl = owned ? url : null
    let source = img
    maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096
    if (img.naturalWidth > maxTex || img.naturalHeight > maxTex) {
      const scale = Math.min(maxTex / img.naturalWidth, maxTex / img.naturalHeight)
      const c = document.createElement('canvas')
      c.width = Math.round(img.naturalWidth * scale)
      c.height = Math.round(img.naturalHeight * scale)
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
      source = c
    }

    texW = source.width || img.naturalWidth
    texH = source.height || img.naturalHeight
    srcEl = source
    if (sgl) {
      sgl.bindTexture(sgl.TEXTURE_2D, stex)
      sgl.pixelStorei(sgl.UNPACK_FLIP_Y_WEBGL, false)
      sgl.texImage2D(sgl.TEXTURE_2D, 0, sgl.RGBA, sgl.RGBA, sgl.UNSIGNED_BYTE, source)
    }

    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)

    return { w: img.naturalWidth, h: img.naturalHeight }
  }

  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr))
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
  }

  function drawOnce(w, h) {
    gl.viewport(0, 0, w, h)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.uniform2f(uRes, w, h)
    gl.uniform1f(uAspect, w / Math.max(1, h))
    gl.uniform4f(uUvRect, 0, 0, 1, 1)
    gl.uniform1f(uYaw, yaw)
    gl.uniform1f(uPitch, pitch)
    gl.uniform1f(uFov, fov)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  function frame(t) {
    if (!open) return
    const dt = Math.min(64, t - lastT) || 16
    lastT = t

    if (!dragging) {
      if (Math.abs(vx) > 0.00002 || Math.abs(vy) > 0.00002) {
        yaw += vx * (dt / 16.7)
        pitch += vy * (dt / 16.7)
        vx *= 0.92
        vy *= 0.92
      }
      if (autoRotate) yaw += 0.0009 * (dt / 16.7)
    }
    pitch = clamp(pitch, -1.45, 1.45)

    if (liveSource && liveSource.update()) {
      srcEl = liveSource.source()
      texW = srcEl.videoWidth || srcEl.width
      texH = srcEl.videoHeight || srcEl.height
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcEl)
    }
    resize()
    drawOnce(canvas.width, canvas.height)

    raf = 0
    if (liveSource?.playing() || autoRotate || dragging || Math.abs(vx) > 0.00002 || Math.abs(vy) > 0.00002) requestRender()
  }

  function requestRender() {
    if (open && !raf) raf = requestAnimationFrame(frame)
  }

  function refreshVideoFrame() {
    if (!open || !liveSource) return
    if (liveSource.playing()) { requestRender(); return }
    // A paused seek is a complete visual update, not an animation. Draw now
    // rather than waiting for a playback/animation callback to wake the canvas.
    cancelAnimationFrame(raf)
    raf = 0
    frame(performance.now())
  }

  // ------------------------------------------------------------------------
  // Snapshot
  //
  // Why a still used to look softer than the live view: a frame on screen is
  // just the visible slice, but a still has to be drawn into ONE drawable
  // buffer, and one buffer is capped (MAX_TEXTURE_SIZE / 8192 px here). So the
  // moment the capture got big enough to care about, the 2x supersampling had
  // to be dropped and the still landed at a single sample per pixel — exactly
  // where the "糊一点" came from.
  //
  // Fix: draw the still as a grid of tiles into a throwaway GL context, each
  // tile at the supersampled scale, then stitch on a 2D canvas. Every tile
  // carries the sub-rect of the frame it owns (uUvRect) and the *frame* aspect,
  // so the pieces are geometrically exact and continuous; and because only one
  // tile is ever resident, the output size stops being bound by buffer limits.
  //
  // Per still:
  //   1. target width = max(device pixels x 2, texel density x 1.6)
  //      — don't invent pixels the source cannot feed, but never come out
  //        below what the monitor is already showing
  //   2. render at 2x in tiles; adjacent bands overlap by 2 supersampled rows
  //      so the downscale filter has real neighbours and seams stay invisible
  //   3. halve repeatedly with high-quality smoothing (a box/Lanczos-ish
  //      pyramid) rather than one bilinear blit — this is what removes the
  //      stair-stepping on gridlines, thin geometry and horizon curves
  //
  // The only thing this cannot do is invent detail the source image does not
  // have; if the equirect is small, raising the target width just interpolates.
  // ------------------------------------------------------------------------

  const SNAP_SS = 2        // supersample factor for stills
  const SNAP_TILE = 2048   // max tile width, in supersampled pixels
  const SNAP_BAND = 512    // output rows rendered per band

  function downscale(src, w, h) {
    let cur = src
    while (cur.width >= w * 2 && cur.height >= h * 2 && cur.width > 2) {
      const next = document.createElement('canvas')
      next.width = Math.max(w, Math.round(cur.width / 2))
      next.height = Math.max(h, Math.round(cur.height / 2))
      const g = next.getContext('2d')
      g.imageSmoothingEnabled = true
      g.imageSmoothingQuality = 'high'
      g.drawImage(cur, 0, 0, next.width, next.height)
      cur = next
    }
    if (cur.width === w && cur.height === h) return cur
    const dst = document.createElement('canvas')
    dst.width = w
    dst.height = h
    const g = dst.getContext('2d')
    g.imageSmoothingEnabled = true
    g.imageSmoothingQuality = 'high'
    g.drawImage(cur, 0, 0, w, h)
    return dst
  }

  function drawSnapTile(w, h, u0, v0, u1, v1, frameAspect) {
    if (snapCanvas.width !== w || snapCanvas.height !== h) {
      snapCanvas.width = w
      snapCanvas.height = h
    }
    sgl.viewport(0, 0, w, h)
    sgl.clearColor(0, 0, 0, 1)
    sgl.clear(sgl.COLOR_BUFFER_BIT)
    sgl.uniform2f(sU.res, w, h)
    sgl.uniform1f(sU.aspect, frameAspect)
    sgl.uniform4f(sU.uvRect, u0, v0, u1, v1)
    sgl.uniform1f(sU.yaw, yaw)
    sgl.uniform1f(sU.pitch, pitch)
    sgl.uniform1f(sU.fov, fov)
    sgl.activeTexture(sgl.TEXTURE0)
    sgl.bindTexture(sgl.TEXTURE_2D, stex)
    sgl.drawArrays(sgl.TRIANGLES, 0, 3)
  }

  // mode: 'auto' | '1x' | '2x' | '3x'   (targetW overrides everything)
  function snapshot(targetW, mode) {
    if (!open || !gl) return null
    if (liveSource) {
      liveSource.pause()
      srcEl = liveSource.source(true)
      texW = srcEl.videoWidth || srcEl.width
      texH = srcEl.videoHeight || srcEl.height
    }
    if (!initSnapGL()) return null
    if (liveSource) {
      sgl.activeTexture(sgl.TEXTURE0)
      sgl.bindTexture(sgl.TEXTURE_2D, stex)
      sgl.texImage2D(sgl.TEXTURE_2D, 0, sgl.RGBA, sgl.RGBA, sgl.UNSIGNED_BYTE, srcEl)
    }

    const cw = Math.max(1, canvas.clientWidth)
    const ch = Math.max(1, canvas.clientHeight)
    const aspect = Math.max(0.2, cw / ch)
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const displayPx = Math.max(1, Math.round(cw * dpr))

    // Texels the frame can actually pull from the source across its width
    const hSpan = 2 * Math.atan(aspect * Math.tan(fov / 2))
    const spanTexels = texW > 0 ? (texW * hSpan) / (2 * Math.PI) : displayPx

    let want
    if (targetW) want = Number(targetW)
    else if (mode === '1x') want = displayPx
    else if (mode === '2x') want = displayPx * 2
    else if (mode === '3x') want = displayPx * 3
    else if (mode === '4k') want = 3840
    else if (mode === '8k') want = 7680
    else want = Math.max(displayPx * 2, spanTexels * 1.6, 3200)

    const limit = Math.min(8192, maxTex)
    let outW = Math.round(clamp(want, 1280, limit))
    let outH = Math.max(2, Math.round(outW / aspect))
    if (outH > 8192) {
      outH = 8192
      outW = Math.round(outH * aspect)
    }
    if (outW * outH > 33554432) {
      const scale = Math.sqrt(33554432 / (outW * outH))
      outW = Math.floor(outW * scale); outH = Math.floor(outH * scale)
    }

    const t0 = performance.now()
    const dst = document.createElement('canvas')
    dst.width = outW
    dst.height = outH
    const dctx = dst.getContext('2d')
    dctx.fillStyle = '#000000'
    dctx.fillRect(0, 0, outW, outH)

    const renderW = outW * SNAP_SS
    const renderH = outH * SNAP_SS
    const frameAspect = renderW / renderH
    const pad = 2
    const bandOut = Math.max(32, Math.min(SNAP_BAND, outH))
    const cols = Math.max(1, Math.ceil(renderW / SNAP_TILE))
    const tileW = Math.ceil(renderW / cols)

    try {
      for (let by = 0; by < outH; by += bandOut) {
        const rowsOut = Math.min(bandOut, outH - by)
        // supersampled row window for this band, grown by `pad` on both sides
        const ry0 = Math.max(0, by * SNAP_SS - pad)
        const ry1 = Math.min(renderH, (by + rowsOut) * SNAP_SS + pad)
        const bh = ry1 - ry0
        if (bh <= 0) continue

        const band = document.createElement('canvas')
        band.width = renderW
        band.height = bh
        const bctx = band.getContext('2d')

        const vTop = 1 - ry0 / renderH
        const vBot = 1 - ry1 / renderH

        for (let i = 0; i < cols; i++) {
          const x = i * tileW
          const w = Math.min(tileW, renderW - x)
          if (w <= 0) break
          const u0 = x / renderW
          const u1 = (x + w) / renderW
          drawSnapTile(w, bh, u0, vBot, u1, vTop, frameAspect)
          bctx.drawImage(snapCanvas, 0, 0, w, bh, x, 0, w, bh)
        }

        // halve the band down, then crop the padding rows back off
        const scaled = downscale(band, outW, Math.max(1, Math.round(bh / SNAP_SS)))
        const cropTop = (by * SNAP_SS - ry0) / SNAP_SS
        const cropH = Math.max(1, Math.min(rowsOut, scaled.height - cropTop))
        dctx.imageSmoothingEnabled = true
        dctx.imageSmoothingQuality = 'high'
        dctx.drawImage(scaled, 0, cropTop, outW, cropH, 0, by, outW, cropH)

        band.width = 0
        band.height = 0
      }

      const url = dst.toDataURL('image/png')
      return {
        url,
        width: outW,
        height: outH,
        spanTexels: Math.round(spanTexels),
        ms: Math.round(performance.now() - t0),
        path: currentPath
      }
    } catch (err) {
      console.error('snapshot failed:', err)
      return null
    }
  }

  function resetView() {
    yaw = 0
    pitch = 0
    fov = 1.15
    vx = 0
    vy = 0
  }

  function onPointerDown(e) {
    if (e.button !== 0) return
    dragging = true
    pointerId = e.pointerId
    startX = lastX = e.clientX
    startY = lastY = e.clientY
    vx = 0
    vy = 0
    root.classList.add('dragging')
    try { canvas.setPointerCapture(e.pointerId) } catch {}
    e.preventDefault()
  }

  function onPointerMove(e) {
    if (!dragging || e.pointerId !== pointerId) return
    const k = fov / Math.max(1, canvas.clientHeight)
    const dx = e.clientX - lastX
    const dy = e.clientY - lastY
    lastX = e.clientX
    lastY = e.clientY
    yaw += dx * k
    pitch += dy * k
    vx = dx * k
    vy = dy * k
    requestRender()
  }

  function onPointerUp(e) {
    if (!dragging || (e.pointerId !== pointerId && e.type !== 'pointercancel')) return
    dragging = false
    root.classList.remove('dragging')
    try { canvas.releasePointerCapture(pointerId) } catch {}
    pointerId = null
    // A quick tap (no real movement) should not keep flinging
    if (Math.abs(vx) < 0.0004 && Math.abs(vy) < 0.0004) { vx = 0; vy = 0 }
  }

  function onWheel(e) {
    e.preventDefault()
    fov = clamp(fov * Math.exp(e.deltaY * 0.0009), 0.36, 2.05)
    requestRender()
  }

  function onDoubleClick() {
    resetView()
    requestRender()
  }

  function onKey(e) {
    if (!open && root.classList.contains('hidden')) return
    // Swallow everything else so board shortcuts don't fire behind the viewer
    e.stopPropagation()
    const action = Shortcuts.action('全景查看', e)
    const editing = e.target?.isContentEditable || ['TEXTAREA','SELECT'].includes(e.target?.tagName) || (e.target?.tagName === 'INPUT' && !e.target.readOnly && e.target.type !== 'range')
    if (liveSource && action === 'pano.auto' && !editing) {
      e.preventDefault()
      window.PanoVideo.togglePlayback()
      return
    }
    if (editing && action !== 'pano.close') return
    if (e.target.closest?.('input,select,button') && !['pano.close','pano.reset'].includes(action)) return
    if (action === 'pano.close') {
      e.preventDefault()
      close()
    } else if (action === 'pano.auto') {
      e.preventDefault()
      toggleAuto()
    } else if (action === 'pano.reset') {
      e.preventDefault()
      resetView()
      if (liveSource) { refreshVideoFrame(); return }
    } else if (['pano.left','pano.right','pano.up','pano.down'].includes(action)) {
      e.preventDefault()
      const step = 0.08
      if (action === 'pano.left') yaw -= step
      if (action === 'pano.right') yaw += step
      if (action === 'pano.up') pitch += step
      if (action === 'pano.down') pitch -= step
      pitch = clamp(pitch, -1.45, 1.45)
    }
    requestRender()
  }

  function toggleAuto() {
    autoRotate = !autoRotate
    autoBtn.classList.toggle('on', autoRotate)
    lastT = performance.now()
    requestRender()
  }

  async function openView(path, srcUrl, provider = null) {
    if (!path) return
    close(!!provider)
    if (!initGL()) {
      alert('当前显卡不支持 WebGL，无法显示全景图')
      return
    }

    const token = ++loadToken
    root.classList.remove('hidden')
    document.body.classList.add('pano-open')
    titleEl.textContent = path.split(/[\\/]/).pop()
    currentPath = path
    resetView()
    autoRotate = false
    autoBtn.classList.remove('on')

    try {
      if (provider) {
        liveSource = provider
        srcEl = provider.source()
        texW = srcEl.videoWidth || srcEl.width
        texH = srcEl.videoHeight || srcEl.height
        maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE)
        if (texW > maxTex || texH > maxTex) throw Error('素材超过显卡纹理上限，请先导出较低分辨率的视频')
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcEl)
        document.getElementById('pano-video-controls').hidden = false
      } else await loadTexture(path, srcUrl, token)
    } catch (err) {
      if (token !== loadToken) return
      close()
      const t = document.getElementById('toast')
      if (t) {
        t.textContent = '全景图加载失败：' + (err && err.message ? err.message : '未知错误')
        t.classList.add('show')
        setTimeout(() => t.classList.remove('show'), 2200)
      }
      return
    }
    if (token !== loadToken) return

    open = true
    lastT = performance.now()
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(frame)
  }

  function close(keepVideoRequest = false) {
    if (keepVideoRequest !== true) window.PanoVideo?.cancelPending()
    liveSource?.dispose()
    liveSource = null
    document.getElementById('pano-video-controls').hidden = true
    loadToken++
    open = false
    dragging = false
    cancelAnimationFrame(raf)
    raf = 0
    if (pointerId !== null) { try { canvas.releasePointerCapture(pointerId) } catch {} }
    pointerId = null
    currentPath = null
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null }
    srcEl = null
    texW = texH = 0
    // Release panorama pixel storage while retaining the cheap GL objects.
    for (const [g, t] of [[gl, tex], [sgl, stex]]) {
      if (g && t && !g.isContextLost()) {
        g.bindTexture(g.TEXTURE_2D, t)
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, 1, 1, 0, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]))
      }
    }
    if (snapCanvas) { snapCanvas.width = 1; snapCanvas.height = 1 }
    root.classList.add('hidden')
    root.classList.remove('dragging')
    document.body.classList.remove('pano-open')
  }

  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); close() })
  canvas.addEventListener('webglcontextrestored', () => { gl = null; program = null; tex = null })
  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerUp)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  canvas.addEventListener('dblclick', onDoubleClick)

  document.getElementById('pano-close').addEventListener('click', close)
  document.getElementById('pano-reset').addEventListener('click', () => { resetView(); requestRender() })
  const grabBtn = document.getElementById('pano-grab')
  const qualitySel = document.getElementById('pano-quality')

  grabBtn.addEventListener('click', async () => {
    const mode = qualitySel ? qualitySel.value : 'auto'
    const label = grabBtn.textContent
    grabBtn.disabled = true
    grabBtn.textContent = '生成中…'
    const token = loadToken
    try { if (liveSource) await liveSource.freeze() }
    catch (e) { console.error(e); grabBtn.disabled=false; grabBtn.textContent=label; return }

    // two frames of slack so the label actually paints before the (synchronous,
    // potentially ~100-tile) render blocks the thread
    requestAnimationFrame(() => requestAnimationFrame(() => {
      let shot = null
      try {
        if (token !== loadToken || !open) return
        shot = snapshot(null, mode)
      } finally {
        grabBtn.disabled = false
        grabBtn.textContent = label
      }
      if (!shot) {
        console.error('panorama snapshot unavailable')
        return
      }
      console.log('snapshot', shot.width + 'x' + shot.height, shot.ms + 'ms')
      if (grabHandler) grabHandler(shot)
    }))
  })
  autoBtn.addEventListener('click', toggleAuto)

  window.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', () => { if (open) { resize(); requestRender() } })

  window.PanoView = {
    open: openView,
    openLive: (path, provider) => openView(path, null, provider),
    invalidate: requestRender,
    refreshVideoFrame,
    capture: async (targetW, mode) => { const token=loadToken; if(liveSource)await liveSource.freeze(); return token===loadToken ? snapshot(targetW, mode) : null },
    close,
    isOpen: () => open,
    snapshot,
    onGrab: (fn) => { grabHandler = fn }
  }
})()
