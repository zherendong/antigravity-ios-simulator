// Small DOM helpers shared by the pane: element lookup, HTML escaping and the toast.

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let toastTimer: number | null = null;

export function showToast(msg: string) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 2400);
}

export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
