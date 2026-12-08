// Blaps Voice — calls between friends, peer to peer.
// How it works: everyone in a room connects straight to everyone else (WebRTC).
// A free public "matchmaking" server (PeerJS cloud) only introduces people;
// the first person in a room keeps the member list and hands it to newcomers.
'use strict';
(() => {
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = ['#ff5a4e', '#f59e0b', '#2bb673', '#2d9cdb', '#5b3df5', '#ef5da8', '#0f9f8f', '#e8590c', '#64748b'];
const okColor = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : '#5b3df5');
const isApp = !!window.blaps; // false when running as the web version in a browser
// load the call engine from the web if this copy doesn't have it bundled
function ensurePeer() {
  if (typeof Peer !== 'undefined') return Promise.resolve();
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
}
ensurePeer().catch(() => {});
const api = window.blaps || { getSources: async () => [], setPttKey: async () => false, setShortcuts: async () => ({}), notify: () => {}, onJoinLink() {}, onPtt() {}, onShortcut() {} };

/* ---------- settings ---------- */
const DEFAULTS = {
  name: '', color: COLORS[4], inDev: '', outDev: '', camDev: '', inVol: 100, outVol: 100,
  mode: 'voice', sens: 22, pttKey: 'Backquote', pttDelay: 200, noise: true, echo: true, agc: true,
  sounds: true, shortcuts: { mute: 'Control+Shift+M', deafen: 'Control+Shift+D' },
  turnUrl: '', turnUser: '', turnPass: '', volumes: {}, recent: [],
};
const load = () => { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('bv-settings') || '{}') }; } catch (_) { return { ...DEFAULTS }; } };
const cfg = load();
const save = () => { try { localStorage.setItem('bv-settings', JSON.stringify(cfg)); } catch (_) {} };

/* ---------- state ---------- */
const S = {
  room: null, roomName: '', me: null, hostPeer: null, hostConn: null, isHost: false,
  directory: new Map(), hostConns: new Map(), roster: [], calls: new Map(), joinedAt: 0,
  ctx: null, mic: null, micSrc: null, inGain: null, analyser: null, gate: null, dest: null, master: null,
  localStream: null, blank: null, video: 'none', videoTrack: null,
  muted: false, deafened: false, pttDown: false, pttTimer: null, globalPtt: false,
  level: 0, lastLoud: 0, transmitting: false, focus: null, chatOpen: false, leaving: false, tiles: new Map(),
};

let toastT;
function toast(t, ms = 3500) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), ms); }
const initial = (n) => esc([...(n || '?').trim()][0]?.toUpperCase() || '?');
const avatar = (name, color, cls = '') => `<span class="av ${cls}" style="background:${okColor(color)}">${initial(name)}</span>`;

/* ---------- sounds ---------- */
function beep(kind) {
  if (!cfg.sounds) return;
  try {
    const ctx = audioCtx(); const t = ctx.currentTime;
    const notes = { join: [523, 784], leave: [784, 523], mute: [440], unmute: [660], deafen: [392, 330], undeafen: [330, 392], msg: [880] }[kind] || [600];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f; g.gain.setValueAtTime(0, t + i * 0.09);
      g.gain.linearRampToValueAtTime(0.12, t + i * 0.09 + 0.01); g.gain.linearRampToValueAtTime(0, t + i * 0.09 + 0.08);
      o.connect(g).connect(ctx.destination); o.start(t + i * 0.09); o.stop(t + i * 0.09 + 0.1);
    });
  } catch (_) {}
}

/* ---------- audio graph ---------- */
function audioCtx() {
  if (!S.ctx) {
    S.ctx = new AudioContext({ latencyHint: 'interactive' });
    S.master = S.ctx.createGain(); S.master.connect(S.ctx.destination);
    S.inGain = S.ctx.createGain(); S.analyser = S.ctx.createAnalyser(); S.analyser.fftSize = 1024;
    S.gate = S.ctx.createGain(); S.gate.gain.value = 0; S.dest = S.ctx.createMediaStreamDestination();
    S.inGain.connect(S.analyser); S.inGain.connect(S.gate); S.gate.connect(S.dest);
    applyOutput();
  }
  if (S.ctx.state === 'suspended') S.ctx.resume().catch(() => {});
  return S.ctx;
}
function applyOutput() {
  if (!S.ctx) return;
  S.master.gain.value = S.deafened ? 0 : cfg.outVol / 100;
  S.inGain.gain.value = cfg.inVol / 100;
  if (S.ctx.setSinkId) S.ctx.setSinkId(cfg.outDev || '').catch(() => {});
}
async function startMic() {
  audioCtx();
  if (S.mic) S.mic.getTracks().forEach((t) => t.stop());
  if (S.micSrc) { try { S.micSrc.disconnect(); } catch (_) {} S.micSrc = null; }
  try {
    S.mic = await navigator.mediaDevices.getUserMedia({ audio: {
      deviceId: cfg.inDev ? { exact: cfg.inDev } : undefined, echoCancellation: cfg.echo, noiseSuppression: cfg.noise,
      autoGainControl: cfg.agc, channelCount: 1 } });
  } catch (e) {
    if (cfg.inDev) { cfg.inDev = ''; save(); return startMic(); }
    S.mic = null; toast("Couldn't use your microphone. You can still listen. Check Settings → Voice.", 6000); return false;
  }
  S.micSrc = S.ctx.createMediaStreamSource(S.mic); S.micSrc.connect(S.inGain);
  return true;
}
// voice activity / push-to-talk gate, run 20 times a second
const buf = new Float32Array(1024);
setInterval(() => {
  if (!S.ctx || !S.analyser) return;
  S.analyser.getFloatTimeDomainData(buf);
  let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  const db = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-8);
  S.level = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  const now = performance.now();
  if (S.level > cfg.sens) S.lastLoud = now;
  const open = cfg.mode === 'ptt' ? S.pttDown : now - S.lastLoud < 350;
  const tx = !!S.room && !!S.mic && !S.muted && !S.deafened && open;
  if (tx !== S.transmitting) { S.transmitting = tx; S.gate.gain.setTargetAtTime(tx ? 1 : 0, S.ctx.currentTime, 0.015); }
  speakingTick();
  const m = $('#testMeter'); if (m) m.style.width = S.level + '%';
}, 50);

