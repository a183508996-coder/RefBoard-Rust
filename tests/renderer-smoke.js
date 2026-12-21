(async () => {
  const checks = [], errors = []
  const check = (name, condition) => { if (!condition) throw Error(name); checks.push(name) }
  const delay = ms => new Promise(r => setTimeout(r, ms))
  const wait = async fn => { for (let i = 0; i < 200; i++) { if (fn()) return; await delay(25) } throw Error('timeout') }
  window.addEventListener('error', e => errors.push(e.message))
  window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  try {
    await RefSettings.persist({shortcuts:{},defaultVideoMuted:true,defaultVideoLoop:true,defaultVideoRate:1,frameRate:30});
    const c = document.createElement('canvas'); c.width = 256; c.height = 128
    const ctx = c.getContext('2d')
    ctx.fillStyle = '#608da3'; ctx.fillRect(0, 0, 256, 128)
    ctx.fillStyle = '#f3d6a3'; ctx.fillRect(30, 30, 50, 60)
    const imagePath = await window.api.saveCapture(c.toDataURL('image/png'), 'smoke')
    const projectPath = imagePath.replace(/[^\\/]+$/, 'smoke.refboard')
    const data = { version: 3, items: [
      { id: 1, type: 'image', path: imagePath, x: 100, y: 100, w: 256, h: 128 },
      { id: 2, type: 'image', path: imagePath, x: 450, y: 180, w: 256, h: 128, rot: 35 },
      { id: 3, type: 'image', path: imagePath, x: 800, y: 150, w: 256, h: 128 },
      { id: 4, type: 'folder', name: '材质参考', x: 150, y: 500, open: false },
      { id: 5, type: 'image', path: imagePath, x: 500, y: 500, w: 256, h: 128, folder: 4 }
    ] }
    await loadBoard(data)
    await wait(() => state.items.filter(i => i.type === 'image' && !i.hidden).every(i => i.media.naturalWidth))
    check('legacy board, folders and lazy media', state.items.length === 5 && state.items.find(i => i.id === 5).hidden)
    check('valid load is clean', !hasUnsavedChanges())
    try {
    await RefSettings.persist({shortcuts:{},defaultVideoMuted:true,defaultVideoLoop:true,defaultVideoRate:1,frameRate:30}); await loadBoard({ items: 'bad' }) } catch {}
    check('invalid board keeps work intact', state.items.length === 5)
    const items = state.items.filter(i => i.type === 'image' && !i.hidden)
    // Real bubbling board gestures used to dismiss the arrange panel globally.
    const panel = document.getElementById('arrange-panel')
    const panelOpen = () => !panel.classList.contains('hidden')
    const clickBoard = (target, x = 600, y = 400) => {
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, button:0, clientX:x, clientY:y }))
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles:true, button:0, clientX:x, clientY:y }))
    }
    document.getElementById('btn-arrange').click()
    check('arrange toolbar opens panel', panelOpen())
    clickBoard(items[0].media)
    check('image selection keeps arrange open', state.sel.has(items[0]) && panelOpen())
    clickBoard(items[1].media)
    check('switching image keeps arrange open', state.sel.has(items[1]) && !state.sel.has(items[0]) && panelOpen())
    clickBoard(viewport, 1100, 700)
    check('blank canvas keeps arrange open', state.sel.size === 0 && panelOpen())
    document.querySelector('#arrange-panel [data-act="set-anchor"]').click()
    check('anchor tool keeps arrange open', state.tool === 'anchor' && panelOpen())
    clickBoard(items[0].media)
    check('placing anchor keeps arrange open', !!items[0].anchor && panelOpen())
    setTool('select'); selectMany(items.slice(0, 2))
    document.querySelector('#arrange-panel [data-act="align-left"]').click()
    check('alignment works with persistent panel', items[0].x === items[1].x && panelOpen())
    document.getElementById('arrange-close').click()
    check('arrange close button still works', !panelOpen())
    window.dispatchEvent(new KeyboardEvent('keydown', { key:'g', bubbles:true }))
    check('G still opens arrange panel', panelOpen())
    window.dispatchEvent(new KeyboardEvent('keydown', { key:'g', bubbles:true }))
    check('G still closes arrange panel', !panelOpen())
    showArrangePanel()
    window.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }))
    check('Escape still dismisses arrange panel', !panelOpen())
    selectMany(items)
    document.getElementById('tag-input').value = '<材质>'; applyTag(false)
    check('tag markup is plain text', items.every(i => i.tagEl.textContent === '<材质>' && !i.tagEl.children.length))
    items[1].tag = '灯光'; refreshItemMarks(items[1])
    const dimensions = items.map(i => [i.w, i.h, i.rot])
    arrangeByTag()
    check('tag layout preserves dimensions', items.every((i,n) => JSON.stringify([i.w,i.h,i.rot]) === JSON.stringify(dimensions[n])))
    items.forEach((it,i) => { it.anchor = { x: .2 + i * .2, y: .3 + i * .1 }; refreshItemMarks(it) })
    arrangeAnchors('h')
    const points = items.map(i => i.y + BoardCore.anchorOffset(i).y)
    check('rotated anchors align', points.every(y => Math.abs(y - points[0]) < .001))
    check('edits tracked as unsaved', hasUnsavedChanges())
    const saved = serialize(); await window.api.saveProject(saved, projectPath); await loadBoard(saved)
    check('marks survive save and load', state.items.find(i => i.id === 2).tag === '灯光' && state.items.find(i => i.id === 2).anchor.x === .4)
    const folder = state.items.find(i => i.type === 'folder'); openFolder(folder)
    await Promise.all(folder.children.map(child => child.ready))
    check('folder restores media', !folder.children[0].hidden && !!folder.children[0].media.getAttribute('src'))
    const extra = createItem({ path: imagePath, w: 256, h: 128 }); addToFolder(folder, extra)
    check('new folder child does not overlap', extra.y >= folder.children[0].y + folder.children[0].h + 15)
    closeFolder(folder)
    check('collapsed folder unloads media', folder.children.every(i => i.hidden && !i.media.getAttribute('src')))
    const oldY = folder.children[0].y
    placeItem(folder, folder.x + 50, folder.y + 100)
    check('collapsed folder carries stored child positions', folder.children[0].y === oldY + 100)
    setTool('select')
    window.dispatchEvent(new KeyboardEvent('keydown', { key:'t', bubbles:true })); check('T retained', state.tool === 'text')
    window.dispatchEvent(new KeyboardEvent('keydown', { key:'b', bubbles:true })); check('B retained', state.tool === 'pen')
    window.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true })); check('Esc retained', state.tool === 'select')
    const originalDecoder = RefHeic.toObjectUrl
    let release
    RefHeic.toObjectUrl = () => new Promise(r => { release = r })
    FullView.open([{ path:'C:/fixture.heic', name:'HEIC' }], 0)
    const url = URL.createObjectURL(await new Promise(r => c.toBlob(r)))
    release({ url, width:256, height:128 })
    await wait(() => document.getElementById('fv-img').naturalWidth > 0)
    check('HEIC decoder result unpacks correctly', document.getElementById('fv-img').src === url)
    FullView.close(); FullView.open([{ path:'C:/late.heic' }], 0); FullView.close()
    const staleURL = URL.createObjectURL(await new Promise(r => c.toBlob(r)))
    release({ url:staleURL, width:256, height:128 }); await delay(100)
    check('late HEIC load stays closed', !FullView.isOpen() && !document.getElementById('fv-img').getAttribute('src'))
    RefHeic.toObjectUrl = originalDecoder
    FullView.open([{ url:c.toDataURL('image/png') }], 0)
    await wait(() => document.getElementById('fv-img').naturalWidth > 0)
    const stage = document.getElementById('fv-stage')
    stage.dispatchEvent(new PointerEvent('pointerdown', { button:0, pointerId:1, clientX:40, clientY:40 }))
    stage.dispatchEvent(new PointerEvent('pointerup', { button:0, pointerId:1, clientX:40, clientY:40 }))
    stage.dispatchEvent(new MouseEvent('dblclick', { bubbles:true })); await delay(450)
    check('double click keeps fullscreen open', FullView.isOpen()); FullView.close()
    let rafCalls = 0
    const nativeRaf = window.requestAnimationFrame
    window.requestAnimationFrame = fn => { rafCalls++; return nativeRaf(fn) }
    await PanoView.open(imagePath); await delay(250)
    const baseline = rafCalls; await delay(250)
    check('static panorama stops redraw', rafCalls === baseline)
    const shot = PanoView.snapshot(1280, '1x')
    check('panorama capture works', shot?.width === 1280 && shot.url.startsWith('data:image/png'))
    PanoView.close()
    const late = PanoView.open(imagePath); PanoView.close(); await late
    check('late panorama load stays closed', !PanoView.isOpen())
    window.requestAnimationFrame = nativeRaf
    const stream = c.captureStream(0), chunks = []
    const recorder = new MediaRecorder(stream, { mimeType:'video/webm;codecs=vp8' })
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data) }
    const stopped = new Promise(r => recorder.onstop = r); recorder.start()
    for (let i=0;i<15;i++) { ctx.fillStyle = `rgb(${i*15},100,120)`; ctx.fillRect(0,0,256,128); stream.getVideoTracks()[0].requestFrame(); await delay(80) }
    recorder.stop(); await stopped; stream.getTracks().forEach(t => t.stop())
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer())
    const videoPath = await window.writeVideoFixture(bytes.toBase64())
    const video = createItem({ type:'video', path:videoPath, w:256, h:128, video:{ time:.3, muted:false, loop:false, rate:1.5 } })
    await wait(() => video.media.readyState >= 2)
    check('video preferences restore', !video.media.muted && !video.media.loop && video.media.playbackRate === 1.5)
    selectOnly(video); stepFrame(1)
    check('video frame step advances', video.media.currentTime > 0)
    const time = video.media.currentTime; hideItem(video); showItem(video)
    await wait(() => video.media.readyState >= 2 && Math.abs(video.media.currentTime - time) < .1)
    check('folder retains video playhead', Math.abs(video.media.currentTime - time) < .1)
    const sv = serialize().items.find(i => i.id === video.id)
    check('video settings serialize', sv.video.rate === 1.5 && sv.video.loop === false && sv.video.time > 0)
    removeItem(video); selectMany(state.items.filter(i => i.type === 'image' && !i.hidden)); fitAll()
    RefSettings.open();
    check('settings opens as an accessible dialog', RefSettings.isOpen() && !!document.querySelector('[aria-modal="true"]'));
    await RefSettings.persist({defaultVideoMuted:false,defaultVideoLoop:false,defaultVideoRate:2,frameRate:60});
    const defaultVideo=createItem({type:'video',path:videoPath,w:256,h:128});
    check('video defaults apply to new items', !defaultVideo.media.muted && !defaultVideo.media.loop && defaultVideo.media.playbackRate===2 && vb.fps.value==='60');
    removeItem(defaultVideo);
    const persisted=await window.api.getPrefs();
    check('basic settings persist through IPC', persisted.frameRate===60 && persisted.defaultVideoRate===2);
    RefSettings.showTab('keys');
    const textInput=document.querySelector('[data-shortcut="board.text"]');
    textInput.focus();
    textInput.dispatchEvent(new KeyboardEvent('keydown',{key:'L',ctrlKey:true,altKey:true,bubbles:true}));
    await wait(()=>Shortcuts.binding('board.text')==='Ctrl+Alt+L');
    check('shortcut recorder saves actual keyboard input', Shortcuts.binding('board.text')==='Ctrl+Alt+L');
    const fitInput=document.querySelector('[data-shortcut="board.fit"]');
    fitInput.focus();
    fitInput.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true}));
    await delay(50);
    check('global shortcut conflict rejected', Shortcuts.binding('board.fit')==='F' && document.getElementById('settings-message').textContent.includes('冲突'));
    RefSettings.close();
    document.activeElement?.blur();setTool('select');
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'t',bubbles:true}));
    check('old customized key no longer triggers',state.tool==='select');
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'L',ctrlKey:true,altKey:true,bubbles:true}));
    check('new customized key triggers tool',state.tool==='text');setTool('select');
    const beforeFullscreen=JSON.stringify(state.cam);
    await setAppFullscreen(true);await delay(150);
    check('native fullscreen enters without fitting canvas',(await window.api.getPrefs()).fullscreen && JSON.stringify(state.cam)===beforeFullscreen);
    RefSettings.open();const rate=document.getElementById('setting-rate');rate.focus();
    rate.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true}));await delay(150);
    check('Ctrl F exits fullscreen from focused input',!(await window.api.getPrefs()).fullscreen);
    RefSettings.close();
    await RefSettings.setShortcut('image.next','ArrowDown');
    FullView.open([{url:c.toDataURL(),name:'first'},{url:c.toDataURL(),name:'second'}],0);
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
    check('image viewer custom shortcut works',document.getElementById('fv-name').textContent==='second');
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true}));await delay(150);
    check('Ctrl F works inside fullscreen image viewer',(await window.api.getPrefs()).fullscreen);FullView.close();await setAppFullscreen(false);
    await RefSettings.setShortcut('pano.auto','A');await PanoView.open(imagePath);
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'a',bubbles:true}));
    check('panorama custom shortcut works',document.getElementById('pano-auto').classList.contains('on'));
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true}));await delay(150);
    check('Ctrl F works inside panorama viewer',(await window.api.getPrefs()).fullscreen);PanoView.close();await setAppFullscreen(false);
    await RefSettings.persist({shortcuts:{},defaultVideoMuted:true,defaultVideoLoop:true,defaultVideoRate:1,frameRate:30});
    check('restore default shortcut map',Shortcuts.binding('board.text')==='T' && Shortcuts.binding('pano.auto')==='Space');
    check('normal images have no 360 badge', state.items.filter(i=>i.type==='image'&&!i.hidden).every(i=>!i.badge));
    const panoFixture=document.createElement('canvas');panoFixture.width=2048;panoFixture.height=1024;
    panoFixture.getContext('2d').fillRect(0,0,2048,1024);
    const panoPath=await window.api.saveCapture(panoFixture.toDataURL(),'360-fixture');
    const panoCard=createItem({path:panoPath,w:400,h:200});
    await wait(()=>!!panoCard.badge);
    check('recognized panorama has always-visible 360 badge',panoCard.badge.textContent==='360'&&getComputedStyle(panoCard.badge).opacity==='1');
    removeItem(panoCard);
    RefSettings.open();
    const feedback=document.querySelector('.settings-feedback');
    check('feedback message and issue link are correct',feedback.textContent.includes('欢迎反馈问题和想法')&&document.getElementById('feedback-link').textContent==='GitHub Issues');
    RefSettings.showTab('keys');
    check('feedback stays visible on shortcut tab',feedback.getBoundingClientRect().height>0);
    RefSettings.close();
    await wait(()=>document.querySelector('.tb-logo').naturalWidth>0);
    check('eagle titlebar asset loads',document.querySelector('.tb-logo').naturalWidth>0);
    check('no uncaught renderer errors', errors.length === 0)
    return { ok:true, checks, errors, projectPath }
  } catch (error) { return { ok:false, checks, error:error.stack, errors } }
})()
