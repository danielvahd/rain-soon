// Rain-soon accuracy study: collects the site's own forecast and the radar's answer
// for fixed points every 5 minutes, and writes CSV files to the study-data branch.
// Sets: "il" (50 random + 10 Gush Dan), "uk" (50 random), and from Dec 17 "ims":
// one point at each Meteorological Service rain station, plus the stations' own
// 10-minute rain readings in data/gauge-DATE.csv, so the radar can be checked
// against real gauges. Also wind at three heights in data/wind-SET-DATE.csv,
// to compare later with the radar's own motion estimate.
// Usage: node study/collect.mjs <site index.html> <data dir> <minutes to run>
import fs from "node:fs";import zlib from "node:zlib";import vm from "node:vm";import crypto from "node:crypto";import path from "node:path";import {execSync} from "node:child_process";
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

let tileTimes=[];
async function limit(){ // RainViewer allows about 100 requests a minute; stay under 80
  for(;;){const now=Date.now();tileTimes=tileTimes.filter(t=>now-t<60000);if(tileTimes.length<80){tileTimes.push(now);return}await sleep(60000-(now-tileTimes[0])+50)}}
async function get(url,kind="json",tries=3){
  for(let i=0;i<tries;i++){try{if(kind=="png")await limit();const r=await fetch(url,{headers:{"user-agent":"rain-soon-study (github.com/danielvahd/rain-soon)"}});
      if(r.status==404&&kind=="png")return null;if(!r.ok)throw new Error(r.status+" "+url);
      return kind=="json"?await r.json():Buffer.from(await r.arrayBuffer())}catch(e){if(i==tries-1)throw e;await sleep(2000*(i+1))}}
}
const tileCache=new Map();
async function tile(url){if(tileCache.has(url))return tileCache.get(url);const b=await get(url,"png");const t=b?premul(png(b)):null;tileCache.set(url,t);
  if(tileCache.size>600)tileCache.delete(tileCache.keys().next().value);return t}

// ---- files
const dayOf=t=>new Date(t*1000).toISOString().slice(0,10);
function readJSON(f,d){try{return JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){return d}}
function append(f,header,lines){if(!lines.length)return;const p=path.join(DATA,f);const add=(fs.existsSync(p)?"":header+"\n")+lines.join("\n")+"\n";fs.appendFileSync(p,add)}

// the study areas. Israel: 50 random points, then 10 points added by hand in Gush Dan (Dec 12).
const GUSHDAN=[["צפון תל אביב",32.110,34.800],["יפו",32.050,34.765],["רמת גן",32.075,34.825],["בני ברק",32.090,34.842],["פתח תקווה",32.090,34.885],
  ["חולון",32.015,34.785],["בת ים",32.020,34.755],["הרצליה",32.165,34.845],["ראשון לציון",31.965,34.800],["אור יהודה",32.030,34.855]];
const SETS=[{id:"il",cand:"candidates.json",extra:GUSHDAN},{id:"uk",cand:"candidates-uk.json",extra:[]},{id:"ims",stations:true,extra:[],modelEvery:60}];
// the station file the site reads, written every 10 minutes by .github/workflows/ims-stations.yml
const STATIONS_URL=`https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY||"danielvahd/rain-soon"}/data/stations.json`;
async function stations(){const j=await get(STATIONS_URL+"?t="+Math.floor(Date.now()/60000));return(j&&j.stations)||[]}

async function pickPoints(M,host,set){
  if(set.stations){const st=(await stations()).filter(s=>s.lat!=null&&s.lon!=null).sort((a,b)=>a.id-b.id),pts=[];
    for(const s of st)pts.push({id:pts.length,lat:s.lat,lon:s.lon,cov:await covered(M,host,s.lat,s.lon),sid:s.id,name:s.name,added:new Date().toISOString()});
    return pts}
  const C=readJSON(new URL("./"+set.cand,import.meta.url).pathname).candidates,pts=[];
  for(const [lat,lon] of C){if(pts.length>=NPTS)break;const c=await covered(M,host,lat,lon);if(c!==false)pts.push({id:pts.length,lat,lon,cov:c})}
  return pts}
async function covered(M,host,lat,lon){const g=M.frameGeo(lat,lon);
  const t=await tile(`${host}/v2/coverage/0/${M.TS}/${M.Z}/${g.tx}/${g.ty}/0/0_0.png`);if(!t)return null;
  const x=Math.min(M.TS-1,Math.floor(g.u.x*2-M.TS)),y=Math.min(M.TS-1,Math.floor(g.u.y*2-M.TS));return t.data[(y*t.width+x)*4+3]<128}