/* ---------- video ---------- */
function blankTrack() {
  if (S.blank && S.blank.readyState === 'live') return S.blank;
  const c = document.createElement('canvas'); c.width = 16; c.height = 9;
  const g = c.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, 16, 9);
  S.blank = c.captureStream(1).getVideoTracks()[0];
  setInterval(() => g.fillRect(0, 0, 16, 9), 1000); // keep frames flowing
  return S.blank;
}
async function setVideo(kind, sourceId, given) {
  let track = given || null;
  if (!given) try {
    if (kind === 'cam') {
      const st = await navigator.mediaDevices.getUserMedia({ video: { deviceId: cfg.camDev ? { exact: cfg.camDev } : undefined, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
      track = st.getVideoTracks()[0];
    } else if (kind === 'screen') {
      const st = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30 } } });
      track = st.getVideoTracks()[0]; track.contentHint = 'detail';
    }
  } catch (e) { toast(kind === 'cam' ? "Couldn't turn on your camera." : "Couldn't share that screen."); return; }
  if (S.videoTrack && S.videoTrack !== S.blank) S.videoTrack.stop();
  S.videoTrack = track || blankTrack(); S.video = track ? kind : 'none';
  if (track) track.onended = () => { if (S.videoTrack === track) setVideo('none'); };
  const old = S.localStream.getVideoTracks()[0];
  if (old) S.localStream.removeTrack(old); S.localStream.addTrack(S.videoTrack);
  for (const c of S.calls.values()) replaceVideo(c.call);
  sendState({ video: S.video });
  if (kind === 'screen') S.focus = S.me.id;
  renderBar(); renderStage();
}
function replaceVideo(call) {
  const pc = call && call.peerConnection; if (!pc) return;
  const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (!sender) return;
  sender.replaceTrack(S.videoTrack).catch(() => {});
  try {
    const p = sender.getParameters(); if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = S.video === 'screen' ? 2500000 : S.video === 'cam' ? 1200000 : 50000;
    sender.setParameters(p).catch(() => {});
  } catch (_) {}
}

