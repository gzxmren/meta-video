import { detectAndParse, detectPlatform, extractUrl, ParseError } from '../../parse-core.mjs';
import { runCanary as fbCanary } from '../../fb-health.mjs';
import { runCanary as igCanary } from '../../ig-health.mjs';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const rateBuckets = new Map();
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;

function rateLimited(ip) {
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b || now > b.resetAt) {
    b = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(ip, b);
    if (rateBuckets.size > 10_000) rateBuckets.clear();
  }
  b.count += 1;
  return b.count > RATE_LIMIT;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
}

export async function onRequestGet({ request, env = {} }) {
  const urlObj = new URL(request.url);
  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'local';
  if (rateLimited(ip)) return json({ error: '请求太频繁了，每分钟最多 20 次，稍等一下' }, 429);

  const input = urlObj.searchParams.get('url') || '';
  if (!input.trim()) return json({ error: '请提供 url 参数' }, 400);

  try {
    const data = await detectAndParse(input);
    return json({ code: 0, data });
  } catch (e) {
    const status = e instanceof ParseError ? e.status : 502;
    const body = { error: e?.message || '解析失败', code: e?.code || 'UPSTREAM' };

    // 只对「可能是接口坏了」这一类失败跑一次金丝雀，区分这条视频的问题和链路故障
    if (['NO_MEDIA', 'UPSTREAM_AUTH_OR_RATE', 'UPSTREAM_UNREACHABLE'].includes(e?.code)) {
      try {
        let platform = null;
        try { platform = detectPlatform(extractUrl(input)); } catch { /* noop */ }
        const runner = platform === 'instagram' ? igCanary : fbCanary;
        const diagnosis = await runner({ env });
        body.diagnosis = diagnosis;
        body.hint = diagnosis.status === 'ok'
          ? '链路自检正常，多半是这条内容本身的问题'
          : '链路自检也失败了，可能是平台调整了匿名访问策略';
      } catch { /* 诊断失败不覆盖主错误 */ }
    }
    return json(body, status);
  }
}
