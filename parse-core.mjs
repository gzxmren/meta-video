/**
 * meta-video 解析核心 —— Node 18+ 与 Cloudflare Workers 通用
 *
 * 零依赖 / 零登录态 / 零凭证：只用平台对匿名访客公开返回的页面与接口数据。
 * 实测依据见 README「解析链路」一节。
 */

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FB_CRAWLER_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const ACCEPT_HTML = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const IG_APP_ID = '936619743392459';
const IG_DOC_ID = '27130156389949648';
const IG_QUERY_NAME = 'PolarisLoggedOutDesktopWWWPostRootContentQuery';

const FB_HOSTS = ['facebook.com', 'fb.watch', 'fb.com'];
const IG_HOSTS = ['instagram.com', 'instagr.am'];
const MEDIA_HOSTS = ['fbcdn.net', 'cdninstagram.com'];

const DEFAULT_TIMEOUT = 15000;

export class ParseError extends Error {
  constructor(message, code = 'UPSTREAM', status = 502) {
    super(message);
    this.name = 'ParseError';
    this.code = code;
    this.status = status;
  }
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

function hostAllowed(hostname, suffixes) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return suffixes.some(s => h === s || h.endsWith('.' + s));
}

export function assertHost(rawUrl, platform) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new ParseError('链接格式不对，检查一下有没有复制完整', 'INVALID_URL', 400);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new ParseError('只支持 http/https 链接', 'INVALID_URL', 400);
  }
  const allowed = platform === 'facebook' ? FB_HOSTS : IG_HOSTS;
  if (!hostAllowed(u.hostname, allowed)) {
    throw new ParseError('这不是 Facebook / Instagram 的链接', 'INVALID_URL', 400);
  }
  return u;
}

/** 从整段分享文案里抽出第一个 URL */
export function extractUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s<>"'）】、，。]+/i);
  if (!m) throw new ParseError('没找到链接，粘贴完整的分享链接或含链接的文字都行', 'INVALID_URL', 400);
  return m[0].replace(/[.,;!?]+$/, '');
}

export function detectPlatform(url) {
  const h = new URL(url).hostname.toLowerCase();
  if (hostAllowed(h, FB_HOSTS)) return 'facebook';
  if (hostAllowed(h, IG_HOSTS)) return 'instagram';
  return null;
}

function getCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}

/** 手动跟随重定向，每一跳都校验域名 —— 防开放重定向打进内网 */
async function safeGet(url, { headers = {}, allowHosts, timeout = DEFAULT_TIMEOUT, maxHops = 8 } = {}) {
  let current = String(url);
  const pathHits = new Map();
  for (let hop = 0; hop < maxHops; hop++) {
    const u = new URL(current);
    // fb.watch 短链会 302 到 /login/?next=<自己>，每跳把上一跳再编码进 next，无限套娃
    const pathKey = u.origin + u.pathname;
    const hits = (pathHits.get(pathKey) || 0) + 1;
    pathHits.set(pathKey, hits);
    if (hits >= 3) throw new ParseError('平台把链接反复跳回登录页，已停止跟随', 'REDIRECT_LOOP', 502);
    if (allowHosts && !hostAllowed(u.hostname, allowHosts)) {
      throw new ParseError('链接跳转到了非目标平台，已拒绝请求', 'INVALID_URL', 400);
    }
    let res;
    try {
      res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
        headers: { 'User-Agent': CHROME_UA, Accept: ACCEPT_HTML, 'Accept-Language': 'en-US,en;q=0.9', ...headers },
      });
    } catch (e) {
      throw new ParseError(`连不上平台（${String(e?.message || e).slice(0, 80)}）`, 'UPSTREAM_UNREACHABLE', 502);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) return { res, html: '', finalUrl: current };
      current = new URL(loc, current).toString();
      continue;
    }
    if (res.status === 404) throw new ParseError('这条内容不存在或已被删除', 'NOT_FOUND', 404);
    if (res.status === 429 || res.status === 403) throw new ParseError('平台暂时限制了匿名访问，稍后再试', 'RATE_LIMIT', 502);
    if (!res.ok) throw new ParseError(`平台返回 HTTP ${res.status}`, 'UPSTREAM_AUTH_OR_RATE', 502);
    const html = await res.text();
    return { res, html, finalUrl: current };
  }
  throw new ParseError('链接跳转次数过多（平台可能反复要求登录）', 'REDIRECT_LOOP', 502);
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

