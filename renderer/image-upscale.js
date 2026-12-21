'use strict'
window.FrameScale = (() => {
  const MAX_PIXELS = 33554432, MAX_SIDE = 8192
  function dimensions(w,h,scale=1) {
    if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)throw Error('图片尚未加载')
    const factor=Math.min(Number(scale)||1,MAX_SIDE/w,MAX_SIDE/h,Math.sqrt(MAX_PIXELS/(w*h)))
    return {width:Math.max(1,Math.floor(w*factor)),height:Math.max(1,Math.floor(h*factor))}
  }
  function render(source,scale=1) {
    const w=source.naturalWidth||source.videoWidth||source.width,h=source.naturalHeight||source.videoHeight||source.height
    const size=dimensions(w,h,scale),c=document.createElement('canvas');c.width=size.width;c.height=size.height
    const ctx=c.getContext('2d');ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(source,0,0,c.width,c.height)
    return c
  }
  const dialog=document.createElement('dialog');dialog.className='upscale-dialog'
  dialog.innerHTML='<form method="dialog"><h3>提升图片分辨率</h3><p id="upscale-info"></p><label>放大倍率 <select id="upscale-scale"><option value="2">2×</option><option value="4">4×</option></select></label><p id="upscale-size"></p><p class="upscale-note">本地高质量插值，增加像素尺寸，不会恢复原片不存在的细节。最大 8192 边长、约 3200 万像素。生成新图片，保留原图。</p><p id="upscale-error" role="status"></p><div class="pv-row"><button type="button" id="upscale-cancel">取消</button><button type="submit" id="upscale-create">生成并放到画布</button></div></form>'
  document.body.appendChild(dialog)
  const scale=dialog.querySelector('#upscale-scale'),create=dialog.querySelector('#upscale-create'),error=dialog.querySelector('#upscale-error')
  let source=null,save=null,generation=0
  function sizeText(){if(!source)return;const s=dimensions(source.naturalWidth,source.naturalHeight,Number(scale.value));dialog.querySelector('#upscale-size').textContent=`输出：${s.width} × ${s.height}`}
  scale.addEventListener('change',sizeText)
  dialog.querySelector('#upscale-cancel').addEventListener('click',()=>dialog.close())
  dialog.addEventListener('close',()=>{generation++;source=null;save=null})
  dialog.querySelector('form').addEventListener('submit',async e=>{
    e.preventDefault();if(!source||create.disabled)return
    const token=generation;create.disabled=true;error.textContent='生成中…'
    try{await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));if(token!==generation)return
      const canvas=render(source,Number(scale.value));const url=canvas.toDataURL('image/png');canvas.width=canvas.height=1
      if(token!==generation)return;await save(url);if(token===generation)dialog.close()
    }catch(e){error.textContent=e.message}finally{create.disabled=false}
  })
  return {dimensions,render,open(image,onSave){if(!image?.naturalWidth)throw Error('图片尚未加载');source=image;save=onSave;generation++;create.disabled=false;error.textContent='';scale.value='2';dialog.querySelector('#upscale-info').textContent=`原图：${image.naturalWidth} × ${image.naturalHeight}`;sizeText();dialog.showModal()}}
})()
