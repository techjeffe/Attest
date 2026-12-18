// Recording: MediaRecorder + the #7 live preview + the final upload.
//
// Two recorders share one mic stream:
//  - the MAIN recorder (timeslice 5s) is the record of truth. Every slice is kept in
//    memory AND stored on the server as a "part", so a dead tab can be recovered.
//  - a PREVIEW recorder is restarted every 5s so each blob is a complete, standalone
//    webm that the mini transcriber can decode (slices 2+ of a timeslice stream have no
//    header). Its only job is the live text.
// Everything an async callback needs is captured in a per-recording `rec` object, never
// read back from the shared `state` after an await.

import { getArea } from './scope.js';
import { $ } from './dom.js';
import { api } from './api.js';
import { state } from './state.js';
import { refresh } from './lists.js';
import { open } from './recordings.js';
import { haptic, reportRecording } from './haptic.js';
import { toast, notify } from './toast.js';
import { needsMp3ForMai, maiSupportedType, convertToMp3 } from './mp3enc.js';

const SLICE_MS = 5000;
// Stop 2MB short of the server's upload cap (24MB, or 48MB on OpenRouter; from /api/meta).
const maxBytes = () => (state.META?.max_upload || 24 * 1024 * 1024) - 2 * 1024 * 1024;
const POST_TIMEOUT_MS = 20000;

const withTimeout = (opts = {}) => {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), POST_TIMEOUT_MS);
  return { ...opts, signal: ctl.signal };
};

// Drives the Record button's pulse ring from the live mic level. Purely cosmetic: any failure
// (no AudioContext, a suspended context) just leaves the CSS pulse running.
function startLevel(stream, btn, rec) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const an = ctx.createAnalyser();
    an.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.frequencyBinCount);
    let raf = 0;
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      btn.style.setProperty('--level', String(Math.min(1, peak / 64)));
      raf = requestAnimationFrame(tick);
    };
    tick();
    rec.stopLevel = () => { cancelAnimationFrame(raf); ctx.close?.(); };
  } catch { /* cosmetic only */ }
}

// The result opens full-screen (the phone layout listens for this), with a haptic and a short note.
function saved() {
  document.dispatchEvent(new CustomEvent('attest:show-detail'));
  haptic('success');
  toast('Saved. Attest is working on it.');
}

// Keep the screen on while recording, so the phone does not lock mid-conversation. Not every browser or web
// view supports it; where it does not, nothing happens.
let wake = null;
async function keepAwake(on) {
  try {
    if (on) wake = await navigator.wakeLock?.request('screen');
    else { await wake?.release(); wake = null; }
  } catch { /* unsupported or refused */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.recorder) keepAwake(true); });

// The app's Action Button shortcut (apple/App/iOS/RecordIntent.swift) calls this: start | stop | toggle.
// Starting when already recording, or stopping when idle, does nothing.
export async function attestRecord(command = 'toggle') {
  const on = Boolean(state.recorder);
  if (command === 'start' && on) return;
  if (command === 'stop' && !on) return;
  await startStop();
}

export async function startStop() {
  if (state.recorder) {
    haptic('medium');
    state.recorder.stop();
    return;
  }
  if (state.finishing) return; // previous recording is still uploading
  const btn = $('rec');
  btn.disabled = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    btn.disabled = false;
    return notify('Microphone permission denied.');
  }

  // Build the recorder BEFORE creating the server row so a browser that cannot record
  // webm fails without leaving a hot mic or an orphan row behind.
  let recorder;
  try {
    const type = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    // 32 kbps opus is plenty for speech and keeps an hour near 14MB, under the 24MB upload
    // cap (hours of call fit). It is a hint: Chrome/Edge follow it, Safari may ignore it.
    recorder = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 32000 });
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    btn.disabled = false;
    return notify(`This browser cannot record audio/webm (${e.message}). Use "upload audio" instead.`);
  }

  const rec = { id: null, chunks: [], bytes: 0, queue: Promise.resolve(), parts: Promise.resolve(), n: 0, startedAt: Date.now(), previewOn: true, stream };
  $('live').textContent = '';
  try {
    const { id } = await api('/recordings/live', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: $('title').value, template: $('template').value, area: getArea() || undefined,
        model: $('model').value, transcriber: $('transcriber').value,
      }),
    });
    rec.id = id;
  } catch {
    rec.id = null; // no preview and no crash recovery, but the final upload still works
  }

  state.recorder = recorder;
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    rec.chunks.push(e.data);
    rec.bytes += e.data.size;
    if (rec.id) rec.parts = rec.parts.then(() => postPart(rec, e.data, rec.n++));
    if (rec.bytes > maxBytes() && recorder.state === 'recording') {
      notify('Reached the maximum recording size; stopping and saving.');
      recorder.stop();
    }
  };
  recorder.onstop = () => finish(rec);
  recorder.start(SLICE_MS);
  startPreview(rec);

  btn.disabled = false;
  btn.classList.add('on');
  btn.textContent = '■ Stop';
  haptic('heavy');
  keepAwake(true);
  reportRecording(true);
  startLevel(stream, btn, rec);
  state.tick = setInterval(() => {
    const s = Math.floor((Date.now() - rec.startedAt) / 1000);
    $('timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 250);
}

// Restarts a short-lived recorder every SLICE_MS; each stop yields one complete webm.
function startPreview(rec) {
  if (!rec.id) return;
  const loop = () => {
    if (!rec.previewOn) return;
    let r;
    try { r = new MediaRecorder(rec.stream); } catch { rec.previewOn = false; return; }
    const bits = [];
    r.ondataavailable = (e) => e.data.size && bits.push(e.data);
    r.onstop = () => {
      if (bits.length && rec.previewOn) {
        const blob = new Blob(bits, { type: 'audio/webm' });
        rec.queue = rec.queue.then(() => postLiveChunk(rec, blob));
      }
      loop();
    };
    r.start();
    setTimeout(() => r.state === 'recording' && r.stop(), SLICE_MS);
  };
  loop();
}

// A preview failure only turns the preview off; it never touches the audio or the row.
async function postLiveChunk(rec, blob) {
  if (!rec.previewOn || !rec.id) return;
  try {
    const { live_transcript } = await api(`/recordings/${rec.id}/live`, withTimeout({ method: 'POST', body: blob }));
    $('live').textContent = live_transcript;
  } catch {
    rec.previewOn = false;
  }
}

// Best-effort, retried: these parts are the crash-recovery copy of the audio.
async function postPart(rec, blob, n) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await api(`/recordings/${rec.id}/part?n=${n}`, withTimeout({ method: 'POST', body: blob }));
      return;
    } catch { /* retry */ }
  }
}

