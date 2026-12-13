const CACHE_NAME="metas-universo-ia-static-v29";
const STATIC_FILES=["/manifest.webmanifest","/icons/icon.svg"];
self.addEventListener("install",event=>{event.waitUntil(caches.open(CACHE_NAME).then(cache=>cache.addAll(STATIC_FILES)));self.skipWaiting();});
self.addEventListener("activate",event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE_NAME).map(key=>caches.delete(key)))));self.clients.claim();});
self.addEventListener("fetch",event=>{
 const url=new URL(event.request.url);
 if(event.request.method!=="GET"||url.origin!==self.location.origin)return;
 if(url.pathname.includes("instagram-insights")||url.pathname.startsWith("/functions/"))return;
 event.respondWith(fetch(event.request,{cache:"no-store"}).then(response=>{if(response.ok&&url.pathname!=="/"&&url.pathname.endsWith(".html")===false){const copy=response.clone();caches.open(CACHE_NAME).then(cache=>cache.put(event.request,copy));}return response;}).catch(()=>{if(event.request.mode==="navigate")return new Response("Sem conexão. Reconecte-se e atualize o Meta.IA para carregar a versão atual.",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8"}});return caches.match(event.request);}));
});