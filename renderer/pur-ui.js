'use strict'
window.PurImport=(()=>{
  const progress=document.getElementById('pur-progress'),resultDialog=document.getElementById('pur-result'),status=document.getElementById('pur-status'),meter=document.getElementById('pur-meter'),cancel=document.getElementById('pur-cancel')
  let busy=false,lastResult=null,cancelled=false
  async function cancelImport(){cancelled=true;cancel.disabled=true;status.textContent='正在取消…';await window.api.cancelPur()}
  cancel.addEventListener('click',cancelImport)
  progress.addEventListener('cancel',e=>{e.preventDefault();cancelImport()})
  document.getElementById('pur-result-close').addEventListener('click',()=>resultDialog.close())
  window.api.onPurProgress(p=>{if(!busy||cancelled)return;status.textContent=p.phase+(p.total?' · '+p.done+' / '+p.total:'');if(p.total){meter.max=p.total;meter.value=p.done}else meter.removeAttribute('value')})
  async function bake(item){
    const r=item.purRaster;if(!r)return
    await window.api.permitMedia(item.path)
    const image = new Image()
    image.crossOrigin = 'anonymous'
    let objectUrl
    try {
      if (isHeic(item.path)) objectUrl = URL.createObjectURL(await window.api.heicBlob(item.path))
      image.src = objectUrl || toFileURL(item.path)
      await image.decode()
    if(cancelled)throw Error('已取消导入')
    const canvas=document.createElement('canvas');canvas.width=Math.round(r.w);canvas.height=Math.round(r.h)
    if(canvas.width<1||canvas.height<1||canvas.width*canvas.height>80000000)throw Error('裁剪图片过大，无法转换')
    const g=canvas.getContext('2d');g.globalAlpha=r.opacity
    if(r.flipY){g.translate(0,canvas.height);g.scale(1,-1)}
    g.drawImage(image,r.x,r.y,r.w,r.h,0,0,canvas.width,canvas.height)
    item.path=await window.api.saveCapture(canvas.toDataURL('image/png'),'pur-crop')
      canvas.width = canvas.height = 0
      delete item.purRaster
    } finally {
      image.removeAttribute('src')
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }
  async function open(filePath,confirmed=false){
    if(busy)return false
    commitAllTextEdits()
    if(!confirmed&&hasUnsavedChanges()&&!(await window.api.confirmDiscard()))return false
    busy=true;cancelled=false;cancel.disabled=false;status.textContent='选择 .pur 文件…';meter.removeAttribute('value');progress.showModal()
    try{
      const result=await window.api.importPur(filePath)
      if(!result)return false
      for(const item of result.data.items){if(cancelled)throw Error('已取消导入');if(item.purRaster){status.textContent='转换裁剪与翻转图片…';await bake(item)}}
      if(cancelled)throw Error('已取消导入')
      BoardCore.validateBoard(result.data)
      await loadBoard(result.data);await window.api.newProject();state.projectPath=null;savedBoardJSON=null
      fitAll();setProjectLabel(null);document.getElementById('tb-project').textContent=basename(result.source)+'（已导入）'
      lastResult=result;progress.close()
      document.getElementById('pur-result-count').textContent=`已导入 ${result.summary.imageItems} 个图片对象、${result.summary.notes} 条文字；提取 ${result.summary.imageAssets} 份图片素材。`
      const list=document.getElementById('pur-warnings');list.replaceChildren()
      for(const warning of result.summary.warnings){const li=document.createElement('li');li.textContent=warning.message+'（'+warning.count+'）';list.appendChild(li)}
      resultDialog.showModal();toast('已导入 PureRef，请保存为 .refboard');return true
    }catch(e){toast('PureRef 导入未完成：'+e.message);return false}
    finally{busy=false;if(progress.open)progress.close()}
  }
  document.getElementById('btn-import-pur').addEventListener('click',()=>open())
  return{open,isBusy:()=>busy,get lastResult(){return lastResult}}
})()