async function finish(rec) {
  state.finishing = true;
  state.recorder = null;
  rec.previewOn = false;
  clearInterval(state.tick);
  keepAwake(false);
  reportRecording(false);
  rec.stream.getTracks().forEach((t) => t.stop());
  const ms = Date.now() - rec.startedAt;
  $('rec').classList.remove('on');
  $('rec').style.removeProperty('--level');
  rec.stopLevel?.();
  $('rec').textContent = '● Record';
  $('rec').disabled = true;
  $('timer').textContent = 'Uploading…';
  try {
    await rec.queue;
    await rec.parts;
    let blob = new Blob(rec.chunks, { type: 'audio/webm' });
    if (needsMp3ForMai($('transcriber')?.value, state.META?.default_transcriber)) {
      $('timer').textContent = 'Converting to MP3…';
      const mp3 = await convertToMp3(blob);
      if (mp3) blob = mp3;
      $('timer').textContent = 'Uploading…';
    }
    await finishRecording(rec, blob, ms);
  } finally {
    $('timer').textContent = '';
    $('rec').disabled = false;
    state.finishing = false;
  }
}

// Finalizes the row liveStart() created. Falls back to the plain upload path if live
// creation never succeeded; if the full-blob PUT fails, asks the server to rebuild the
// audio from the stored parts instead of losing the recording.
async function finishRecording(rec, blob, durationMs) {
  if (!rec.id) return submit(blob, durationMs);
  try {
    const qs = durationMs ? `?duration_ms=${durationMs}` : '';
    try {
      await api(`/recordings/${rec.id}/audio${qs}`, { method: 'PUT', body: blob });
    } catch {
      await api(`/recordings/${rec.id}/recover`, { method: 'POST' });
    }
    $('title').value = '';
    $('live').textContent = '';
    state.current = rec.id;
    await refresh();
    await open(rec.id);
    saved();
  } catch (e) {
    notify(`${e.message}. The audio is saved on the server; open the recording and use "Recover audio".`);
    refresh();
  }
}

export async function submit(blob, durationMs) {
  let uploadBlob = blob;
  let filename = blob.name || 'audio.webm';
  if (needsMp3ForMai($('transcriber')?.value, state.META?.default_transcriber) && !maiSupportedType(blob.type)) {
    const prevTimer = $('timer').textContent;
    $('timer').textContent = 'Converting to MP3…';
    try {
      const mp3 = await convertToMp3(blob);
      if (mp3) { uploadBlob = mp3; filename = 'audio.mp3'; }
    } finally {
      $('timer').textContent = prevTimer;
    }
  }
  const fd = new FormData();
  fd.append('file', uploadBlob, filename);
  fd.append('title', $('title').value);
  fd.append('template', $('template').value);
  fd.append('model', $('model').value);
  fd.append('transcriber', $('transcriber').value);
  if (getArea()) fd.append('area', getArea());
  if (durationMs) fd.append('duration_ms', String(durationMs));
  try {
    const { id } = await api('/recordings', { method: 'POST', body: fd });
    $('title').value = '';
    state.current = id;
    await refresh();
    await open(id);
    saved();
  } catch (e) {
    notify(e.message);
  }
}
