// Run through the renderer diagnostics with REFBOARD_VIDEO_FIXTURES.first.
(async () => {
  const checks=[]
  const check=(name,value)=>{if(!value)throw Error(name);checks.push(name)}
  const delay=ms=>new Promise(r=>setTimeout(r,ms))
  const pixels=source=>{const c=document.createElement('canvas');c.width=64;c.height=40;const g=c.getContext('2d');g.imageSmoothingQuality='high';g.drawImage(source,0,0,64,40);return g.getImageData(0,0,64,40).data}
  const hash=data=>Array.from(data).reduce((a,b)=>Math.imul(a^b,16777619),2166136261)>>>0
  try {
    const fixture=window.REFBOARD_VIDEO_FIXTURES?.first
    if(!fixture)throw Error('Set REFBOARD_VIDEO_FIXTURES.first to a local panorama video fixture')
    await PanoVideo.open(fixture);await delay(200)
    const canvas=document.getElementById('pano-canvas'),initial=hash(pixels(canvas))
    const slider=document.getElementById('pv-seek');slider.value=String(PanoVideo.active.duration*.65)
    slider.dispatchEvent(new Event('input',{bubbles:true}));slider.dispatchEvent(new Event('change',{bubbles:true}))
    for(let i=0;i<200;i++){if(PanoVideo.active.videos.every(v=>!v.seeking&&v.currentTime>PanoVideo.active.duration*.6))break;await delay(20)}
    await delay(150)
    const live=pixels(canvas)
    check('paused seek updates visible pixels without playback',hash(live)!==initial)
    check('paused seek remains paused',PanoVideo.active.videos.every(v=>v.paused))
    const shot=await PanoView.capture(1280,'1x'),image=new Image();image.src=shot.url;await image.decode()
    const expected=pixels(image);let difference=0
    for(let i=0;i<live.length;i++)if(i%4!==3)difference+=Math.abs(live[i]-expected[i])
    const mae=difference/(64*40*3)
    check('visible target frame matches captured target with resampling tolerance',mae<12)
    return{ok:true,checks,mae}
  }catch(e){return{ok:false,checks,error:e.stack}}
  finally{PanoView.close()}
})()
