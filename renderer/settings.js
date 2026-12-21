'use strict'
;(function () {
  const overlay = document.createElement('div')
  overlay.id = 'settings-overlay'
  overlay.className = 'settings-overlay hidden'
  overlay.innerHTML = `
    <section class="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <header class="settings-head"><div><h2 id="settings-title">设置</h2><p>RefBoard 0.2.2 · 自动保存到本机</p></div><button id="settings-close" class="panel-x" aria-label="关闭设置">✕</button></header>
      <nav class="settings-tabs" aria-label="设置分类"><button data-settings-tab="basic" class="active">基础选项</button><button data-settings-tab="keys">快捷键</button></nav>
      <div id="settings-basic" class="settings-page">
        <h3>窗口</h3>
        <label class="setting-row"><span>窗口置顶<small>显示在其他应用上方</small></span><input id="setting-pin" type="checkbox" /></label>
        <label class="setting-row"><span>无边框窗口<small>切换时保留当前画布</small></span><input id="setting-frameless" type="checkbox" /></label>
        <label class="setting-row"><span>应用全屏<small>本次运行生效；全屏显示工作区，不改变画布视角</small></span><input id="setting-fullscreen" type="checkbox" /></label>
        <h3>视频</h3><p class="settings-note">静音、循环和倍速默认值用于新添加的视频；已有工程保留各自的播放设置。</p>
        <label class="setting-row"><span>默认静音</span><input id="setting-muted" type="checkbox" /></label>
        <label class="setting-row"><span>默认循环</span><input id="setting-loop" type="checkbox" /></label>
        <label class="setting-row"><span>默认播放倍速</span><select id="setting-rate"><option value=".1">0.1×</option><option value=".25">0.25×</option><option value=".5">0.5×</option><option value="1">1×</option><option value="1.5">1.5×</option><option value="2">2×</option><option value="4">4×</option></select></label>
        <label class="setting-row"><span>逐帧步进帧率<small>按设定时间间隔步进，非自动检测实际编码帧率</small></span><select id="setting-fps"><option>24</option><option>25</option><option>30</option><option>50</option><option>60</option></select></label>
      </div>
      <div id="settings-keys" class="settings-page hidden"><div class="shortcut-intro"><p>点击右侧按键框，直接按下新快捷键。同场景冲突会提示；通用快捷键不能与其他场景冲突。</p><button id="shortcuts-reset">恢复全部默认</button></div><div id="shortcut-rows"></div><h3>鼠标与编辑操作（固定）</h3><p class="settings-note">滚轮缩放 · 中键拖动平移 · 右键拖动窗口<br>Alt + 滚轮旋转 · Shift + 滚轮缩放选中素材<br>Ctrl / Shift + 单击增减选择 · 空白处拖动框选<br>拖动角点等比缩放，Alt + 拖动角点自由缩放<br>双击视频播放 / 暂停，双击全景图打开全景<br>全屏看图：滚轮缩放、拖动平移、双击切换 1:1、单击关闭<br>全景：拖动查看、滚轮缩放、双击复位<br>文字编辑：Esc 结束编辑；文件夹改名：Enter 确认、Esc 取消<br>F12：开发者工具（保留键）</p></div>
      <footer class="settings-footer"><span id="settings-message" role="status" aria-live="polite">快捷键可在对应分页中修改</span><button id="settings-done">完成</button></footer>
      <div class="settings-feedback"><span>欢迎反馈问题和想法</span><button type="button" id="feedback-link" title="点击复制反馈网址">GitHub Issues</button></div>
    </section>`
  document.body.appendChild(overlay)
  let lastFocus = null, saving = false
  const el = id => document.getElementById(id)
  const isOpen = () => !overlay.classList.contains('hidden')
  const message = (text, error=false) => { el('settings-message').textContent=text;el('settings-message').classList.toggle('error',error) }
  function open() { lastFocus=document.activeElement;sync();overlay.classList.remove('hidden');el('settings-close').focus() }
  function close() { overlay.classList.add('hidden');if(lastFocus?.isConnected)lastFocus.focus() }
  function showTab(tab) {
    for(const b of overlay.querySelectorAll('[data-settings-tab]'))b.classList.toggle('active',b.dataset.settingsTab===tab)
    el('settings-basic').classList.toggle('hidden',tab!=='basic');el('settings-keys').classList.toggle('hidden',tab!=='keys')
  }
  function sync() {
    el('setting-pin').checked=!!state.prefs.alwaysOnTop
    el('setting-frameless').checked=!!state.prefs.frameless
    el('setting-fullscreen').checked=!!state.fullscreen
    el('setting-muted').checked=state.prefs.defaultVideoMuted!==false
    el('setting-loop').checked=state.prefs.defaultVideoLoop!==false
    el('setting-rate').value=String(state.prefs.defaultVideoRate||1)
    el('setting-fps').value=String(state.prefs.frameRate||30)
    // Option values use canonical numbers so persisted .25 and .1 select correctly.
    for(const input of overlay.querySelectorAll('.shortcut-capture')) input.value=Shortcuts.display(Shortcuts.binding(input.dataset.shortcut))
    const hints={ 'btn-pin':'board.pin','btn-arrange':'board.arrange','vb-play':'board.primary','vb-prev':'board.prevFrame','vb-next':'board.nextFrame' }
    for(const [id,action]of Object.entries(hints)){const b=el(id);b.title=Shortcuts.definitions.find(d=>d.id===action).title+' ('+Shortcuts.display(Shortcuts.binding(action))+')'}
    for(const [tool,action]of Object.entries({select:'board.select',text:'board.text',pen:'board.pen',ocr:'board.ocr'})){
      const b=document.querySelector('#toolbar [data-tool="'+tool+'"]');b.title=Shortcuts.definitions.find(d=>d.id===action).title+' ('+Shortcuts.display(Shortcuts.binding(action))+')'
    }
    const folder=document.querySelector('#toolbar [data-act="folder"]');folder.title='新建文件夹 ('+Shortcuts.display(Shortcuts.binding('board.folder'))+')'
    el('exit-fullscreen').title='退出全屏 ('+Shortcuts.display(Shortcuts.binding('global.fullscreen'))+')'
    const hintActions={'打字':'board.text','画笔':'board.pen','取字':'board.ocr','文件夹':'board.folder','全屏看图 / 播放':'board.primary','排布':'board.arrange','适应窗口':'board.fit'}
    for(const span of document.querySelectorAll('.eh-keys span'))for(const [text,action]of Object.entries(hintActions))if(span.textContent.includes(text))span.querySelector('b').textContent=Shortcuts.display(Shortcuts.binding(action))
    const key = id => Shortcuts.display(Shortcuts.binding(id))
    document.querySelector('#ctxmenu [data-act="paste-image"]').textContent='粘贴剪贴板图片 ('+key('board.pasteImage')+')'
    for(const span of document.querySelectorAll('.eh-keys span'))if(span.textContent.includes('逐帧'))span.querySelector('b').textContent=key('board.prevFrame')+' / '+key('board.nextFrame')
    document.querySelector('.fv-hint').textContent='滚轮缩放 · 拖动平移 · 双击 1:1 · '+key('image.prev')+' / '+key('image.next')+' 切换 · '+key('image.close')+' / '+key('image.escape')+' 关闭'
    document.querySelector('.pano-hint').textContent='拖动查看 · 滚轮缩放 · 双击复位 · '+key('pano.close')+' 关闭'
  }
  async function persist(patch) {
    const prefs=await window.api.setPrefs(patch)
    Object.assign(state.prefs,prefs)
    Shortcuts.configure(state.prefs.shortcuts)
    vb.fps.value=String(state.prefs.frameRate||30)
    applyChrome();sync();message('已保存')
  }
  async function setShortcut(id,value) {
    if(saving || !value)return
    const problem=Shortcuts.conflict(id,value)
    if(problem){message(problem,true);sync();return}
    saving=true
    try{
      const next={...state.prefs.shortcuts}
      const def=Shortcuts.definitions.find(d=>d.id===id)
      if(value===def.key)delete next[id];else next[id]=value
      await persist({shortcuts:next})
    }catch(err){message('保存失败：'+err.message,true)}finally{saving=false}
  }
  let scope=''
  for(const def of Shortcuts.definitions){
    if(def.scope!==scope){scope=def.scope;const h=document.createElement('h3');h.textContent=scope;el('shortcut-rows').appendChild(h)}
    const row=document.createElement('label');row.className='shortcut-row'
    const title=document.createElement('span');title.textContent=def.title+(def.alias?'（默认也可用 '+def.alias+'）':'')
    const input=document.createElement('input');input.className='shortcut-capture';input.readOnly=true;input.dataset.shortcut=def.id;input.setAttribute('aria-label',def.title+'的快捷键')
    const reset=document.createElement('button');reset.type='button';reset.textContent='默认';reset.title='恢复 '+Shortcuts.display(def.key);reset.addEventListener('click',e=>{e.preventDefault();setShortcut(def.id,def.key)})
    row.append(title,input,reset);el('shortcut-rows').appendChild(row)
  }
  for(const option of el('setting-rate').options)option.value=String(Number(option.value))
  for(const [id,key,type]of [['setting-pin','alwaysOnTop','bool'],['setting-muted','defaultVideoMuted','bool'],['setting-loop','defaultVideoLoop','bool'],['setting-rate','defaultVideoRate','number'],['setting-fps','frameRate','number']]){
    el(id).addEventListener('change',async()=>{try{await persist({[key]:type==='bool'?el(id).checked:Number(el(id).value)})}catch(err){message('保存失败：'+err.message,true);sync()}})
  }
  el('setting-frameless').addEventListener('change',()=>{toggleFrame().catch(err=>{message(err.message,true);sync()})})
  el('setting-fullscreen').addEventListener('change',()=>setAppFullscreen(el('setting-fullscreen').checked))
  vb.fps.addEventListener('change',()=>persist({frameRate:Number(vb.fps.value)}).catch(err=>message(err.message,true)))
  el('shortcuts-reset').addEventListener('click',async()=>{try{await persist({shortcuts:{}})}catch(err){message(err.message,true)}})
  window.addEventListener('shortcut:capture',e=>setShortcut(e.detail.id,e.detail.value))
  for(const b of overlay.querySelectorAll('[data-settings-tab]'))b.addEventListener('click',()=>showTab(b.dataset.settingsTab))
  for(const id of ['settings-close','settings-done'])el(id).addEventListener('click',close)
  for(const id of ['btn-settings','tool-settings'])el(id).addEventListener('click',open)
  el('exit-fullscreen').addEventListener('click',()=>setAppFullscreen(false))
  el('feedback-link').addEventListener('click',async()=>{
    try { await window.api.copyText('https://github.com/a183508996-coder/RefBoard-Rust/issues');message('反馈网址已复制') }
    catch (err) { message('复制失败：'+err.message,true) }
  })
  overlay.addEventListener('mousedown',e=>{if(e.target===overlay)close()})
  window.addEventListener('keydown',e=>{
    if(!isOpen())return
    if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close();return}
    if(e.key==='Tab'){
      const list=[...overlay.querySelectorAll('button,input,select')].filter(b=>!b.disabled&&b.getClientRects().length)
      const first=list[0],last=list[list.length-1]
      if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}
      else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}
    }
  },true)
  window.RefSettings={open,close,sync,isOpen,showTab,setShortcut,persist}
  sync()
})()
