/* =========================================================================
   YourTracks Player · iPad PWA
   Motor de áudio, click, buses, routing, .lpbk — partilhados com a versão
   desktop (já validados). UI adaptada para landscape/touch.
   ========================================================================= */

const AudioCtx = window.AudioContext || window.webkitAudioContext;
let ctx = null;
function detectST(){ return !!(window.__ST && window.__ST.SoundTouch && window.__ST.SimpleFilter); }
let HAS_ST = detectST();
window.addEventListener('st-ready',()=>{
  HAS_ST = detectST();
  if(!HAS_ST) toast('Nota: ajuste de tom/tempo precisa de carregar uma biblioteca (1ª vez requer internet).');
});

const state = {
  songs: [], activeId:null, cueingId:null, isPlaying:false,
  startedAt:0, offset:0, loop:false,
  keyShift:0, tempoPct:100, master:0.85, rafId:null,
  routeMode:'stereo', maxChannels:2, clickOutPair:0,
  click:{ on:false, bpm:120, vol:0.70, sig:'4/4', sub:1, accent:true, timer:null, nextTick:0, beat:0, subStep:0, beatsPerBar:4 },
  transitionTimer:null, sectionLoop:null,
};
let soloActive=false, busSoloActive=false, mixFilter=null, busStripHidden=false, collapsedBuses={};
let nodes={ merger:null };

/* ===== BUSES ===== */
const BUS_DEFS=[
  {id:'click',  name:'Click',      kw:['click','metro','metronome','cue click','clic']},
  {id:'guide',  name:'Guide',      kw:['guide','cue','gd vox','guide vox','cues','reference','ref vox']},
  {id:'drums',  name:'Drums',      kw:['drum','kick','snare','hat','hihat','tom','cymbal','overhead','kit','bateria','bumbo','caixa','prato']},
  {id:'perc',   name:'Percussion', kw:['perc','conga','bongo','tamb','shaker','clap','cajon','percuss']},
  {id:'bass',   name:'Bass',       kw:['bass','baixo','sub','808']},
  {id:'elgtr',  name:'Elec Gtr',   kw:['elec','egtr','elgt','distortion','electric','lead gtr']},
  {id:'acgtr',  name:'Ac Gtr',     kw:['acoustic','acgtr','ac gtr','ac.gt','violao','nylon','steel']},
  {id:'piano',  name:'Piano',      kw:['piano','rhodes','wurli','grand']},
  {id:'keys',   name:'Keys/Synth', kw:['keys','synth','pad','organ','orgao','hammond','arp','key ']},
  {id:'loops',  name:'Loops',      kw:['loop','seq','sequence','pulse']},
  {id:'vocals', name:'Vocals',     kw:['vox','vocal','voz','choir','coro','harm','backing','bgv']},
  {id:'fx',     name:'FX/Other',   kw:['fx','swell','riser','impact','ambient','texture','sfx']},
];
function normalizeText(s){ return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,''); }
function guessBus(name){ const n=normalizeText(name); for(const b of BUS_DEFS){ for(const k of b.kw){ if(n.includes(normalizeText(k)))return b.id; } } return 'fx'; }
function busName(id){ const b=BUS_DEFS.find(x=>x.id===id); return b?b.name:'Other'; }
function ensureBuses(song){ if(!song.buses)song.buses={}; const used=new Set(song.tracks.map(t=>t.bus||'fx')); used.forEach(id=>{ if(!song.buses[id])song.buses[id]={volume:100,muted:false,solo:false,outPair:0}; }); return song.buses; }
function usedBuses(song){ const order=BUS_DEFS.map(b=>b.id); const used=[...new Set(song.tracks.map(t=>t.bus||'fx'))]; return used.sort((a,b)=>order.indexOf(a)-order.indexOf(b)); }

