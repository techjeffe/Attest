// Boot + the only place that wires DOM events to modules.

import { $, esc } from './dom.js';
import { api } from './api.js';
import { state } from './state.js';
import { refresh } from './lists.js';
import { open } from './recordings.js';
import { showAsk } from './chats.js';
import { startStop, submit, attestRecord } from './recorder.js';
import { renderSources, importAll } from './sources.js';
import { toast } from './toast.js';
import { wireTabbar } from './tabbar.js';
import { wireLibrary } from './library.js';
import { loadTemplates, wireTemplateDialog } from './templates.js';
import { fillSelects, wireSettings } from './settings.js';
import { showToday } from './today.js';
import { wirePalette } from './palette.js';
import { wirePersona } from './persona.js';
import { wireScope, areaQuery } from './scope.js';

(async () => {
  state.META = await api('/meta');
  await loadTemplates();

  fillSelects();
  wireSettings();

  wireTemplateDialog();

  $('rec').onclick = startStop;
  $('file').onchange = (e) => e.target.files[0] && submit(e.target.files[0]);
  renderSources(state.META.sources);
  $('export-all').onclick = () => location.href = '/api/export' + areaQuery();
  $('export-zip').onclick = () => location.href = '/api/export?format=zip' + areaQuery('&');

  $('list').onclick = (e) => {
    const card = e.target.closest('.card');
    if (card) open(card.dataset.id);
  };
  wireLibrary();
  wirePalette();
  wirePersona();
  // Changing the area reloads the sidebar and whichever top-level screen is showing. A recording
  // that is open stays open (it belongs to whatever area it is in).
  const reloadScreen = async ({ pull = false } = {}) => {
    if (pull) {
      const hasPull = (state.META?.sources || []).some((s) => s.pull && s.ready);
      const hide = hasPull ? toast('Syncing connected devices…', { ms: 60000 }) : null;
      const res = await importAll({ openFirst: false });
      hide?.();
      if (res.sources) {
        toast(res.imported ? `Imported ${res.imported} new ${res.imported === 1 ? 'item' : 'items'}` : 'Up to date', { ms: 3000 });
      }
    }
    await refresh();
    if (state.current) return;
    if (state.screen === 'ask') showAsk(); else showToday();
  };
  wireScope(reloadScreen);
  // Pull-to-refresh in the iPhone app (apple/App/Shared/WebView.swift) calls this; without it the app reloads the page.
  window.attestRefresh = () => reloadScreen({ pull: true });
  wirePullToRefresh(window.attestRefresh);
  window.attestRecord = attestRecord; // the iPhone Action Button shortcut starts and stops recording through this
  $('home').onclick = showToday;
  $('brand').onclick = showToday;
  $('nav-ask').onclick = showAsk;
  wireTabbar();
  wireSideToggle();

  await refresh();
  showToday();
})();

// Desktop: collapse the sidebar to give a recording the full width. Remembered per browser.
function wireSideToggle() {
  const btn = $('side-toggle');
  if (!btn) return;
  const KEY = 'attest.side';
  const apply = (collapsed) => {
    document.body.classList?.toggle('side-collapsed', collapsed);
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.title = btn.ariaLabel = collapsed ? 'Show sidebar' : 'Collapse sidebar';
  };
  let saved = '';
  try { saved = localStorage.getItem(KEY) || ''; } catch { /* private window */ }
  apply(saved === 'collapsed');
  btn.onclick = () => {
    const collapsed = !document.body.classList?.contains('side-collapsed');
    apply(collapsed);
    try { localStorage.setItem(KEY, collapsed ? 'collapsed' : ''); } catch { /* private window */ }
  };
}

// Mobile browser / PWA / Android WebView pull-to-refresh on the main screen.
// The iOS app has its own native UIRefreshControl (window.attestNative is set there).
function wirePullToRefresh(onPull) {
  const main = $('main');
  if (!main?.addEventListener || window.attestNative) return;
  let startY = null, dy = 0, busy = false, bar = null;
  const ensureBar = () => {
    if (bar) return bar;
    bar = document.createElement?.('div');
    if (!bar) return null;
    bar.className = 'ptr-bar';
    document.body.appendChild?.(bar);
    return bar;
  };
  const reset = () => { startY = null; dy = 0; if (bar) bar.classList?.remove('show', 'ready'); };
  main.addEventListener('touchstart', (e) => {
    if (busy || e.touches.length !== 1) return;
    if (e.target?.closest?.('input, textarea, select')) return;
    if ((main.scrollTop || window.scrollY || 0) <= 0) startY = e.touches[0].clientY;
  }, { passive: true });
  main.addEventListener('touchmove', (e) => {
    if (startY === null || busy || e.touches.length !== 1) return;
    dy = e.touches[0].clientY - startY;
    if (dy <= 12) return;
    if ((main.scrollTop || window.scrollY || 0) > 0) return reset();
    const el = ensureBar();
    if (!el) return;
    el.textContent = dy >= 72 ? 'Release to sync…' : 'Pull to refresh…';
    el.classList?.add('show');
    el.classList?.toggle('ready', dy >= 72);
  }, { passive: true });
  main.addEventListener('touchend', async () => {
    if (startY === null) return;
    const trigger = dy >= 72 && !busy;
    reset();
    if (!trigger) return;
    busy = true;
    try { await onPull(); } finally { busy = false; }
  }, { passive: true });
  main.addEventListener('touchcancel', reset, { passive: true });
}
