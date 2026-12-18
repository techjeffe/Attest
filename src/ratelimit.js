// A fixed-window call counter per owner, kept in D1, for the routes that spend money on a model (Ask, chat,
// brief, insight). Single-user deploys will never see it; it exists so a stuck client loop or a leaked
// session cannot run up a bill. RATE_LIMIT_PER_HOUR sets the cap (default 120); "off" disables it.

import { fail } from './http.js';

const HOUR = 3600_000;

export async function rateLimit(env, owner, bucket, now = Date.now()) {
  const raw = String(env.RATE_LIMIT_PER_HOUR ?? '').trim().toLowerCase();
  if (raw === 'off') return null;
  const max = Number(raw) > 0 ? Math.floor(Number(raw)) : 120;
  const window = Math.floor(now / HOUR);
  try {
    const row = await env.DB.prepare(
      'INSERT INTO rate_limits (owner, bucket, window, n) VALUES (?,?,?,1) ON CONFLICT (owner, bucket, window) DO UPDATE SET n = n + 1 RETURNING n'
    ).bind(owner, bucket, window).first();
    if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM rate_limits WHERE window < ?').bind(window - 1).run();
    if (row && row.n > max) {
      const res = fail(`That is over ${max} model calls this hour. Try again in a while (the limit is RATE_LIMIT_PER_HOUR).`, 429);
      res.headers.set('retry-after', String(Math.ceil(((window + 1) * HOUR - now) / 1000)));
      return res;
    }
  } catch (e) {
    console.error('rate limit check failed:', e?.message || e); // never block a person because the counter broke
  }
  return null;
}
