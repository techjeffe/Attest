// MP3 (Layer III): cut and join on whole frames. Lossless -- frames are copied byte for byte.
// A frame is ~26 ms, so a cut lands within that of the requested time. The bit reservoir can make
// the first decoded frame after a cut slightly off; cuts are made in silence, where it is inaudible.

const BITRATE_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATE_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATE = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export const isMp3 = (b) => b.length > 3 && ((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0));

function header(b, o) {
  if (o + 4 > b.length || b[o] !== 0xFF || (b[o + 1] & 0xE0) !== 0xE0) return null;
  const version = (b[o + 1] >> 3) & 3, layer = (b[o + 1] >> 1) & 3;
  if (version === 1 || layer !== 1) return null; // reserved version, or not Layer III
  const bi = b[o + 2] >> 4, si = (b[o + 2] >> 2) & 3;
  if (bi === 0 || bi === 15 || si === 3) return null;
  const v1 = version === 3;
  const bitrate = (v1 ? BITRATE_V1 : BITRATE_V2)[bi] * 1000, rate = RATE[version][si];
  const pad = (b[o + 2] >> 1) & 1;
  const len = Math.floor(((v1 ? 144 : 72) * bitrate) / rate) + pad;
  const mono = (b[o + 3] >> 6) === 3;
  return { len, rate, samples: v1 ? 1152 : 576, version, mono, v1 };
}

// Where a Xing/Info/VBRI tag would sit inside the first frame; such a frame is metadata, not audio.
function isInfoFrame(b, o, h) {
  const side = h.v1 ? (h.mono ? 17 : 32) : (h.mono ? 9 : 17);
  const t = String.fromCharCode(b[o + 4 + side], b[o + 5 + side], b[o + 6 + side], b[o + 7 + side]);
  const v = String.fromCharCode(b[o + 36], b[o + 37], b[o + 38], b[o + 39]);
  return t === 'Xing' || t === 'Info' || v === 'VBRI';
}

// -> {frames: [{off, len, ms}], rate, version, mono, durationMs} or null
export function parseMp3(b) {
  let o = 0;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    o = 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f));
    if (b[5] & 0x10) o += 10;
  }
  const frames = [];
  let rate = 0, version = -1, mono = false, ms = 0, ok = 0;
  while (o + 4 <= b.length) {
    const h = header(b, o);
    if (!h || o + h.len > b.length) {
      // resync byte by byte (padding, an APE/ID3v1 tail); stop for good if nothing valid follows
      o += 1; if (!frames.length && o > 65536) return null; continue;
    }
    if (!frames.length && isInfoFrame(b, o, h)) { o += h.len; continue; }
    if (!rate) { rate = h.rate; version = h.version; mono = h.mono; }
    if (h.rate !== rate || h.version !== version) { o += 1; continue; } // stray bytes that looked like a header
    frames.push({ off: o, len: h.len, ms });
    ms += (h.samples / rate) * 1000;
    o += h.len; ok++;
  }
  if (ok < 3) return null;
  return { frames, rate, version, mono, durationMs: Math.round(ms), buf: b };
}

const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

export function cutMp3(p, startMs, endMs) {
  const sel = p.frames.filter((f) => f.ms >= startMs && f.ms < endMs);
  if (!sel.length) return { data: new Uint8Array(0), durationMs: 0 };
  const per = (p.version === 3 ? 1152 : 576) / p.rate * 1000;
  return { data: concat(sel.map((f) => p.buf.subarray(f.off, f.off + f.len))), durationMs: Math.round(sel.length * per) };
}

export function joinMp3(parsed) {
  const a = parsed[0];
  if (parsed.some((p) => p.rate !== a.rate || p.version !== a.version)) return null;
  const all = parsed.flatMap((p) => p.frames.map((f) => p.buf.subarray(f.off, f.off + f.len)));
  return { data: concat(all), durationMs: parsed.reduce((n, p) => n + p.durationMs, 0) };
}

