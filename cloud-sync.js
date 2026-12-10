/* Walkdown P-82 · sincronização com a nuvem (Firebase Firestore, plano Spark)
 * - O app continua salvando primeiro no aparelho (IndexedDB).
 * - Cada alteração entra numa fila; a fila sobe para a nuvem quando houver conexão.
 * - Fotos são guardadas em documentos separados (limite de 1 MB por documento).
 */
'use strict';
(function(){
  const firebaseConfig = {
    apiKey: "AIzaSyDnybFxdudl3Rs-Xt-x6Z1NyOWSnOEdDOc",
    authDomain: "walkdown-p82.firebaseapp.com",
    projectId: "walkdown-p82",
    storageBucket: "walkdown-p82.firebasestorage.app",
    messagingSenderId: "723277106888",
    appId: "1:723277106888:web:2ed3f563a4936585219ffd"
  };

  const K_DIRTY='wd_cloud_dirty', K_PULL='wd_cloud_lastpull', K_IDX='wd_cloud_photoidx', K_UID='wd_cloud_uid', K_LAST='wd_cloud_lastsync';
  const MAX_PHOTO_CHARS=950000;
  const NET_TIMEOUT=60000;

  const lsGet=(k,d)=>{try{const v=localStorage.getItem(k);return v==null?d:JSON.parse(v);}catch(e){return d;}};
  const lsSet=(k,v)=>{try{localStorage.setItem(k,JSON.stringify(v));}catch(e){console.warn('localStorage cheio',e);}};

  let FBX=null, app=null, auth=null, fs=null;
  let user=null, authKnown=false, started=false;
  let syncing=false, syncAgain=false, lastError='', debounceT=null;

  const Cloud = window.Cloud = {
    available:false,
    markDirty(id){ setDirty(id,'put'); },
    markDeleted(id){ setDirty(id,'del'); },
    renderPill, openPanel, start, syncNow:()=>sync(true),
  };

  function setDirty(id,kind){
    if(!id) return;
    const d=lsGet(K_DIRTY,{}); d[id]={k:kind,v:Date.now()+Math.random()}; lsSet(K_DIRTY,d);
    renderPill();
    clearTimeout(debounceT); debounceT=setTimeout(()=>sync(),2500);
  }
  const pendingCount=()=>Object.keys(lsGet(K_DIRTY,{})).length;

  // ---------- Firebase ----------
  try{
    if(window.FB){
      FBX=window.FB;
      app=FBX.initializeApp(firebaseConfig);
      auth=FBX.getAuth(app);
      fs=FBX.getFirestore(app);
      Cloud.available=true;
      FBX.onAuthStateChanged(auth,u=>{
        user=u; authKnown=true; renderPill();
        if(u && started) onLogin();
      });
    }
  }catch(e){ console.error('Firebase indisponível',e); }

  function start(){
    if(started) return; started=true;
    renderPill();
    if(user) onLogin();
    window.addEventListener('online',()=>{renderPill();sync();});
    window.addEventListener('offline',renderPill);
    document.addEventListener('visibilitychange',()=>{ if(document.visibilityState==='visible') sync(); });
    setInterval(()=>sync(),120000);
  }

  function onLogin(){
    if(lsGet(K_UID,null)!==user.uid){
      // Primeiro login neste aparelho (ou outro usuário): envia tudo que já existe localmente.
      lsSet(K_UID,user.uid); lsSet(K_PULL,0); lsSet(K_IDX,{});
      dbGetAll().then(items=>{
        const d=lsGet(K_DIRTY,{});
        for(const it of items) if(it&&it.id&&!d[it.id]) d[it.id]={k:'put',v:Date.now()+Math.random()};
        lsSet(K_DIRTY,d); sync();
      });
    } else sync();
  }

  // ---------- Fotos ----------
  function hashStr(s){ let h=2166136261>>>0; const step=Math.max(1,Math.floor(s.length/4000)); for(let i=0;i<s.length;i+=step){h^=s.charCodeAt(i);h=Math.imul(h,16777619)>>>0;} return s.length.toString(36)+'.'+h.toString(36); }
  const safeId=s=>String(s).replace(/[\/\s]/g,'_').slice(0,300);

  // Separa as fotos (qualquer objeto com dataUrl "data:...") do registro.
  function splitPhotos(record){
    const clone=JSON.parse(JSON.stringify(record));
    const photos={};
    (function walk(node,path){
      if(Array.isArray(node)){ node.forEach((x,i)=>walk(x,path+'.'+i)); return; }
      if(!node||typeof node!=='object') return;
      if(typeof node.dataUrl==='string'&&node.dataUrl.startsWith('data:')){
        const key=safeId(node.id?String(node.id):'path'+path);
        photos[key]=node.dataUrl; node.dataUrl=''; node.__cloudPhoto=key;
      }
      for(const k of Object.keys(node)) if(k!=='dataUrl') walk(node[k],path+'.'+k);
    })(clone,'');
    return {clone,photos};
  }
  function joinPhotos(clone,photos){
    (function walk(node){
      if(Array.isArray(node)){ node.forEach(walk); return; }
      if(!node||typeof node!=='object') return;
      if(node.__cloudPhoto){ node.dataUrl=photos[node.__cloudPhoto]||''; delete node.__cloudPhoto; }
      for(const k of Object.keys(node)) walk(node[k]);
    })(clone);
    return clone;
  }
  async function shrink(dataUrl){
    if(dataUrl.length<=MAX_PHOTO_CHARS) return dataUrl;
    const img=await new Promise((res,rej)=>{const i=new Image();i.onload=()=>res(i);i.onerror=rej;i.src=dataUrl;});
    for(const [side,q] of [[1400,.7],[1200,.6],[1000,.55],[800,.5],[640,.45]]){
      const sc=Math.min(1,side/Math.max(img.width,img.height));
      const c=document.createElement('canvas'); c.width=Math.round(img.width*sc); c.height=Math.round(img.height*sc);
      c.getContext('2d').drawImage(img,0,0,c.width,c.height);
      const out=c.toDataURL('image/jpeg',q); if(out.length<=MAX_PHOTO_CHARS) return out;
    }
    throw new Error('Foto grande demais para a nuvem');
  }

  // ---------- Firestore ----------
  const insRef=id=>FBX.doc(fs,'users',user.uid,'inspections',safeId(id));
  const phRef=(id,key)=>FBX.doc(fs,'users',user.uid,'photos',safeId(id)+'__'+key);
  const timeout=(p,ms=NET_TIMEOUT)=>Promise.race([p,new Promise((_,rej)=>setTimeout(()=>rej(new Error('Tempo esgotado (sinal fraco?)')),ms))]);

  async function pushOne(id,entry){
    const idx=lsGet(K_IDX,{}); const old=idx[id]||{};
    if(entry.k==='del'){
      await timeout(FBX.setDoc(insRef(id),{id,deleted:true,json:'',photos:{},updatedAt:new Date().toISOString(),syncedAt:FBX.serverTimestamp()}));
      for(const key of Object.keys(old)) await timeout(FBX.deleteDoc(phRef(id,key)));
      delete idx[id]; lsSet(K_IDX,idx); return;
    }
    const rec=await dbGet(id);
    if(!rec) return; // removido só deste aparelho
    const {clone,photos}=splitPhotos(rec);
    const now={};
    for(const [key,url] of Object.entries(photos)){
      const h=hashStr(url); now[key]=h;
      if(old[key]!==h) await timeout(FBX.setDoc(phRef(id,key),{inspectionId:id,dataUrl:await shrink(url),hash:h,syncedAt:FBX.serverTimestamp()}));
    }
    await timeout(FBX.setDoc(insRef(id),{id,deleted:false,json:JSON.stringify(clone),photos:now,updatedAt:String(rec.updatedAt||''),syncedAt:FBX.serverTimestamp()}));
    for(const key of Object.keys(old)) if(!(key in now)) await timeout(FBX.deleteDoc(phRef(id,key)));
    idx[id]=now; lsSet(K_IDX,idx);
  }

  async function pull(){
    const since=lsGet(K_PULL,0);
    const q=FBX.query(FBX.collection(fs,'users',user.uid,'inspections'),FBX.where('syncedAt','>',FBX.Timestamp.fromMillis(since)),FBX.orderBy('syncedAt'));
    const snap=await timeout(FBX.getDocs(q));
    let maxMs=since, changed=0;
    for(const d of snap.docs){
      const r=d.data(); const id=r.id||d.id;
      const ms=r.syncedAt?.toMillis?.()||since; if(ms>maxMs) maxMs=ms;
      const dirty=lsGet(K_DIRTY,{});
      const local=await dbGet(id);
      if(dirty[id]){
        if(!local||String(r.updatedAt)<=String(local.updatedAt)) continue; // versão local é mais nova: vai subir
        delete dirty[id]; lsSet(K_DIRTY,dirty);
      }
      if(typeof activeEditingId!=='undefined'&&activeEditingId===id&&local) continue; // não mexe no que está aberto
      const idx=lsGet(K_IDX,{});
      if(r.deleted){ if(local){await dbDeleteLocal(id);changed++;} delete idx[id]; lsSet(K_IDX,idx); continue; }
      if(local&&String(local.updatedAt)>=String(r.updatedAt)){ idx[id]=r.photos||{}; lsSet(K_IDX,idx); continue; }
      const rec=JSON.parse(r.json||'{}');
      const have=local?splitPhotos(local).photos:{};
      const photos={};
      for(const [key,h] of Object.entries(r.photos||{})){
        if(have[key]&&hashStr(have[key])===h){photos[key]=have[key];continue;}
        const ps=await timeout(FBX.getDoc(phRef(id,key)));
        if(ps.exists()) photos[key]=ps.data().dataUrl;
      }
      await dbPutLocal(joinPhotos(rec,photos)); changed++;
      idx[id]=r.photos||{}; lsSet(K_IDX,idx);
    }
    lsSet(K_PULL,maxMs);
    return changed;
  }

  async function sync(manual){
    if(!Cloud.available||!started||!user) { if(manual) openPanel(); return; }
    if(!navigator.onLine){ if(manual) showToast('Sem conexão. Os dados ficam no aparelho e sobem depois.'); renderPill(); return; }
    if(syncing){ syncAgain=true; return; }
    syncing=true; lastError=''; renderPill();
    try{
      const dirty=lsGet(K_DIRTY,{});
      let pushErr=null;
      for(const [id,entry] of Object.entries(dirty)){
        try{ await pushOne(id,entry); }
        catch(e){ pushErr=e; if(!navigator.onLine||/Tempo esgotado|unavailable/.test(String(e&&(e.code||e.message)))) throw e; continue; }
        const cur=lsGet(K_DIRTY,{}); if(cur[id]&&cur[id].v===entry.v){delete cur[id];lsSet(K_DIRTY,cur);}
        renderPill();
      }
      if(pushErr) lastError=friendlyError(pushErr);
      const changed=await pull();
      if(!lastError) lsSet(K_LAST,Date.now());
      if(changed){ await refreshData(); showToast(`${changed} inspeção(ões) atualizada(s) da nuvem.`); }
      else if(manual) showToast('Tudo sincronizado.');
    }catch(e){
      console.error('Sync',e); lastError=friendlyError(e);
      if(manual) showToast('Falha ao sincronizar: '+lastError);
    }finally{
      syncing=false; renderPill(); refreshPanel();
      if(syncAgain){ syncAgain=false; setTimeout(()=>sync(),1500); }
    }
  }

  function friendlyError(e){
    const c=e&&e.code||'';
    if(c.includes('permission-denied')) return 'sem permissão (confira as regras do Firestore)';
    if(c.includes('resource-exhausted')) return 'limite grátis do dia atingido; tenta de novo amanhã';
    if(c.includes('unavailable')) return 'servidor fora de alcance (sinal fraco?)';
    return (e&&e.message)||String(e);
  }

  // ---------- Interface ----------
  function renderPill(){
    const el=document.getElementById('storageStatus');
    if(!el||!Cloud.available||typeof storageMode==='undefined'||storageMode==='memory') return false;
    el.style.cursor='pointer'; el.onclick=openPanel; el.title='Nuvem';
    const n=pendingCount();
    let t;
    if(!authKnown) t='☁ Carregando…';
    else if(!user) t='☁ Entrar · dados só no aparelho';
    else if(!navigator.onLine) t=n?`Offline · ${n} para enviar`:'Offline · salvo no aparelho';
    else if(syncing) t='☁ Sincronizando…';
    else if(lastError) t='☁ Erro · toque para ver';
    else if(n) t=`☁ ${n} para enviar`;
    else t='☁ Sincronizado';
    el.textContent=t; return true;
  }

  function openPanel(){
    document.getElementById('modalTitle').textContent='Nuvem';
    refreshPanel(true); openModal();
  }
  function refreshPanel(force){
    const body=document.getElementById('modalBody');
    if(!body||(!force&&!body.querySelector('[data-cloud-panel]'))) return;
    const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    if(!Cloud.available){ body.innerHTML='<div data-cloud-panel><p>Não foi possível carregar o módulo da nuvem. Abra o app com internet uma vez para ele ficar disponível offline.</p></div>'; return; }
    if(!user){
      body.innerHTML=`<div data-cloud-panel>
        <p style="margin-top:0">Entre para guardar as inspeções na nuvem. O app continua funcionando offline e envia tudo quando houver sinal.</p>
        <label style="display:block;margin:10px 0 4px">E-mail</label><input id="cloudEmail" type="email" autocomplete="username" style="width:100%;padding:10px;border:1px solid #ccd;border-radius:10px">
        <label style="display:block;margin:10px 0 4px">Senha</label><input id="cloudPass" type="password" autocomplete="current-password" style="width:100%;padding:10px;border:1px solid #ccd;border-radius:10px">
        <div id="cloudMsg" style="color:#b42318;margin-top:8px;font-size:13px"></div>
        <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap"><button class="btn primary" id="cloudLoginBtn">Entrar</button><button class="btn ghost" id="cloudResetBtn">Esqueci a senha</button></div>
      </div>`;
      document.getElementById('cloudLoginBtn').onclick=async()=>{
        const msg=document.getElementById('cloudMsg'); msg.textContent='';
        if(!navigator.onLine){msg.textContent='O primeiro login precisa de internet.';return;}
        try{ await FBX.signInWithEmailAndPassword(auth,document.getElementById('cloudEmail').value.trim(),document.getElementById('cloudPass').value); refreshPanel(true); showToast('Conectado à nuvem.'); }
        catch(e){ msg.textContent=/invalid|wrong|user-not-found/.test(e.code||'')?'E-mail ou senha incorretos.':friendlyError(e); }
      };
      document.getElementById('cloudResetBtn').onclick=async()=>{
        const msg=document.getElementById('cloudMsg'); const em=document.getElementById('cloudEmail').value.trim();
        if(!em){msg.textContent='Digite o e-mail primeiro.';return;}
        try{ await FBX.sendPasswordResetEmail(auth,em); msg.style.color='#16803b'; msg.textContent='Enviamos um e-mail para redefinir a senha.'; }catch(e){ msg.textContent=friendlyError(e); }
      };
      return;
    }
    const n=pendingCount(); const last=lsGet(K_LAST,0);
    body.innerHTML=`<div data-cloud-panel>
      <p style="margin-top:0">Conectado como <b>${esc(user.email||'')}</b></p>
      <p>${!navigator.onLine?'📴 Sem conexão agora. ':''}${n?`<b>${n}</b> inspeção(ões) aguardando envio.`:'Nada pendente para enviar.'}<br>
      Última sincronização: ${last?new Date(last).toLocaleString('pt-BR'):'ainda não'}${syncing?' · sincronizando…':''}</p>
      ${lastError?`<p style="color:#b42318">Último erro: ${esc(lastError)}</p>`:''}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn primary" id="cloudSyncBtn">Sincronizar agora</button>
        <button class="btn ghost" id="cloudFullBtn">Baixar tudo da nuvem</button>
        <button class="btn ghost" id="cloudOutBtn">Sair</button>
      </div>
      <p style="font-size:12px;color:#5f6b76;margin-bottom:0">Os dados ficam no aparelho e na nuvem. Sair não apaga nada do aparelho.</p>
    </div>`;
    document.getElementById('cloudSyncBtn').onclick=()=>sync(true);
    document.getElementById('cloudFullBtn').onclick=()=>{ lsSet(K_PULL,0); sync(true); };
    document.getElementById('cloudOutBtn').onclick=async()=>{
      if(pendingCount()&&!confirm('Ainda há inspeções que não subiram para a nuvem. Elas continuam no aparelho e sobem quando você entrar de novo. Sair mesmo assim?')) return;
      await FBX.signOut(auth); refreshPanel(true);
    };
  }

  // ---------- App offline (service worker) ----------
  if('serviceWorker' in navigator && location.protocol==='https:'){
    window.addEventListener('load',()=>navigator.serviceWorker.register('sw.js').catch(e=>console.warn('SW',e)));
  }

  if(window.__walkdownReady) start();
})();
