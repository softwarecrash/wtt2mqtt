// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const $ = id => document.getElementById(id);
const wifiIcon = createWifiIcon();
$('wifiIcon').replaceWith(wifiIcon);
let config, latest, serialPort, serialWriter, noticeTimer, polling = false, uploading = false;
const phases = {unknown:'Unknown',combustion_observed:'Combustion detected',cooldown_estimated:'Cooldown inferred',start_or_control_pause_inferred:'Startup or idle inferred',no_flame_observed:'No flame detected'};
function text(id, value) { $(id).textContent = value ?? '—'; }
function notice(message) { text('notice', message); $('notice').hidden = false; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => $('notice').hidden = true, 8000); }
const logView = new LogViewer('log',{lock:'logLock',copy:'copyLog',select:'selectLog',clear:'clearLog',download:'downloadLog',wrap:'logWrap',status:'logStatus',filename:'wtt2mqtt.log'},notice);
const serialView = new LogViewer('serialLog',{lock:'serialLock',copy:'serialCopy',select:'serialSelect',clear:'serialClear',download:'serialDownload',wrap:'serialWrap',status:'serialStatus',filename:'wtt2mqtt-usb.log'},notice);
const scanLogView = new LogViewer('scanLog',{lock:'scanLogLock',copy:'scanLogCopy',select:'scanLogSelect',clear:'scanLogClear',download:'scanLogDownload',wrap:'scanLogWrap',status:'scanLogStatus',filename:'wtt2mqtt-scan.log'},notice);
$('scanLogLoad').onclick = async () => {
  try { const value=await api('scan-log'); scanLogView.buffer=value; scanLogView.setLocked(false); notice(value ? 'Scan log loaded.':'No scan log available yet.'); }
  catch(e) { notice(e.message); }
};
async function api(path, data) {
  const response = await fetch('/api/' + path, {method:data === undefined ? 'GET':'POST', headers:data === undefined ? {} : {'Content-Type':'application/json','X-WTT2MQTT':'1'}, body:data === undefined ? undefined : JSON.stringify(data), signal:AbortSignal.timeout(8000)});
  if (!response.ok) throw new Error(await response.text());
  return response.headers.get('content-type')?.includes('application/json') ? response.json() : response.text();
}
function route() {
  const titles = {dashboard:'WTT2MQTT',menu:'Settings',wifi:'Wi-Fi',mqtt:'MQTT',device:'Device configuration',diagnose:'Heater diagnostics',firmware:'Firmware',debug:'Debugging'};
  const requested = location.hash.slice(1) || 'dashboard';
  const id = requested in titles ? requested : 'dashboard';
  for (const section of document.querySelectorAll('main>section')) section.hidden = section.id !== id;
  for (const a of document.querySelectorAll('nav a')) a.setAttribute('aria-current', a.hash === '#' + id ? 'page':'false');
  text('pageTitle',titles[id]); document.title = titles[id] === 'WTT2MQTT' ? titles[id] : titles[id] + ' · WTT2MQTT';
  $('headerBack').href = id === 'menu' || id === 'dashboard' ? '#dashboard' : '#menu';
}
addEventListener('hashchange', route); route();
function details(id, entries) {
  const target = $(id); target.replaceChildren();
  for (const [key,value] of entries) { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = key; dd.textContent = value ?? 'Unavailable'; target.append(dt, dd); }
}
async function loadConfig() {
  config = await api('config');
  for (const form of document.querySelectorAll('form.panel')) for (const input of form.elements) {
    if (!input.name || !(input.name in config)) continue;
    if (input.type === 'checkbox') input.checked = config[input.name]; else input.value = config[input.name];
  }
  $('duration').value = config.minutes;
}
for (const id of ['mqttForm','wifiForm','deviceForm','securityForm']) $(id).addEventListener('submit', async event => {
  event.preventDefault(); const payload = {};
  for (const input of event.currentTarget.elements) {
    if (!input.name || input.name === 'openWifi' || input.name === 'disableWebAuth') continue;
    if (input.type === 'password' && !input.value) continue;
    payload[input.name] = input.type === 'checkbox' ? input.checked : input.type === 'number' ? Number(input.value) : input.value;
  }
  if (id === 'wifiForm' && $('wifiForm').elements.openWifi.checked) payload.wifiPassword = '';
  if (id === 'wifiForm' && payload.ssid !== config?.ssid && payload.wifiPassword === undefined) {
    notice('Enter the Wi-Fi password or select Open network.');
    $('wifiForm').elements.wifiPassword.focus();
    return;
  }
  if (id === 'securityForm') {
    if ($('securityForm').elements.disableWebAuth.checked || !payload.adminUser) {
      payload.adminUser = ''; payload.adminPassword = '';
    }
  }
  try {
    if (id === 'wifiForm') {
      await api('wifi',payload);
      if (config) config.ssid = payload.ssid;
      $('wifiForm').elements.wifiPassword.value = '';
      notice('Wi-Fi saved. Reconnecting now.');
    }
    else {
      const result = await api('config',payload);
      if (result.restart_required && window.confirm('Settings saved. Restart the ESP32 now?')) {
        await api('restart',{});
        notice('ESP32 restarting.');
      } else notice('Settings saved. Restart to apply them.');
    }
  }
  catch (e) { notice(e.message); }
});
async function command(action) {
  try { await api('command',{action,minutes:Number($('duration').value)}); notice('Command queued.'); }
  catch (e) { notice(e.message); }
}
$('start').onclick = () => command('start'); $('stop').onclick = () => command('stop'); $('diagnoseButton').onclick = () => command('diagnose');
$('protocolScan').onclick = () => command('scan'); $('protocolScanStop').onclick = () => command('scan-stop');
$('restart').onclick = async () => { try { await api('restart',{}); notice('ESP32 restarting. Reload in a few seconds.'); } catch (e) { notice(e.message); } };
let wifiScanBusy = false;
function renderNetworks(networks) {
  const list = $('networks'); document.getElementById("wifiFormHome").after($('wifiForm')); list.replaceChildren();
  for (const n of networks) {
    if (!n.ssid) continue;
    const button = document.createElement('button'); button.type = 'button'; button.className = 'network-card';
    button.setAttribute('aria-pressed', String(n.ssid === $('wifiForm').elements.ssid.value));
    const name = document.createElement('strong'); name.textContent = n.ssid;
    const meta = document.createElement('span'); meta.className = 'network-meta'; meta.textContent = `${n.rssi} dBm · ${n.secure ? 'Secured' : 'Open'}${n.bssid ? ' · ' + n.bssid : ''}`;
    const signal = createWifiIcon();
    signal.classList.add('network-signal');
    setWifiSignal(signal, n.rssi);
    const row = document.createElement('div');
    row.className = 'network-entry';
    button.append(name, meta, signal);
    button.onclick = () => {
      const form = $('wifiForm');
      if (form.elements.ssid.value !== n.ssid) form.elements.wifiPassword.value = '';
      form.elements.ssid.value = n.ssid;
      form.elements.openWifi.checked = !n.secure;
      for (const card of list.querySelectorAll('.network-card'))
        card.setAttribute('aria-pressed', String(card === button));
      row.append(form);
      (n.secure ? form.elements.wifiPassword : form.querySelector('button:not([type])')).focus();
    };
    row.append(button);
    list.append(row);
  }
}
async function scanWifi() {
  if (wifiScanBusy) return; wifiScanBusy = true; $('scan').disabled = true;
  $('wifiScanStatus').textContent = 'Scanning …';
  try {
    for (;;) {
      const result = await api('scan');
      if (result.running) { await new Promise(resolve => setTimeout(resolve,1000)); continue; }
      renderNetworks(result.networks ?? []);
      $('wifiScanStatus').textContent = result.error ? result.error : `${(result.networks ?? []).length} networks found.`;
      break;
    }
  } catch (e) { $('wifiScanStatus').textContent = e.message; }
  finally { wifiScanBusy = false; $('scan').disabled = false; }
}
$('scan').onclick = scanWifi;
async function refresh() {
  if (polling || uploading) return; polling = true;
  try {
    const s = latest = await api('status');
    text('connection',s.protocol_detection_active ? 'Detecting protocol …' : s.protocol_ready ? (s.protocol_control_supported ? `${s.active_protocol} · ${s.online ? 'online':'no W-Bus reply'}` : `${s.active_protocol} detected`) : 'No protocol detected');
    const isPsa = s.protocol_ready && String(s.active_protocol ?? '').startsWith('PSA');
    $('psaPanel').hidden = !isPsa;
    $('legacyFaultPanel').hidden = isPsa;
    $('legacyDevicePanel').hidden = isPsa;
    const counters = new Map((s.psa_raw_signals ?? []).map(item => [item.did,item]));
    const count = key => {
      const value = counters.get(key);
      if (!value) return null;
      const number = value.raw_high * 256 + value.raw_low;
      return value.minutes == null ? number : `${number} h ${value.minutes} min`;
    };
    details('psaDetails', [
      ['Identification frame',s.psa_identification_raw],
      ['On-time',count('0xCC')],
      ['Operating time',count('0xCD')],
      ['Start counter',count('0xCE')],
      ['Successful replies',s.psa_successes],
      ['Failed requests',s.psa_failures]
    ]);
    text('psaOnline',s.psa_online ? 'online':'offline');
    const actuators = isPsa && s.psa_online ? s.psa_actuators ?? {} : {};
    $('actuators').hidden = !isPsa;
    for (const [id, value] of [['blower',actuators.blower_percent],['pump',actuators.metering_pump_percent],['glow',actuators.glow_percent]]) {
      const meter = $(id + 'Meter');
      meter.hidden = value == null;
      if (value != null) meter.value = value;
      text(id + 'Value', value == null ? '—' : value + ' %');
    }
    const onOff = value => value == null ? '—' : value ? 'On' : 'Off';
    details('actuatorStates', [['Circulation pump',onOff(actuators.circulation_pump)],['Vehicle fan',onOff(actuators.vehicle_fan)]]);
    text('psaAge',s.psa_measurement_age_seconds < 0 ? 'Waiting for PSA readings' : `Readings updated ${s.psa_measurement_age_seconds} s ago`);
    details('psaRawSignals',(s.psa_raw_signals??[]).map(v=>[v.did, v.raw === undefined ? `0x${Number(v.raw_high).toString(16).padStart(2,'0').toUpperCase()} 0x${Number(v.raw_low).toString(16).padStart(2,'0').toUpperCase()}` : `0x${Number(v.raw).toString(16).padStart(2,'0').toUpperCase()}`]));
    text('psaFaultState',s.psa_fault_count === null ? 'No valid PSA fault list' : `${s.psa_fault_count} fault records · read ${s.psa_fault_age_seconds} s`);
    $('psaFaults').replaceChildren(); for (const f of s.psa_faults??[]) { const li=document.createElement('li'); li.textContent=`${f.code}${f.webasto_code ? ` → ${f.webasto_code} · ${f.text}` : ` · ${f.text}`} · Additional bytes ${f.raw_data.map(v=>'0x'+Number(v).toString(16).padStart(2,'0').toUpperCase()).join(' ')}`; $('psaFaults').append(li); }
    $('protocolScan').disabled = s.requested || s.scan_active || s.ota_active;
    $('protocolScanStop').disabled = !s.scan_active;
    $('diagnoseButton').disabled = !s.protocol_control_supported || !!s.scan_active;
    const outcomes={untested:'Not tested',no_echo:'No echo',echo_only:'Echo only',invalid_response:'Invalid reply',negative_response:'Valid negative reply',positive_response:'Valid positive reply',unsupported_transport:'UART profile unavailable'};
    text('protocolScanState',s.scan_active ? `Scanning profile ${s.scan_profile+1}/${(s.scan_results??[]).length}` : (s.scan_results??[]).some(p=>p.result!=='untested') ? (s.protocol_ready ? `${s.active_protocol} selected` : 'Scan ended without selecting a protocol') : 'Not started');
    details('protocolScanResults',(s.scan_results??[]).map(p=>[p.name,outcomes[p.result]??p.result]));
    const temperature = isPsa ? (s.psa_online ? s.psa_temperature_c : null) : s.temperature;
    const voltage = isPsa ? (s.psa_online ? s.psa_supply_voltage_v : null) : s.voltage;
    const flame = isPsa ? actuators.flame : s.flame;
    text('phase',isPsa ? (s.psa_online ? 'Online' : 'Offline') : phases[s.phase] ?? s.phase);
    text('temperature',isPsa ? temperature?.toFixed(1) : temperature);
    text('voltage',voltage?.toFixed(2));
    $('power').closest('article').hidden = isPsa;
    text('power',s.power);
    text('flame',flame == null ? '—' : flame ? 'Yes':'No'); text('commandResult',s.command_result);
    text('remaining',s.requested ? `Heating request active · ${Math.ceil(s.remaining_seconds/60)} minutes remaining` : 'No heating request active');
    $('start').disabled = !s.protocol_control_supported || !s.online || s.temperature === null || s.cooldown || s.requested || s.flame !== false || s.ota_active;
    $('stop').disabled = !s.protocol_control_supported || !!s.scan_active || !!s.ota_active;
    $('uploadButton').disabled = !s.update_safe;
    $('restart').disabled = s.requested || s.ota_active;
    setWifiSignal(wifiIcon, s.wifi_connected ? s.rssi : null);
    text('wifiState',s.wifi_connected ? `${s.rssi} dBm` : 'Wi-Fi disconnected'); text('mqttState',`MQTT ${s.mqtt_connected ? 'connected':'disconnected'}`);
    text('busState',s.protocol_detection_active ? 'Protocol Scan' : s.protocol_ready ? s.active_protocol : 'Protocol —');
    $('wifiStatus').title = s.wifi_connected ? `Wi-Fi · ${s.ip}` : 'Wi-Fi settings';
    $('mqttState').dataset.online = s.mqtt_connected; $('busState').dataset.online = s.protocol_ready;
    details('deviceInfo',[['Device name',s.device || null],['Manufactured',s.manufacture || null],['W-Bus version',s.wbus_version || null],['Work time',s.counters ? `${s.counters.work_hours} h ${s.counters.work_minutes} min`:null],['Operating time',s.counters ? `${s.counters.operating_hours} h ${s.counters.operating_minutes} min`:null],['Starts',s.counters?.starts]]);
    text('faultState',s.fault_count === null ? 'No valid fault list' : `${s.fault_count} stored faults · read ${s.fault_age_seconds} s`);
    $('faults').replaceChildren(); for (const f of s.faults) { const li = document.createElement('li'); li.textContent = `${f.code} · ${f.text} · ${f.count}×`; $('faults').append(li); }
    details('measurements',isPsa ? [['Coolant',temperature == null ? null : temperature.toFixed(1) + ' °C'],['Supply voltage',voltage == null ? null : voltage.toFixed(2) + ' V'],['Combustion blower',actuators.blower_percent == null ? null : actuators.blower_percent + ' %'],['Metering pump',actuators.metering_pump_percent == null ? null : actuators.metering_pump_percent + ' %'],['Glow plug',actuators.glow_percent == null ? null : actuators.glow_percent + ' %'],['Circulation pump',onOff(actuators.circulation_pump)],['Vehicle fan',onOff(actuators.vehicle_fan)]] : [['Glow plug',s.glow_milliohm === null ? null : s.glow_milliohm + ' mΩ'],['Reading age',s.sensor_age_seconds < 0 ? 'Stale / unknown':s.sensor_age_seconds+' s'],['Last result',s.communication_error],['Valid replies',s.successes],['Failed requests',s.failures]]);
    details('firmwareInfo',[['Version',s.firmware],['Uptime',s.uptime+' s'],['Free heap',s.free_heap+' Byte'],['Flash layout','4 MB · app0 + app1 · NVS + OTA-Metadaten']]);
    text('updateState',s.ota_active ? 'Uploading firmware …' : s.update_safe ? 'Ready for OTA.' : 'Stop the heating request before updating.');
    if (location.hash === '#debug') logView.snapshot(await api('log'));
  } catch (e) { text('connection','ESP32 unreachable'); $('start').disabled = $('uploadButton').disabled = true; }
  finally { polling = false; }
}
$('otaForm').onsubmit = async event => {
  event.preventDefault();
  if (uploading) return;
  const file = $('firmwareFile').files[0];
  if (!file || !file.size || file.size > 0x1f0000 || !/\.ota$/i.test(file.name)) { notice('Select a .ota file up to 2031616 bytes.'); return; }
  uploading = true; $('uploadButton').disabled = true;
  const progress = $('uploadProgress');
  progress.value = 0;
  progress.hidden = false;
  text('updateState','Uploading firmware: 0%');
  const data = new FormData(); data.append('firmware',file);
  const request = new XMLHttpRequest();
  request.upload.onprogress = e => {
    if (!e.lengthComputable || !e.total) return;
    progress.value = Math.floor(e.loaded * 100 / e.total);
    text('updateState',`Uploading firmware: ${progress.value}%`);
  };
  request.upload.onload = () => {
    progress.value = 100;
    text('updateState','Upload complete. Verifying firmware…');
  };
  function finish(ok, message) {
    uploading = false;
    progress.hidden = !ok;
    text('updateState',message);
    notice(message);
    if (!ok) $('uploadButton').disabled = !latest?.update_safe;
  }
  request.onload = () => finish(request.status >= 200 && request.status < 300,
    request.responseText || `Firmware upload returned HTTP ${request.status}.`);
  request.onerror = () => finish(false,'Connection lost during firmware update.');
  request.ontimeout = () => finish(false,'Firmware update timed out.');
  request.onabort = () => finish(false,'Firmware upload cancelled.');
  request.open('POST','/api/update');
  request.setRequestHeader('X-WTT2MQTT','1');
  request.timeout = 120000;
  request.send(data);
};
$('serialConnect').onclick = async () => {
  try {
    if (!navigator.serial || !isSecureContext) throw new Error('WebSerial requires Chrome or Edge on localhost or HTTPS. You can also use PlatformIO Serial Monitor.');
    serialPort = await navigator.serial.requestPort(); await serialPort.open({baudRate:115200});
    serialWriter = serialPort.writable.getWriter(); const reader = serialPort.readable.getReader(), decoder = new TextDecoder();
    $('serialConnect').disabled = true;
    try { for (;;) { const {value,done} = await reader.read(); if (done) break; serialView.append(decoder.decode(value,{stream:true})); } }
    finally { reader.releaseLock(); serialWriter.releaseLock(); serialWriter = null; await serialPort.close(); $('serialConnect').disabled = false; }
  } catch (e) { notice(e.message); }
};
$('serialForm').onsubmit = async e => { e.preventDefault(); if (!serialWriter) return notice('Connect the USB console first.'); try { await serialWriter.write(new TextEncoder().encode($('serialCommand').value+'\n')); } catch (err) { notice(err.message); } };
loadConfig().catch(e=>notice(e.message)); refresh(); setInterval(refresh,2000);
