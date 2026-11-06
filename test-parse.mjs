/** 本地端到端回归：直接打解析核心，不依赖 HTTP 服务 */
import { detectAndParse, isAllowedMediaUrl, mediaRequestHeaders } from './parse-core.mjs';

const samples = [
  ['FB watch', 'https://www.facebook.com/watch/?v=647537299265662'],
  ['FB reel', 'https://www.facebook.com/reel/1195289147628387'],
  ['FB 整段分享文案', '看看这个视频 https://www.facebook.com/infopico/videos/647537299265662/ 太有意思了'],
  ['FB 短链 fb.watch', 'https://fb.watch/KIfwVDosnW/?'],
  ['IG reel', 'https://www.instagram.com/reel/CDUMkliABpa/'],
  ['IG 轮播帖', 'https://www.instagram.com/p/BQ0eAlwhDrw/'],
];

for (const [label, input] of samples) {
  const t = Date.now();
  try {
    const d = await detectAndParse(input);
    const variants = d.medias.reduce((n, m) => n + (m.variants?.length || 0), 0);
    const first = d.medias.find(m => m.variants?.length)?.variants?.[0]?.url || '';
    console.log(JSON.stringify({
      label, ok: true, ms: Date.now() - t, platform: d.platform, id: d.id,
      title: String(d.title).slice(0, 60), author: d.author, cover: !!d.cover,
      medias: d.medias.length, variants, firstHost: first ? new URL(first).hostname : '',
      allowed: first ? isAllowedMediaUrl(first) : false,
    }));
    if (first) {
      const r = await fetch(first, { headers: mediaRequestHeaders(first, 'bytes=0-255'), signal: AbortSignal.timeout(15000) });
      const b = Buffer.from(await r.arrayBuffer());
      console.log('  下载抽样', JSON.stringify({ status: r.status, type: r.headers.get('content-type'), magic: b.subarray(0, 12).toString('latin1') }));
    }
  } catch (e) {
    console.log(JSON.stringify({ label, ok: false, ms: Date.now() - t, code: e.code, error: String(e.message).slice(0, 160) }));
  }
}

// 安全边界
const bad = [
  'https://evil.com/?x=facebook.com/watch?v=123456789',
  'https://facebook.com.evil.com/watch/?v=123456789',
  'javascript:alert(1)',
];
for (const u of bad) {
  try { await detectAndParse(u); console.log(JSON.stringify({ security: 'FAIL 未拦截', u })); }
  catch (e) { console.log(JSON.stringify({ security: 'blocked', code: e.code, u: u.slice(0, 60) })); }
}
console.log(JSON.stringify({ downloadWhitelist: [
  isAllowedMediaUrl('https://video-sin6-2.xx.fbcdn.net/a.mp4'),
  isAllowedMediaUrl('https://scontent.cdninstagram.com/a.mp4'),
  isAllowedMediaUrl('http://video.xx.fbcdn.net/a.mp4'),
  isAllowedMediaUrl('https://evil.com/a.mp4'),
] }));
