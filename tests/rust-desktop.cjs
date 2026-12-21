const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { createPur } = require('./pur-fixtures.cjs')

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const cwd = path.resolve(__dirname, '..')
const exe = path.resolve(process.argv[2] || path.join(cwd, 'target', 'release', 'refboard.exe'))
const videoFixture = process.argv[3]
const out = process.argv[4]
const port = process.env.REFBOARD_CDP_PORT || 49359

async function until(read, name, timeout = 12_000) {
  const expires = Date.now() + timeout
  while (Date.now() < expires) {
    const value = await read()
    if (value) return value
    await delay(70)
  }
  throw new Error('Timed out: ' + name)
}

async function connect() {
  const page = await until(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      return (await response.json()).find(page => page.type === 'page' && page.url.includes('tauri.localhost'))
    } catch { return null }
  }, 'RefBoard WebView2 renderer', 30_000)
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  const pending = new Map()
  const logs = []
  const requests = []
  let next = 0
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    const response = pending.get(message.id)
    if (response) {
      pending.delete(message.id)
      response(message)
    }
    if (message.method === 'Runtime.exceptionThrown') logs.push(message.params.exceptionDetails.exception?.description)
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') logs.push(message.params.entry.text)
    if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url)
  })
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++next
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')) }, 25_000)
      pending.set(id, message => {
        clearTimeout(timer)
        message.error ? reject(new Error(message.error.message)) : resolve(message.result)
      })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  return { socket, send, evaluate, logs, requests }
}