// Reads an MP3 of any size in slices without ever holding it whole: `read(offset, length)` returns
// the bytes (an R2 range read). Each slice ends on a frame boundary and is at most `targetBytes` and
// `maxMs` long, so it can be sent to a transcriber on its own. Yields {data, startMs, durationMs}.
// Throws if the bytes are not readable MP3.
export async function* mp3Slices(read, size, targetBytes, maxMs) {
  let off = 0, startMs = 0;
  while (off < size) {
    const rest = size - off;
    const buf = await read(off, Math.min(rest, targetBytes + 4096)); // slack: one whole frame past the target
    const p = parseMp3(buf);
    if (!p) throw new Error('not readable MP3 audio');
    const last = rest <= targetBytes + 4096; // the buffer holds everything that is left
    const per = (p.version === 3 ? 1152 : 576) / p.rate * 1000;
    const begin = p.frames[0].off;
    const take = p.frames.filter((f) => f.off + f.len <= (last ? buf.length : targetBytes) && f.ms - p.frames[0].ms < maxMs);
    if (!take.length) throw new Error('not readable MP3 audio');
    const end = take[take.length - 1].off + take[take.length - 1].len;
    const done = last && take.length === p.frames.length;
    yield { data: buf.subarray(begin, end), startMs: Math.round(startMs), durationMs: Math.round(take.length * per) };
    startMs += take.length * per;
    if (done) return;
    off += end;
  }
}

// Cutting a stored MP3 that is too big to hold. Pass 1 (indexMp3) walks the file in blocks and keeps one
// {ms, off} landmark about every second: `off` is where a frame starts. Pass 2 (cutMp3Range) reads just
// the stretch around a time range, from one landmark to the next, and cuts exactly on frames.
// `read(offset, length)` returns the bytes (an R2 range read).
const BLOCK = 4 * 1024 * 1024;

export async function indexMp3(read, size, block = BLOCK) {
  const marks = [];
  let o = 0, ms = 0, lastMark = -Infinity, rate = 0, version = -1, frames = 0, first = true, bad = 0;
  while (o < size) {
    const buf = await read(o, Math.min(block, size - o));
    const lastBlock = o + buf.length >= size;
    let i = 0;
    if (first && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
      i = 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
      if (buf[5] & 0x10) i += 10;
      if (i >= buf.length) { o += i; first = false; continue; } // a tag bigger than a block: skip it whole
    }
    first = false;
    for (;;) {
      if (i + 4 > buf.length) break;
      const h = header(buf, i);
      if (!h) { i++; if (!frames && ++bad > 65536) return null; continue; }
      if (i + h.len > buf.length) { if (lastBlock) i = buf.length; break; } // frame runs into the next block
      if (!frames && isInfoFrame(buf, i, h)) { i += h.len; continue; }
      if (!rate) { rate = h.rate; version = h.version; }
      if (h.rate !== rate || h.version !== version) { i++; continue; }
      if (ms - lastMark >= 1000) { marks.push({ ms, off: o + i }); lastMark = ms; }
      frames++;
      ms += (h.samples / rate) * 1000;
      i += h.len;
    }
    if (i === 0 && !lastBlock) return null; // no progress: not MP3 we can walk
    o += i;
  }
  return frames >= 3 ? { marks, durationMs: Math.round(ms), size } : null;
}

// -> {data, durationMs}: the frames of [startMs, endMs), read from the stretch between two landmarks.
export async function cutMp3Range(read, idx, startMs, endMs) {
  let a = 0;
  while (a + 1 < idx.marks.length && idx.marks[a + 1].ms <= startMs) a++;
  let b = a;
  while (b < idx.marks.length && idx.marks[b].ms < endMs) b++;
  const from = idx.marks[a];
  const to = b < idx.marks.length ? idx.marks[b].off : idx.size;
  const buf = await read(from.off, Math.min(to + 2048, idx.size) - from.off);
  const p = parseMp3(buf);
  if (!p) return { data: new Uint8Array(0), durationMs: 0 };
  return cutMp3(p, Math.max(0, startMs - from.ms), endMs - from.ms);
}
