/**
 * 本地开发服务器（零依赖，Node 18+）
 *
 *   node server.mjs            # 默认 http://localhost:8791
 *   PORT=9000 node server.mjs  # 自定义端口
 *
 * 生产部署走 Cloudflare Pages（functions/api/），两端共用 parse-core.mjs。
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  detectAndParse, detectPlatform, extractUrl, ParseError,
  isAllowedMediaUrl, mediaRequestHeaders, safeFilename,
} from './parse-core.mjs';
import { healthReport, healthHttpStatus } from './health.mjs';
import { runCanary as fbCanary } from './fb-health.mjs';
import { runCanary as igCanary } from './ig-health.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8791);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://pagead2.googlesyndication.com https://www.googletagmanager.com https://googleads.g.doubleclick.net https://fundingchoicesmessages.google.com; style-src 'self' 'unsafe-inline'; img-src https: data:; media-src https:; frame-src https://googleads.g.doubleclick.net https://*.doubleclick.net https://fundingchoicesmessages.google.com; connect-src 'self' https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://*.doubleclick.net; object-src 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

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

function sendJson(res, obj, status = 200) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = status;
  res.end(JSON.stringify(obj));
}

async function handleParse(req, res, urlObj) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'local';
  const input = urlObj.searchParams.get('url') || '';
  if (!input.trim()) return sendJson(res, { error: '请提供 url 参数' }, 400);
  if (rateLimited(ip)) return sendJson(res, { error: '请求太频繁了，每分钟最多 20 次，稍等一下' }, 429);

  try {
    const data = await detectAndParse(input);
    return sendJson(res, { code: 0, data });
  } catch (e) {
    const body = { error: e?.message || '解析失败', code: e?.code || 'UPSTREAM' };
    if (['NO_MEDIA', 'UPSTREAM_AUTH_OR_RATE', 'UPSTREAM_UNREACHABLE'].includes(e?.code)) {
      try {
        let platform = null;
        try { platform = detectPlatform(extractUrl(input)); } catch { /* noop */ }
        const diagnosis = await (platform === 'instagram' ? igCanary : fbCanary)({ env: process.env });
        body.diagnosis = diagnosis;
        body.hint = diagnosis.status === 'ok'
          ? '链路自检正常，多半是这条内容本身的问题'
          : '链路自检也失败了，可能是平台调整了匿名访问策略';
      } catch { /* 诊断失败不覆盖主错误 */ }
    }
    return sendJson(res, body, e instanceof ParseError ? e.status : 502);
  }
}

async function handleHealth(res) {
  const report = await healthReport({ env: process.env });
  return sendJson(res, report, healthHttpStatus(report.status));
}

async function handleDownload(req, res, urlObj) {
  const target = urlObj.searchParams.get('u') || '';
  if (!isAllowedMediaUrl(target)) {
    res.statusCode = 403;
    res.end('forbidden: 只允许 Facebook / Instagram 官方 CDN 的 https 直链');
    return;
  }
  let upstream;
  try {
    upstream = await fetch(target, {
      headers: mediaRequestHeaders(target, req.headers.range || ''),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    res.statusCode = 502;
    res.end(`upstream error: ${String(e?.message || e)}`);
    return;
  }
  if (!upstream.ok && upstream.status !== 206) {
    res.statusCode = 502;
    res.end(`upstream returned ${upstream.status}`);
    return;
  }

  const name = safeFilename(urlObj.searchParams.get('filename') || 'meta-video') + '.mp4';
  res.statusCode = upstream.status;
  res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="meta-video.mp4"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const key of ['content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(key);
    if (v) res.setHeader(key, v);
  }

  const reader = upstream.body?.getReader();
  if (!reader) { res.end(); return; }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) await new Promise(r => res.once('drain', r));
    }
  } finally {
    res.end();
  }
}

const server = createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(urlObj.pathname);

    if (pathname === '/api/parse') return await handleParse(req, res, urlObj);
    if (pathname === '/api/health') return await handleHealth(res);
    if (pathname === '/api/download') return await handleDownload(req, res, urlObj);

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    const body = await readFile(filePath);
    res.setHeader('Content-Type', MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    res.statusCode = 200;
    res.end(body);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      res.statusCode = 404;
      res.end('Not Found');
    } else {
      console.error(e);
      res.statusCode = 500;
      res.end('Internal Error');
    }
  }
});

server.listen(PORT, () => {
  console.log(`meta-video dev server: http://localhost:${PORT}`);
});
