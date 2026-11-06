/** Facebook 链路金丝雀：用固定公开视频端到端探测，失败自动归因 */
import { parseFacebook, ParseError } from './parse-core.mjs';

const DEFAULT_CANARY = 'https://www.facebook.com/watch/?v=647537299265662';

export async function runCanary({ env = {}, parseFn = parseFacebook } = {}) {
  const url = env.CANARY_FACEBOOK_URL || DEFAULT_CANARY;
  const started = Date.now();
  const base = { chain: 'facebook', canaryUrl: url, checkedAt: new Date().toISOString() };

  if (!/^https:\/\/(www\.|m\.)?facebook\.com\//.test(url)) {
    return { ...base, status: 'down', mode: 'canary_config', detail: 'CANARY_FACEBOOK_URL 配置不合法', latencyMs: 0 };
  }

  try {
    const result = await parseFn(url);
    const ok = result?.medias?.some(m => m.variants?.length);
    if (!ok) {
      return { ...base, status: 'down', mode: 'schema_changed', detail: '页面能打开但解析不出视频直链，可能页面结构变了', latencyMs: Date.now() - started };
    }
    return { ...base, status: 'ok', mode: 'ok', detail: `解析正常（${result.medias.reduce((n, m) => n + (m.variants?.length || 0), 0)} 档直链）`, latencyMs: Date.now() - started };
  } catch (e) {
    const code = e instanceof ParseError ? e.code : '';
    const msg = String(e?.message || e);
    let mode = 'schema_changed', status = 'down';
    if (code === 'NOT_FOUND' || code === 'RESTRICTED' || /不存在|已删除|需要登录/.test(msg)) {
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
