/** 聚合两条链路的健康状态；总体状态取最差 */
import { runCanary as fbCanary } from './fb-health.mjs';
import { runCanary as igCanary } from './ig-health.mjs';

const RANK = { ok: 0, degraded: 1, down: 2 };

export async function healthReport({ env = {}, runners = {} } = {}) {
  const [facebook, instagram] = await Promise.all([
    (runners.facebook || fbCanary)({ env }),
    (runners.instagram || igCanary)({ env }),
  ]);
  const status = RANK[facebook.status] >= RANK[instagram.status] ? facebook.status : instagram.status;
  return {
    status,
    facebook,
    instagram,
    checkedAt: new Date().toISOString(),
  };
}

export function healthHttpStatus(status) {
  return status === 'down' ? 503 : 200;
}