/* ---------- joining ---------- */
const roomKey = (code) => String(code || '').toLowerCase().replace(/^blaps:\/\/join\//, '').split(/[?#]/)[0].replace(/[^a-z0-9]/g, '').slice(0, 48);
function peerOpts() {
  const ice = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
  if (cfg.turnUrl) ice.push({ urls: cfg.turnUrl, username: cfg.turnUser, credential: cfg.turnPass });
  return { debug: 0, config: { iceServers: ice } };
}
const rand = () => Math.random().toString(36).slice(2, 10);
const myInfo = () => ({ id: S.me.id, name: cfg.name, color: cfg.color, joinedAt: S.joinedAt, muted: S.muted, deafened: S.deafened, video: S.video });

async function join(code, label) {
  const key = roomKey(code);
  if (!key) return toast('That room code looks empty.');
  if (!cfg.name.trim()) return toast('Pick a name first.');
  await ensurePeer().catch(() => {});
  if (typeof Peer === 'undefined') return toast(isApp ? 'The call engine did not load. Run "npm install" in the Blaps Voice folder and start it again.' : "The call engine didn't load. Check your internet and refresh.", 8000);
  if (S.room) await leave(true);
  S.room = key; S.roomName = label || 'Room ' + key.slice(0, 10); S.joinedAt = Date.now(); S.leaving = false;
  S.roster = []; S.focus = null; S.video = 'none';
  cfg.recent = [{ code: key, name: S.roomName }, ...cfg.recent.filter((r) => r.code !== key)].slice(0, 6); save();
  $('#lobby').hidden = true; $('#call').hidden = false; renderHeader(); renderBar();
  await startMic();
  S.videoTrack = blankTrack();
  S.localStream = new MediaStream([S.dest.stream.getAudioTracks()[0], S.videoTrack]);
  S.me = new Peer(`bv-${key}-${rand()}`, peerOpts());
  S.me.on('open', () => { renderStage(); claimHost(); });
  S.me.on('call', (call) => { call.answer(S.localStream); wireCall(call); });
  S.me.on('disconnected', () => { if (!S.leaving && S.me && !S.me.destroyed) setTimeout(() => S.me && !S.me.destroyed && S.me.reconnect(), 1000); });
  S.me.on('error', (err) => {
    if (err.type === 'peer-unavailable' && String(err.message).includes('-host')) return setTimeout(claimHost, 300 + Math.random() * 900);
    if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') { setNet("Can't reach the call server. Check your internet."); return; }
    if (err.type === 'browser-incompatible' || err.type === 'webrtc') toast('Calls are not supported here.');
  });
  beep('join');
}

// the first person to grab the room's "-host" name keeps the member list
function claimHost() {
  if (!S.room || S.leaving) return;
  if (S.hostPeer) { try { S.hostPeer.destroy(); } catch (_) {} S.hostPeer = null; }
  const hp = new Peer(`bv-${S.room}-host`, peerOpts());
  S.hostPeer = hp;
  hp.on('open', () => {
    S.isHost = true; S.directory = new Map(); S.hostConns = new Map();
    hp.on('connection', (conn) => {
      conn.on('data', (d) => hostHandle(conn, d));
      conn.on('close', () => { if (conn.memberId) { S.directory.delete(conn.memberId); S.hostConns.delete(conn.memberId); hostBroadcast(); } });
    });
    connectToHost();
  });
  hp.on('error', (err) => {
    if (err.type === 'unavailable-id') { try { hp.destroy(); } catch (_) {} if (S.hostPeer === hp) S.hostPeer = null; S.isHost = false; connectToHost(); }
  });
  hp.on('disconnected', () => { if (S.isHost && !S.leaving && !hp.destroyed) hp.reconnect(); });
}
function connectToHost() {
  if (!S.me || S.leaving) return;
  if (S.hostConn) { try { S.hostConn.close(); } catch (_) {} }
  const conn = S.me.connect(`bv-${S.room}-host`, { reliable: true });
  S.hostConn = conn;
  conn.on('open', () => { setNet(''); conn.send({ type: 'hello', info: myInfo() }); });
  conn.on('data', (d) => memberHandle(d));
  conn.on('close', () => { if (S.hostConn === conn && !S.leaving) { S.hostConn = null; setTimeout(claimHost, 200 + Math.random() * 1200); } });
}
function hostHandle(conn, d) {
  if (!d || typeof d !== 'object') return;
  if (d.type === 'hello' && d.info && typeof d.info.id === 'string') {
    conn.memberId = d.info.id; S.directory.set(d.info.id, clean(d.info)); S.hostConns.set(d.info.id, conn); hostBroadcast();
  } else if (d.type === 'state' && conn.memberId && S.directory.has(conn.memberId)) {
    S.directory.set(conn.memberId, { ...S.directory.get(conn.memberId), ...clean({ ...d.patch, id: conn.memberId }) }); hostBroadcast();
  } else if (d.type === 'chat' && conn.memberId) {
    const m = { type: 'chat', from: conn.memberId, text: String(d.text || '').slice(0, 500), ts: Date.now() };
    for (const c of S.hostConns.values()) try { c.send(m); } catch (_) {}
  }
}
function clean(i) {
  const o = {};
  if (typeof i.id === 'string') o.id = i.id.slice(0, 80);
  if (i.name !== undefined) o.name = String(i.name).slice(0, 32);
  if (i.color !== undefined) o.color = okColor(i.color);
  if (i.joinedAt !== undefined) o.joinedAt = +i.joinedAt || 0;
  ['muted', 'deafened'].forEach((k) => { if (i[k] !== undefined) o[k] = !!i[k]; });
  if (i.video !== undefined) o.video = ['cam', 'screen'].includes(i.video) ? i.video : 'none';
  return o;
}
function hostBroadcast() {
  const list = [...S.directory.values()];
  for (const c of S.hostConns.values()) try { c.send({ type: 'members', list }); } catch (_) {}
}
function memberHandle(d) {
  if (!d || typeof d !== 'object') return;
  if (d.type === 'members' && Array.isArray(d.list)) {
    const before = new Set(S.roster.map((m) => m.id));
    S.roster = d.list.map(clean).filter((m) => m.id);
    const ids = new Set(S.roster.map((m) => m.id));
    for (const m of S.roster) {
      if (m.id === S.me.id) continue;
      if (!before.has(m.id) && before.size) beep('join');
      // the newer person rings the older one, so each pair connects once
      const iAmNewer = S.joinedAt > m.joinedAt || (S.joinedAt === m.joinedAt && S.me.id > m.id);
      if (iAmNewer && !S.calls.has(m.id)) wireCall(S.me.call(m.id, S.localStream, { metadata: { v: 1 } }));
    }
    for (const id of [...S.calls.keys()]) if (!ids.has(id)) { beep('leave'); dropCall(id); }
    renderHeader(); renderStage();
  } else if (d.type === 'chat') {
    addChat(d.from, d.text, d.ts);
  }
}
const sendState = (patch) => { if (S.hostConn && S.hostConn.open) try { S.hostConn.send({ type: 'state', patch }); } catch (_) {} };

/* ---------- calls ---------- */
function wireCall(call) {
  if (!call) return;
  const id = call.peer;
  const prev = S.calls.get(id);
  if (prev && prev.call !== call) { try { prev.call.close(); } catch (_) {} }
  const entry = { call, stream: null, el: null, src: null, gain: null, an: null, speaking: false, failed: false };
  S.calls.set(id, entry);
  call.on('stream', (stream) => attachRemote(id, stream));
  call.on('close', () => { if (S.calls.get(id)?.call === call) dropCall(id); });
  call.on('error', () => {});
  const watch = () => {
    const pc = call.peerConnection; if (!pc) return setTimeout(watch, 200);
    replaceVideo(call);
    pc.addEventListener('iceconnectionstatechange', () => {
      entry.failed = pc.iceConnectionState === 'failed';
      if (entry.failed) setNet('Some people could not connect. A TURN server in Settings → Network can fix this.');
      renderStage();
    });
  };
  watch();
}
function attachRemote(id, stream) {
  const e = S.calls.get(id); if (!e) return;
  e.stream = stream;
  // Chrome only plays a remote WebRTC stream through Web Audio if an element also holds it
  if (!e.el) { e.el = new Audio(); e.el.muted = true; }
  e.el.srcObject = stream; e.el.play().catch(() => {});
  const ctx = audioCtx();
  if (e.src) try { e.src.disconnect(); } catch (_) {}
  if (stream.getAudioTracks().length) {
    e.src = ctx.createMediaStreamSource(stream);
    e.gain = e.gain || ctx.createGain(); e.an = e.an || Object.assign(ctx.createAnalyser(), { fftSize: 512 });
    e.src.connect(e.gain); e.gain.connect(e.an); e.gain.connect(S.master);
    applyVolume(id);
  }
  renderStage();
}
function applyVolume(id) {
  const e = S.calls.get(id); if (!e || !e.gain) return;
  const v = cfg.volumes[nameKey(id)]; const vol = v && typeof v === 'object' ? v : { level: 100, mute: false };
  e.gain.gain.value = vol.mute ? 0 : vol.level / 100;
}
const nameKey = (id) => { const m = S.roster.find((r) => r.id === id); return m ? 'n:' + m.name.toLowerCase() : 'id:' + id; };
function dropCall(id) {
  const e = S.calls.get(id); if (!e) return;
  try { e.call.close(); } catch (_) {}
  try { e.src && e.src.disconnect(); e.gain && e.gain.disconnect(); } catch (_) {}
  if (e.el) e.el.srcObject = null;
  S.calls.delete(id); const t = S.tiles.get(id); if (t) { t.remove(); S.tiles.delete(id); }
  if (S.focus === id) S.focus = null;
  renderStage();
}
const rbuf = new Float32Array(512);
function speakingTick() {
  let changed = false;
  for (const [id, e] of S.calls) {
    if (!e.an) continue; e.an.getFloatTimeDomainData(rbuf);
    let s = 0; for (let i = 0; i < rbuf.length; i++) s += rbuf[i] * rbuf[i];
    const sp = Math.sqrt(s / rbuf.length) > 0.012;
    if (sp !== e.speaking) { e.speaking = sp; changed = true; }
  }
  const meSp = S.transmitting && S.level > 8;
  if (meSp !== S.meSpeaking) { S.meSpeaking = meSp; changed = true; }
  if (changed) for (const [id, el] of S.tiles) el.classList.toggle('speaking', id === S.me?.id ? !!S.meSpeaking : !!S.calls.get(id)?.speaking);
}

async function leave(silent) {
  S.leaving = true;
  for (const id of [...S.calls.keys()]) dropCall(id);
  try { S.hostConn && S.hostConn.close(); } catch (_) {}
  try { S.hostPeer && S.hostPeer.destroy(); } catch (_) {}
  try { S.me && S.me.destroy(); } catch (_) {}
  S.hostConn = S.hostPeer = S.me = null; S.isHost = false;
  if (S.mic) S.mic.getTracks().forEach((t) => t.stop()); S.mic = null;
  if (S.micSrc) try { S.micSrc.disconnect(); } catch (_) {} S.micSrc = null;
  if (S.videoTrack && S.videoTrack !== S.blank) S.videoTrack.stop();
  S.video = 'none'; S.room = null; S.roster = [];
  for (const t of S.tiles.values()) t.remove(); S.tiles.clear();
  $('#chatList').innerHTML = ''; setNet('');
  if (!silent) { beep('leave'); $('#call').hidden = true; $('#lobby').hidden = false; renderLobby(); document.title = 'Blaps Voice'; }
}

/* ---------- controls ---------- */
function toggleMute() {
  if (S.deafened) { S.deafened = false; S.muted = false; } else S.muted = !S.muted;
  beep(S.muted ? 'mute' : 'unmute'); applyOutput(); sendState({ muted: S.muted, deafened: S.deafened }); renderBar(); renderStage();
}
function toggleDeafen() {
  S.deafened = !S.deafened; if (S.deafened) S.muted = true; else S.muted = false;
  beep(S.deafened ? 'deafen' : 'undeafen'); applyOutput(); sendState({ muted: S.muted, deafened: S.deafened }); renderBar(); renderStage();
}
function setPtt(down) {
  if (cfg.mode !== 'ptt') return;
  clearTimeout(S.pttTimer);
  if (down) { S.pttDown = true; $('#pttTag').classList.add('down'); }
  else S.pttTimer = setTimeout(() => { S.pttDown = false; $('#pttTag').classList.remove('down'); }, cfg.pttDelay);
}
async function syncKeys() {
  S.globalPtt = await api.setPttKey(cfg.mode === 'ptt' ? cfg.pttKey : null).catch(() => false);
  await api.setShortcuts(cfg.shortcuts).catch(() => {});
}
api.onPtt(setPtt);
api.onShortcut((a) => { if (!S.room) return; if (a === 'mute') toggleMute(); if (a === 'deafen') toggleDeafen(); });
// when global push-to-talk isn't available, the key still works while this window is focused
const mouseKey = (b) => ({ 1: 'Mouse3', 3: 'Mouse4', 4: 'Mouse5' })[b] || null;
const typing = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
addEventListener('keydown', (e) => { if (!S.globalPtt && !typing(e) && !e.repeat && e.code === cfg.pttKey) setPtt(true); });
addEventListener('keyup', (e) => { if (!S.globalPtt && e.code === cfg.pttKey) setPtt(false); });
addEventListener('mousedown', (e) => { if (!S.globalPtt && mouseKey(e.button) === cfg.pttKey) setPtt(true); });
addEventListener('mouseup', (e) => { if (!S.globalPtt && mouseKey(e.button) === cfg.pttKey) setPtt(false); });

async function pickScreen() {
  if (!isApp) { // browser: use the browser's own screen picker
    try { const st = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 }, width: { ideal: 1920 } }, audio: false });
      const t = st.getVideoTracks()[0]; t.contentHint = 'detail'; return setVideo('screen', null, t);
    } catch (_) { return; }
  }
  let sources = [];
  try { sources = await api.getSources(); } catch (_) {}
  if (!sources.length) return toast('No screens found to share.');
  $('#pickList').innerHTML = sources.map((s, i) => `<button class="pick" data-i="${i}"><img src="${esc(s.thumb)}" alt=""><span>${esc(s.name)}</span></button>`).join('');
  $('#pickOv').hidden = false;
  $('#pickList').onclick = (e) => { const b = e.target.closest('[data-i]'); if (!b) return; $('#pickOv').hidden = true; setVideo('screen', sources[+b.dataset.i].id); };
}
$('#pickCancel').onclick = () => ($('#pickOv').hidden = true);

