// Lightweight client-side WebM -> MP3 conversion for models that only accept WAV, MP3 or FLAC
// (such as microsoft/mai-transcribe-2, #30). Decodes to 16 kHz mono PCM using the browser's
// OfflineAudioContext and encodes 32 kbps MPEG-2 Layer III with lamejs (~240 KB/min, ~14 MB/hr).

import { decode16k } from './voicematch.js';

const FRAME = 1152;
const MAI_OK_TYPES = new Set(['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/flac', 'audio/x-flac']);

export function needsMp3ForMai(selected, fallback) {
  return String(selected || fallback || '').includes('mai-transcribe');
}

export function maiSupportedType(mimeType) {
  const bare = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return MAI_OK_TYPES.has(bare);
}

export function floatToInt16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export function encodeMp3Frames(int16, { sampleRate = 16000, kbps = 32, Mp3Encoder } = {}) {
  const Ctor = Mp3Encoder || globalThis.lamejs?.Mp3Encoder;
  if (!Ctor) throw new Error('Mp3Encoder not loaded');
  const enc = new Ctor(1, sampleRate, kbps);
  const chunks = [];
  for (let i = 0; i < int16.length; i += FRAME) {
    const b = enc.encodeBuffer(int16.subarray(i, i + FRAME));
    if (b.length) chunks.push(new Uint8Array(b));
  }
  const end = enc.flush();
  if (end.length) chunks.push(new Uint8Array(end));
  return concatBytes(chunks);
}

export async function encodeMp3Async(int16, { sampleRate = 16000, kbps = 32, Mp3Encoder } = {}) {
  const Ctor = Mp3Encoder || globalThis.lamejs?.Mp3Encoder;
  if (!Ctor) throw new Error('Mp3Encoder not loaded');
  const enc = new Ctor(1, sampleRate, kbps);
  const chunks = [];
  let frames = 0;
  for (let i = 0; i < int16.length; i += FRAME) {
    const b = enc.encodeBuffer(int16.subarray(i, i + FRAME));
    if (b.length) chunks.push(new Uint8Array(b));
    if (++frames % 128 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  const end = enc.flush();
  if (end.length) chunks.push(new Uint8Array(end));
  return concatBytes(chunks);
}

let lamePromise = null;
export function loadLame() {
  if (globalThis.lamejs?.Mp3Encoder) return Promise.resolve(globalThis.lamejs);
  if (lamePromise) return lamePromise;
  lamePromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/app/lame.min.js';
    s.onload = () => globalThis.lamejs?.Mp3Encoder ? resolve(globalThis.lamejs) : reject(new Error('lamejs missing'));
    s.onerror = () => reject(new Error('failed to load /app/lame.min.js'));
    document.head.appendChild(s);
  }).catch((e) => { lamePromise = null; throw e; });
  return lamePromise;
}

// Convert any browser-decodable audio Blob (e.g. audio/webm) to 16 kHz mono 32 kbps MP3.
// Returns null on failure so the caller can fall back to uploading the original blob.
export async function convertToMp3(blob) {
  try {
    const [pcm, lame] = await Promise.all([decode16k(await blob.arrayBuffer()), loadLame()]);
    if (!pcm?.length) return null;
    const mp3 = await encodeMp3Async(floatToInt16(pcm), { Mp3Encoder: lame.Mp3Encoder });
    return mp3.length ? new Blob([mp3], { type: 'audio/mpeg' }) : null;
  } catch (e) {
    console.warn('local mp3 conversion failed, keeping original format:', e?.message || e);
    return null;
  }
}
