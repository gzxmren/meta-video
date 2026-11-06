/** 兜底路径与 SSRF 防护回归 */
import { collectFbVariants, igHtmlFallback, parseFacebook, ParseError } from './parse-core.mjs';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

// 1) Facebook 插件页兜底（主路挂了能不能接住）
{
  const href = encodeURIComponent('https://www.facebook.com/infopico/videos/647537299265662/');
  const r = await fetch(`https://www.facebook.com/plugins/video.php?href=${href}&show_text=0&width=560`, {
    headers: { 'User-Agent': CHROME, Accept: ACCEPT, 'Accept-Language': 'en-US,en;q=0.9' },
  });
  const html = await r.text();
  const v = collectFbVariants(html);
  console.log(JSON.stringify({ step: 'FB plugin fallback', status: r.status, variants: v.length, qualities: v.map(x => x.quality) }));
}

// 2) Instagram 爬虫 UA 页面兜底（GraphQL 挂了能不能接住）
{
  try {
    const d = await igHtmlFallback('https://www.instagram.com/reel/CDUMkliABpa/', 'CDUMkliABpa');
    console.log(JSON.stringify({ step: 'IG html fallback', ok: !!d, variants: d?.medias?.[0]?.variants?.length || 0, title: d?.title?.slice(0, 50) }));
  } catch (e) {
    console.log(JSON.stringify({ step: 'IG html fallback', ok: false, code: e.code, error: String(e.message).slice(0, 140) }));
  }
}

// 3) SSRF：mock 一个把请求重定向到内网的响应，必须被拦下
{
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, {
    status: 302,
    headers: { Location: 'http://127.0.0.1:9999/admin' },
  });
  try {
    await parseFacebook('https://www.facebook.com/watch/?v=647537299265662');
    console.log(JSON.stringify({ step: 'SSRF redirect', ok: false, detail: '未被拦截' }));
  } catch (e) {
    console.log(JSON.stringify({ step: 'SSRF redirect', ok: e instanceof ParseError && e.code === 'INVALID_URL', code: e.code, detail: e.message }));
  } finally {
    globalThis.fetch = original;
  }
}

// 4) fb.watch 短链：绝不请求短链域名，只走插件页（Workers 出口会登录页自循环）
{
  const original = globalThis.fetch;
  const calls = [];
  const page = JSON.stringify({
    videoId: '2911633325932624',
    hd_src: 'https://video-lax7-1.xx.fbcdn.net/o1/v/test.mp4?_nc_cat=105',
    sd_src: 'https://video-lax7-1.xx.fbcdn.net/o1/v/test_sd.mp4?_nc_cat=105',
  });
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(`<html><head><title>Video</title></head><body><script>window.__d=${page};</script></body></html>`, { status: 200 });
  };
  try {
    const d = await parseFacebook('https://fb.watch/KIfwVDosnW/?');
    console.log(JSON.stringify({
      step: 'FB 短链不跟随',
      ok: calls.every(u => !new URL(u).hostname.endsWith('fb.watch')) && d.medias[0].variants.length > 0,
      id: d.id, variants: d.medias[0].variants.length,
      hosts: [...new Set(calls.map(u => new URL(u).hostname))],
    }));
  } catch (e) {
    console.log(JSON.stringify({ step: 'FB 短链不跟随', ok: false, code: e.code, error: e.message }));
  } finally {
    globalThis.fetch = original;
  }
}

// 5) 自循环重定向必须被挡住，请求数不能失控
{
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    const u = new URL(url);
    u.searchParams.set('next', String(calls));
    return new Response(null, { status: 302, headers: { Location: u.toString() } });
  };
  try {
    await parseFacebook('https://www.facebook.com/watch/?v=647537299265662');
  } catch { /* 期望最终失败 */ }
  console.log(JSON.stringify({ step: '自循环重定向', ok: calls <= 12, calls }));
  globalThis.fetch = original;
}
