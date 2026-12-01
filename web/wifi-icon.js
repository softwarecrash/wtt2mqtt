// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
function setWifiSignal(icon, rssi) {
  icon.dataset.level = Number.isFinite(rssi)
    ? [-82, -72, -65, -55].filter(minimum => rssi >= minimum).length
    : 0;
}
function createWifiIcon() {
  const template = document.createElement('template');
  template.innerHTML = '<svg class="wifi-icon" viewBox="5 15 50 50" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="4"><path d="M8 32 A33 32 0 0 1 56 32"/><path d="M14 38 A26 26 0 0 1 50 38"/><path d="M20 44 A18 20 0 0 1 44 44"/><path d="M26 50 A10 14 0 0 1 38 50"/><circle cx="32" cy="56" r="3" fill="currentColor" stroke="none"/></svg>';
  return template.content.firstElementChild;
}
