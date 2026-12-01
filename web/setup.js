// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const form = document.getElementById('setupForm');
const statusText = document.getElementById('setupStatus');
let applying = false, wifiScanBusy = false, savedSsid = '';
async function wifiApi(path, data) {
  const response = await fetch('/api/' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: data === undefined ? {} : {'Content-Type':'application/json','X-WTT2MQTT':'1'},
    body: data === undefined ? undefined : JSON.stringify(data), signal:AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
async function refresh(initial = false) {
  try {
    const state = await wifiApi('wifi');
    savedSsid = state.ssid;
    if (initial) {
      form.elements.ssid.value = state.ssid; form.elements.hostname.value = state.hostname;
    }
    if (!applying) statusText.textContent = state.ssid
      ? `Saved network: ${state.ssid}. Reconnection pauses during scans.`
      : 'No saved network. Enter your Wi-Fi credentials.';
  } catch (error) {
    statusText.textContent = applying
      ? 'Connection to the setup access point lost. Open the device on your Wi-Fi network or reconnect to the setup access point.'
      : error.message;
  }
}
form.onsubmit = async event => {
  event.preventDefault();
  const data = {ssid:form.elements.ssid.value, hostname:form.elements.hostname.value};
  if (form.elements.openWifi.checked) data.wifiPassword = '';
  else if (form.elements.wifiPassword.value) data.wifiPassword = form.elements.wifiPassword.value;
  if (data.ssid !== savedSsid && data.wifiPassword === undefined) {
    statusText.textContent = 'Enter the Wi-Fi password or select Open network.';
    form.elements.wifiPassword.focus();
    return;
  }
  document.getElementById('save').disabled = true;
  try {
    await wifiApi('wifi',data); applying = true;
    form.elements.wifiPassword.value = '';
    statusText.textContent = 'Saved. The ESP32 will connect to Wi-Fi and close the setup access point.';
  } catch (error) { statusText.textContent = error.message; }
  finally { document.getElementById('save').disabled = false; }
};
function renderNetworks(items) {
  const list = document.getElementById('networks'); document.getElementById("wifiFormHome").after(form); list.replaceChildren();
  for (const network of items) {
    if (!network.ssid) continue;
    const button = document.createElement('button'); button.type = 'button'; button.className = 'network-card';
    button.setAttribute('aria-pressed', String(network.ssid === form.elements.ssid.value));
    const name = document.createElement('strong'); name.textContent = network.ssid;
    const meta = document.createElement('span'); meta.className = 'network-meta';
    meta.textContent = `${network.rssi} dBm · ${network.secure ? 'Secured' : 'Open'}${network.bssid ? ' · ' + network.bssid : ''}`;
    const signal = createWifiIcon();
    signal.classList.add('network-signal');
    setWifiSignal(signal, network.rssi);
    const row = document.createElement('div');
    row.className = 'network-entry';
    button.append(name, meta, signal);
    button.onclick = () => {
      const form = document.getElementById("setupForm");
      if (form.elements.ssid.value !== network.ssid) form.elements.wifiPassword.value = '';
      form.elements.ssid.value = network.ssid;
      form.elements.openWifi.checked = !network.secure;
      for (const card of list.querySelectorAll('.network-card'))
        card.setAttribute('aria-pressed', String(card === button));
      row.append(form);
      (network.secure ? form.elements.wifiPassword : form.querySelector('button:not([type])')).focus();
    };
    row.append(button);
    list.append(row);
  }
}
document.getElementById('scan').onclick = async () => {
  if (wifiScanBusy) return; wifiScanBusy = true;
  const scanButton = document.getElementById('scan'), scanStatus = document.getElementById('wifiScanStatus');
  scanButton.disabled = true; scanStatus.textContent = 'Scanning …';
  try {
    for (;;) {
      const result = await wifiApi('scan');
      if (result.running) { await new Promise(resolve => setTimeout(resolve,1000)); continue; }
      renderNetworks(result.networks ?? []);
      scanStatus.textContent = result.error || `${(result.networks ?? []).length} networks found.`;
      break;
    }
  } catch (error) { scanStatus.textContent = error.message; }
  finally { wifiScanBusy = false; scanButton.disabled = false; }
};
refresh(true); setInterval(()=>refresh(),5000);