/* ===== helpers ===== */
function ensureCtx(){ if(!ctx){ ctx=new AudioCtx(); detectOutputs(); } if(ctx.state==='suspended')ctx.resume(); return ctx; }
function activeSong(){ return state.songs.find(s=>s.id===state.activeId)||null; }
function songById(id){ return state.songs.find(s=>s.id===id)||null; }
function songIndex(id){ return state.songs.findIndex(s=>s.id===id); }
function fmt(t){ if(!isFinite(t)||t<0)t=0; const m=Math.floor(t/60),s=Math.floor(t%60); return String(m).padStart(2,'0')+':'+String(s).padStart(2,'0'); }
function esc(s){ return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function $(id){ return document.getElementById(id); }
function toast(m){ const e=$('toast'); e.textContent=m; e.classList.add('show'); clearTimeout(e._t); e._t=setTimeout(()=>e.classList.remove('show'),2000); }
function status(m,busy){ /* sem barra de estado fixa no iPad; usamos toast só p/ erros */ }
function showProc(on,txt){ const p=$('processing'); if(txt)$('procText').textContent=txt; p.classList.toggle('show',on); }
function sliderToGain(v){ const x=v/100; return Math.pow(x,1.8)*1.4; }

/* ===== DETEÇÃO DE SAÍDAS ===== */
function detectOutputs(){
  try{ const max=ctx.destination.maxChannelCount||2; state.maxChannels=max;
    try{ ctx.destination.channelCount=max; ctx.destination.channelCountMode='explicit'; ctx.destination.channelInterpretation='discrete'; }catch(e){}
  }catch(e){ state.maxChannels=2; }
  buildRoutingUI(); applyRouteBadge();
}
const ROUTE_MODES=[
  {id:'stereo', title:'Estéreo', desc:'Tudo na saída principal L/R. Ideal para auscultadores ou PA simples.', minCh:2},
  {id:'clickSplit', title:'Click separado', desc:'Banda na saída principal; click num par à parte.', minCh:4},
  {id:'full', title:'Full routing', desc:'Cada subgrupo atribuível a qualquer par de saídas da interface.', minCh:4},
];
function buildRoutingUI(){
  const box=$('modeCards'); const pairs=Math.floor(state.maxChannels/2); box.innerHTML='';
  ROUTE_MODES.forEach(m=>{
    const avail=state.maxChannels>=m.minCh;
    const card=document.createElement('div');
    card.className='mode-card'+(state.routeMode===m.id?' on':'')+(avail?'':' disabled');
    card.innerHTML=`<div class="mc-top"><div class="mc-radio"></div><div class="mc-title">${m.title}</div></div><div class="mc-desc">${m.desc}${avail?'':' · requer 4+ saídas'}</div>`;
    if(avail)card.onclick=()=>setRouteMode(m.id);
    box.appendChild(card);
  });
  const sel=$('clickOutSelect'); sel.innerHTML='';
  for(let p=0;p<pairs;p++){ const o=document.createElement('option'); o.value=p; o.textContent=`Saídas ${p*2+1}–${p*2+2}`; sel.appendChild(o); }
  sel.value=state.clickOutPair; sel.onchange=()=>{ state.clickOutPair=+sel.value; };
  $('clickRouteSection').style.display=(state.routeMode==='stereo')?'none':'block';
  const note=$('rpNote');
  if(state.maxChannels<4){ note.innerHTML=`Detetadas <b>2 saídas</b> (estéreo). Liga uma interface de áudio USB-C com 4+ saídas ao iPad e recarrega para roteamento multi-canal. A app degrada automaticamente para estéreo.`; }
  else{ note.innerHTML=`Detetadas <b>${state.maxChannels} saídas</b> (${Math.floor(state.maxChannels/2)} pares). Podes encaminhar subgrupos e click para pares diferentes.`; }
}
function setRouteMode(mode){ state.routeMode=mode; buildRoutingUI(); applyRouteBadge(); const s=activeSong(); if(s)buildMixer(s); if(state.isPlaying)restartFrom(currentPos()); toast('Modo: '+ROUTE_MODES.find(m=>m.id===mode).title); }
function applyRouteBadge(){ const m=ROUTE_MODES.find(x=>x.id===state.routeMode); $('outName').textContent=state.maxChannels>=4?m.title.toLowerCase()+' · '+state.maxChannels+'ch':'estéreo'; }
function connectToPair(sourceNode,pair){
  if(state.maxChannels<4||state.routeMode==='stereo'||!nodes.merger){ sourceNode.connect(ctx.destination); return; }
  const splitter=ctx.createChannelSplitter(2); sourceNode.connect(splitter);
  const L=pair*2,R=pair*2+1;
  splitter.connect(nodes.merger,0,Math.min(L,state.maxChannels-1));
  splitter.connect(nodes.merger,1,Math.min(R,state.maxChannels-1));
}
function setupMerger(){ if(state.maxChannels<4||state.routeMode==='stereo'){ nodes.merger=null; return; } nodes.merger=ctx.createChannelMerger(state.maxChannels); nodes.merger.connect(ctx.destination); }

/* ===== CARREGAR FICHEIROS ===== */
const fileInput=$('fileInput');
function pickFiles(){ ensureCtx(); fileInput.click(); }
$('emptyLoadBtn').onclick=pickFiles;
$('addSongBtn').onclick=pickFiles;
fileInput.onchange=async(e)=>{
  const files=[...e.target.files]; if(!files.length)return;
  ensureCtx(); showProc(true,'A descodificar áudio…');
  const tracks=[]; let maxDur=0;
  for(const f of files){
    try{ const arr=await f.arrayBuffer(); const buf=await ctx.decodeAudioData(arr); maxDur=Math.max(maxDur,buf.duration);
      tracks.push({name:cleanName(f.name),buffer:buf,procBuffer:buf,blob:f,volume:85,muted:false,solo:false,gainNode:null,src:null,meterEl:null,outPair:0,bus:guessBus(f.name)});
    }catch(err){ toast('Não consegui ler: '+f.name); }
  }
  showProc(false);
  if(!tracks.length)return;
  const song={id:'s'+Date.now()+Math.random().toString(36).slice(2,6),name:guessSongName(files),tracks,duration:maxDur,bpm:120,transition:'stay',keyShift:0,tempoPct:100,sig:'4/4',baseKey:null,scale:'maj',configured:false,buses:{},sections:[]};
  ensureBuses(song); state.songs.push(song); renderSetlist();
  toast(tracks.length+' faixa(s) carregada(s)'); fileInput.value='';
  saveCurrentSetlistDebounced(); openSetup(song.id);
};
function cleanName(fn){ return fn.replace(/\.[^.]+$/,'').replace(/^[\d\s._-]+/,'').replace(/[_]+/g,' ').replace(/\b\w/g,c=>c.toUpperCase()).trim()||fn; }
function guessSongName(files){ const names=files.map(f=>f.name.replace(/\.[^.]+$/,'')); if(names.length===1)return cleanName(files[0].name); let pre=names[0]; for(const n of names){ while(!n.startsWith(pre)&&pre.length)pre=pre.slice(0,-1); } pre=pre.replace(/[\s._-]+$/,'').trim(); return pre.length>2?cleanName(pre+'.x'):'Nova Música'; }

/* ===== SETLIST ===== */
function renderSetlist(){
  const list=$('slList'), empty=$('slEmpty'), foot=$('slFoot');
  [...list.querySelectorAll('.song')].forEach(e=>e.remove());
  if(!state.songs.length){ empty.classList.remove('hidden'); foot.classList.add('hidden'); return; }
  empty.classList.add('hidden'); foot.classList.remove('hidden');
  const transLabels={stay:'Stay',autolink:'AutoLink',overlap:'Overlap',crossfade:'Crossfade'};
  state.songs.forEach((song,i)=>{
    const el=document.createElement('div');
    el.className='song'+(song.id===state.activeId?' active':'')+(song.id===state.cueingId?' cueing':'');
    el.innerHTML=`<div class="s-row"><span class="num">${String(i+1).padStart(2,'0')}</span><span class="s-name">${esc(song.name)}</span>
      <span class="s-acts"><button class="s-cfg">✎</button><button class="s-del">✕</button></span></div>
      <div class="s-info">${song.tracks.length} faixas · ${song.baseBpm||song.bpm} BPM${song.baseKey?' · '+song.baseKey+(song.scale==='min'?'m':''):''} ${song.transition!=='stay'?'· <span class="s-trans">'+transLabels[song.transition]+'</span>':''}</div>`;
    el.querySelector('.s-row').onclick=ev=>{ if(ev.target.closest('.s-del')||ev.target.closest('.s-cfg'))return; loadSong(song.id); closeSetlist(); };
    el.querySelector('.s-cfg').onclick=ev=>{ ev.stopPropagation(); openSetup(song.id,true); };
    el.querySelector('.s-del').onclick=ev=>{ ev.stopPropagation(); removeSong(song.id); };
    list.appendChild(el);
  });
  const s=activeSong(); if(s)$('transSelect').value=s.transition;
}
$('transSelect').onchange=function(){ const s=activeSong(); if(s){ s.transition=this.value; renderSetlist(); saveCurrentSetlistDebounced(); } };

function removeSong(id){
  if(state.activeId===id)stopPlayback();
  state.songs=state.songs.filter(s=>s.id!==id);
  if(state.activeId===id){ state.activeId=state.songs[0]?.id||null; if(state.activeId)loadSong(state.activeId); else clearStage(); }
  renderSetlist(); saveCurrentSetlistDebounced();
}
function clearStage(){
  state.offset=0;
  $('nowTitle').textContent='Sem música'; $('nowMeta').innerHTML='<span>—</span>';
  $('mixerEmpty').classList.remove('hidden'); $('masterStrip').classList.add('hidden');
  $('chCount').textContent='0 faixas'; $('wfEmpty').classList.remove('hidden');
  [...document.querySelectorAll('#mixer .channel')].forEach(e=>e.remove());
  const bs=$('busStrip'); if(bs)bs.remove(); updateClock();
}

/* ===== CARREGAR MÚSICA ===== */
function loadSong(id){
  if(state.isPlaying)stopPlayback();
  mixFilter=null; collapsedBuses={};
  state.activeId=id; state.offset=0; state.cueingId=null;
  const song=activeSong(); if(!song)return clearStage();
  state.keyShift=song.keyShift; state.tempoPct=song.tempoPct; state.click.bpm=song.bpm;
  if(song.sig){ state.click.sig=song.sig; state.click.beatsPerBar=SIG_BEATS[song.sig]||4;
    document.querySelectorAll('[data-sig]').forEach(x=>x.classList.toggle('on',x.dataset.sig===song.sig)); }
  updateKeyUI(); updateTempoUI();
  $('cpBpm').value=song.bpm; $('cpBpmNum').value=song.bpm;
  $('nowTitle').textContent=song.name;
  const keyTxt=song.baseKey?(song.baseKey+(song.scale==='min'?'m':'')):'—';
  $('nowMeta').innerHTML=`<span>Tom <b>${keyTxt}</b></span><span><b>${song.baseBpm||song.bpm}</b> BPM</span><span>${fmt(song.duration)}</span>`;
  $('chCount').textContent=song.tracks.length+' faixas';
  TL.zoom=1; $('tlZoomVal').textContent='1×';
  buildMixer(song); drawTimeline(song); renderSetlist(); updateClock();
  if($('tlScroll'))$('tlScroll').scrollLeft=0;
}

function buildMixer(song){
  const mixer=$('mixer');
  $('mixerEmpty').classList.add('hidden'); $('masterStrip').classList.remove('hidden');
  [...mixer.querySelectorAll('.channel')].forEach(e=>e.remove());
  ensureBuses(song);
  song.tracks.forEach((tr,idx)=>{
    if(!tr.bus)tr.bus=guessBus(tr.name);
    if(mixFilter&&(tr.bus||'fx')!==mixFilter)return;
    const ch=document.createElement('div');
    ch.className='channel'+(isSilent(tr)?' muted':'')+(tr.solo?' solo':'');
    let busOpts=BUS_DEFS.map(b=>`<option value="${b.id}" ${tr.bus===b.id?'selected':''}>${b.name}</option>`).join('');
    ch.innerHTML=`<div class="ch-name">${esc(tr.name)}</div>
      <div class="ch-meter"><div class="fill"></div></div>
      <div class="ch-fader-wrap"><input type="range" class="ch-fader" min="0" max="100" value="${tr.volume}"></div>
      <div class="ch-db">${tr.volume}</div>
      <div class="ch-bus"><select class="bus-sel">${busOpts}</select></div>
      <div class="ch-btns"><button class="m ${tr.muted?'on':''}">M</button><button class="s ${tr.solo?'on':''}">S</button></div>`;
    tr.meterEl=ch.querySelector('.fill');
    const fader=ch.querySelector('.ch-fader'), dbEl=ch.querySelector('.ch-db');
    fader.oninput=()=>{ tr.volume=+fader.value; dbEl.textContent=tr.volume; applyGains(); };
    fader.onchange=()=>saveCurrentSetlistDebounced();
    ch.querySelector('.m').onclick=()=>{ tr.muted=!tr.muted; refreshChannelStates(song); applyGains(); saveCurrentSetlistDebounced(); };
    ch.querySelector('.s').onclick=()=>{ tr.solo=!tr.solo; refreshChannelStates(song); applyGains(); };
    ch.querySelector('.bus-sel').onchange=function(){ tr.bus=this.value; ensureBuses(song); buildBusStrip(song); refreshChannelStates(song); applyGains(); if(state.isPlaying&&state.routeMode==='full')restartFrom(currentPos()); saveCurrentSetlistDebounced(); };
    mixer.appendChild(ch);
  });
  buildBusStrip(song); buildBusFilter(song);
}
function buildBusFilter(song){
  const box=$('busFilter'); if(!box)return; box.innerHTML=''; if(!song)return;
  const buses=usedBuses(song); if(buses.length<=1)return;
  const allChip=document.createElement('div'); allChip.className='bf-chip'+(mixFilter===null?' on':''); allChip.textContent='Todas';
  allChip.onclick=()=>{ mixFilter=null; buildMixer(song); }; box.appendChild(allChip);
  buses.forEach(bid=>{ const c=document.createElement('div'); c.className='bf-chip'+(mixFilter===bid?' on':''); c.textContent=busName(bid);
    c.onclick=()=>{ mixFilter=(mixFilter===bid?null:bid); buildMixer(song); }; box.appendChild(c); });
}
function buildBusStrip(song){
  let strip=$('busStrip');
  if(!strip){ strip=document.createElement('div'); strip.id='busStrip'; strip.className='bus-strip'; const wrap=document.querySelector('.mixer-wrap'); wrap.insertBefore(strip,$('masterStrip')); }
  ensureBuses(song);
  strip.classList.toggle('hidden-strip',busStripHidden);
  if(busStripHidden)return;
  const buses=usedBuses(song);
  const showOut=state.routeMode==='full'&&state.maxChannels>=4; const pairs=Math.floor(state.maxChannels/2);
  strip.innerHTML='<div class="bus-strip-label">SUBGRUPOS</div>';
  const row=document.createElement('div'); row.className='bus-row';
  buses.forEach(bid=>{
    const b=song.buses[bid];
    const bch=document.createElement('div');
    bch.className='bus-ch'+((b.muted||(busSoloActive&&!b.solo))?' muted':'')+(b.solo?' solo':'')+(mixFilter===bid?' solo':'');
    let outHtml=''; if(showOut){ let opts=''; for(let p=0;p<pairs;p++)opts+=`<option value="${p}" ${b.outPair===p?'selected':''}>${p*2+1}–${p*2+2}</option>`; outHtml=`<div class="ch-out"><select>${opts}</select></div>`; }
    bch.innerHTML=`<div class="bus-name">${busName(bid)}</div>
      <div class="ch-fader-wrap"><input type="range" class="ch-fader" min="0" max="100" value="${b.volume}"></div>
      <div class="ch-db">${b.volume}</div>${outHtml}
      <div class="ch-btns"><button class="m ${b.muted?'on':''}">M</button><button class="s ${b.solo?'on':''}">S</button></div>`;
    bch.querySelector('.bus-name').onclick=()=>{ mixFilter=(mixFilter===bid?null:bid); buildMixer(song); };
    const fader=bch.querySelector('.ch-fader'), dbEl=bch.querySelector('.ch-db');
    if(fader){ fader.oninput=()=>{ b.volume=+fader.value; dbEl.textContent=b.volume; applyGains(); }; fader.onchange=()=>saveCurrentSetlistDebounced(); }
    const mBtn=bch.querySelector('.m'), sBtn=bch.querySelector('.s');
    if(mBtn)mBtn.onclick=()=>{ b.muted=!b.muted; refreshBusState(song); buildBusStrip(song); refreshChannelStates(song); applyGains(); saveCurrentSetlistDebounced(); };
    if(sBtn)sBtn.onclick=()=>{ b.solo=!b.solo; refreshBusState(song); buildBusStrip(song); refreshChannelStates(song); applyGains(); };
    if(showOut){ const sel=bch.querySelector('select'); if(sel)sel.onchange=function(){ b.outPair=+this.value; if(state.isPlaying)restartFrom(currentPos()); saveCurrentSetlistDebounced(); }; }
    row.appendChild(bch);
  });
  strip.appendChild(row);
}
function refreshChannelStates(song){
  soloActive=song.tracks.some(t=>t.solo); refreshBusState(song);
  const chans=document.querySelectorAll('#mixer .channel');
  let visIdx=0;
  song.tracks.forEach(tr=>{ if(mixFilter&&(tr.bus||'fx')!==mixFilter)return; const ch=chans[visIdx++]; if(!ch)return;
    ch.classList.toggle('muted',isSilent(tr)); ch.classList.toggle('solo',tr.solo);
    ch.querySelector('.m').classList.toggle('on',tr.muted); ch.querySelector('.s').classList.toggle('on',tr.solo);
  });
}
function isSilent(tr){
  const song=activeSong();
  if(soloActive){ if(!tr.solo)return true; }
  if(busSoloActive&&song&&song.buses){ const b=song.buses[tr.bus||'fx']; if(!(b&&b.solo))return true; }
  if(tr.muted)return true;
  if(song&&song.buses){ const b=song.buses[tr.bus||'fx']; if(b&&b.muted)return true; }
  return false;
}
function busGain(song,busId){ const b=song.buses&&song.buses[busId]; return b?sliderToGain(b.volume):1; }
function applyGains(){ const song=activeSong(); if(!song)return; song.tracks.forEach(tr=>{ if(tr.gainNode){ const g=isSilent(tr)?0:sliderToGain(tr.volume)*busGain(song,tr.bus||'fx')*state.master; tr.gainNode.gain.setTargetAtTime(g,ctx.currentTime,0.015); } }); }
function refreshBusState(song){ busSoloActive=Object.values(song.buses||{}).some(b=>b.solo); }
function busOutPair(song,busId){ const b=song.buses&&song.buses[busId||'fx']; return b?(b.outPair||0):0; }

/* ===== SECÇÕES ===== */
const SECTION_NAMES=['Count-in','Intro','Verse','Pre-Chorus','Chorus','Refrão','Bridge','Interlude','Breakdown','Instrumental','Tag','Vamp','Turnaround','Outro','End'];
function beatDuration(song){ return 60/(song.bpm||120); }
function snapToBeat(song,timeSec){ const bd=beatDuration(song); if(bd<=0)return timeSec; return Math.round(timeSec/bd)*bd; }
function sortSections(song){ song.sections.sort((a,b)=>a.start-b.start); }
function addSection(song,startSec){
  const snapped=Math.max(0,Math.min(snapToBeat(song,startSec),procDuration(song)));
  const idx=song.sections.length; const name=SECTION_NAMES[Math.min(idx,SECTION_NAMES.length-1)];
  song.sections.push({id:'sec'+Date.now()+Math.random().toString(36).slice(2,5),name,start:snapped});
  sortSections(song); recomputeSectionEnds(song); saveCurrentSetlistDebounced();
}
function recomputeSectionEnds(song){ const dur=procDuration(song); song.sections.forEach((s,i)=>{ s.end=(i<song.sections.length-1)?song.sections[i+1].start:dur; }); }
function sectionAt(song,pos){ for(let i=song.sections.length-1;i>=0;i--){ if(pos>=song.sections[i].start)return song.sections[i]; } return null; }
function removeSection(song,id){ song.sections=song.sections.filter(s=>s.id!==id); recomputeSectionEnds(song); saveCurrentSetlistDebounced(); }
function loopSection(song,sec,infinite){ recomputeSectionEnds(song); state.sectionLoop={start:sec.start,end:sec.end,infinite:!!infinite,songId:song.id}; if(!state.isPlaying){ state.offset=sec.start; play(); } toast((infinite?'Loop ∞: ':'Loop: ')+sec.name); renderSections(); }
function clearSectionLoop(){ state.sectionLoop=null; renderSections(); toast('Loop de secção desligado'); }
function jumpToSection(song,sec){ recomputeSectionEnds(song); if(state.isPlaying){ restartFrom(sec.start); } else { state.offset=sec.start; updateClock(sec.start); positionPlayhead(song,sec.start); } toast('→ '+sec.name); }
function toggleMuteSection(song,sec){ sec.skip=!sec.skip; renderSections(); saveCurrentSetlistDebounced(); toast(sec.skip?('Secção silenciada: '+sec.name):('Secção ativa: '+sec.name)); }

/* ===== TIMELINE ===== */
const TL={ zoom:1, fitPxPerSec:0 };
const SECTION_COLORS=[
  {bg:'rgba(232,161,60,.9)',bd:'#E8A13C',fg:'#1A130A'},{bg:'rgba(154,123,224,.9)',bd:'#9A7BE0',fg:'#fff'},
  {bg:'rgba(74,143,216,.9)',bd:'#4A8FD8',fg:'#fff'},{bg:'rgba(63,182,139,.9)',bd:'#3FB68B',fg:'#06281D'},
  {bg:'rgba(226,86,74,.85)',bd:'#E2564A',fg:'#fff'},
];
function tlBeatsPerBar(){ return SIG_BEATS[(activeSong()&&activeSong().sig)||state.click.sig]||4; }
function tlPxPerSec(song){ const scroll=$('tlScroll'); const viewW=scroll?scroll.clientWidth:900; const dur=procDuration(song)||1; TL.fitPxPerSec=viewW/dur; return TL.fitPxPerSec*TL.zoom; }
function timeToX(song,t){ return t*tlPxPerSec(song); }
function xToTime(song,x){ return x/tlPxPerSec(song); }
function drawWaveform(song){ drawTimeline(song); }
function drawTimeline(song){
  const scroll=$('tlScroll'), cv=$('tlCanvas'), empty=$('wfEmpty');
  if(!song){ if(empty)empty.style.display='flex'; if(cv){const g=cv.getContext('2d');g.clearRect(0,0,cv.width,cv.height);} return; }
  if(empty)empty.style.display='none';
  const dur=procDuration(song)||1, pxPerSec=tlPxPerSec(song);
  const totalW=Math.max(scroll.clientWidth,dur*pxPerSec);
  const h=104, dpr=window.devicePixelRatio||1;
  cv.style.width=totalW+'px'; cv.width=totalW*dpr; cv.height=h*dpr;
  const g=cv.getContext('2d'); g.setTransform(dpr,0,0,dpr,0,0); g.clearRect(0,0,totalW,h);
  const ref=song.tracks[0]?.procBuffer||song.tracks[0]?.buffer;
  if(ref){ const data=ref.getChannelData(0); const wfTop=28,wfH=h-wfTop-4,mid=wfTop+wfH/2; g.fillStyle='#2B333F';
    const samplesPerPx=Math.max(1,Math.floor(data.length/totalW));
    for(let x=0;x<totalW;x++){ let mn=1,mx=-1; const base=Math.floor((x/totalW)*data.length);
      for(let j=0;j<samplesPerPx;j+=2){ const v=data[base+j]||0; if(v<mn)mn=v; if(v>mx)mx=v; }
      g.fillRect(x,mid+mn*(wfH/2)*0.92,1,Math.max(1,(mx-mn)*(wfH/2)*0.92)); } }
  const beatDur=60/(song.bpm||120), bpb=tlBeatsPerBar(), beatPx=beatDur*pxPerSec, showBeats=beatPx>=7, totalBeats=Math.ceil(dur/beatDur);
  for(let b=0;b<=totalBeats;b++){ const x=b*beatPx; if(x>totalW)break; const isBar=(b%bpb===0);
    if(isBar){ g.strokeStyle='rgba(150,165,185,.40)'; g.lineWidth=1; g.beginPath(); g.moveTo(x+.5,0); g.lineTo(x+.5,h); g.stroke();
      const barNum=(b/bpb)+1; g.fillStyle='rgba(180,195,215,.65)'; g.font='10px ui-monospace,monospace'; g.fillText(barNum,x+3,38); }
    else if(showBeats){ g.strokeStyle='rgba(120,135,155,.16)'; g.lineWidth=1; g.beginPath(); g.moveTo(x+.5,26); g.lineTo(x+.5,h); g.stroke(); } }
  $('tlSections').style.width=totalW+'px';
  renderSectionBlocks(song,pxPerSec);
  positionPlayhead(song,state.isPlaying?currentPos():state.offset);
}
function renderSectionBlocks(song,pxPerSec){
  const layer=$('tlSections'); layer.innerHTML=''; recomputeSectionEnds(song);
  const clrBtn=$('clearLoopBtn');
  song.sections.forEach((sec,i)=>{
    const left=sec.start*pxPerSec, width=Math.max((sec.end-sec.start)*pxPerSec,34);
    const col=SECTION_COLORS[i%SECTION_COLORS.length];
    const looping=state.sectionLoop&&Math.abs(state.sectionLoop.start-sec.start)<0.001;
    const el=document.createElement('div');
    el.className='tl-section'+(looping?' looping':'')+(sec.skip?' skip':'');
    el.style.left=left+'px'; el.style.width=width+'px'; el.style.background=col.bg; el.style.borderColor=col.bd; el.style.color=col.fg;
    el.innerHTML=`<span class="ts-lbl">${esc(sec.name)}</span>`;
    // toque simples salta; toque longo abre menu de ações
    el.onclick=e=>{ e.stopPropagation(); jumpToSection(song,sec); };
    attachLongPress(el,()=>openSectionMenu(song,sec));
    layer.appendChild(el);
  });
  if(clrBtn)clrBtn.style.display=state.sectionLoop?'inline-flex':'none';
}
function renderSections(){ const s=activeSong(); if(s)drawTimeline(s); }
function positionPlayhead(song,pos){ const ph=$('playhead'); if(!ph)return; const x=timeToX(song,pos); if(pos<=0){ ph.style.display='none'; } else { ph.style.display='block'; ph.style.left=x+'px'; } }
function movePlayhead(frac){ const song=activeSong(); if(song)positionPlayhead(song,frac*(procDuration(song)||0)); }
function updateTlPos(pos){ const song=activeSong(); if(!song)return; const beatDur=60/(song.bpm||120),bpb=tlBeatsPerBar(); const bi=Math.floor(pos/beatDur),bar=Math.floor(bi/bpb)+1,beat=(bi%bpb)+1; $('tlPos').textContent='Compasso '+bar+', tempo '+beat; }
function autoScrollTimeline(song,pos){ const scroll=$('tlScroll'); if(!scroll)return; const x=timeToX(song,pos); const left=scroll.scrollLeft,right=left+scroll.clientWidth; if(x<left+40||x>right-40){ scroll.scrollLeft=x-scroll.clientWidth/2; } }

/* menu de ações de secção (toque longo) — usa o modal de ajuda reaproveitado como bottom sheet simples via toast+prompt seria pobre; fazemos inline */
let _secMenu=null;
function openSectionMenu(song,sec){
  closeSectionMenu();
  const m=document.createElement('div');
  m.id='secMenu';
  m.style.cssText='position:fixed;z-index:120;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:10px;box-shadow:0 12px 40px rgba(0,0,0,.5);display:flex;gap:8px;left:50%;top:140px;transform:translateX(-50%)';
  const mk=(lbl,fn,danger)=>{ const b=document.createElement('button'); b.textContent=lbl; b.style.cssText='min-width:54px;height:54px;border-radius:11px;background:var(--panel-2);border:1px solid var(--line);color:'+(danger?'var(--live)':'var(--text)')+';font-size:13px;font-weight:600;padding:0 12px'; b.onclick=()=>{ fn(); closeSectionMenu(); }; return b; };
  const looping=state.sectionLoop&&Math.abs(state.sectionLoop.start-sec.start)<0.001;
  m.appendChild(mk('▶ Ir',()=>jumpToSection(song,sec)));
  m.appendChild(mk(looping?'◌ Parar':'↻ Loop',()=>{ if(looping)clearSectionLoop(); else loopSection(song,sec,false); }));
  m.appendChild(mk('∞ Loop',()=>loopSection(song,sec,true)));
  m.appendChild(mk(sec.skip?'◉ Ativar':'⊘ Mudo',()=>toggleMuteSection(song,sec)));
  m.appendChild(mk('✎ Nome',()=>renameSection(song,sec)));
  m.appendChild(mk('✕',()=>{ removeSection(song,sec.id); drawTimeline(song); },true));
  document.body.appendChild(m); _secMenu=m;
  setTimeout(()=>document.addEventListener('pointerdown',closeSectionMenuOutside),0);
}
function closeSectionMenuOutside(e){ if(_secMenu&&!_secMenu.contains(e.target))closeSectionMenu(); }
function closeSectionMenu(){ if(_secMenu){ _secMenu.remove(); _secMenu=null; document.removeEventListener('pointerdown',closeSectionMenuOutside); } }
function renameSection(song,sec){ const v=prompt('Nome da secção:',sec.name); if(v&&v.trim()){ sec.name=v.trim(); drawTimeline(song); saveCurrentSetlistDebounced(); } }

/* long-press helper para touch */
function attachLongPress(el,fn){
  let timer=null,moved=false;
  el.addEventListener('pointerdown',e=>{ moved=false; timer=setTimeout(()=>{ if(!moved)fn(); },480); });
  el.addEventListener('pointermove',()=>{ moved=true; });
  el.addEventListener('pointerup',()=>clearTimeout(timer));
  el.addEventListener('pointercancel',()=>clearTimeout(timer));
}

/* ===== PITCH/TEMPO (SoundTouch) ===== */
async function reprocessSong(song){
  if(!detectST()){ song.tracks.forEach(t=>t.procBuffer=t.buffer); return; }
  const semis=state.keyShift, tempo=state.tempoPct/100;
  if(semis===0&&tempo===1){ song.tracks.forEach(t=>t.procBuffer=t.buffer); return; }
  showProc(true,'A ajustar tom e andamento…'); await new Promise(r=>setTimeout(r,30));
  for(const tr of song.tracks){ try{ tr.procBuffer=await stretchBuffer(tr.buffer,semis,tempo); }catch(e){ tr.procBuffer=tr.buffer; } }
  showProc(false);
}
function getST(){ return window.__ST||{SoundTouch:null,SimpleFilter:null}; }
function stretchBuffer(buffer,semitones,tempo){
  return new Promise((resolve,reject)=>{
    try{
      const {SoundTouch,SimpleFilter}=getST(); if(!SoundTouch||!SimpleFilter)return resolve(buffer);
      const st=new SoundTouch(); st.pitch=Math.pow(2,semitones/12); st.tempo=tempo;
      const ch=buffer.numberOfChannels,len=buffer.length,sr=buffer.sampleRate;
      const L=buffer.getChannelData(0),R=ch>1?buffer.getChannelData(1):L;
      const pad=Math.ceil(sr*0.5),totalIn=len+pad; let pos=0;
      const source={ extract:(target,numFrames)=>{ let got=0;
        for(let f=0;f<numFrames;f++){ if(pos>=totalIn)break; if(pos<len){ target[f*2]=L[pos]; target[f*2+1]=R[pos]; } else { target[f*2]=0; target[f*2+1]=0; } pos++; got++; } return got; } };
      const filter=new SimpleFilter(source,st);
      const expected=Math.max(1,Math.round(len/tempo));
      const out=ctx.createBuffer(2,expected,sr); const oL=out.getChannelData(0),oR=out.getChannelData(1);
      const block=8192,tmp=new Float32Array(block*2); let written=0,frames,guard=0;
      do{ frames=filter.extract(tmp,block); for(let i=0;i<frames&&written<expected;i++){ oL[written]=tmp[i*2]; oR[written]=tmp[i*2+1]; written++; } guard++; }
      while(frames>0&&written<expected&&guard<200000);
      resolve(out);
    }catch(e){ reject(e); }
  });
}

/* ===== REPRODUÇÃO ===== */
function currentPos(){ const song=activeSong(); if(!song)return 0; if(!state.isPlaying)return state.offset; let p=ctx.currentTime-state.startedAt; return Math.max(0,Math.min(p,procDuration(song))); }
function procDuration(song){ const t=song.tracks[0]; return t?(t.procBuffer?t.procBuffer.duration:t.buffer.duration):0; }
async function play(){
  const song=activeSong(); if(!song){ toast('Carrega uma música'); return; }
  ensureCtx(); if(state.isPlaying)return;
  if((state.keyShift!==0||state.tempoPct!==100)&&song.tracks[0]&&song.tracks[0].procBuffer===song.tracks[0].buffer){ await reprocessSong(song); }
  setupMerger();
  const when=ctx.currentTime+0.06; state.startedAt=when-state.offset;
  song.tracks.forEach(tr=>{ const src=ctx.createBufferSource(); src.buffer=tr.procBuffer||tr.buffer;
    const gain=ctx.createGain(); gain.gain.value=isSilent(tr)?0:sliderToGain(tr.volume)*busGain(song,tr.bus||'fx')*state.master;
    src.connect(gain); const pair=(state.routeMode==='full')?busOutPair(song,tr.bus):0; connectToPair(gain,pair);
    src.start(when,state.offset); tr.src=src; tr.gainNode=gain; });
  state.isPlaying=true; setPlayUI(true);
  if(state.click.on)startClick();
  scheduleTransition(song); tickLoop();
}
function scheduleTransition(song){
  clearTimeout(state.transitionTimer);
  const dur=procDuration(song),remaining=dur-state.offset; const next=state.songs[songIndex(song.id)+1];
  if(song.transition==='crossfade'&&next&&!state.loop){ state.transitionTimer=setTimeout(()=>{ if(state.isPlaying)startCrossfade(next.id,5); },Math.max(0,(remaining-5))*1000); }
  else if(song.transition==='overlap'&&next&&!state.loop){ state.transitionTimer=setTimeout(()=>{ if(state.isPlaying)startCrossfade(next.id,2,true); },Math.max(0,(remaining-2))*1000); }
  else{ state.transitionTimer=setTimeout(()=>{ if(!state.isPlaying)return;
    if(state.loop){ state.offset=0; stopSources(); play(); } else if((song.transition==='autolink')&&next){ goToSong(next.id,true); } else { stopPlayback(); } },Math.max(0,remaining*1000+60)); }
}
function stopSources(){ const s=activeSong(); if(!s)return; s.tracks.forEach(tr=>{ try{tr.src&&tr.src.stop();}catch(e){} tr.src=null; }); clearTimeout(state.transitionTimer); }
function pause(){ if(!state.isPlaying)return; state.offset=currentPos(); stopSources(); stopClick(); state.isPlaying=false; setPlayUI(false); cancelAnimationFrame(state.rafId); }
function stopPlayback(){ stopSources(); stopClick(); state.isPlaying=false; state.offset=0; state.cueingId=null; setPlayUI(false); cancelAnimationFrame(state.rafId); updateClock(); movePlayhead(0); resetMeters(); renderSetlist(); }
function togglePlay(){ ensureCtx(); state.isPlaying?pause():play(); }
function restartFrom(pos){ stopSources(); state.offset=pos; stopClick(); state.isPlaying=false; play(); }
async function goToSong(id,autostart){ const wasPlaying=state.isPlaying; stopPlayback(); loadSong(id); if(autostart||wasPlaying){ await play(); } }
function setPlayUI(p){ const b=$('playBtn'),i=$('playIcon'); b.classList.toggle('playing',p); i.innerHTML=p?'<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>':'<path d="M8 5v14l11-7z"/>'; }

function startCrossfade(nextId,seconds,fullVol){
  const cur=activeSong(); const next=songById(nextId); if(!next)return;
  state.cueingId=nextId; renderSetlist();
  cur.tracks.forEach(tr=>{ if(tr.gainNode){ tr.gainNode.gain.setTargetAtTime(0.0001,ctx.currentTime,seconds/3); } });
  setupMerger(); const when=ctx.currentTime+0.05; next._xfadeSrcs=[];
  next.tracks.forEach(tr=>{ const src=ctx.createBufferSource(); src.buffer=tr.procBuffer||tr.buffer; const gain=ctx.createGain();
    const target=isSilent(tr)?0:sliderToGain(tr.volume)*busGain(next,tr.bus||'fx')*state.master;
    if(fullVol){ gain.gain.value=target; } else { gain.gain.value=0.0001; gain.gain.setTargetAtTime(target,when,seconds/3); }
    src.connect(gain); connectToPair(gain,(state.routeMode==='full')?busOutPair(next,tr.bus):0); src.start(when,0); next._xfadeSrcs.push({src,tr,gain}); });
  setTimeout(()=>{ finalizeCrossfade(nextId,seconds); },seconds*1000);
}
function finalizeCrossfade(nextId,elapsed){
  stopSources(); const next=songById(nextId);
  state.activeId=nextId; state.cueingId=null; state.offset=elapsed||0;
  next.tracks.forEach((tr,i)=>{ const x=next._xfadeSrcs&&next._xfadeSrcs[i]; if(x){ tr.src=x.src; tr.gainNode=x.gain; } });
  state.keyShift=next.keyShift; state.tempoPct=next.tempoPct; state.click.bpm=next.bpm; updateKeyUI(); updateTempoUI();
  $('nowTitle').textContent=next.name; $('nowMeta').innerHTML=`<span><b>${next.tracks.length}</b> faixas</span><span>${fmt(next.duration)}</span>`;
  $('chCount').textContent=next.tracks.length+' faixas';
  buildMixer(next); drawWaveform(next); state.startedAt=ctx.currentTime-(elapsed||0); scheduleTransition(next); renderSetlist();
}
function liveCrossfade(id){ toast('Live crossfade →'); startCrossfade(id,4); }

function tickLoop(){
  const song=activeSong(); if(!song||!state.isPlaying)return;
  let pos=currentPos(),dur=procDuration(song);
  if(state.sectionLoop&&state.sectionLoop.songId===song.id){ if(pos>=state.sectionLoop.end-0.02){ restartFrom(state.sectionLoop.start); return; } }
  if(song.sections&&song.sections.length){ const sec=sectionAt(song,pos);
    if(sec&&sec.skip){ recomputeSectionEnds(song); let target=sec.end,idx=song.sections.indexOf(sec);
      while(idx+1<song.sections.length&&song.sections[idx+1].skip){ idx++; target=song.sections[idx].end; }
      if(target<dur-0.02){ restartFrom(target); return; } else { stopPlayback(); return; } } }
  updateClock(pos); positionPlayhead(song,pos); updateMeters(pos); updateTlPos(pos); autoScrollTimeline(song,pos);
  state.rafId=requestAnimationFrame(tickLoop);
}
function updateClock(pos){ const song=activeSong(); const cur=pos!==undefined?pos:state.offset; const dur=song?procDuration(song):0; $('clock').innerHTML=fmt(cur)+'<span class="sep"> / </span>'+fmt(dur); }
function updateMeters(pos){
  const song=activeSong(); if(!song)return;
  song.tracks.forEach(tr=>{ if(!tr.meterEl)return; let lvl=0;
    if(!isSilent(tr)){ const buf=tr.procBuffer||tr.buffer,sr=buf.sampleRate,i=Math.floor(pos*sr),data=buf.getChannelData(0),win=Math.floor(sr*0.04); let sum=0,n=0; for(let k=i;k<i+win&&k<data.length;k+=4){sum+=data[k]*data[k];n++;} const rms=n?Math.sqrt(sum/n):0; lvl=Math.min(100,rms*sliderToGain(tr.volume)*state.master*180); }
    tr.meterEl.style.height=lvl+'%'; });
  const avg=song.tracks.reduce((a,t)=>a+(parseFloat(t.meterEl?.style.height)||0),0)/Math.max(1,song.tracks.length);
  $('masterMeter').style.height=Math.min(100,avg*1.1)+'%';
}
function resetMeters(){ document.querySelectorAll('.ch-meter .fill').forEach(e=>e.style.height='0%'); $('masterMeter').style.height='0%'; }

/* ===== CLICK ===== */
const SIG_BEATS={'4/4':4,'3/4':3,'6/8':6,'2/4':2};
function startClick(){ if(!ctx)return; state.click.beat=0; state.click.subStep=0; state.click.beatsPerBar=SIG_BEATS[state.click.sig]||4; state.click.nextTick=ctx.currentTime+0.05; buildBeatDots(); scheduleClicks(); state.click.timer=setInterval(scheduleClicks,25); }
function scheduleClicks(){ if(!ctx)return; const beatDur=60/state.click.bpm,sub=state.click.sub,subDur=beatDur/sub;
  while(state.click.nextTick<ctx.currentTime+0.12){ const t=state.click.nextTick; const isBeat=(state.click.subStep===0); const isBarStart=isBeat&&state.click.beat===0; const accent=isBarStart&&state.click.accent;
    playClickSound(t,accent,isBeat); if(isBeat)flashBeat(state.click.beat,accent,t);
    state.click.subStep++; if(state.click.subStep>=sub){ state.click.subStep=0; state.click.beat=(state.click.beat+1)%state.click.beatsPerBar; } state.click.nextTick+=subDur; } }
function playClickSound(t,accent,isBeat){ const osc=ctx.createOscillator(),g=ctx.createGain(); osc.frequency.value=accent?2200:(isBeat?1500:1050); const peak=(accent?0.32:(isBeat?0.24:0.13))*state.click.vol;
  g.gain.setValueAtTime(0.0001,t); g.gain.exponentialRampToValueAtTime(Math.max(0.0002,peak),t+0.001); g.gain.exponentialRampToValueAtTime(0.0001,t+0.035); osc.connect(g);
  const pair=(state.routeMode!=='stereo'&&state.maxChannels>=4)?state.clickOutPair:0;
  if(nodes.merger&&state.routeMode!=='stereo'&&state.maxChannels>=4){ g.connect(nodes.merger,0,Math.min(pair*2,state.maxChannels-1)); g.connect(nodes.merger,0,Math.min(pair*2+1,state.maxChannels-1)); } else { g.connect(ctx.destination); }
  osc.start(t); osc.stop(t+0.05); }
function stopClick(){ clearInterval(state.click.timer); state.click.timer=null; clearBeatDots(); }
function buildBeatDots(){ const box=$('beatDots'); box.innerHTML=''; const n=SIG_BEATS[state.click.sig]||4; for(let i=0;i<n;i++){ const d=document.createElement('div'); d.className='bd'+(i===0&&state.click.accent?' accent':''); box.appendChild(d); } }
function flashBeat(beat,accent,t){ const delay=Math.max(0,(t-ctx.currentTime)*1000); setTimeout(()=>{ document.querySelectorAll('#beatDots .bd').forEach((d,i)=>d.classList.toggle('lit',i===beat)); },delay); }
function clearBeatDots(){ document.querySelectorAll('#beatDots .bd').forEach(d=>d.classList.remove('lit')); }

/* ===== DRAWERS ===== */
function openDrawer(id){ closeAllDrawers(); $(id).classList.add('open'); $('scrim').classList.add('show'); }
function closeAllDrawers(){ $('clickPanel').classList.remove('open'); $('routePanel').classList.remove('open'); $('scrim').classList.remove('show'); }
function openSetlist(){ $('setlistDrawer').classList.add('open'); $('scrim').classList.add('show'); }
function closeSetlist(){ $('setlistDrawer').classList.remove('open'); if(!$('clickPanel').classList.contains('open')&&!$('routePanel').classList.contains('open'))$('scrim').classList.remove('show'); }
$('setlistBtn').onclick=openSetlist;
$('setlistClose').onclick=closeSetlist;
$('clickPanelBtn').onclick=()=>{ openDrawer('clickPanel'); buildBeatDots(); };
$('clickPanelClose').onclick=closeAllDrawers;
$('routePanelBtn').onclick=()=>openDrawer('routePanel');
$('routePanelClose').onclick=closeAllDrawers;
$('scrim').onclick=()=>{ closeAllDrawers(); closeSetlist(); };

document.querySelectorAll('[data-sig]').forEach(b=>b.onclick=()=>{ document.querySelectorAll('[data-sig]').forEach(x=>x.classList.remove('on')); b.classList.add('on'); state.click.sig=b.dataset.sig; state.click.beatsPerBar=SIG_BEATS[state.click.sig]; const s=activeSong(); if(s)s.sig=b.dataset.sig; buildBeatDots(); if(state.click.on&&state.isPlaying){stopClick();startClick();} renderSections(); saveCurrentSetlistDebounced(); });
document.querySelectorAll('[data-sub]').forEach(b=>b.onclick=()=>{ document.querySelectorAll('[data-sub]').forEach(x=>x.classList.remove('on')); b.classList.add('on'); state.click.sub=+b.dataset.sub; if(state.click.on&&state.isPlaying){stopClick();startClick();} });
document.querySelectorAll('[data-accent]').forEach(b=>b.onclick=()=>{ document.querySelectorAll('[data-accent]').forEach(x=>x.classList.remove('on')); b.classList.add('on'); state.click.accent=b.dataset.accent==='1'; buildBeatDots(); });
$('cpBpm').oninput=function(){ setBpm(+this.value); };
$('cpBpmNum').oninput=function(){ const v=parseInt(this.value,10); if(!isNaN(v))setBpm(v); };
$('cpBpmNum').onblur=function(){ this.value=state.click.bpm; };
$('cpVol').oninput=function(){ state.click.vol=+this.value/100; $('cpVolVal').textContent=this.value; };
let tapTimes=[];
$('tapTempo').onclick=()=>{ const now=performance.now(); tapTimes.push(now); tapTimes=tapTimes.filter(t=>now-t<3000); if(tapTimes.length>=2){ const diffs=[]; for(let i=1;i<tapTimes.length;i++)diffs.push(tapTimes[i]-tapTimes[i-1]); const avg=diffs.reduce((a,b)=>a+b)/diffs.length; const bpm=Math.round(60000/avg); if(bpm>=40&&bpm<=240){ setBpm(bpm); $('cpBpm').value=bpm; } } };
function setBpm(v){ v=Math.max(40,Math.min(240,Math.round(v))); state.click.bpm=v; const s=activeSong(); if(s)s.bpm=v; const num=$('cpBpmNum'); if(num&&document.activeElement!==num)num.value=v; $('cpBpm').value=v; if(state.click.on&&state.isPlaying){stopClick();startClick();} renderSections(); saveCurrentSetlistDebounced(); }

/* ===== TOM & TEMPO ===== */
function updateKeyUI(){ const el=$('keyVal'); el.textContent=(state.keyShift>0?'+':'')+state.keyShift; el.classList.toggle('changed',state.keyShift!==0); }
function curBaseBpm(){ const s=activeSong(); return (s&&(s.baseBpm||s.bpm))||120; }
function curPlayBpm(){ return Math.round(curBaseBpm()*(state.tempoPct/100)*2)/2; }
function updateTempoUI(){ const el=$('tempoVal'); const s=activeSong(); if(!s){ el.textContent='—'; el.classList.remove('changed'); return; } el.textContent=curPlayBpm().toFixed(1).replace('.0',''); el.classList.toggle('changed',Math.abs(state.tempoPct-100)>0.01); }
async function setKey(v){ v=Math.max(-12,Math.min(12,v)); state.keyShift=v; const s=activeSong(); if(s)s.keyShift=v; updateKeyUI(); await applyPitchTempo(); }
async function setPlayBpm(targetBpm){ const base=curBaseBpm(); targetBpm=Math.max(base*0.5,Math.min(base*1.5,Math.round(targetBpm*2)/2)); const pct=(targetBpm/base)*100; state.tempoPct=pct; const s=activeSong(); if(s)s.tempoPct=pct; updateTempoUI(); await applyPitchTempo(); }
let ptDebounce;
async function applyPitchTempo(){ const s=activeSong(); if(!s)return; clearTimeout(ptDebounce); ptDebounce=setTimeout(async()=>{ const wasPlaying=state.isPlaying,pos=state.isPlaying?currentPos():state.offset; if(wasPlaying)pause(); await reprocessSong(s); state.offset=Math.min(pos,procDuration(s)); if(wasPlaying)await play(); },300); }
$('keyUp').onclick=()=>setKey(state.keyShift+1);
$('keyDown').onclick=()=>setKey(state.keyShift-1);
$('keyReset').onclick=()=>setKey(0);
$('tempoUp').onclick=()=>setPlayBpm(curPlayBpm()+0.5);
$('tempoDown').onclick=()=>setPlayBpm(curPlayBpm()-0.5);
$('tempoReset').onclick=()=>setPlayBpm(curBaseBpm());
$('helpBtn').onclick=openHelp;
$('busToggleBtn').onclick=function(){ busStripHidden=!busStripHidden; this.classList.toggle('on',!busStripHidden); const s=activeSong(); if(s)buildBusStrip(s); };
$('masterFader').oninput=function(){ state.master=+this.value/100; $('masterDb').textContent=this.value; applyGains(); };

/* ===== TRANSPORT / CHIPS ===== */
$('playBtn').onclick=togglePlay;
$('stopBtn').onclick=stopPlayback;
$('clickChip').onclick=function(){ state.click.on=!state.click.on; this.classList.toggle('on',state.click.on); if(state.isPlaying){ state.click.on?startClick():stopClick(); } toast(state.click.on?'Click ligado':'Click desligado'); };
$('loopChip').onclick=function(){ state.loop=!state.loop; this.classList.toggle('on',state.loop); if(state.isPlaying){ const s=activeSong(); scheduleTransition(s); } toast(state.loop?'Loop ligado':'Loop desligado'); };

/* ===== TIMELINE: toque para posicionar + pinch zoom ===== */
const tlScroll=$('tlScroll');
function snapInfo(song,timeSec){ const beatDur=60/(song.bpm||120),bpb=tlBeatsPerBar(); const beatIndex=Math.max(0,Math.round(timeSec/beatDur)); const bar=Math.floor(beatIndex/bpb)+1,beat=(beatIndex%bpb)+1; return {time:beatIndex*beatDur,beatIndex,bar,beat}; }
function tlEventTime(song,clientX){ const rect=tlScroll.getBoundingClientRect(); const x=clientX-rect.left+tlScroll.scrollLeft; return Math.max(0,Math.min(xToTime(song,x),procDuration(song))); }

// toque simples (tap) posiciona o cursor; distingue de scroll/pinch
let tapStart=null;
tlScroll.addEventListener('pointerdown',e=>{ if(e.target.closest('.tl-section'))return; tapStart={x:e.clientX,y:e.clientY,t:Date.now()}; });
tlScroll.addEventListener('pointerup',e=>{
  if(!tapStart||e.target.closest('.tl-section')){ tapStart=null; return; }
  const moved=Math.hypot(e.clientX-tapStart.x,e.clientY-tapStart.y);
  const dt=Date.now()-tapStart.t; tapStart=null;
  if(moved>10||dt>400||pinching)return; // foi scroll/pinch, não tap
  const song=activeSong(); if(!song)return;
  const t=snapInfo(song,tlEventTime(song,e.clientX)).time;
  if(state.isPlaying){ restartFrom(t); } else { state.offset=t; updateClock(t); positionPlayhead(song,t); }
});

// pinch-to-zoom
let pinching=false,pinchStartDist=0,pinchStartZoom=1,pinchCenterTime=0;
tlScroll.addEventListener('touchstart',e=>{ if(e.touches.length===2){ pinching=true; const [a,b]=e.touches; pinchStartDist=Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY); pinchStartZoom=TL.zoom; const song=activeSong(); if(song){ const cx=(a.clientX+b.clientX)/2; pinchCenterTime=tlEventTime(song,cx); } } },{passive:true});
tlScroll.addEventListener('touchmove',e=>{ if(pinching&&e.touches.length===2){ e.preventDefault(); const [a,b]=e.touches; const dist=Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY); const ratio=dist/pinchStartDist; setZoom(pinchStartZoom*ratio,pinchCenterTime); } },{passive:false});
tlScroll.addEventListener('touchend',e=>{ if(e.touches.length<2){ setTimeout(()=>{pinching=false;},120); } });

