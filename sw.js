// Guarda o app no aparelho para abrir sem internet. Sempre tenta a versão nova primeiro.
const CACHE='walkdown-p82-v1';
const ASSETS=['./','./index.html','./firebase.js','./cloud-sync.js','./manifest.webmanifest','./icon-192.png','./icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  const req=e.request; const url=new URL(req.url);
  if(req.method!=='GET'||url.origin!==location.origin) return;
  e.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    const net=fetch(req).then(r=>{ if(r.ok) cache.put(req,r.clone()); return r; });
    const timer=new Promise(res=>setTimeout(res,5000,null));
    try{ const r=await Promise.race([net,timer]); if(r) return r; }catch(err){}
    const hit=await cache.match(req,{ignoreSearch:true}) || (req.mode==='navigate'&&await cache.match('./index.html'));
    if(hit) return hit;
    return net;
  })());
});
