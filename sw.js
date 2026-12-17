const CACHE_NAME="metas-universo-ia-static-v39";
const STATIC_FILES=["/manifest.webmanifest","/icons/icon.svg"];
self.addEventListener("install",event=>{event.waitUntil(caches.open(CACHE_NAME).then(cache=>cache.addAll(STATIC_FILES)));self.skipWaiting();});
self.addEventListener("activate",event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE_NAME).map(key=>caches.delete(key)))));self.clients.claim();});
self.addEventListener("fetch",event=>{
 const url=new URL(event.request.url);
 if(event.request.method!=="GET"||url.origin!==self.location.origin)return;
 if(url.pathname.includes("instagram-insights")||url.pathname.startsWith("/functions/"))return;
 event.respondWith(fetch(event.request,{cache:"no-store"}).then(response=>{if(response.ok&&url.pathname!=="/"&&url.pathname.endsWith(".html")===false){const copy=response.clone();caches.open(CACHE_NAME).then(cache=>cache.put(event.request,copy));}return response;}).catch(()=>{if(event.request.mode==="navigate")return new Response("Sem conexão. Reconecte-se e atualize o Meta.IA para carregar a versão atual.",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8"}});return caches.match(event.request);}));
});
self.addEventListener("push",event=>{
 let data={title:"Meta.IA",body:"Há uma atualização nas ordens disponíveis.",url:"/"};
 try{if(event.data)data={...data,...event.data.json()};}catch(_){if(event.data)data.body=event.data.text();}
 event.waitUntil(self.registration.showNotification(data.title||"Meta.IA",{
  body:data.body||"Confira o estoque de ordens.",
  icon:"/icons/icon.svg",
  badge:"/icons/icon.svg",
  tag:data.tag||"metas-universo-alert",
  renotify:true,
  data:{url:data.url||"/"}
 }));
});
self.addEventListener("notificationclick",event=>{
 event.notification.close();
 const target=new URL(event.notification.data?.url||"/",self.location.origin).href;
 event.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(list=>{
  for(const client of list){if("focus" in client){client.navigate(target);return client.focus();}}
  return clients.openWindow(target);
 }));
});