$('tlAddSec').onclick=()=>{ const song=activeSong(); if(!song){ toast('Carrega uma música primeiro'); return; } addSection(song,state.isPlaying?currentPos():state.offset); drawTimeline(song); };
$('clearLoopBtn').onclick=clearSectionLoop;
function setZoom(z,centerTime){
  const song=activeSong(); if(!song)return; const scroll=tlScroll;
  const ct=(centerTime!==undefined)?centerTime:xToTime(song,scroll.scrollLeft+scroll.clientWidth/2);
  TL.zoom=Math.max(1,Math.min(40,z));
  $('tlZoomVal').textContent=TL.zoom<10?TL.zoom.toFixed(TL.zoom%1?1:0)+'×':Math.round(TL.zoom)+'×';
  drawTimeline(song);
  const newCenterX=timeToX(song,ct); scroll.scrollLeft=newCenterX-scroll.clientWidth/2;
}
$('tlZoomIn').onclick=()=>setZoom(TL.zoom*1.5);
$('tlZoomOut').onclick=()=>setZoom(TL.zoom/1.5);
$('tlZoomFit').onclick=()=>{ TL.zoom=1; setZoom(1); tlScroll.scrollLeft=0; };
window.addEventListener('resize',()=>{ setTimeout(()=>{ const s=activeSong(); if(s)drawTimeline(s); },140); });

