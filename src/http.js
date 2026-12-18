// Response + identity plumbing shared by every route module.

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

export const fail = (msg, status = 400) => json({ error: msg }, status);

// Minutes east of UTC from a client ("-480" for US Pacific standard time), or null if it is not a plausible
// offset. Sent as the x-tz-offset header by the web app and as a tz_offset form field by the device apps.
export const tzOffset = (v) => {
  const n = v == null || (typeof v === 'string' && v.trim() === '') ? NaN : Number(v);
  return Number.isInteger(n) && n >= -840 && n <= 840 ? n : null;
};

export const uid = () => crypto.randomUUID();

// Single-user deploys: Cloudflare Access puts the email on the request, local dev
// has no header at all. Everything is scoped by this string.
export const ownerOf = (req) => req.headers.get('cf-access-authenticated-user-email') || 'local';

// Stored audio is served back from the app's own origin, so its content type must never be something a browser
// would run (text/html, image/svg+xml, ...). Only audio and the video containers browsers record audio in are
// kept as sent; anything else, or nothing, becomes the given fallback (or an opaque download).
const SAFE_AUDIO = /^(audio\/[a-z0-9.+-]+|video\/(webm|mp4|ogg|quicktime))$/i;
export const audioType = (t, fallback = 'application/octet-stream') => {
  const base = String(t || '').split(';')[0].trim();
  return SAFE_AUDIO.test(base) ? String(t).trim() : fallback;
};

// Headers for anything user-supplied that we hand back: no sniffing, never rendered as a page, and sandboxed if
// someone navigates straight to it.
export const SAFE_FILE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-disposition': 'attachment',
  'content-security-policy': "sandbox; default-src 'none'",
};
