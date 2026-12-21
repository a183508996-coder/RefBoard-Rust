'use strict'

window.ColorPicker = (() => {
  const overlay=document.getElementById('color-pick-overlay'),panel=document.getElementById('color-panel')
  const value=document.getElementById('color-value'),swatch=document.getElementById('color-swatch')
  const status=document.getElementById('color-status'),copy=document.getElementById('color-copy')
  const again=document.getElementById('color-again'),cancelButton=document.getElementById('color-cancel')
  const frozen=document.createElement('canvas');frozen.className='color-frozen-frame';overlay.appendChild(frozen)
  let picking=false,busy=false,pressed=false,generation=0,lastColor=null
  const editing=target=>target?.isContentEditable||['TEXTAREA','SELECT'].includes(target?.tagName)||(target?.tagName==='INPUT'&&!target.readOnly&&!['range','checkbox','radio','button'].includes(target.type))
  function updateButtons(){for(const button of document.querySelectorAll('[data-color-picker]')){button.classList.toggle('color-active',picking);button.setAttribute('aria-pressed',String(picking))}}
  function stop(){generation++;picking=false;busy=false;pressed=false;overlay.hidden=true;again.hidden=false;cancelButton.hidden=true;frozen.width=frozen.height=0;document.body.classList.remove('color-capturing');updateButtons()}
  function cancel(){stop();if(!lastColor)panel.hidden=true;else{panel.hidden=false;status.textContent='已取消取色，保留上一次 RGB 值'}}
  function close(){stop();panel.hidden=true}
  async function start(){
    if(window.RefSettings?.isOpen()||document.querySelector('dialog[open]'))return false
    if(picking){cancel();return false}
    const token=++generation;picking=true;busy=true;pressed=false;overlay.hidden=true;panel.hidden=true;again.hidden=true;cancelButton.hidden=false
    document.getElementById('ctxmenu')?.classList.add('hidden')
    document.body.classList.add('color-capturing');updateButtons()
    try{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
      if(token!==generation)return false
      const url=await window.api.captureColorFrame()
      if(token!==generation)return false
      const image=new Image();image.src=url;await image.decode()
      if(token!==generation)return false
      frozen.width=image.naturalWidth;frozen.height=image.naturalHeight;frozen.getContext('2d').drawImage(image,0,0)
      busy=false;overlay.hidden=false;panel.hidden=false;document.body.classList.remove('color-capturing')
      status.textContent='点击定格画面中的颜色 · Esc 取消';return true
    }catch(e){if(token===generation){stop();panel.hidden=false;status.textContent='取色失败：'+e.message}return false}
  }
  async function pickAt(x,y){
    if(!picking||busy)return
    const token=generation;busy=true;status.textContent='读取颜色…'
    try{
      const px=Math.floor(x*frozen.width/window.innerWidth),py=Math.floor(y*frozen.height/window.innerHeight)
      if(px<0||py<0||px>=frozen.width||py>=frozen.height)throw Error('请在画面内取色')
      const p=frozen.getContext('2d').getImageData(px,py,1,1).data
      lastColor={r:p[0],g:p[1],b:p[2],text:`RGB(${p[0]}, ${p[1]}, ${p[2]})`}
      stop();panel.hidden=false;value.value=lastColor.text;swatch.style.backgroundColor=lastColor.text;copy.disabled=false
      status.textContent='当前画面颜色 · 可复制 RGB 或再次取色'
    }catch(e){if(token===generation){busy=false;status.textContent='取色失败：'+e.message+'，请重新点选'}}
  }
  const block=e=>{e.preventDefault();e.stopImmediatePropagation()}
  for(const type of ['pointerdown','pointerup','mousedown','mouseup','click'])window.addEventListener(type,e=>{if(picking&&busy)block(e)},true)
  overlay.addEventListener('pointerdown',e=>{block(e);pressed=e.button===0})
  overlay.addEventListener('pointerup',e=>{block(e);if(pressed&&e.button===0){pressed=false;pickAt(e.clientX,e.clientY)}})
  overlay.addEventListener('pointercancel',e=>{block(e);pressed=false})
  for(const event of ['click','dblclick','contextmenu'])overlay.addEventListener(event,block)
  overlay.addEventListener('wheel',block,{passive:false})
  for(const button of document.querySelectorAll('[data-color-picker]'))button.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();start()})
  document.getElementById('color-close').addEventListener('click',close)
  cancelButton.addEventListener('click',cancel)
  value.addEventListener('click',()=>value.select())
  copy.addEventListener('click',async()=>{
    if(!lastColor)return
    try{await window.api.copyText(lastColor.text);status.textContent='已复制 '+lastColor.text}catch(e){status.textContent='复制失败：'+e.message}
  })
  window.addEventListener('keydown',e=>{
    if(picking){
      if(Shortcuts.matches('global.fullscreen',e)){cancel();return}
      block(e);if(e.key==='Escape')cancel();return
    }
    if(e.repeat||editing(e.target)||window.RefSettings?.isOpen()||document.querySelector('dialog[open]'))return
    const scope=window.PanoView?.isOpen()?'全景查看':window.FullView?.isOpen()?'全屏看图':'画布'
    if(Shortcuts.action(scope,e)?.endsWith('.colorPicker')){block(e);start()}
  },true)
  window.addEventListener('resize',()=>{if(picking)cancel()})
  return{start,cancel,close,isPicking:()=>picking,isReady:()=>picking&&!busy,get result(){return lastColor?{...lastColor}:null}}
})()