/* ===== PERSISTÊNCIA (IndexedDB) ===== */
const DB_NAME='louvor_playback',DB_VER=1,STORE='setlists';
let _db=null,_dbPromise=null;
function openDB(){ if(_db)return Promise.resolve(_db); if(_dbPromise)return _dbPromise;
  _dbPromise=new Promise((resolve,reject)=>{ const req=indexedDB.open(DB_NAME,DB_VER);
    req.onupgradeneeded=e=>{ const db=e.target.result; if(!db.objectStoreNames.contains(STORE))db.createObjectStore(STORE,{keyPath:'name'}); };
    req.onsuccess=e=>{ _db=e.target.result; resolve(_db); }; req.onerror=e=>reject(e.target.error); }); return _dbPromise; }
function dbTx(mode){ return openDB().then(db=>db.transaction(STORE,mode).objectStore(STORE)); }
function serializeSetlist(name){ return { name,savedAt:Date.now(),routeMode:state.routeMode,
  songs:state.songs.map(s=>({ name:s.name,duration:s.duration,bpm:s.bpm,transition:s.transition,keyShift:s.keyShift,tempoPct:s.tempoPct,sig:s.sig,baseBpm:s.baseBpm,baseKey:s.baseKey,scale:s.scale,configured:s.configured,buses:s.buses||{},sections:s.sections||[],
    tracks:s.tracks.map(t=>({ name:t.name,volume:t.volume,muted:t.muted,solo:t.solo,outPair:t.outPair,bus:t.bus,blob:t.blob })) })) }; }