/* ---------- rendering ---------- */
function setNet(t) { const n = $('#netNote'); n.textContent = t; n.hidden = !t; }
function renderHeader() {
  $('#roomName').textContent = S.roomName;
  const n = Math.max(1, S.roster.length);
  $('#roomInfo').textContent = `${n} ${n === 1 ? 'person' : 'people'} here`;
  document.title = `${S.roomName} — Blaps Voice`;
}
function renderBar() {
  const mic = $('#micBtn'), deaf = $('#deafBtn'), cam = $('#camBtn'), scr = $('#scrBtn');
  mic.classList.toggle('off', S.muted || !S.mic); mic.querySelector('.ico').textContent = S.muted || !S.mic ? '🔇' : '🎙'; mic.querySelector('.lbl').textContent = S.muted ? 'Unmute' : 'Mute';
  deaf.classList.toggle('off', S.deafened); deaf.querySelector('.lbl').textContent = S.deafened ? 'Undeafen' : 'Deafen';
  cam.classList.toggle('on', S.video === 'cam'); cam.querySelector('.lbl').textContent = S.video === 'cam' ? 'Stop cam' : 'Camera';
  scr.classList.toggle('on', S.video === 'screen'); scr.querySelector('.lbl').textContent = S.video === 'screen' ? 'Stop share' : 'Share';
  $('#meAv').outerHTML = `<span class="av s" id="meAv" style="background:${okColor(cfg.color)}">${initial(cfg.name)}</span>`;
  $('#meName').textContent = cfg.name;
  $('#meState').textContent = !S.mic ? 'Listening only' : S.deafened ? 'Deafened' : S.muted ? 'Muted' : 'Voice connected';
  $('#pttTag').hidden = cfg.mode !== 'ptt'; $('#pttKeyTag').textContent = keyName(cfg.pttKey);
}
function tileFor(id) {
  let el = S.tiles.get(id);
  if (!el) { el = document.createElement('div'); el.className = 'tile'; el.dataset.id = id; el.innerHTML = '<div class="face"></div><video autoplay playsinline muted hidden></video><div class="tag"></div>'; S.tiles.set(id, el); }
  return el;
}
function renderStage() {
  const stage = $('#stage'); if (!S.me) return;
  const people = [{ ...myInfo(), self: true }, ...S.roster.filter((m) => m.id !== S.me.id)];
  if (S.focus && !people.some((p) => p.id === S.focus)) S.focus = null;
  for (const p of people) {
    const el = tileFor(p.id); const e = S.calls.get(p.id);
    const stream = p.self ? S.localStream : e?.stream;
    const showVid = p.video !== 'none' && stream && stream.getVideoTracks().length;
    const v = el.querySelector('video');
    if (showVid) { if (v.srcObject !== stream) v.srcObject = stream; v.hidden = false; v.classList.toggle('mirror', !!p.self && p.video === 'cam'); v.classList.toggle('contain', p.video === 'screen'); v.play().catch(() => {}); }
    else { v.hidden = true; if (v.srcObject) v.srcObject = null; }
    el.querySelector('.face').innerHTML = showVid ? '' : avatar(p.name, p.color, 'big');
    const icons = (p.deafened ? '🎧̸ ' : p.muted ? '🔇 ' : '') + (p.video === 'screen' ? '🖥 ' : '');
    el.querySelector('.tag').innerHTML = `<span>${esc(icons)}${esc(p.name)}${p.self ? ' (you)' : ''}</span>`;
    let w = el.querySelector('.warn');
    const bad = !p.self && (e?.failed || (!e && Date.now() - S.joinedAt > 15000));
    if (bad && !w) { w = document.createElement('div'); w.className = 'warn'; el.appendChild(w); }
    if (w) { if (bad) w.textContent = e?.failed ? "Can't connect to this person" : 'Connecting…'; else w.remove(); }
    let b = el.querySelector('.badge');
    if (p.video === 'screen' && !b) { b = document.createElement('div'); b.className = 'badge'; b.textContent = 'LIVE'; el.appendChild(b); } else if (p.video !== 'screen' && b) b.remove();
  }
  for (const [id, el] of S.tiles) if (!people.some((p) => p.id === id)) { el.remove(); S.tiles.delete(id); }
  stage.classList.toggle('focus', !!S.focus);
  const order = people.map((p) => S.tiles.get(p.id));
  if (S.focus) {
    let strip = stage.querySelector('.strip'); if (!strip) { strip = document.createElement('div'); strip.className = 'strip'; }
    const main = S.tiles.get(S.focus);
    if (stage.firstChild !== main) stage.prepend(main);
    order.filter((t) => t !== main).forEach((t) => { if (t.parentNode !== strip) strip.appendChild(t); });
    if (strip.parentNode !== stage) stage.appendChild(strip);
  } else {
    const strip = stage.querySelector('.strip'); if (strip) strip.remove();
    order.forEach((t) => { if (t.parentNode !== stage) stage.appendChild(t); });
    order.forEach((t, i) => { if (stage.children[i] !== t) stage.insertBefore(t, stage.children[i]); });
  }
  const empty = stage.querySelector('.empty');
  if (people.length === 1 && !empty) stage.insertAdjacentHTML('beforeend', '<p class="empty">You\'re the only one here. Send your friends the room code with 🔗 Invite.</p>');
  else if (people.length > 1 && empty) empty.remove();
}
$('#stage').addEventListener('click', (e) => { const t = e.target.closest('.tile'); if (!t) return; S.focus = S.focus === t.dataset.id ? null : t.dataset.id; renderStage(); });
$('#stage').addEventListener('dblclick', (e) => { const v = e.target.closest('.tile')?.querySelector('video:not([hidden])'); if (v) v.requestFullscreen?.().catch(() => {}); });
$('#stage').addEventListener('contextmenu', (e) => {
  const t = e.target.closest('.tile'); if (!t || t.dataset.id === S.me?.id) return; e.preventDefault();
  const id = t.dataset.id, m = S.roster.find((r) => r.id === id); if (!m) return;
  const k = nameKey(id); const vol = cfg.volumes[k] || { level: 100, mute: false };
  const box = $('#ctx');
  box.innerHTML = `<b>${esc(m.name)}</b><label>User volume — <span id="vv">${vol.level}%</span></label><input type="range" id="vr" min="0" max="200" value="${vol.level}"><button id="vm">${vol.mute ? '🔊 Unmute for me' : '🔇 Mute for me'}</button><button id="vf">🔍 ${S.focus === id ? 'Stop focusing' : 'Focus'}</button>`;
  box.style.left = Math.min(e.clientX, innerWidth - 240) + 'px'; box.style.top = Math.min(e.clientY, innerHeight - 190) + 'px'; box.hidden = false;
  $('#vr').oninput = (ev) => { vol.level = +ev.target.value; $('#vv').textContent = vol.level + '%'; cfg.volumes[k] = vol; save(); applyVolume(id); };
  $('#vm').onclick = () => { vol.mute = !vol.mute; cfg.volumes[k] = vol; save(); applyVolume(id); box.hidden = true; };
  $('#vf').onclick = () => { S.focus = S.focus === id ? null : id; box.hidden = true; renderStage(); };
});
addEventListener('mousedown', (e) => { if (!e.target.closest('#ctx')) $('#ctx').hidden = true; });

