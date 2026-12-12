// Rain-soon accuracy study: collects the site's own forecast and the radar's answer
// for 50 fixed points every 5 minutes, and writes CSV files to the study-data branch.
// Usage: node study/collect.mjs <site index.html> <data dir> <minutes to run>
import fs from "node:fs";import zlib from "node:zlib";import vm from "node:vm";import crypto from "node:crypto";import path from "node:path";
const [,,SITE,DATA,RUNMIN="5"]=process.argv;
const LOG=(...a)=>console.log(new Date().toISOString().slice(11,19),...a);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const NPTS=50,LEADS_OUT=[0,5,10,15,20,25,30,35,40,45,50,55,60];

// ---- the site's own model code, taken from index.html so the study tests what the site runs
function loadModel(){
  const src=fs.readFileSync(SITE,"utf8");
  const a=src.indexOf("const UB="),b=src.indexOf("function render(");
  if(a<0||b<0||b<a)throw new Error("model code not found in index.html");
  const code=src.slice(a,b);
  const ctx={console,Math,Float32Array,Uint8Array,Map,Date,document:{},LANG:"he",T:()=>""};vm.createContext(ctx);
  const M=vm.runInContext(code+";({nowcast,compute,frameGeo,toGrid,decode,comb,LEADS,N,TS,Z,RAIN})",ctx);
  return{...M,ver:crypto.createHash("sha1").update(code).digest("hex").slice(0,8)};
}

// ---- minimal PNG decoder (8-bit, palette or RGB/RGBA/grey), enough for RainViewer tiles
function png(buf){
  if(buf.readUInt32BE(0)!==0x89504e47)throw new Error("not png");
  let o=8,W,H,bd,ct,il,pal=null,trns=null;const idat=[];
  while(o<buf.length){const len=buf.readUInt32BE(o),type=buf.toString("ascii",o+4,o+8),d=buf.subarray(o+8,o+8+len);o+=12+len;
    if(type=="IHDR"){W=d.readUInt32BE(0);H=d.readUInt32BE(4);bd=d[8];ct=d[9];il=d[12]}
    else if(type=="PLTE")pal=d;else if(type=="tRNS")trns=d;else if(type=="IDAT")idat.push(d);else if(type=="IEND")break}
  if(il)throw new Error("interlaced png");
  const ch={0:1,2:3,3:1,4:2,6:4}[ct],bpp=Math.max(1,ch*bd/8),stride=Math.ceil(W*ch*bd/8);
  const raw=zlib.inflateSync(Buffer.concat(idat)),px=Buffer.alloc(H*stride);let prev=Buffer.alloc(stride);
  for(let y=0;y<H;y++){const f=raw[y*(stride+1)],s=raw.subarray(y*(stride+1)+1,(y+1)*(stride+1)),r=px.subarray(y*stride,(y+1)*stride);
    for(let i=0;i<stride;i++){const a=i>=bpp?r[i-bpp]:0,b=prev[i],c=i>=bpp?prev[i-bpp]:0;let v=s[i];
      if(f==1)v+=a;else if(f==2)v+=b;else if(f==3)v+=(a+b)>>1;else if(f==4){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);v+=pa<=pb&&pa<=pc?a:pb<=pc?b:c}
      r[i]=v&255}prev=r}
  const out=new Uint8ClampedArray(W*H*4);
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){const q=(y*W+x)*4;let R,G,B,A=255;
    const samp=k=>{if(bd==8)return px[y*stride+x*ch+k];if(bd==16)return px[y*stride+(x*ch+k)*2];const bit=(x*ch+k)*bd,byte=px[y*stride+(bit>>3)];return(byte>>(8-bd-(bit&7)))&((1<<bd)-1)};
    if(ct==3){const i=samp(0);R=pal[i*3];G=pal[i*3+1];B=pal[i*3+2];A=trns&&i<trns.length?trns[i]:255}
    else if(ct==0||ct==4){R=G=B=bd<8?samp(0)*255/((1<<bd)-1):samp(0);if(ct==4)A=samp(1)}
    else{R=samp(0);G=samp(1);B=samp(2);if(ct==6)A=samp(3)}
    out[q]=R;out[q+1]=G;out[q+2]=B;out[q+3]=A}
  return{width:W,height:H,data:out};
}
// the browser draws tiles into a canvas and reads them back; canvas keeps colour premultiplied by alpha
function premul(img){const d=img.data;for(let i=0;i<d.length;i+=4){const a=d[i+3];if(a<255&&a>0){for(let k=0;k<3;k++)d[i+k]=Math.round(Math.round(d[i+k]*a/255)*255/a)}else if(a==0){d[i]=d[i+1]=d[i+2]=0}}return img}

