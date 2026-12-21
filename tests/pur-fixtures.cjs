const fs=require('fs'),crypto=require('crypto'),{DatabaseSync}=require('node:sqlite')
const ident=[1,0,0,1,0,0]
function matrix(m=ident){const b=Buffer.alloc(77);b.writeUInt32BE(80);[m[0],m[1],0,m[2],m[3],0,m[4],m[5],1].forEach((n,i)=>b.writeDoubleBE(n,5+i*8));return b.toString('latin1')}
function bounds(x,y,w,h){const name=Buffer.from('QPainterPath\0'),b=Buffer.alloc(5+4+name.length+4+100+8);b.writeUInt32BE(1024);b.writeUInt32BE(name.length,5);name.copy(b,9);let p=9+name.length;b.writeUInt32BE(5,p);p+=4;for(const [i,pt]of [[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]].entries()){b.writeUInt32BE(i?1:0,p);b.writeDoubleBE(pt[0],p+4);b.writeDoubleBE(pt[1],p+12);p+=20}return b.toString('latin1')}
function qstring(s){const raw=Buffer.from(s,'utf16le').swap16(),b=Buffer.alloc(4+raw.length);b.writeUInt32BE(raw.length);raw.copy(b,4);return b}
function createPur(file,{images=[{id:1,width:100,height:80,data:Buffer.from('png fixture'),format:'PNG'}],items=[{id:1,image:1}],groups=[],notes=[]}={}){
 const dbFile=file+'.sqlite',db=new DatabaseSync(dbFile)
 db.exec('CREATE TABLE images(id INTEGER PRIMARY KEY,width INTEGER,height INTEGER,data BLOB,format TEXT,source_type INTEGER,source TEXT,checksum TEXT);CREATE TABLE items(id INTEGER PRIMARY KEY,parent INTEGER,transform TEXT,z REAL,opacity REAL,locked INTEGER,name TEXT);CREATE TABLE items_images(id INTEGER PRIMARY KEY,image INTEGER,image_transform TEXT,image_bounds TEXT,flags INTEGER);CREATE TABLE items_groups(id INTEGER PRIMARY KEY);CREATE TABLE items_notes(id INTEGER PRIMARY KEY,text TEXT,text_color TEXT);CREATE TABLE items_drawings(id INTEGER PRIMARY KEY);')
 for(const i of images)db.prepare('INSERT INTO images VALUES(?,?,?,?,?,?,?,?)').run(i.id,i.width,i.height,i.data||null,i.format,i.data?1:2,i.source||null,i.checksum||crypto.createHash('md5').update(i.data||'').digest('hex'))
 const base=i=>db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?,?)').run(i.id,i.parent??-1,matrix(i.matrix),i.z||1,i.opacity??1,0,'Fixture')
 for(const i of groups){base(i);db.prepare('INSERT INTO items_groups VALUES(?)').run(i.id)}
 for(const i of items){base(i);const im=images.find(x=>x.id===i.image),w=im?.width||100,h=im?.height||80;db.prepare('INSERT INTO items_images VALUES(?,?,?,?,?)').run(i.id,i.image,matrix(i.imageMatrix||[1,0,0,1,-w/2,-h/2]),i.bounds||bounds(-w/2,-h/2,w,h),1)}
 for(const i of notes){base(i);db.prepare('INSERT INTO items_notes VALUES(?,?,?)').run(i.id,i.text,'#aabbcc')}
 db.close();const raw=fs.readFileSync(dbFile);fs.unlinkSync(dbFile);const h=Buffer.alloc(108);qstring('2.1').copy(h);h.writeBigUInt64BE(BigInt(raw.length),14);qstring('2.1.3').copy(h,22);h.writeUInt32BE(64,36)
 const result=Buffer.concat([h,raw.subarray(108),raw.subarray(0,108)]),sum=crypto.createHash('md5').update(result.subarray(104)).digest('hex');qstring(sum).copy(result,36);fs.writeFileSync(file,result)
 return file
}
module.exports={matrix,bounds,createPur}