/* ---------- chat ---------- */
function addChat(from, text, ts) {
  const m = S.roster.find((r) => r.id === from) || { name: 'Someone', color: '#888' };
  const list = $('#chatList');
  list.insertAdjacentHTML('beforeend', `<div class="cm"><b style="color:${okColor(m.color)}">${esc(m.name)}</b><small>${new Date(ts || Date.now()).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</small><p>${esc(text)}</p></div>`);
  list.scrollTop = list.scrollHeight;
  if (from !== S.me?.id) { if (!S.chatOpen) $('#chatDot').hidden = false; beep('msg'); api.notify(m.name, text); }
}
$('#chatForm').onsubmit = (e) => { e.preventDefault(); const t = $('#chatIn').value.trim(); if (!t || !S.hostConn?.open) return; S.hostConn.send({ type: 'chat', text: t }); $('#chatIn').value = ''; };
const setChat = (open) => { S.chatOpen = open; $('#chat').hidden = !open; if (open) { $('#chatDot').hidden = true; $('#chatIn').focus(); } };
$('#chatBtn').onclick = () => setChat(!S.chatOpen); $('#chatClose').onclick = () => setChat(false);

/* ---------- buttons ---------- */
$('#micBtn').onclick = () => { if (!S.mic) return toast('No microphone in use. Pick one in Settings → Voice.'); toggleMute(); };
$('#deafBtn').onclick = toggleDeafen;
$('#camBtn').onclick = () => setVideo(S.video === 'cam' ? 'none' : 'cam');
$('#scrBtn').onclick = () => (S.video === 'screen' ? setVideo('none') : pickScreen());
$('#leaveBtn').onclick = () => leave(false);
$('#inviteBtn').onclick = () => {
  const text = isApp ? S.room : `${location.origin}${location.pathname}#join=${S.room}&room=${encodeURIComponent(S.roomName)}`;
  navigator.clipboard.writeText(text).then(() => toast(isApp ? 'Room code copied. Friends paste it into Blaps Voice.' : 'Invite link copied. Friends just open it.'), () => toast((isApp ? 'Room code: ' : 'Invite link: ') + text, 8000));
};
$('#setBtn').onclick = () => openSettings('voice');
$('#lobbySettings').onclick = () => openSettings('voice');