async function get(url,kind="json",tries=3){
  for(let i=0;i<tries;i++){try{const r=await fetch(url,{headers:{"user-agent":"rain-soon-study (github.com/danielvahd/rain-soon)"}});
      if(r.status==404&&kind=="png")return null;if(!r.ok)throw new Error(r.status+" "+url);
      return kind=="json"?await r.json():Buffer.from(await r.arrayBuffer())}catch(e){if(i==tries-1)throw e;await sleep(2000*(i+1))}}
}
const tileCache=new Map();
async function tile(url){if(tileCache.has(url))return tileCache.get(url);const b=await get(url,"png");const t=b?premul(png(b)):null;tileCache.set(url,t);
  if(tileCache.size>400)tileCache.delete(tileCache.keys().next().value);return t}

// ---- files
const dayOf=t=>new Date(t*1000).toISOString().slice(0,10);
function readJSON(f,d){try{return JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){return d}}
function append(f,header,lines){if(!lines.length)return;const p=path.join(DATA,f);const add=(fs.existsSync(p)?"":header+"\n")+lines.join("\n")+"\n";fs.appendFileSync(p,add)}

async function main(){
  const M=loadModel();LOG("model version",M.ver);
  fs.mkdirSync(path.join(DATA,"data"),{recursive:true});
  const status=readJSON(path.join(DATA,"status.json"),{started:null,cycles:0,errors:0});
  let pts=readJSON(path.join(DATA,"points.json"),null);
  const meta0=await get("https://api.rainviewer.com/public/weather-maps.json");
  if(!pts){ // first run: keep the first 50 candidates that the radar covers
    const C=readJSON(new URL("./candidates.json",import.meta.url).pathname).candidates;pts=[];
    for(const [lat,lon] of C){if(pts.length>=NPTS)break;const g=M.frameGeo(lat,lon);
      const t=await tile(`${meta0.host}/v2/coverage/0/${M.TS}/${M.Z}/${g.tx}/${g.ty}/0/0_0.png`);
      let cov=null;if(t){const x=Math.min(M.TS-1,Math.floor(g.u.x*2-M.TS)),y=Math.min(M.TS-1,Math.floor(g.u.y*2-M.TS));cov=t.data[(y*t.width+x)*4+3]<128}
      if(cov!==false)pts.push({id:pts.length,lat,lon,cov})}
    fs.writeFileSync(path.join(DATA,"points.json"),JSON.stringify({made:new Date().toISOString(),points:pts},null,1));LOG("picked",pts.length,"points")}
  else pts=pts.points;
  const geos=pts.map(p=>M.frameGeo(p.lat,p.lon));
  const seen=readJSON(path.join(DATA,"seen.json"),{frames:[]});const seenSet=new Set(seen.frames);
  let model=null,modelAt=0;
  const end=Date.now()+RUNMIN*60000;
  while(true){
    const now=Date.now();
    try{await cycle()}catch(e){status.errors++;status.lastError=String(e).slice(0,300);LOG("cycle error",e)}
    status.cycles++;status.last=new Date().toISOString();status.model=M.ver;if(!status.started)status.started=status.last;
    fs.writeFileSync(path.join(DATA,"status.json"),JSON.stringify(status,null,1));
    try{const fl=fs.readdirSync(path.join(DATA,"data")).filter(f=>f.endsWith(".csv")).sort();fs.writeFileSync(path.join(DATA,"index.json"),JSON.stringify({files:fl,updated:status.last}))}catch(e){}
    seen.frames=[...seenSet].sort((a,b)=>a-b).slice(-200);fs.writeFileSync(path.join(DATA,"seen.json"),JSON.stringify(seen));
    const next=Math.ceil((Date.now()+1000)/300000)*300000+20000;if(next>end)break;
    await sleep(next-Date.now());
  }
  async function cycle(){
    const meta=await get("https://api.rainviewer.com/public/weather-maps.json"),host=meta.host;
    const past=(meta.radar&&meta.radar.past||[]);
    // radar grids per point for the frames the site would use (last 4), plus any frame not yet recorded
    const need=new Set(past.slice(-4).map(f=>f.time));for(const f of past)if(!seenSet.has(f.time))need.add(f.time);
    const grids=new Map(); // time -> [grid per point]
    for(const f of past){if(!need.has(f.time))continue;const per=[];let any=false;
      const winCache=new Map();
      for(const g of geos){const key=g.tx+"/"+g.ty;if(winCache.has(key)){per.push(winCache.get(key));continue}
        const W=3*M.TS,img={width:W,height:W,data:new Uint8ClampedArray(W*W*4)};let ok=false;
        for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){const t=await tile(`${host}${f.path}/${M.TS}/${M.Z}/${g.tx+i}/${g.ty+j}/2/0_0.png`).catch(()=>null);
          if(!t)continue;ok=true;for(let y=0;y<M.TS;y++){const s=y*M.TS*4;img.data.set(t.data.subarray(s,s+M.TS*4),(((j+1)*M.TS+y)*W+(i+1)*M.TS)*4)}}
        const gr=ok?M.toGrid(img):null;if(ok)any=true;winCache.set(key,gr);per.push(gr)}
      if(any)grids.set(f.time,per)}
    // observations: radar value at each point, and the highest value within 1 cell (about 2 km)
    const obs=[];
    for(const [t,per] of [...grids].sort((a,b)=>a[0]-b[0])){if(seenSet.has(t))continue;
      const d=[],n=[];per.forEach((g,k)=>{if(!g){d.push("");n.push("");return}const u=geos[k].u,cx=Math.floor(u.x),cy=Math.floor(u.y);let mx=-99;
        for(let y=cy-1;y<=cy+1;y++)for(let x=cx-1;x<=cx+1;x++)mx=Math.max(mx,g[y*M.N+x]);d.push(g[cy*M.N+cx]);n.push(mx)});
      obs.push([t,...d,...n].join(","));seenSet.add(t)}
    const oh="ft,"+pts.map(p=>"d"+p.id).join(",")+","+pts.map(p=>"n"+p.id).join(",");
    const byDay={};for(const l of obs){const d=dayOf(+l.split(",")[0]);(byDay[d]=byDay[d]||[]).push(l)}
    for(const d in byDay)append(`data/obs-${d}.csv`,oh,byDay[d]);
    // model (Open-Meteo), refreshed every 30 minutes for all points in one request
    if(!model||Date.now()-modelAt>30*60000){try{
        const la=pts.map(p=>p.lat.toFixed(4)).join(","),lo=pts.map(p=>p.lon.toFixed(4)).join(",");
        const j=await get(`https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&hourly=precipitation_probability,precipitation&minutely_15=precipitation&forecast_hours=3&forecast_minutely_15=6&past_hours=1&timeformat=unixtime&timezone=auto`);
        model=Array.isArray(j)?j:[j];modelAt=Date.now()}catch(e){LOG("model error",String(e));if(Date.now()-modelAt>2*3600000)model=null}}
    // the site's forecast for each point, as a visitor at that point would get it right now
    const last4=past.slice(-4).map(f=>f.time).filter(t=>grids.has(t));
    const nowS=Date.now()/1000,rows=[];
    pts.forEach((p,k)=>{
      const frames=last4.map(t=>({time:t,grid:grids.get(t)[k]})).filter(f=>f.grid);
      const R=frames.length?{frames,covered:p.cov}:null;
      const Mo=model&&model[k]?modelAt_m(model[k],nowS):null;
      const r=M.compute(R,Mo,geos[k]),nc=r.nc;
      const pc=x=>x==null?"":Math.round(x*100);
      rows.push([Math.round(nowS),p.id,nc?nc.last:"",nc?nc.age.toFixed(1):"",...LEADS_OUT.map((L,i)=>nc?pc(nc.p[i]):""),pc(r.P15),pc(r.P60),pc(r.r15),pc(r.r60),pc(r.m15),pc(r.m60),r.c15,r.c60,
        nc?nc.speed.toFixed(3):"",nc?nc.v.x.toFixed(4):"",nc?nc.v.y.toFixed(4):"",nc?(nc.rainNear?1:0):"",nc&&nc.spread!=null?nc.spread.toFixed(1):"",M.ver].join(","))});
    append(`data/fc-${dayOf(nowS)}.csv`,"t,pt,ft,age,"+LEADS_OUT.map(L=>"p"+L).join(",")+",P15,P60,r15,r60,m15,m60,c15,c60,spd,vx,vy,near,spread,mv",rows);
    LOG("cycle ok: frames",grids.size,"new obs",obs.length,"forecasts",rows.length,"model",!!model);
  }
}
// same arithmetic as the site's getModel(), for one point at time now
function modelAt_m(j,now){const h=j.hourly,t=h.time;let i=t.findIndex((x,k)=>x<=now&&now<(t[k+1]??x+3600));if(i<0)return null;
  const p0=(h.precipitation_probability[i]??0)/100,p1=(h.precipitation_probability[i+1]??h.precipitation_probability[i]??0)/100;
  const f=1-(now-t[i])/3600;let m15=p0;
  const mt=j.minutely_15&&j.minutely_15.time||[],mp=j.minutely_15&&j.minutely_15.precipitation||[];
  const k=mt.findIndex(x=>x>=now-900&&x<now+900);if(k>=0&&(mp[k]||0)>=0.1)m15=Math.max(m15,0.6);
  return{m15,m60:1-(1-p0*Math.max(f,.25))*(1-p1*(1-f)),p0,p1}}
main().catch(e=>{console.error(e);process.exit(1)});