async function main() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'refboard-rust-test-'))
  const env = {
    ...process.env,
    REFBOARD_PROFILE: directory,
    REFBOARD_PROFILE_HIDDEN: '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --disable-background-timer-throttling --disable-renderer-backgrounding`,
  }
  const child = spawn(exe, [], { env, stdio: 'ignore', windowsHide: true })
  const ended = new Promise(resolve => child.once('exit', resolve))
  const checks = []
  let cdp
  function check(label, test) {
    assert.ok(test, label)
    checks.push(label)
    console.log('PASS ' + label)
  }
  try {
    cdp = await connect()
    const { send, evaluate: ev } = cdp
    await send('Runtime.enable')
    await send('Log.enable')
    await send('Network.enable')
    const wait = expression => until(() => ev(expression), expression)
    await wait("typeof RefSettings === 'object' && typeof loadBoard === 'function'")
    check('Rust preferences and default shortcuts', await ev("(async()=>{const prefs=await api.getPrefs();return prefs.frameless===true&&prefs.frameRate===30})()"))
    const pngData = await ev(`(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 1280
      canvas.height = 640
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#fafafa'
      ctx.fillRect(0, 0, 1280, 640)
      ctx.fillStyle = '#274e82'
      ctx.fillRect(0, 0, 560, 640)
      ctx.fillStyle = '#111111'
      ctx.font = '72px Arial'
      ctx.fillText('REFBOARD TEST', 600, 400)
      return canvas.toDataURL('image/png')
    })()`)
    const json = JSON.stringify
    const saved = await ev(`api.saveCapture(${json(pngData)}, 'sample')`)
    const inputs = path.join(directory, 'fixtures')
    await fs.mkdir(inputs)
    const png = path.join(inputs, '合成样图.png')
    await fs.copyFile(saved, png)

    await ev("window.folder = newFolder({x:340, y:220}); folder.nameEl.textContent='参考素材'; folder.nameEl.blur(); true")
    await ev(`addPathsToFolder(folder, [${json(png)}])`)
    check('Closed folder does not request media', await ev("folder.children.length===1 && folder.children[0].hidden && !folder.children[0].media.src"))
    await ev('openFolder(folder); true')
    await wait('folder.children[0].media.naturalWidth===1280')
    check('Image served through Rust host while opening folder', await ev('folder.children[0].natH===640'))
    await wait('Boolean(folder.children[0].isPanorama || folder.children[0].el.querySelector(".pano-badge"))')
    await ev('closeFolder(folder)')
    check('Closed folder releases image source', await ev("!folder.children[0].media.getAttribute('src')"))
    await ev("window.sampleText=createTextItem({text:'设计标注',x:130,y:100,w:400,fontSize:42,color:'#12abdc'});selectOnly(sampleText,false)")
    check('Selected text displays the style bar', await ev("!document.querySelector('#textbar').classList.contains('hidden')"))

    const board = path.join(inputs, '旧格式测试.refboard')
    const before = await ev('JSON.stringify(serialize())')
    await ev(`api.saveProject(serialize(),${json(board)})`)
    await ev('loadBoard({version:4,items:[]})')
    await ev(`(async()=>{const project=await api.openProject(${json(board)});await loadBoard(project.data)})()`)
    check('Existing v4 project format round-trips', (await ev('JSON.stringify(serialize())')) === before)
    const syntheticVideo = path.join(inputs, 'recorded.webm')
    await send('Runtime.addBinding', { name: 'receiveVideoFixture' })
    cdp.socket.addEventListener('message', async event => {
      const message = JSON.parse(event.data)
      if (message.method !== 'Runtime.bindingCalled' || message.params.name !== 'receiveVideoFixture') return
      await fs.writeFile(syntheticVideo, Buffer.from(message.params.payload, 'base64'))
      await ev(`window.resolveVideoFixture(${json(syntheticVideo)})`)
    })
    await ev('window.writeVideoFixture = data => new Promise(resolve => {window.resolveVideoFixture=resolve;receiveVideoFixture(data)}); true')
    const baseline = await ev(await fs.readFile(path.join(__dirname, 'renderer-smoke.js'), 'utf8'))
    if (!baseline.ok) throw new Error(`Renderer regression after ${baseline.checks.length} checks: ${baseline.error}`)
    check('56 original renderer checks', baseline.ok)

    const pure = path.join(inputs, 'synthetic.pur')
    const imageBytes = await fs.readFile(png)
    createPur(pure, {
      images: [{ id: 1, width: 1280, height: 640, data: imageBytes, format: 'PNG' }],
      groups: [{ id: 2, matrix: [1, 0, 0, 1, 400, 120] }],
      items: [{ id: 3, parent: 2, image: 1, opacity: .7 }, { id: 4, image: 1, matrix: [1, 0, 0, 1, 200, 90] }],
      notes: [{ id: 5, text: '<p>测试 &amp; RefBoard</p>' }],
    })
    const imported = await ev(`api.importPur(${json(pure)})`)
    check('PureRef preserves repeated assets, transforms, opacity and note text', imported.summary.imageAssets === 1 &&
      imported.summary.imageItems === 2 && imported.summary.notes === 1 &&
      imported.data.items.some(item => item.type === 'image' && item.x === -240 && item.purRaster?.opacity === .7) &&
      imported.data.items.some(item => item.text === '测试 & RefBoard'))
    check('PureRef import UI bakes opacity and opens a new board', await ev(`PurImport.open(${json(pure)},true)`))
    await ev("document.getElementById('pur-result').close()")

    const downloaded = await ev(`api.saveWebImage({url:${json(pngData)}})`)
    check('Web image is stored losslessly', (await fs.readFile(downloaded)).equals(imageBytes))
    await ev(`api.discardWebImage(${json(downloaded)})`)
    check('Canceled download cleanup', await fs.access(downloaded).then(() => false, () => true))
    const server = http.createServer((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(302, { Location: '/content' }).end()
      } else {
        response.writeHead(200, { 'Content-Type': 'image/png' }).end(imageBytes)
      }
    })
    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const url = `http://127.0.0.1:${server.address().port}/redirect`
      await ev(`(async()=>{await loadBoard({version:4,items:[]});
        const data=new DataTransfer();data.setData('text/html',${json(`<img src="${url}">`)});
        window.dispatchEvent(new DragEvent('drop',{dataTransfer:data,clientX:511,clientY:270}));})()`)
      await wait("state.items.some(item=>item.type==='image'&&item.media.naturalWidth===1280)")
      check('Browser HTML drag follows redirects and creates a local image', true)
      const dimensions = await ev(`(() => {
        const image=state.items.find(item=>item.type==='image').media;
        const upscaled=FrameScale.render(image,2);
        const pixel=Array.from(upscaled.getContext('2d').getImageData(10,10,1,1).data);
        return [upscaled.width,upscaled.height,pixel];
      })()`)
      check('Image 2× upscale preserves colors and doubles pixel dimensions',
        dimensions[0] === 2560 && dimensions[1] === 1280 && dimensions[2].join() === '39,78,130,255')
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
    const ocr = await ev(`api.ocr(${json(pngData)})`)
    check('Windows offline OCR recognizes synthetic text', ocr.ok && ocr.text.toUpperCase().includes('REFBOARD'))
    if (process.env.REFBOARD_TEST_HEIC) {
      check('Real HEIC decodes without installing a codec', await ev(`(async()=>{
        const blob=await api.heicBlob(${json(process.env.REFBOARD_TEST_HEIC)});
        const image=await createImageBitmap(blob);
        const ok=image.width>100&&image.height>100;
        image.close();
        return ok;
      })()`))
    }

    if (videoFixture) {
      const mp4 = path.join(inputs, 'sample.mp4')
      await fs.copyFile(videoFixture, mp4)
      await ev(`(async()=>{await loadBoard({version:4,items:[]});addPaths([${json(mp4)}]);})()`)
      await wait("state.items.some(i=>i.type==='video'&&i.media.readyState>=2)")
      check('MP4 decoded with WebView2 range requests', await ev("state.items.find(i=>i.type==='video').media.duration>0"))
      const frame = await ev(`(async()=>{
        const item=state.items.find(i=>i.type==='video');
        const output=FrameScale.render(item.media,1);
        const path=await api.saveCapture(output.toDataURL(),'video-frame');
        return [path,output.width,output.height];
      })()`)
      check('Video frame saves as PNG at native video dimensions',
        frame[1] > 100 && frame[2] > 100 && (await fs.readFile(frame[0])).subarray(1,4).toString() === 'PNG')
      await ev(`PanoVideo.open(${json(mp4)},{muted:true})`)
      await wait('PanoView.isOpen()')
      check('2:1 video opens in the panorama viewer', await ev('PanoView.isOpen()'))
      await ev("document.getElementById('pv-seek').value='1';document.getElementById('pv-seek').dispatchEvent(new Event('input'));document.getElementById('pv-seek').dispatchEvent(new Event('change'))")
      await delay(450)
      check('Panorama progress updates while paused', await ev("PanoView.isOpen()&&document.getElementById('pv-seek').value!=='0'"))
      await ev('PanoView.close()')
      await ev(`window.REFBOARD_VIDEO_FIXTURES={first:${json(mp4)}}; true`)
      const paused = await ev(await fs.readFile(path.join(__dirname, 'paused-frame-smoke.js'), 'utf8'))
      if (!paused.ok) throw new Error(paused.error)
      for (const label of paused.checks) check(label, true)
      const pair = ['00', '10'].map(lens => path.join(inputs, `VID_TEST_${lens}_001.insv`))
      await Promise.all(pair.map(file => fs.copyFile(videoFixture, file)))
      const spec = await ev(`api.panoramaSources(${json(pair[0])})`)
      check('INSV pair resolves both original paths', spec.dual && JSON.stringify(spec.paths) === json(pair))
      await ev(`PanoVideo.open(${json(pair[0])},{muted:true})`)
      await wait('PanoView.isOpen()')
      check('Both INSV mirror streams render through WebGL', await ev('PanoView.isOpen() && PanoVideo.active.videos.length===2'))
      await ev('PanoView.close()')
    }
    if (process.env.REFBOARD_TEST_INSV) {
      const path = json(process.env.REFBOARD_TEST_INSV)
      await ev(`PanoVideo.open(${path},{muted:true})`)
      check('Original Insta360 footage decodes both lenses', await ev('PanoView.isOpen()&&PanoVideo.active?.videos.every(v=>v.videoWidth>1024)'))
      await ev('PanoView.close()')
    }

    check('Clipboard commands and capture are available on the Rust bridge', await ev('typeof api.pasteImage==="function"&&typeof api.captureColorFrame==="function"'))
    const preview = await ev('api.captureColorFrame()')
    check('Window preview returns composited PNG for the RGB picker', preview.startsWith('data:image/png;base64,') && preview.length > 1024)
    check('RGB picker enters the frozen frame', await ev('ColorPicker.start()'))
    await ev(`(() => {
      const overlay=document.getElementById('color-pick-overlay');
      for(const type of ['pointerdown','pointerup']) overlay.dispatchEvent(new PointerEvent(type,{button:0,clientX:85,clientY:120,bubbles:true}));
    })()`)
    check('RGB picker samples the clicked pixel and exits', await ev("/^RGB\\(\\d+, \\d+, \\d+\\)$/.test(ColorPicker.result?.text)&&!ColorPicker.isPicking()"))
    if (out) {
      await fs.writeFile(out, JSON.stringify({ ok: true, checks, video: Boolean(videoFixture) }, null, 2))
    }
    console.log(JSON.stringify({ ok: true, count: checks.length }))
  } catch (error) {
    if (cdp) for (const log of cdp.logs.slice(-12)) if (log) console.error(log)
    throw error
  } finally {
    cdp?.socket.close()
    child.kill()
    await ended
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await fs.rm(directory, { recursive: true, force: true }); break }
      catch { await delay(200) }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
