'use strict'
;(function(root){
 const MAX_SOURCES=20
 function imageURL(value,base){
  if(typeof value!=='string'||value.length>100000000)return null
  value=value.trim();if(!value)return null
  if(value.startsWith('//')&&!base)value='https:'+value
  try{const u=new URL(value,base||undefined);if(u.username||u.password)return null;if(['http:','https:'].includes(u.protocol))return u.href;if(u.protocol==='data:'&&/^data:image\/(png|jpeg|jpg|gif|webp|bmp|avif|svg\+xml|heic|heif)(?:;charset=[\w-]+)?(;base64)?,/i.test(value))return value}catch{}
  return null
 }
 function uriList(text){return String(text||'').split(/\r?\n/).filter(s=>s.trim()&&!s.trim().startsWith('#')).map(s=>imageURL(s)).filter(Boolean)}
 function collect(strings,doc){
  const fallback=[...uriList(strings.uri),...uriList(strings.moz),...uriList(strings.plain)]
  const html=String(strings.html||''),found=[]
  let blob=false
  if(html&&html.length<=8*1024*1024&&doc){
   const fragment=doc.createElement('template');fragment.innerHTML=html
   const source=html.match(/SourceURL:(https?:\/\/[^\r\n]+)/i)?.[1]
   const base=imageURL(source)||imageURL(fragment.content.querySelector('base')?.getAttribute('href'))||fallback.find(s=>/^https?:/i.test(s))
   for(const img of fragment.content.querySelectorAll('img')){
    const values=[img.getAttribute('src'),img.getAttribute('data-src'),img.getAttribute('data-original')]
    if(values.some(v=>v?.startsWith('blob:')))blob=true
    let selected=values.map(v=>imageURL(v,base)).find(Boolean)
    if(!selected){const sets=String(img.getAttribute('srcset')||'').split(',').map(s=>s.trim().split(/\s+/));selected=sets.reverse().map(s=>imageURL(s[0],base)).find(Boolean)}
    if(selected)found.push(selected)
    if(found.length>=MAX_SOURCES)break
   }
  }
  return{urls:[...new Set(found.length?found:fallback)].slice(0,MAX_SOURCES),blob}
 }
 const api={MAX_SOURCES,imageURL,uriList,collect}
 if(typeof module!=='undefined'&&module.exports)module.exports=api
 else root.DropSources=api
})(typeof window==='undefined'?globalThis:window)