async function main(){
  const M=loadModel();LOG("model version",M.ver);
  fs.mkdirSync(path.join(DATA,"data"),{recursive:true});
  const status=readJSON(path.join(DATA,"status.json"),{started:null,cycles:0,errors:0});
  let PJ=readJSON(path.join(DATA,"points.json"),{});
  const meta0=await get("https://api.rainviewer.com/public/weather-maps.json");
  if(PJ.points&&!PJ.sets)PJ={made:PJ.made,sets:{il:PJ.points}}; // first version had Israel only
  PJ.sets=PJ.sets||{};
  for(const set of SETS){let pts=PJ.sets[set.id];
    if(!pts){try{pts=await pickPoints(M,meta0.host,set)}catch(e){LOG(set.id,"could not pick points",String(e).slice(0,200));continue}
      if(!pts.length){LOG(set.id,"no points yet");continue}
      LOG(set.id,"picked",pts.length,"points")}
    for(const [name,lat,lon] of set.extra){if(pts.some(p=>p.name==name))continue;pts.push({id:pts.length,lat,lon,cov:await covered(M,meta0.host,lat,lon),name,manual:true,added:new Date().toISOString()})}
    PJ.sets[set.id]=pts}
  fs.writeFileSync(path.join(DATA,"points.json"),JSON.stringify(PJ,null,1));
  const seen=readJSON(path.join(DATA,"seen.json"),{});if(seen.frames&&!seen.il){seen.il=seen.frames;delete seen.frames}
  const S=SETS.filter(set=>PJ.sets[set.id]).map(set=>({id:set.id,modelEvery:set.modelEvery||30,pts:PJ.sets[set.id],geos:PJ.sets[set.id].map(p=>M.frameGeo(p.lat,p.lon)),seen:new Set(seen[set.id]||[]),model:null,modelAt:0}));
  // the stations' 10-minute rain readings, kept from Dec 17 on (stations.json holds only the last 3 hours)
  const gaugeLast=seen.gauge||{};
  async function gauges(){const rows=[];
    for(const s of await stations()){const last=gaugeLast[s.id]||0;let mx=last;
      for(const [t,mm] of s.s||[]){if(t>last){rows.push([t,s.id,mm]);mx=Math.max(mx,t)}}
      gaugeLast[s.id]=mx}
    const byDay={};for(const r of rows.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){const d=dayOf(r[0]);(byDay[d]=byDay[d]||[]).push(r.join(","))}
    for(const d in byDay)append(`data/gauge-${d}.csv`,"t,sid,mm",byDay[d]);
    if(rows.length)LOG("gauges: new readings",rows.length)}
  const end=Date.now()+RUNMIN*60000;let lastPush=Date.now(),pushed=false;
  while(true){
    let meta=null;try{meta=await get("https://api.rainviewer.com/public/weather-maps.json")}catch(e){status.errors++;status.lastError=String(e).slice(0,300);LOG("meta error",e)}
    if(meta)for(const D of S){try{await cycle(D,meta)}catch(e){status.errors++;status.lastError=D.id+": "+String(e).slice(0,300);LOG(D.id,"cycle error",e)}}
    try{await gauges()}catch(e){status.gaugeErrors=(status.gaugeErrors||0)+1;LOG("gauge error",String(e).slice(0,200))}
    status.cycles++;status.last=new Date().toISOString();status.model=M.ver;if(!status.started)status.started=status.last;
    fs.writeFileSync(path.join(DATA,"status.json"),JSON.stringify(status,null,1));
    try{const fl=fs.readdirSync(path.join(DATA,"data")).filter(f=>f.endsWith(".csv")).sort();fs.writeFileSync(path.join(DATA,"index.json"),JSON.stringify({files:fl,updated:status.last}))}catch(e){}
    for(const D of S)seen[D.id]=[...D.seen].sort((a,b)=>a-b).slice(-200);seen.gauge=gaugeLast;fs.writeFileSync(path.join(DATA,"seen.json"),JSON.stringify(seen));
    if(process.env.PUSH&&(Date.now()-lastPush>30*60000||!pushed)){pushed=true;lastPush=Date.now();save()}
    const next=Math.ceil((Date.now()+1000)/300000)*300000+20000;if(next>end)break;
    await sleep(next-Date.now());
  }
  async function cycle(D,meta){
    const host=meta.host,pts=D.pts,geos=D.geos,seenSet=D.seen;
    const past=(meta.radar&&meta.radar.past||[]);
    // radar grids per point for the frames the site would use (last 4), plus recent frames not yet recorded
    const need=new Set(past.slice(-4).map(f=>f.time));for(const f of past.slice(-7))if(!seenSet.has(f.time))need.add(f.time);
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
    // a new point list gets new files (v = number of points), since the obs columns change
    for(const d in byDay)append(`data/${D.id}-obs-${d}-p${pts.length}.csv`,oh,byDay[d]);
    // model (Open-Meteo), refreshed every 30 minutes (stations: 60) for all points of a set in one request
    if(!D.model||Date.now()-D.modelAt>D.modelEvery*60000){try{
        const la=pts.map(p=>p.lat.toFixed(4)).join(","),lo=pts.map(p=>p.lon.toFixed(4)).join(",");
        // wind at three heights comes in the same request (it does not change the forecast); it is kept to compare later
        // with the radar's own motion estimate (spd, vx, vy in the fc files). If the request with wind fails, ask without it.
        const base=`https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&minutely_15=precipitation&forecast_hours=3&forecast_minutely_15=6&past_hours=1&timeformat=unixtime&timezone=auto&hourly=precipitation_probability,precipitation`;
        let j;try{j=await get(base+","+WIND_VARS.join(","))}catch(e){LOG(D.id,"model with wind failed, retrying without",String(e).slice(0,120));j=await get(base)}
        D.model=Array.isArray(j)?j:[j];D.modelAt=Date.now();
        try{windRows(D,pts)}catch(e){LOG(D.id,"wind error",String(e).slice(0,200))}
      }catch(e){LOG(D.id,"model error",String(e));if(Date.now()-D.modelAt>2*3600000)D.model=null}}
    // the site's forecast for each point, as a visitor at that point would get it right now
    const last4=past.slice(-4).map(f=>f.time).filter(t=>grids.has(t));
    const nowS=Date.now()/1000,rows=[];
    pts.forEach((p,k)=>{
      const frames=last4.map(t=>({time:t,grid:grids.get(t)[k]})).filter(f=>f.grid);
      const R=frames.length?{frames,covered:p.cov}:null;
      const Mo=D.model&&D.model[k]?modelAt_m(D.model[k],nowS):null;
      const r=M.compute(R,Mo,geos[k]),nc=r.nc;
      const pc=x=>x==null?"":Math.round(x*100);
      rows.push([Math.round(nowS),p.id,nc?nc.last:"",nc?nc.age.toFixed(1):"",...LEADS_OUT.map((L,i)=>nc?pc(nc.p[i]):""),pc(r.P15),pc(r.P60),pc(r.r15),pc(r.r60),pc(r.m15),pc(r.m60),r.c15,r.c60,
        nc?nc.speed.toFixed(3):"",nc?nc.v.x.toFixed(4):"",nc?nc.v.y.toFixed(4):"",nc?(nc.rainNear?1:0):"",nc&&nc.spread!=null?nc.spread.toFixed(1):"",M.ver].join(","))});
    append(`data/${D.id}-fc-${dayOf(nowS)}.csv`,"t,pt,ft,age,"+LEADS_OUT.map(L=>"p"+L).join(",")+",P15,P60,r15,r60,m15,m60,c15,c60,spd,vx,vy,near,spread,mv",rows);
    LOG(D.id,"cycle ok: frames",grids.size,"new obs",obs.length,"forecasts",rows.length,"model",!!D.model);
  }
}
// wind from Open-Meteo at about 1.5, 3 and 5.5 km: speed in km/h, direction it blows FROM in degrees.
// One row per point and hour, each time the model is refreshed (tr = refresh time, ht = the hour).
// The file name starts with "wind-" so the study page does not read it as a set's file.
const WIND_VARS=["wind_speed_850hPa","wind_direction_850hPa","wind_speed_700hPa","wind_direction_700hPa","wind_speed_500hPa","wind_direction_500hPa"];
function windRows(D,pts){const tr=Math.round(Date.now()/1000),rows=[];
  pts.forEach((p,k)=>{const h=D.model[k]&&D.model[k].hourly;if(!h||!h.time||!h[WIND_VARS[0]])return;
    h.time.forEach((t,i)=>rows.push([tr,p.id,t,...WIND_VARS.map(v=>{const x=h[v]&&h[v][i];return x==null?"":x})].join(",")))});
  append(`data/wind-${D.id}-${dayOf(tr)}.csv`,"tr,pt,ht,ws850,wd850,ws700,wd700,ws500,wd500",rows);
  LOG(D.id,"wind rows",rows.length)}
// same arithmetic as the site's getModel(), for one point at time now
function modelAt_m(j,now){const h=j.hourly,t=h.time;let i=t.findIndex((x,k)=>x<=now&&now<(t[k+1]??x+3600));if(i<0)return null;
  const p0=(h.precipitation_probability[i]??0)/100,p1=(h.precipitation_probability[i+1]??h.precipitation_probability[i]??0)/100;
  const f=1-(now-t[i])/3600;let m15=p0;
  return{m15,m60:1-(1-p0*Math.max(f,.25))*(1-p1*(1-f)),p0,p1}}
// commit and push the data branch (only in GitHub Actions, where PUSH is set)
function save(){try{execSync(`git add -A && (git diff --cached --quiet || (git commit -q -m "Study data $(date -u +%FT%H:%MZ)" && (git push -q origin HEAD:study-data || (git pull -q --rebase origin study-data && git push -q origin HEAD:study-data))))`,{cwd:DATA,stdio:"inherit",shell:"/bin/bash"});LOG("saved")}catch(e){LOG("save failed",String(e).slice(0,200))}}
main().then(()=>{if(process.env.PUSH)save()}).catch(e=>{console.error(e);if(process.env.PUSH)save();process.exit(1)});