async function saveSetlist(name){
  if(!state.songs.length){ toast('Setlist vazia'); return; }
  try{ const store=await dbTx('readwrite'); await new Promise((res,rej)=>{ const r=store.put(serializeSetlist(name)); r.onsuccess=res; r.onerror=()=>rej(r.error); });
    state._currentSetlistName=name; await refreshSetlistDropdown(); $('setlistSelect').value=name; toast('Setlist "'+name+'" guardada');
  }catch(e){ toast('Erro ao guardar: '+(e.message||e)); }
}
async function listSetlists(){ try{ const store=await dbTx('readonly'); return await new Promise((res,rej)=>{ const r=store.getAllKeys(); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); }catch(e){ return []; } }
async function refreshSetlistDropdown(){ const sel=$('setlistSelect'); const keys=await listSetlists(); const cur=sel.value; sel.innerHTML='<option value="">— nova setlist —</option>'; keys.sort().forEach(k=>{ const o=document.createElement('option'); o.value=k; o.textContent=k; sel.appendChild(o); }); if(keys.includes(cur))sel.value=cur; }
async function loadSetlist(name){
  showProc(true,'A carregar áudio guardado…');
  try{ const store=await dbTx('readonly'); const data=await new Promise((res,rej)=>{ const r=store.get(name); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); });
    if(!data){ showProc(false); return; } stopPlayback(); ensureCtx(); if(data.routeMode)state.routeMode=data.routeMode;
    const newSongs=[];
    for(const s of data.songs){ const tracks=[];
      for(const t of s.tracks){ let buffer=null; if(t.blob){ try{ const arr=await t.blob.arrayBuffer(); buffer=await ctx.decodeAudioData(arr); }catch(e){} } if(!buffer)continue;
        tracks.push({name:t.name,buffer,procBuffer:buffer,blob:t.blob,volume:t.volume,muted:t.muted,solo:t.solo,gainNode:null,src:null,meterEl:null,outPair:t.outPair||0,bus:t.bus||guessBus(t.name)}); }
      if(tracks.length){ const ns={id:'s'+Date.now()+Math.random().toString(36).slice(2,6),name:s.name,tracks,duration:s.duration,bpm:s.bpm,transition:s.transition||'stay',keyShift:s.keyShift||0,tempoPct:s.tempoPct||100,sig:s.sig||'4/4',baseBpm:s.baseBpm||s.bpm,baseKey:s.baseKey||null,scale:s.scale||'maj',configured:s.configured!==false,buses:s.buses||{},sections:s.sections||[]}; ensureBuses(ns); newSongs.push(ns); } }
    state.songs=newSongs; state.activeId=null; state._currentSetlistName=name;
    if(state.songs.length)loadSong(state.songs[0].id); else clearStage();
    renderSetlist(); buildRoutingUI(); applyRouteBadge(); showProc(false); toast('Setlist "'+name+'" carregada');
  }catch(e){ showProc(false); toast('Erro ao carregar: '+(e.message||e)); }
}
async function deleteSetlist(name){ try{ const store=await dbTx('readwrite'); await new Promise((res,rej)=>{ const r=store.delete(name); r.onsuccess=res; r.onerror=()=>rej(r.error); }); if(state._currentSetlistName===name)state._currentSetlistName=null; await refreshSetlistDropdown(); $('setlistSelect').value=''; toast('Setlist apagada'); }catch(e){ toast('Erro ao apagar'); } }
let _saveDebounce;
function saveCurrentSetlistDebounced(){ if(!state._currentSetlistName)return; clearTimeout(_saveDebounce); _saveDebounce=setTimeout(()=>{ saveSetlist(state._currentSetlistName); },1200); }

