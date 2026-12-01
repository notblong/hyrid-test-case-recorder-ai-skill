import http from 'node:http';
const page = (body) => `<!doctype html><html><body>${body}</body></html>`;
const noise = `<script>fetch('/analytics/collect',{method:'POST'}).catch(()=>{});</script>`;
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const html = (b) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page(b + noise)); };
  if (u.pathname === '/login') return html(`<h1>Login</h1><form action="/dashboard"><label for=u>Email</label><input id=u name=email><input type=password name=password placeholder=Password><button>Sign in</button></form>`);
  if (u.pathname === '/dashboard') return html(`<h1>Dashboard</h1><input placeholder="Search items" id="q"><select id=sort aria-label="Sort"><option value=a>A</option><option value=b>B</option></select>
    <button data-testid="load">Load items</button><button id=broken>Load report</button><button onclick="null.boom()">Crash UI</button><ul id=list></ul>
    <script>
      document.querySelector('[data-testid=load]').onclick=async()=>{const r=await fetch('/api/items?q='+q.value);const j=await r.json();list.innerHTML=j.map(x=>'<li>'+x+'</li>').join('')};
      broken.onclick=async()=>{const r=await fetch('/api/report',{method:'POST',body:'{"x":1}'});const j=await r.json();list.innerHTML='<li>'+j.title.toUpperCase()+'</li>'};
    </script>`);
  if (u.pathname === '/api/items') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(['apple', 'banana'])); }
  if (u.pathname === '/api/report') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'db timeout' })); }
  if (u.pathname.startsWith('/analytics')) { res.writeHead(503); return res.end('nope'); }
  res.writeHead(302, { location: '/login' }); res.end();
}).listen(4567, () => console.log('up'));
