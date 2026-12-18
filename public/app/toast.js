// A small status message with an optional action ("Done · Undo"). One at a time; a new one replaces the old.
// Bottom-centre on desktop, above the tab bar on a phone (app.css). Announced to screen readers.

import { esc } from './dom.js';

let timer = null;

export function toast(message, { action, onAction, ms = 5000, error = false } = {}) {
  if (!document.createElement) return () => {};
  document.getElementById('toast')?.remove();
  clearTimeout(timer);
  const el = document.createElement('div');
  el.id = 'toast';
  el.className = error ? 'toast error' : 'toast';
  el.setAttribute('role', error ? 'alert' : 'status');
  el.innerHTML = `<span>${esc(message)}</span>${action ? `<button type="button" class="small">${esc(action)}</button>` : ''}`;
  const hide = () => { clearTimeout(timer); el.remove(); };
  el.querySelector('button')?.addEventListener('click', () => { hide(); onAction?.(); });
  document.body.appendChild(el);
  timer = setTimeout(hide, ms);
  return hide;
}

// An error the person needs to read, in place of the browser's alert(): same toast, red edge, announced at once,
// and it stays long enough to read. Never blocks the page.
export const notify = (message) => toast(String(message || 'Something went wrong.'), { error: true, ms: 9000 });