function unescapeJs(s) {
  return String(s || '')
    .replace(/\\u([0-9a-fA-F]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function metaTag(html, names) {
  for (const name of names) {
    const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + name + '["\'][^>]+content=["\']([^"\']*)["\']', 'i');
    let m = html.match(re);
    if (!m) {
      const re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + name + '["\']', 'i');
      m = html.match(re2);
    }
    if (m) return decodeEntities(unescapeJs(m[1]));
  }
  return '';
}

function titleTag(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).trim() : '';
}

/** 从 HTML 里抽取形如 "key":"..." 的字段值（兼容 JS/JSON 转义） */
function jsonStringFields(html, keys) {
  const out = [];
  for (const key of keys) {
    const re = new RegExp('"' + key + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"', 'g');
    for (const m of html.matchAll(re)) {
      const v = decodeEntities(unescapeJs(m[1]));
      if (/^https?:\/\//.test(v) && /\.(mp4|m3u8|mpd)(\?|$)/i.test(v)) out.push({ key, url: v });
    }
  }
  return out;
}

/** 从文本里按括号配平截出一个 JSON 数组并解析 */
export function extractJsonArray(text, key) {
  const idx = text.indexOf('"' + key + '"');
  if (idx < 0) return null;
  const start = text.indexOf('[', idx);
  if (start < 0 || start - idx > 40) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length && i < start + 400000; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function qualityFromUrl(url, fallback = '') {
  const p = url.match(/(?:^|[_\-&?/])(\d{3,4})p\b/i) || url.match(/tag=[^&]*?(\d{3,4})p/i);
  if (p) return p[1] + 'p';
  const b = url.match(/[?&]bitrate=(\d+)/);
  if (b) return Math.round(Number(b[1]) / 1000) + ' kbps';
  return fallback;
}

function dedupeVariants(list) {
  const seen = new Set();
  return list.filter(v => {
    if (!v?.url || seen.has(v.url)) return false;
    seen.add(v.url);
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Facebook                                                           */
/* ------------------------------------------------------------------ */

function fbIdFrom(rawUrl) {
  const s = String(rawUrl);
  const pats = [
    /[?&]v=(\d{8,})/,
    /\/videos\/(?:vb\.\d+\/)?(\d{8,})/,
    /\/reels?\/(\d{8,})/,
    /[?&]story_fbid=(\d{8,})/,
    /[?&]fbid=(\d{8,})/,
    /\/posts\/(\d{8,})/,
    /\/watch\/?\?v=(\d{8,})/,
  ];
  for (const re of pats) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return null;
}

/** fb.watch / fb.com 短链：在数据中心出口会跳进登录页自循环，不能跟随 */
function isFbShortlink(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, '');
    return h === 'fb.watch' || h.endsWith('.fb.watch') || h === 'fb.com' || h.endsWith('.fb.com');
  } catch { return false; }
}

function fbIdFromHtml(html) {
  const m = String(html || '').match(/"(?:videoId|video_id|videoID)"\s*:\s*"?(\d{8,})/);
  return m ? m[1] : null;
}

function fbPluginUrl(href) {
  return `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(href)}&show_text=0&width=560`;
}

function fbCandidates(rawUrl, id, skipRaw = false) {
  const list = [];
  if (id) list.push(`https://m.facebook.com/watch/?v=${id}&_rdr`);
  if (!skipRaw) list.push(rawUrl);
  if (id) list.push(`https://www.facebook.com/watch/?v=${id}`);
  return [...new Set(list)];
}

export function collectFbVariants(html) {
  const fields = jsonStringFields(html, [
    'browser_native_hd_url', 'browser_native_sd_url',
    'playable_url_quality_hd', 'playable_url',
    'progressive_url', 'hd_src', 'sd_src',
  ]);
  const rank = { hd: 2, sd: 1 };
  return dedupeVariants(fields.map(({ key, url }) => ({
    url,
    quality: qualityFromUrl(url, /hd/i.test(key) ? 'HD' : /sd/i.test(key) ? 'SD' : '视频'),
    width: null, height: null,
    _rank: /hd/i.test(key) ? rank.hd : rank.sd,
  }))).sort((a, b) => b._rank - a._rank).map(({ _rank, ...v }) => v);
}

export async function parseFacebook(rawUrl) {
  assertHost(rawUrl, 'facebook');
  const shortlink = isFbShortlink(rawUrl);
  let normalized = rawUrl;
  let id = fbIdFrom(rawUrl);

  let lastHtml = '';
  let variants = [];
  let pluginVariants = [];
  let title = '', cover = '', author = '';

  // fb.watch 短链在数据中心出口会 302 到 www.fb.watch/login/?next=<自己>，
  // 每跳把上一跳 URL 再编码进 next，无限自我嵌套，绝对不能跟随。
  // 实测（2026-11-05 生产诊断）：把短链原样作为 href 交给视频插件页，
  // Facebook 自己会解出 videoId 与 hd_src / sd_src，插件页 200 且无需登录。
  if (shortlink) {
    try {
      const { html } = await safeGet(fbPluginUrl(rawUrl), { allowHosts: FB_HOSTS });
      if (html) {
        lastHtml = html;
        pluginVariants = collectFbVariants(html);
        id = id || fbIdFromHtml(html);
        if (pluginVariants.length) {
          variants = pluginVariants;
          title = metaTag(html, ['og:title', 'twitter:title']);
          cover = metaTag(html, ['og:image', 'twitter:image']);
        }
      }
    } catch (e) {
      if (e instanceof ParseError && e.code === 'INVALID_URL') throw e;
    }
    if (id) normalized = `https://m.facebook.com/watch/?v=${id}&_rdr`;
  } else if (!id || /pfbid|story\.php|permalink\.php/i.test(rawUrl)) {
    // pfbid 帖子等需要先跟随重定向拿到真实地址
    try {
      const first = await safeGet(rawUrl, { allowHosts: FB_HOSTS });
      normalized = first.finalUrl;
      id = fbIdFrom(first.finalUrl) || id || fbIdFromHtml(first.html);
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      if (e.code === 'INVALID_URL' || e.code === 'NOT_FOUND') throw e;
    }
  }

  // 短链本身跳过，只用解出来的 videoId 去 watch 页争取更高清的一档
  for (const candidate of fbCandidates(normalized, id, shortlink)) {
    try {
      const { html } = await safeGet(candidate, { allowHosts: FB_HOSTS });
      if (!html) continue;
      const found = collectFbVariants(html);
      if (found.length) {
        lastHtml = html;
        variants = dedupeVariants([...found, ...pluginVariants]);
        title = metaTag(html, ['og:title', 'twitter:title']) || title;
        cover = metaTag(html, ['og:image', 'twitter:image']) || cover;
        author = metaTag(html, ['og:site_name']) || '';
        break;
      }
      lastHtml = lastHtml || html;
    } catch (e) {
      if (e instanceof ParseError && (e.code === 'INVALID_URL' || e.code === 'NOT_FOUND')) throw e;
      // 其余候选失败继续试下一条
    }
  }

  // 兜底：视频插件页（匿名可访问，HTML 里直接有 hd_src / sd_src）
  if (!variants.length && !shortlink) {
    try {
      const { html } = await safeGet(fbPluginUrl(normalized), { allowHosts: FB_HOSTS });
      variants = collectFbVariants(html);
      if (variants.length) {
        title = metaTag(html, ['og:title']) || title;
        cover = metaTag(html, ['og:image']) || cover;
      }
    } catch { /* 交给下面的统一报错 */ }
  }

  if (!variants.length) {
    const loginWall = /id="login_form"|>You must log in to continue|login\.php\?next=/i.test(lastHtml);
    const message = shortlink
      ? '这个短链接没能解析出视频，平台把匿名访问挡在了登录页。可以打开短链后复制跳转出来的完整 facebook.com 链接再试'
      : loginWall
        ? '这条视频需要登录才能看，匿名解析拿不到（私密/年龄限制/地区限制）'
        : '没找到可下载的视频地址。可能这条内容没有视频、已删除，或平台调整了页面结构';
    throw new ParseError(
      message,
      !shortlink && loginWall ? 'RESTRICTED' : 'NO_MEDIA',
      !shortlink && loginWall ? 404 : 502,
    );
  }

  return {
    platform: 'facebook',
    type: 'video',
    id: id || '',
    sourceUrl: normalized,
    title: title || titleTag(lastHtml) || 'Facebook 视频',
    author: author || '',
    cover: /^https?:\/\//.test(cover) ? cover : '',
    medias: [{ kind: 'video', cover: /^https?:\/\//.test(cover) ? cover : '', variants }],
  };
}

/* ------------------------------------------------------------------ */
/* Instagram                                                          */
/* ------------------------------------------------------------------ */

const IG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function shortcodeToMediaId(shortcode) {
  let n = 0n;
  for (const c of shortcode) {
    const i = IG_ALPHABET.indexOf(c);
    if (i < 0) throw new ParseError('链接里的 shortcode 不合法', 'INVALID_URL', 400);
    n = n * 64n + BigInt(i);
  }
  return n.toString();
}

function igShortcode(rawUrl) {
  const m = String(rawUrl).match(/\/(?:reels?|p|tv)\/([A-Za-z0-9_-]{5,})/i);
  if (!m) throw new ParseError('只支持 /reel/、/p/、/tv/ 这几种 Instagram 链接', 'INVALID_URL', 400);
  return m[1];
}

async function igSession() {
  const { res, html } = await safeGet('https://www.instagram.com/', {
    allowHosts: IG_HOSTS,
    headers: { Accept: ACCEPT_HTML },
  });
  const lsd = (html.match(/\["LSD",\[\],\{"token":"([^"]+)"/) || [])[1]
    || (html.match(/"(?:lsd|LSD)"\s*:\s*"([^"]+)"/) || [])[1] || '';
  const cookieText = getCookies(res).join(' ; ');
  const csrf = (cookieText.match(/csrftoken=([^;\s,]+)/) || [])[1]
    || (html.match(/"csrf_token"\s*:\s*"([^"]+)"/) || [])[1] || '';
  return { lsd, csrf };
}

function variantsFromVersions(versions) {
  return dedupeVariants((versions || []).map(v => ({
    url: typeof v === 'string' ? v : v.url,
    quality: (v.width && v.height) ? `${v.width}×${v.height}` : qualityFromUrl(v.url || '', '视频'),
    width: v.width || null,
    height: v.height || null,
  }))).sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
}

function mediaFromIgProduct(info, shortcode) {
  const caption = info?.caption?.text || info?.caption || '';
  const user = info?.user || {};
  const cover = info?.display_uri
    || info?.image_versions2?.candidates?.[0]?.url
    || '';
  const base = {
    platform: 'instagram',
    type: 'video',
    id: info?.code || shortcode,
    sourceUrl: `https://www.instagram.com/reel/${shortcode}/`,
    title: typeof caption === 'string' ? (caption.trim().split('\n')[0].slice(0, 140) || `Instagram 视频 ${shortcode}`) : `Instagram 视频 ${shortcode}`,
    author: user.username || user.full_name || '',
    cover: /^https?:\/\//.test(cover) ? cover : '',
    medias: [],
  };

  const pushVideo = (versions, itemCover) => {
    const variants = variantsFromVersions(versions);
    if (variants.length) base.medias.push({ kind: 'video', cover: itemCover || base.cover, variants });
  };
  const pushImages = (candidates) => {
    const urls = (candidates || []).map(c => c?.url).filter(u => /^https?:\/\//.test(u || ''));
    if (urls.length) base.medias.push({ kind: 'image', url: urls[0], urls });
  };

  if (info?.video_versions?.length) pushVideo(info.video_versions);
  const carousel = info?.carousel_media || info?.edge_sidecar_to_children?.edges?.map(e => e.node) || [];
  for (const item of carousel) {
    if (item?.video_versions?.length) pushVideo(item.video_versions, item.display_uri || '');
    else if (item?.image_versions2?.candidates?.length) pushImages(item.image_versions2.candidates);
  }
  if (!base.medias.length && info?.image_versions2?.candidates?.length) pushImages(info.image_versions2.candidates);
  return base;
}

async function igGraphql(shortcode) {
  const mediaId = shortcodeToMediaId(shortcode);
  const { lsd, csrf } = await igSession();
  const body = new URLSearchParams({
    lsd,
    fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: IG_QUERY_NAME,
    server_timestamps: 'true',
    variables: JSON.stringify({ media_id: mediaId }),
    doc_id: IG_DOC_ID,
  });
  let res;
  try {
    res = await fetch('https://www.instagram.com/api/graphql', {
      method: 'POST',
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT),
      headers: {
        'User-Agent': CHROME_UA,
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-FB-Friendly-Name': IG_QUERY_NAME,
        'X-CSRFToken': csrf,
        'X-FB-LSD': lsd,
        'X-Requested-With': 'XMLHttpRequest',
        'X-IG-App-ID': IG_APP_ID,
        'X-FB-HTTP-Engine': 'Liger',
        Origin: 'https://www.instagram.com',
        Referer: `https://www.instagram.com/reel/${shortcode}/`,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: `csrftoken=${csrf}; mid=anonymous`,
      },
      body: body.toString(),
    });
  } catch (e) {
    throw new ParseError(`连不上 Instagram（${String(e?.message || e).slice(0, 80)}）`, 'UPSTREAM_UNREACHABLE', 502);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 不是 JSON，交给兜底 */ }
  if (res.status === 429 || res.status === 403) throw new ParseError('Instagram 暂时限制了匿名访问，稍后再试', 'RATE_LIMIT', 502);
  const media = json?.data?.xig_polaris_media;
  const info = media?.if_not_gated_logged_out || media;
  if (!info || !Object.keys(info).length) return null;
  return mediaFromIgProduct(info, shortcode);
}

/** 兜底：爬虫白名单 UA 拿到的 SSR 页面里带完整 Relay 预取 JSON */
export async function igHtmlFallback(rawUrl, shortcode) {
  const { html, finalUrl } = await safeGet(rawUrl, {
    allowHosts: IG_HOSTS,
    headers: { 'User-Agent': FB_CRAWLER_UA, Accept: ACCEPT_HTML },
  });
  if (!html.includes('video_versions')) return null;

  const versions = extractJsonArray(html, 'video_versions');
  if (!versions?.length) return null;
  const u = versions[0]?.url ? decodeEntities(versions[0].url) : '';
  if (!/^https?:\/\//.test(u)) return null;

  const caption = (html.match(/"caption"\s*:\s*"((?:\\.|[^"\\])*)"/) || [])[1] || '';
  const username = (html.match(/"username"\s*:\s*"([^"]+)"/) || [])[1] || '';
  return {
    platform: 'instagram',
    type: 'video',
    id: shortcode,
    sourceUrl: finalUrl,
    title: unescapeJs(caption).slice(0, 140) || `Instagram 视频 ${shortcode}`,
    author: username,
    cover: '',
    medias: [{ kind: 'video', cover: '', variants: variantsFromVersions(versions.map(v => ({ ...v, url: decodeEntities(v.url || '') }))) }],
  };
}

export async function parseInstagram(rawUrl) {
  assertHost(rawUrl, 'instagram');
  const shortcode = igShortcode(rawUrl);

  try {
    const result = await igGraphql(shortcode);
    if (result?.medias?.length) return result;
  } catch (e) {
    if (e instanceof ParseError && ['INVALID_URL', 'RATE_LIMIT', 'NOT_FOUND'].includes(e.code)) throw e;
  }

  try {
    const result = await igHtmlFallback(rawUrl, shortcode);
    if (result?.medias?.length) return result;
  } catch (e) {
    if (e instanceof ParseError && ['INVALID_URL', 'NOT_FOUND', 'RATE_LIMIT'].includes(e.code)) throw e;
  }

  throw new ParseError(
    '没拿到视频地址。可能这条内容需要登录（私密账号/年龄限制/限流），或 Instagram 调整了匿名接口',
    'NO_MEDIA', 502,
  );
}

/* ------------------------------------------------------------------ */
/* 统一入口 / 下载代理                                                  */
/* ------------------------------------------------------------------ */

export async function detectAndParse(input) {
  const url = extractUrl(input);
  const platform = detectPlatform(url);
  if (!platform) throw new ParseError('目前支持 Facebook 和 Instagram 的视频链接', 'INVALID_URL', 400);
  assertHost(url, platform);
  return platform === 'facebook' ? parseFacebook(url) : parseInstagram(url);
}

export function isAllowedMediaUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && hostAllowed(u.hostname, MEDIA_HOSTS);
  } catch { return false; }
}

export function mediaRequestHeaders(raw, range = '') {
  const headers = { 'User-Agent': FB_CRAWLER_UA, Accept: '*/*' };
  try {
    const host = new URL(raw).hostname;
    headers.Referer = host.includes('cdninstagram') ? 'https://www.instagram.com/' : 'https://www.facebook.com/';
  } catch { /* noop */ }
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  return headers;
}

export function safeFilename(name) {
  return String(name || 'video').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100) || 'video';
}