/* ---------- lobby ---------- */
function renderLobby() {
  $('#nameIn').value = cfg.name;
  $('#colorSw').innerHTML = COLORS.map((c) => `<button type="button" data-c="${c}" class="${c === cfg.color ? 'on' : ''}" style="background:${c}" aria-label="Colour ${c}"></button>`).join('');
  $('#recent').innerHTML = cfg.recent.length ? '<h3>Recent rooms</h3>' + cfg.recent.map((r) => `<button class="rec" data-code="${esc(r.code)}" data-name="${esc(r.name)}">🔊 ${esc(r.name)}<small>Rejoin</small></button>`).join('') : '';
}
$('#colorSw').onclick = (e) => { const b = e.target.closest('[data-c]'); if (!b) return; cfg.color = b.dataset.c; save(); renderLobby(); };
$('#recent').onclick = (e) => { const b = e.target.closest('[data-code]'); if (!b) return; cfg.name = $('#nameIn').value.trim() || cfg.name; save(); join(b.dataset.code, b.dataset.name); };
$('#joinForm').onsubmit = (e) => { e.preventDefault(); cfg.name = $('#nameIn').value.trim(); save(); const raw = $('#roomIn').value.trim(); const p = parseLink(raw); join(p ? p.code : raw, p?.room || S.pendingRoomName); S.pendingRoomName = ''; };

function parseLink(link) {
  const m = /^blaps:\/\/join\/([A-Za-z0-9_-]+)\/?(?:\?(.*))?$/.exec(String(link || '').trim());
  if (!m) return null;
  const q = new URLSearchParams(m[2] || '');
  return { code: m[1], name: (q.get('name') || '').slice(0, 32), room: (q.get('room') || '').slice(0, 60) };
}
// web version: links look like  https://you.github.io/blaps-voice/#join=CODE&room=NAME&name=YOURNAME
function hashJoin() {
  const m = /^#join=([^&]+)(.*)$/.exec(location.hash || ''); if (!m) return;
  const q = new URLSearchParams(m[2].replace(/^&/, ''));
  const name = (q.get('name') || '').slice(0, 32), room = (q.get('room') || '').slice(0, 60);
  if (name && !cfg.name) { cfg.name = name; save(); }
  renderLobby(); $('#roomIn').value = decodeURIComponent(m[1]); S.pendingRoomName = room;
  $('#joinBtn').textContent = room ? 'Join ' + room : 'Join call'; $('#joinBtn').focus();
  history.replaceState(null, '', location.pathname);
}
addEventListener('hashchange', hashJoin);
api.onJoinLink((link) => {
  const p = parseLink(link); if (!p) return;
  if (p.name && !cfg.name) { cfg.name = p.name; save(); }
  if (!cfg.name) { $('#roomIn').value = p.code; renderLobby(); return toast('Pick a name, then press Join call.'); }
  join(p.code, p.room);
});

