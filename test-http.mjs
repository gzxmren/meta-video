/** 本地 HTTP 端点回归（node server.mjs 启动后运行） */
const BASE = process.env.BASE || 'http://127.0.0.1:8791';

async function waitServer() {
  for (let i = 0; i < 8; i++) {
    try { const r = await fetch(BASE + '/'); if (r.ok) return; } catch { /* 等 listen */ }
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('本地服务没起来');
}
await waitServer();

function show(label, obj) { console.log(JSON.stringify({ step: label, ...obj })); }

{
  const r = await fetch(BASE + '/');
  const t = await r.text();
  show('首页', { status: r.status, hasTitle: t.includes('MetaVid'), csp: (r.headers.get('content-security-policy') || '').slice(0, 40) });
}

let mediaUrl = '';
for (const [label, url] of [
  ['FB parse', 'https://www.facebook.com/watch/?v=647537299265662'],
  ['FB 短链 parse', 'https://fb.watch/KIfwVDosnW/?'],
  ['IG parse', 'https://www.instagram.com/reel/CDUMkliABpa/'],
]) {
  const t = Date.now();
  const r = await fetch(BASE + '/api/parse?url=' + encodeURIComponent(url));
  const j = await r.json();
  const variants = j.data?.medias?.reduce((n, m) => n + (m.variants?.length || 0), 0) || 0;
  show(label, { status: r.status, code: j.code, ms: Date.now() - t, platform: j.data?.platform, variants, title: String(j.data?.title || '').slice(0, 50), error: j.error });
  if (!mediaUrl) mediaUrl = j.data?.medias?.find(m => m.variants?.length)?.variants?.[0]?.url || '';
}

{
  const r = await fetch(BASE + '/api/parse?url=' + encodeURIComponent('https://evil.com/?x=facebook.com'));
  const j = await r.json();
  show('SSRF 入口', { status: r.status, code: j.code, error: j.error });
}

if (mediaUrl) {
  const r = await fetch(BASE + '/api/download?u=' + encodeURIComponent(mediaUrl) + '&filename=test', { headers: { Range: 'bytes=0-255' } });
  const b = Buffer.from(await r.arrayBuffer());
  show('下载代理', { status: r.status, type: r.headers.get('content-type'), disposition: (r.headers.get('content-disposition') || '').slice(0, 60), magic: b.subarray(0, 12).toString('latin1') });
}

{
  const r = await fetch(BASE + '/api/download?u=' + encodeURIComponent('https://evil.com/a.mp4'));
  show('下载白名单', { status: r.status });
}

{
  const t = Date.now();
  const r = await fetch(BASE + '/api/health');
  const j = await r.json();
  show('健康检查', { status: r.status, overall: j.status, ms: Date.now() - t, fb: `${j.facebook?.status}/${j.facebook?.mode}`, ig: `${j.instagram?.status}/${j.instagram?.mode}` });
}