/* ===== EXPORT / IMPORT .lpbk ===== */
async function exportSetlist(){
  if(!state.songs.length){ toast('Setlist vazia'); return; }
  showProc(true,'A empacotar setlist…');
  try{ const blobs=[]; let offset=0;
    const manifest={ format:'lpbk',version:1,exportedAt:Date.now(),name:state._currentSetlistName||'Setlist',routeMode:state.routeMode,songs:[] };
    for(const s of state.songs){ const song={ name:s.name,duration:s.duration,bpm:s.bpm,transition:s.transition,keyShift:s.keyShift,tempoPct:s.tempoPct,sig:s.sig,baseBpm:s.baseBpm,baseKey:s.baseKey,scale:s.scale,buses:s.buses||{},sections:s.sections||[],tracks:[] };
      for(const t of s.tracks){ const tk={ name:t.name,volume:t.volume,muted:t.muted,solo:t.solo,outPair:t.outPair,bus:t.bus,hasAudio:!!t.blob }; if(t.blob){ const ab=await t.blob.arrayBuffer(); tk.blobIndex=blobs.length; tk.mime=t.blob.type||'audio/mpeg'; tk.offset=offset; tk.length=ab.byteLength; blobs.push(ab); offset+=ab.byteLength; } song.tracks.push(tk); }
      manifest.songs.push(song); }
    const headerBytes=new TextEncoder().encode(JSON.stringify(manifest)); const lenPrefix=new Uint8Array(4); new DataView(lenPrefix.buffer).setUint32(0,headerBytes.length,true);
    const fileBlob=new Blob([lenPrefix,headerBytes,...blobs],{type:'application/octet-stream'});
    const fname=(manifest.name||'setlist').replace(/[^\w\-À-ÿ ]/g,'').trim()+'.lpbk';
    downloadBlob(fileBlob,fname); showProc(false); toast('Exportada: '+fname+' ('+(fileBlob.size/1048576).toFixed(1)+' MB)');
  }catch(e){ showProc(false); toast('Erro ao exportar: '+(e.message||e)); }
}
function downloadBlob(blob,filename){ const url=URL.createObjectURL(blob); const a=document.createElement('a'); a.href=url; a.download=filename; document.body.appendChild(a); a.click(); setTimeout(()=>{ URL.revokeObjectURL(url); a.remove(); },1000); }
async function importSetlist(file){
  showProc(true,'A ler ficheiro…');
  try{ ensureCtx(); const buf=await file.arrayBuffer(); const dv=new DataView(buf); const headerLen=dv.getUint32(0,true);
    if(headerLen<=0||headerLen>buf.byteLength)throw new Error('ficheiro inválido');
    const headerBytes=new Uint8Array(buf,4,headerLen); const manifest=JSON.parse(new TextDecoder().decode(headerBytes));
    if(manifest.format!=='lpbk')throw new Error('formato não reconhecido');
    const blobStart=4+headerLen; showProc(true,'A descodificar áudio…'); stopPlayback(); if(manifest.routeMode)state.routeMode=manifest.routeMode;
    const newSongs=[];
    for(const s of manifest.songs){ const tracks=[];
      for(const t of s.tracks){ let buffer=null,blob=null; if(t.hasAudio&&t.length>0){ const slice=buf.slice(blobStart+t.offset,blobStart+t.offset+t.length); blob=new Blob([slice],{type:t.mime||'audio/mpeg'}); try{ buffer=await ctx.decodeAudioData(slice.slice(0)); }catch(e){} } if(!buffer)continue;
        tracks.push({name:t.name,buffer,procBuffer:buffer,blob,volume:t.volume,muted:t.muted,solo:t.solo,gainNode:null,src:null,meterEl:null,outPair:t.outPair||0,bus:t.bus||guessBus(t.name)}); }
      if(tracks.length){ const ns={id:'s'+Date.now()+Math.random().toString(36).slice(2,6),name:s.name,tracks,duration:s.duration,bpm:s.bpm,transition:s.transition||'stay',keyShift:s.keyShift||0,tempoPct:s.tempoPct||100,sig:s.sig||'4/4',baseBpm:s.baseBpm||s.bpm,baseKey:s.baseKey||null,scale:s.scale||'maj',configured:s.configured!==false,buses:s.buses||{},sections:s.sections||[]}; ensureBuses(ns); newSongs.push(ns); } }
    if(!newSongs.length)throw new Error('sem faixas válidas no ficheiro');
    state.songs=newSongs; state.activeId=null; state._currentSetlistName=manifest.name||null;
    loadSong(state.songs[0].id); renderSetlist(); buildRoutingUI(); applyRouteBadge(); showProc(false); toast('Setlist "'+(manifest.name||'importada')+'" carregada ('+newSongs.length+' músicas)');
  }catch(e){ showProc(false); toast('Erro ao importar: '+(e.message||e)); }
}
$('saveSetlistBtn').onclick=async()=>{ const sel=$('setlistSelect'); let name=sel.value||state._currentSetlistName; if(!name){ name=prompt('Nome da setlist:','Culto '+new Date().toLocaleDateString('pt-PT')); if(!name)return; name=name.trim(); if(!name)return; } await saveSetlist(name); };
$('setlistSelect').onchange=async function(){ if(this.value){ await loadSetlist(this.value); } };
$('delSetlistBtn').onclick=async()=>{ const sel=$('setlistSelect'); const name=sel.value; if(!name){ toast('Seleciona uma setlist guardada'); return; } if(confirm('Apagar "'+name+'"?'))await deleteSetlist(name); };
$('exportSetlistBtn').onclick=exportSetlist;
$('importSetlistBtn').onclick=()=>$('importInput').click();
$('importInput').onchange=function(){ if(this.files[0]){ importSetlist(this.files[0]); this.value=''; } };

