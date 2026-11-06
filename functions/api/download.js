import { isAllowedMediaUrl, mediaRequestHeaders, safeFilename } from '../../parse-core.mjs';

export async function onRequestGet({ request }) {
  const p = new URL(request.url).searchParams;
  const target = p.get('u') || '';
  if (!isAllowedMediaUrl(target)) {
    return new Response('forbidden: 只允许 Facebook / Instagram 官方 CDN 的 https 直链', { status: 403 });
  }

  const range = request.headers.get('range') || '';
  let upstream;
  try {
    upstream = await fetch(target, {
      headers: mediaRequestHeaders(target, range),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    return new Response(`upstream error: ${String(e?.message || e)}`, { status: 502 });
  }

  if (!upstream.ok && upstream.status !== 206) {
    return new Response(`upstream returned ${upstream.status}`, { status: 502 });
  }

  const name = safeFilename(p.get('filename') || 'meta-video') + '.mp4';
  const headers = {
    'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
    'Content-Disposition': `attachment; filename="meta-video.mp4"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  for (const key of ['content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(key);
    if (v) headers[key] = v;
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
