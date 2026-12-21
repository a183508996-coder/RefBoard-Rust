'use strict'
// Local streaming video sources; never read an entire INSV into renderer memory.
window.PanoVideo = (() => {
  let generation = 0, active = null
  let scrubbing = false, pendingScrub = false, resumeAfterScrub = false, scrubOwner = null, scrubSerial = 0
  const controls = document.getElementById('pano-video-controls')
  const play = document.getElementById('pv-play'), seek = document.getElementById('pv-seek')
  const time = document.getElementById('pv-time'), note = document.getElementById('pv-note')
  const lens = document.getElementById('pv-lens'), roll = document.getElementById('pv-roll')
  const url = p => window.api.mediaUrl(p)
  const fmt = s => `${Math.floor((s||0)/60)}:${String(Math.floor((s||0)%60)).padStart(2,'0')}`
  const pause = () => active?.pause()
  function waitEvent(v, event, timeout = 12000) {
    return new Promise((resolve,reject) => {
      const done = error => { clearTimeout(timer); v.removeEventListener(event,ok); v.removeEventListener('error',bad); error ? reject(error) : resolve() }
      const ok = () => done(), bad = () => done(Error(v.error?.message || '视频无法解码'))
      const timer = setTimeout(()=>done(Error('视频读取超时')),timeout)
      v.addEventListener(event,ok,{once:true}); v.addEventListener('error',bad,{once:true})
    })
  }
  function stitcher(videos) {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl',{alpha:false,preserveDrawingBuffer:true})
    if (!gl) throw Error('双鱼眼拼接需要 WebGL')
    const vertex = `attribute vec2 p;varying vec2 uv;void main(){uv=p*.5+.5;gl_Position=vec4(p,0.,1.);}`
    const fragment = `precision highp float;varying vec2 uv;uniform sampler2D a,b;uniform float lens,roll;
      const float PI=3.141592653589793;
      void main(){float lon=(uv.x-.5)*2.*PI,lat=(uv.y-.5)*PI;
        vec3 d=vec3(sin(lon)*cos(lat),sin(lat),-cos(lon)*cos(lat));
        d.xy=mat2(cos(roll),sin(roll),-sin(roll),cos(roll))*d.xy;
        float xy=max(length(d.xy),.000001),halfLens=lens*PI/360.;
        vec2 dir=d.xy/xy;
        vec2 f=vec2(.5)+vec2(dir.x,-dir.y)*acos(clamp(-d.z,-1.,1.))/(2.*halfLens);
        vec2 r=vec2(.5)+vec2(-dir.x,-dir.y)*acos(clamp(d.z,-1.,1.))/(2.*halfLens);
        float edge=max(.002,sin(halfLens-PI*.5));
        float weight=smoothstep(-edge,edge,-d.z);
        gl_FragColor=mix(texture2D(b,clamp(r,0.,1.)),texture2D(a,clamp(f,0.,1.)),weight);}`
    const compile = (type,src) => { const s=gl.createShader(type);gl.shaderSource(s,src);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(s));return s }
    const program=gl.createProgram(), vs=compile(gl.VERTEX_SHADER,vertex), fs=compile(gl.FRAGMENT_SHADER,fragment)
    gl.attachShader(program,vs);gl.attachShader(program,fs);gl.linkProgram(program)
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program))
    gl.useProgram(program)
    const buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW)
    const loc=gl.getAttribLocation(program,'p');gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0)
    const textures=videos.map((v,i)=>{gl.activeTexture(gl.TEXTURE0+i);const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);return t})
    gl.uniform1i(gl.getUniformLocation(program,'a'),0);gl.uniform1i(gl.getUniformLocation(program,'b'),1)
    const max=gl.getParameter(gl.MAX_TEXTURE_SIZE), full=Math.min(max,8192,videos[0].videoWidth*2)
    return {
      render(capture=false) {
        const width=Math.floor(Math.min(full,capture?full:3072)/2)*2
        if(canvas.width!==width){canvas.width=width;canvas.height=width/2}
        gl.viewport(0,0,canvas.width,canvas.height);gl.useProgram(program)
        gl.uniform1f(gl.getUniformLocation(program,'lens'),Number(lens.value)||200)
        gl.uniform1f(gl.getUniformLocation(program,'roll'),(Number(roll.value)||0)*Math.PI/180)
        videos.forEach((v,i)=>{gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,textures[i]);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,v)})
        gl.drawArrays(gl.TRIANGLES,0,3)
        return canvas
      },
      dispose(){ textures.forEach(t=>gl.deleteTexture(t));gl.deleteBuffer(buffer);gl.deleteProgram(program);gl.deleteShader(vs);gl.deleteShader(fs);gl.getExtension('WEBGL_lose_context')?.loseContext();canvas.width=canvas.height=1 }
    }
  }
  async function open(path, options={}) {
    window.PanoView.close()
    const token=++generation
    const spec=await window.api.panoramaSources(path)
    if(token!==generation)return
    const videos=[], pending=[], frameCallbacks=new Map()
    let stitch=null, disposed=false, lastFrame=-1, dirty=true, seekGeneration=0
    const dispose=()=>{if(disposed)return;disposed=true;for(const v of videos){if(frameCallbacks.has(v))v.cancelVideoFrameCallback?.(frameCallbacks.get(v));v.pause();v.removeAttribute('src');v.load()};frameCallbacks.clear();stitch?.dispose();if(active===provider){active=null;controls.hidden=true;scrubbing=false;pendingScrub=false;scrubOwner=null;scrubSerial++}}
    const provider={
      duration:0, videos,
      source(capture=false){return stitch?stitch.render(capture):videos[0]},
      playing:()=>!disposed&&!videos[0].paused&&!videos[0].ended,
      pause(){videos.forEach(v=>v.pause());play.textContent='播放'},
      async play(){if(disposed)return;if(videos[0].currentTime>=provider.duration-.05)await provider.seek(0);await Promise.all(videos.map(v=>v.play()));play.textContent='暂停';window.PanoView.invalidate()},
      async seek(value){const request=++seekGeneration;provider.pause();const target=Math.max(0,Math.min(provider.duration-.035,Number(value)||0));await Promise.all(videos.map(async v=>{if(Math.abs(v.currentTime-target)<.001&&!v.seeking)return;const ready=waitEvent(v,'seeked');v.currentTime=target;await ready}));if(disposed||request!==seekGeneration)return;dirty=true;provider.refreshControls();window.PanoView.refreshVideoFrame()},
      async freeze(){provider.pause();if(videos.some(v=>v.seeking))await Promise.all(videos.filter(v=>v.seeking).map(v=>waitEvent(v,'seeked')));if(videos[1]&&Math.abs(videos[1].currentTime-videos[0].currentTime)>.001){const ready=waitEvent(videos[1],'seeked');videos[1].currentTime=Math.min(videos[0].currentTime,provider.duration-.035);await ready}},
      refreshControls(){if(disposed)return;const v=videos[0];
        if(!scrubbing&&!pendingScrub){time.textContent=fmt(v.currentTime)+' / '+fmt(provider.duration);seek.value=String(v.currentTime)}
        play.textContent=provider.playing()?'暂停':'播放'},
      // Only the render loop may consume dirty/lastFrame. Updating labels must
      // not acknowledge a decoded frame before its pixels reach the texture.
      update(){if(disposed)return false;const v=videos[0];if(v.ended)provider.pause();if(videos[1]){const drift=videos[1].currentTime-v.currentTime;if(Math.abs(drift)>.08&&!videos[1].seeking)videos[1].currentTime=Math.min(v.currentTime,provider.duration-.035);if(v.seeking||videos[1].seeking)return false;if(v.readyState<2||videos[1].readyState<2)return false}
        provider.refreshControls()
        if(v.currentTime===lastFrame&&!dirty)return false;lastFrame=v.currentTime;dirty=false;return true},
      invalidate(){dirty=true;window.PanoView.refreshVideoFrame()},dispose
    }
    try {
      for (const path of spec.paths) {
        const video = document.createElement('video')
        videos.push(video)
        video.crossOrigin = 'anonymous'
        video.preload = 'auto'
        video.muted = videos.length > 1 || options.muted !== false
        video.playbackRate = options.rate || 1
        pending.push(waitEvent(video, 'loadeddata'))
        video.src = url(path)
      }
      await Promise.all(pending)
      if(disposed||token!==generation){dispose();return}
      // seeked may precede presentation of the decoded frame. Invalidate on
      // presentation too, including while paused, so GPU copies cannot stay old.
      for(const v of videos){if(v.requestVideoFrameCallback){const presented=()=>{if(disposed)return;dirty=true;window.PanoView.refreshVideoFrame();frameCallbacks.set(v,v.requestVideoFrameCallback(presented))};frameCallbacks.set(v,v.requestVideoFrameCallback(presented))}}
      if(videos.some(v=>!Number.isFinite(v.duration)||v.duration<=0))throw Error('视频时长无效')
      provider.duration=Math.min(...videos.map(v=>v.duration));seek.max=String(provider.duration);seek.value='0'
      lens.value='200';roll.value='0'
      if(spec.dual)stitch=stitcher(videos)
      active=provider;controls.hidden=false
      document.getElementById('pv-mute').textContent=videos[0].muted?'取消静音':'静音'
      document.getElementById('pv-calibration').hidden=!spec.dual
      note.textContent=spec.dual?'空格播放/暂停 · H 复位 · INSV 试验性拼接，不含官方标定/防抖':'空格播放/暂停 · H 复位视角 · I 吸色'
      await window.PanoView.openLive(path,provider)
      if(options.time>0)await provider.seek(options.time)
    }catch(e){dispose();if(token!==generation)return;throw e}
  }
  function togglePlayback(){if(!active)return;const p=active.playing()?active.pause():active.play();Promise.resolve(p).catch(e=>{note.textContent=e.message})}
  play.addEventListener('click',togglePlayback)
  document.getElementById('pv-mute').addEventListener('click',()=>{if(!active)return;const v=active.videos[0];v.muted=!v.muted;document.getElementById('pv-mute').textContent=v.muted?'取消静音':'静音'})
  function beginScrub() {
    if(!active||scrubbing)return
    resumeAfterScrub = pendingScrub && scrubOwner===active ? resumeAfterScrub : active.playing()
    scrubOwner=active;scrubbing=true;pendingScrub=false;scrubSerial++
    active.pause()
  }
  async function commitScrub() {
    if(!scrubbing||!scrubOwner||scrubOwner!==active)return
    const owner=scrubOwner,target=Number(seek.value),resume=resumeAfterScrub,serial=++scrubSerial
    scrubbing=false;pendingScrub=true
    try {
      await owner.seek(target)
      if(active!==owner||serial!==scrubSerial)return
      pendingScrub=false;owner.refreshControls()
      if(resume && target < owner.duration-.05)await owner.play()
    }catch(e){if(active===owner&&serial===scrubSerial){pendingScrub=false;note.textContent=e.message;owner.refreshControls()}}
  }
  seek.addEventListener('pointerdown',beginScrub)
  seek.addEventListener('input',()=>{beginScrub();if(active)time.textContent=fmt(Number(seek.value))+' / '+fmt(active.duration)})
  seek.addEventListener('change',()=>{beginScrub();commitScrub()})
  seek.addEventListener('pointerup',()=>setTimeout(()=>{if(scrubbing)commitScrub()},0))
  seek.addEventListener('pointercancel',()=>{if(!scrubbing)return;const owner=scrubOwner,resume=resumeAfterScrub;scrubbing=false;pendingScrub=false;scrubSerial++;owner?.refreshControls();if(resume&&active===owner)owner.play().catch(e=>{note.textContent=e.message})})
  document.getElementById('pv-prev').addEventListener('click',()=>active?.seek(active.videos[0].currentTime-1/30).catch(e=>{note.textContent=e.message}))
  document.getElementById('pv-next').addEventListener('click',()=>active?.seek(active.videos[0].currentTime+1/30).catch(e=>{note.textContent=e.message}))
  lens.addEventListener('input',()=>active?.invalidate());roll.addEventListener('input',()=>active?.invalidate())
  return {open,pause,togglePlayback,cancelPending(){generation++},get active(){return active}}
})()
