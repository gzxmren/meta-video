/** Instagram 链路金丝雀：用固定公开 reel 端到端探测，失败自动归因 */
import { parseInstagram, ParseError } from './parse-core.mjs';

const DEFAULT_CANARY = 'https://www.instagram.com/reel/CDUMkliABpa/';

export async function runCanary({ env = {}, parseFn = parseInstagram } = {}) {
  const url = env.CANARY_INSTAGRAM_URL || DEFAULT_CANARY;
  const started = Date.now();
  const base = { chain: 'instagram', canaryUrl: url, checkedAt: new Date().toISOString() };

  if (!/^https:\/\/(www\.)?instagram\.com\/(reel|reels|p|tv)\/[A-Za-z0-9_-]+/.test(url)) {
    return { ...base, status: 'down', mode: 'canary_config', detail: 'CANARY_INSTAGRAM_URL 配置不合法', latencyMs: 0 };
  }

  try {
    const result = await parseFn(url);
    const count = result?.medias?.reduce((n, m) => n + (m.variants?.length || 0), 0) || 0;
    if (!count) {
      return { ...base, status: 'down', mode: 'schema_changed', detail: '匿名接口能通但没拿到视频直链，可能接口结构变了', latencyMs: Date.now() - started };
    }
    return { ...base, status: 'ok', mode: 'ok', detail: `解析正常（${count} 档直链）`, latencyMs: Date.now() - started };
  } catch (e) {
    const code = e instanceof ParseError ? e.code : '';
    const msg = String(e?.message || e);
    let mode = 'schema_changed', status = 'down';
    if (code === 'NOT_FOUND' || /不存在|已删除|需要登录/.test(msg)) {
      mode = 'canary_invalid'; status = 'degraded';
    } else if (code === 'UPSTREAM_UNREACHABLE' || /连不上|fetch failed|timeout/i.test(msg)) {
      mode = 'upstream_unreachable';
    } else if (code === 'RATE_LIMIT' || code === 'UPSTREAM_AUTH_OR_RATE' || /HTTP 4\d\d|限流|限制/.test(msg)) {
      mode = 'upstream_auth_or_rate';
    } else if (code === 'NO_MEDIA') {
      mode = 'schema_changed';
    }
    return { ...base, status, mode, detail: msg.slice(0, 200), latencyMs: Date.now() - started };
  }
}