/* ---------- settings ---------- */
let setTab = 'voice', testing = false, camPrev = null;
function keyName(code) {
  if (!code) return 'Not set';
  if (code.startsWith('Mouse')) return { Mouse4: 'Mouse back', Mouse5: 'Mouse forward', Mouse3: 'Middle mouse' }[code] || code;
  return code.replace(/^Key/, '').replace(/^Digit/, '').replace('Backquote', '` (tilde)').replace('ControlLeft', 'Left Ctrl').replace('ShiftLeft', 'Left Shift').replace('AltLeft', 'Left Alt').replace('CapsLock', 'Caps Lock');
}
function accelFromEvent(e) {
  const parts = []; if (e.ctrlKey) parts.push('Control'); if (e.shiftKey) parts.push('Shift'); if (e.altKey) parts.push('Alt');
  let k = e.code;
  if (/^Key[A-Z]$/.test(k)) k = k.slice(3); else if (/^Digit\d$/.test(k)) k = k.slice(5); else if (/^F\d+$/.test(k)) {} else return null;
  if (!parts.length) return null; parts.push(k); return parts.join('+');
}
async function devices() { try { return await navigator.mediaDevices.enumerateDevices(); } catch (_) { return []; } }
async function openSettings(tab) {
  setTab = tab || setTab; $('#setOv').hidden = false;
  if (!S.room && !testing) { testing = true; await startMic(); }
  renderSettings();
}
function closeSettings() {
  $('#setOv').hidden = true;
  if (camPrev) { camPrev.getTracks().forEach((t) => t.stop()); camPrev = null; }
  if (testing && !S.room) { if (S.mic) S.mic.getTracks().forEach((t) => t.stop()); S.mic = null; if (S.micSrc) try { S.micSrc.disconnect(); } catch (_) {} S.micSrc = null; }
  testing = false; syncKeys();
}
$('#setClose').onclick = closeSettings;
$('#setOv').onclick = (e) => { if (e.target.id === 'setOv') closeSettings(); };
async function renderSettings() {
  const tabs = [['voice', 'Voice'], ['video', 'Video'], ['keys', 'Keybinds'], ['profile', 'Profile'], ['network', 'Network'], ['about', 'About']];
  $('#setNav').innerHTML = '<h6>BLAPS VOICE</h6>' + tabs.map(([k, l]) => `<button class="${k === setTab ? 'on' : ''}" data-t="${k}">${l}</button>`).join('');
  const devs = await devices();
  const opts = (kind, sel) => '<option value="">Default</option>' + devs.filter((d) => d.kind === kind && d.deviceId !== 'default').map((d) => `<option value="${esc(d.deviceId)}" ${d.deviceId === sel ? 'selected' : ''}>${esc(d.label || 'Device')}</option>`).join('');
  let h = '';
  if (setTab === 'voice') h = `<h2>Voice</h2>
    <div class="two"><div><label>Input device</label><select id="inDev">${opts('audioinput', cfg.inDev)}</select></div><div><label>Output device</label><select id="outDev">${opts('audiooutput', cfg.outDev)}</select></div></div>
    <div class="two"><div><label>Input volume — <span id="ivv">${cfg.inVol}%</span></label><input type="range" id="inVol" min="0" max="200" value="${cfg.inVol}"></div><div><label>Output volume — <span id="ovv">${cfg.outVol}%</span></label><input type="range" id="outVol" min="0" max="200" value="${cfg.outVol}"></div></div>
    <h3>Mic test</h3><p class="hint">Talk and watch the bar. Your voice is sent when it passes the yellow line.</p><div class="meter"><i id="testMeter"></i><b id="sensMark" style="left:${cfg.sens}%"></b></div>
    <h3>Input mode</h3>
    <label class="radio"><input type="radio" name="mode" value="voice" ${cfg.mode === 'voice' ? 'checked' : ''}> Voice activity — talk to transmit</label>
    <label class="radio"><input type="radio" name="mode" value="ptt" ${cfg.mode === 'ptt' ? 'checked' : ''}> Push to talk — hold a key to transmit</label>
    <div id="vadBox" ${cfg.mode === 'voice' ? '' : 'hidden'}><label>Input sensitivity — <span id="sv">${cfg.sens}</span></label><input type="range" id="sens" min="0" max="90" value="${cfg.sens}"></div>
    <div id="pttBox" ${cfg.mode === 'ptt' ? '' : 'hidden'}><div class="kbrow"><span>Push-to-talk key<br><small class="hint">${S.globalPtt ? 'Works even while you are in a game.' : 'Works while Blaps Voice is focused.'}</small></span><span><kbd id="pttShow">${esc(keyName(cfg.pttKey))}</kbd> <button class="btn sm gray" id="pttSet">Change</button></span></div>
      <label>Release delay — <span id="pdv">${cfg.pttDelay}ms</span></label><input type="range" id="pttDelay" min="0" max="1000" step="20" value="${cfg.pttDelay}"></div>
    <h3>Voice processing</h3>
    <div class="tog"><span>Noise suppression<small>Cuts background noise like fans and keyboards.</small></span><input type="checkbox" class="sw2" id="noise" ${cfg.noise ? 'checked' : ''}></div>
    <div class="tog"><span>Echo cancellation<small>Stops others hearing themselves through your speakers.</small></span><input type="checkbox" class="sw2" id="echo" ${cfg.echo ? 'checked' : ''}></div>
    <div class="tog"><span>Automatic gain control<small>Evens out how loud you are.</small></span><input type="checkbox" class="sw2" id="agc" ${cfg.agc ? 'checked' : ''}></div>
    <div class="tog"><span>Sound effects<small>Join, leave, mute and message sounds.</small></span><input type="checkbox" class="sw2" id="sounds" ${cfg.sounds ? 'checked' : ''}></div>`;
  else if (setTab === 'video') h = `<h2>Video</h2><label>Camera</label><select id="camDev">${opts('videoinput', cfg.camDev)}</select><button class="btn sm gray" id="camTest" style="margin-top:10px">Test camera</button><video class="camprev" id="camPrev" autoplay playsinline muted hidden></video>`;
  else if (setTab === 'keys') h = `<h2>Keybinds</h2><p class="hint">These work anywhere on your PC, even in games.</p>
    <div class="kbrow"><span>Toggle mute</span><span><kbd>${esc(cfg.shortcuts.mute || 'Not set')}</kbd> <button class="btn sm gray" data-sc="mute">Change</button></span></div>
    <div class="kbrow"><span>Toggle deafen</span><span><kbd>${esc(cfg.shortcuts.deafen || 'Not set')}</kbd> <button class="btn sm gray" data-sc="deafen">Change</button></span></div>
    <div class="kbrow"><span>Push to talk</span><span><kbd>${esc(keyName(cfg.pttKey))}</kbd> <small class="hint">set in Voice</small></span></div>
    <p class="hint" style="margin-top:14px">${isApp ? 'Shortcuts need Ctrl, Shift or Alt plus a letter, number or F-key.' : 'In the web version, shortcuts and push to talk only work while this tab is focused. The desktop app makes them work everywhere, even in games.'}</p>`;
  else if (setTab === 'profile') h = `<h2>Profile</h2><label>Name</label><input id="pName" maxlength="32" value="${esc(cfg.name)}"><label>Colour</label><div class="sw" id="pSw">${COLORS.map((c) => `<button type="button" data-c="${c}" class="${c === cfg.color ? 'on' : ''}" style="background:${c}"></button>`).join('')}</div><p class="hint">Changes show to others the next time you join a call.</p>`;
  else if (setTab === 'network') h = `<h2>Network</h2><p class="hint">Calls connect people directly. If a friend gets "Can't connect", their network blocks direct connections and a TURN relay server fixes it. Free and paid TURN services exist (for example Metered or Twilio). Paste the details here. Everyone in the call should use the same one.</p>
    <label>TURN URL</label><input id="tUrl" placeholder="turn:example.com:3478" value="${esc(cfg.turnUrl)}"><label>Username</label><input id="tUser" value="${esc(cfg.turnUser)}"><label>Password</label><input id="tPass" type="password" value="${esc(cfg.turnPass)}" style="width:100%;background:var(--field);border:0;border-radius:6px;padding:10px 12px">
    <p class="hint">Applies the next time you join a call.</p>`;
  else h = `<h2>About Blaps Voice</h2><p>Version 1.0.0</p><p class="hint">Voice, video and screen sharing go straight between the people in a call, without a company server in the middle. A free public matchmaking server (PeerJS) only helps people find each other. Rooms are named by their code, so treat a room code like a password.</p>`;
  $('#setBody').innerHTML = h;
  const on = (id, ev, fn) => { const el = $('#' + id); if (el) el.addEventListener(ev, fn); };
  on('inDev', 'change', async (e) => { cfg.inDev = e.target.value; save(); await startMic(); renderBar(); });
  on('outDev', 'change', (e) => { cfg.outDev = e.target.value; save(); applyOutput(); });
  on('inVol', 'input', (e) => { cfg.inVol = +e.target.value; $('#ivv').textContent = cfg.inVol + '%'; save(); applyOutput(); });
  on('outVol', 'input', (e) => { cfg.outVol = +e.target.value; $('#ovv').textContent = cfg.outVol + '%'; save(); applyOutput(); });
  on('sens', 'input', (e) => { cfg.sens = +e.target.value; $('#sv').textContent = cfg.sens; $('#sensMark').style.left = cfg.sens + '%'; save(); });
  on('pttDelay', 'input', (e) => { cfg.pttDelay = +e.target.value; $('#pdv').textContent = cfg.pttDelay + 'ms'; save(); });
  document.querySelectorAll('[name=mode]').forEach((r) => r.onchange = () => { cfg.mode = r.value; save(); syncKeys().then(renderSettings); renderBar(); });
  ['noise', 'echo', 'agc'].forEach((k) => on(k, 'change', async (e) => { cfg[k] = e.target.checked; save(); await startMic(); }));
  on('sounds', 'change', (e) => { cfg.sounds = e.target.checked; save(); });
  on('pttSet', 'click', (e) => {
    e.target.textContent = 'Press a key…';
    const done = (code) => { removeEventListener('keydown', kd, true); removeEventListener('mousedown', md, true); cfg.pttKey = code; save(); syncKeys().then(renderSettings); renderBar(); };
    const kd = (ev) => { ev.preventDefault(); ev.stopPropagation(); if (ev.code !== 'Escape') done(ev.code); else done(cfg.pttKey); };
    const md = (ev) => { const k = mouseKey(ev.button); if (k) { ev.preventDefault(); ev.stopPropagation(); done(k); } };
    setTimeout(() => { addEventListener('keydown', kd, true); addEventListener('mousedown', md, true); }, 50);
  });
  document.querySelectorAll('[data-sc]').forEach((b) => b.onclick = () => {
    b.textContent = 'Press keys…';
    const kd = (ev) => { ev.preventDefault(); if (ev.key === 'Escape') { removeEventListener('keydown', kd, true); return renderSettings(); }
      const a = accelFromEvent(ev); if (!a) return; removeEventListener('keydown', kd, true); cfg.shortcuts = { ...cfg.shortcuts, [b.dataset.sc]: a }; save(); syncKeys().then(renderSettings); };
    addEventListener('keydown', kd, true);
  });
  on('camDev', 'change', (e) => { cfg.camDev = e.target.value; save(); });
  on('camTest', 'click', async () => {
    try { if (camPrev) camPrev.getTracks().forEach((t) => t.stop());
      camPrev = await navigator.mediaDevices.getUserMedia({ video: { deviceId: cfg.camDev ? { exact: cfg.camDev } : undefined } });
      const v = $('#camPrev'); v.srcObject = camPrev; v.hidden = false; } catch (_) { toast("Couldn't open that camera."); }
  });
  on('pName', 'input', (e) => { cfg.name = e.target.value.trim(); save(); renderBar(); });
  on('pSw', 'click', (e) => { const b = e.target.closest('[data-c]'); if (b) { cfg.color = b.dataset.c; save(); renderSettings(); renderBar(); } });
  on('tUrl', 'input', (e) => { cfg.turnUrl = e.target.value.trim(); save(); });
  on('tUser', 'input', (e) => { cfg.turnUser = e.target.value.trim(); save(); });
  on('tPass', 'input', (e) => { cfg.turnPass = e.target.value; save(); });
}
$('#setNav').onclick = (e) => { const b = e.target.closest('[data-t]'); if (!b) return; if (camPrev) { camPrev.getTracks().forEach((t) => t.stop()); camPrev = null; } setTab = b.dataset.t; renderSettings(); };
addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (!$('#setOv').hidden) closeSettings(); else if (!$('#pickOv').hidden) $('#pickOv').hidden = true; } });
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (!$('#setOv').hidden) renderSettings(); });
addEventListener('beforeunload', () => { if (S.room) leave(true); });

renderLobby(); syncKeys(); hashJoin();
})();