/* ===== SETUP MODAL ===== */
let _setupSongId=null,_setupTaps=[];
function openSetup(songId,isEdit){
  const song=songById(songId); if(!song)return; _setupSongId=songId;
  $('setupTitle').textContent=isEdit?('Editar · '+song.name):('Definir · '+song.name);
  $('setupBpm').value=song.bpm||120; $('setupName').value=song.name||''; $('setupKey').value=song.baseKey||'C'; $('setupScale').value=song.scale||'maj';
  document.querySelectorAll('#setupSig button').forEach(b=>b.classList.toggle('on',b.dataset.sig===(song.sig||'4/4')));
  $('setupOverlay').classList.add('show');
}
$('setupBpmUp').onclick=()=>{ const i=$('setupBpm'); i.value=Math.min(240,(parseFloat(i.value)||120)+0.5); };
$('setupBpmDown').onclick=()=>{ const i=$('setupBpm'); i.value=Math.max(40,(parseFloat(i.value)||120)-0.5); };
document.querySelectorAll('#setupSig button').forEach(b=>b.onclick=()=>{ document.querySelectorAll('#setupSig button').forEach(x=>x.classList.remove('on')); b.classList.add('on'); });
$('setupTap').onclick=()=>{ const now=performance.now(); _setupTaps.push(now); _setupTaps=_setupTaps.filter(t=>now-t<3000); if(_setupTaps.length>=2){ const d=[]; for(let i=1;i<_setupTaps.length;i++)d.push(_setupTaps[i]-_setupTaps[i-1]); const avg=d.reduce((a,b)=>a+b)/d.length; const bpm=Math.round(60000/avg*2)/2; if(bpm>=40&&bpm<=240)$('setupBpm').value=bpm; } };
$('setupConfirm').onclick=()=>{
  const song=songById(_setupSongId); if(!song)return;
  let bpm=parseFloat($('setupBpm').value); if(isNaN(bpm)||bpm<40||bpm>240){ toast('BPM entre 40 e 240'); return; }
  const nm=$('setupName').value.trim(); if(nm)song.name=nm;
  song.bpm=bpm; song.baseBpm=bpm; song.baseKey=$('setupKey').value; song.scale=$('setupScale').value;
  const sigBtn=document.querySelector('#setupSig button.on'); song.sig=sigBtn?sigBtn.dataset.sig:'4/4'; song.configured=true;
  $('setupOverlay').classList.remove('show'); _setupSongId=null; loadSong(song.id); saveCurrentSetlistDebounced();
  toast('Definida: '+bpm+' BPM · '+song.baseKey+(song.scale==='min'?'m':'')+' · '+song.sig);
};

