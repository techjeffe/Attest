import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { audioType, SAFE_FILE_HEADERS } from '../src/http.js';
import { crossSiteWrite, accessConfigured } from '../src/access.js';
import { rateLimit } from '../src/ratelimit.js';
import { runMigrations } from '../src/schema.js';
import { saveSettings } from '../src/settings.js';

test('audioType keeps audio, neutralises anything a browser could run', () => {
  assert.equal(audioType('audio/webm;codecs=opus'), 'audio/webm;codecs=opus');
  assert.equal(audioType('audio/mpeg'), 'audio/mpeg');
  assert.equal(audioType('video/webm'), 'video/webm');
  assert.equal(audioType('text/html'), 'application/octet-stream');
  assert.equal(audioType('image/svg+xml'), 'application/octet-stream');
  assert.equal(audioType('text/html; charset=utf-8', 'audio/webm'), 'audio/webm');
  assert.equal(audioType('', 'audio/webm'), 'audio/webm');
  assert.equal(audioType(null), 'application/octet-stream');
});

test('served user files are never sniffed, rendered or run', () => {
  assert.equal(SAFE_FILE_HEADERS['x-content-type-options'], 'nosniff');
  assert.match(SAFE_FILE_HEADERS['content-disposition'], /attachment/);
  assert.match(SAFE_FILE_HEADERS['content-security-policy'], /sandbox/);
});

const rq = (headers) => new Request('https://attest.example.com/api/x', { method: 'POST', headers });
test('crossSiteWrite refuses other sites and sibling subdomains, allows this origin and native apps', () => {
  assert.equal(crossSiteWrite(rq({ 'sec-fetch-site': 'cross-site' })), true);
  assert.equal(crossSiteWrite(rq({ 'sec-fetch-site': 'same-site' })), true);
  assert.equal(crossSiteWrite(rq({ 'sec-fetch-site': 'same-origin' })), false);
  assert.equal(crossSiteWrite(rq({ origin: 'https://evil.example.org' })), true);
  assert.equal(crossSiteWrite(rq({ origin: 'null' })), true);
  assert.equal(crossSiteWrite(rq({ origin: 'https://attest.example.com' })), false);
  assert.equal(crossSiteWrite(rq({})), false);
});

test('accessConfigured needs both the team domain and the audience', () => {
  assert.equal(accessConfigured({}), false);
  assert.equal(accessConfigured({ ACCESS_TEAM_DOMAIN: 't.cloudflareaccess.com' }), false);
  assert.equal(accessConfigured({ ACCESS_TEAM_DOMAIN: 't.cloudflareaccess.com', ACCESS_AUD: 'abc' }), true);
});

function d1() {
  const raw = new DatabaseSync(':memory:');
  return {
    raw,
    prepare(sql) {
      const st = { args: [], bind(...a) { st.args = a; return st; }, sql,
        all: async () => ({ results: raw.prepare(sql).all(...st.args) }),
        first: async () => raw.prepare(sql).get(...st.args) ?? null,
        run: async () => { raw.prepare(sql).run(...st.args); return {}; } };
      return st;
    },
    async batch(stmts) { for (const s of stmts) raw.prepare(s.sql).run(...s.args); },
  };
}

test('rateLimit lets calls through up to the cap, then answers 429 with Retry-After', async () => {
  const DB = d1(); await runMigrations(DB);
  const env = { DB, RATE_LIMIT_PER_HOUR: '3' };
  for (let i = 0; i < 3; i++) assert.equal(await rateLimit(env, 'me@x.com', 'llm'), null);
  const res = await rateLimit(env, 'me@x.com', 'llm');
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  assert.equal(await rateLimit(env, 'other@x.com', 'llm'), null); // per owner
  assert.equal(await rateLimit({ ...env, RATE_LIMIT_PER_HOUR: 'off' }, 'me@x.com', 'llm'), null);
});

test('rateLimit never blocks because its own table is broken', async () => {
  const DB = d1(); // no migrations: no table
  assert.equal(await rateLimit({ DB }, 'me@x.com', 'llm'), null);
});

test('settings cannot be changed behind Access until OWNER_EMAIL says who the owner is', async () => {
  const put = (env, owner) => saveSettings(new Request('https://x/api/settings', { method: 'PUT', body: '{}' }), env, owner);
  assert.equal((await put({ REQUIRE_ACCESS: 'true' }, 'anyone@x.com')).status, 403);
  assert.equal((await put({ REQUIRE_ACCESS: 'true', OWNER_EMAIL: 'me@x.com' }, 'anyone@x.com')).status, 403);
  // a local run (no Access) and the real owner get past the gate (and then fail on the empty body, not on 403)
  assert.equal((await put({ REQUIRE_ACCESS: 'false' }, 'local')).status, 400);
  assert.equal((await put({ REQUIRE_ACCESS: 'true', OWNER_EMAIL: 'ME@x.com' }, 'me@x.com')).status, 400);
});
