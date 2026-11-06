import { healthReport, healthHttpStatus } from '../../health.mjs';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

export async function onRequestGet({ env = {} }) {
  const report = await healthReport({ env });
  return new Response(JSON.stringify(report), {
    status: healthHttpStatus(report.status),
    headers: JSON_HEADERS,
  });
}