/* ===== AJUDA ===== */
const HELP_HTML=`
<h4>Primeiros passos</h4>
<p>1. Toca no botão de menu (☰, canto superior esquerdo) e em <b>+</b> para carregar as faixas separadas de uma música. 2. Preenche o BPM, o tom e o compasso. Ou usa <b>↥ Importar</b> para abrir uma setlist .lpbk criada no computador.</p>
<div class="tip">⚠️ Define sempre o BPM e o compasso. A grelha de compassos e o snap das secções dependem disso.</div>
<h4>Interface de áudio externa</h4>
<p>Liga a tua interface USB-C ao iPad <b>antes</b> de abrir a app (ou recarrega depois de ligar). Em <b>⋯ Saídas</b> escolhes o modo: estéreo, click separado ou full routing por subgrupo.</p>
<h4>Régua de compassos</h4>
<p><b>Toca</b> na régua para posicionar o cursor. <b>Pinça com dois dedos</b> para zoom. Toque longo numa secção abre o menu (ir, loop, loop ∞, silenciar, renomear, apagar).</p>
<h4>Subgrupos</h4>
<p>Cada faixa pertence a um subgrupo (Drums, Bass, Vocals…) com fader, mute e solo próprios. Toca no nome de um subgrupo (ou nas etiquetas em cima do mixer) para ver só essas faixas. O botão <b>Subgrupos</b> esconde/mostra a coluna.</p>
<h4>Transições</h4>
<p>Por música: Stay, AutoLink, Overlap ou Crossfade (no menu da setlist, em baixo).</p>
<h4>Setlists</h4>
<p><b>Guardar</b> grava no iPad; <b>Exportar</b> cria um .lpbk portátil; <b>Importar</b> abre um. O mesmo formato funciona na versão desktop.</p>
`;
function openHelp(){ $('helpBody').innerHTML=HELP_HTML; $('helpOverlay').classList.add('show'); }
$('helpClose').onclick=()=>$('helpOverlay').classList.remove('show');
$('helpOverlay').onclick=e=>{ if(e.target.id==='helpOverlay')$('helpOverlay').classList.remove('show'); };

/* ===== PWA: install hint + service worker ===== */
function isStandalone(){ return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone===true; }
function isIOS(){ return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1); }
if('serviceWorker' in navigator){ window.addEventListener('load',()=>{ navigator.serviceWorker.register('./sw.js').catch(()=>{}); }); }
window.addEventListener('load',()=>{
  if(isIOS()&&!isStandalone()&&!localStorage.getItem('yt_hint_dismissed')){ setTimeout(()=>$('installHint').classList.add('show'),1400); }
});
$('installClose').onclick=()=>{ $('installHint').classList.remove('show'); localStorage.setItem('yt_hint_dismissed','1'); };

/* ===== INIT ===== */
(function init(){ refreshSetlistDropdown(); })();
