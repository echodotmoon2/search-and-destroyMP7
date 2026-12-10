// Online play over WebRTC (peer-to-peer). Works on static hosting such as GitHub Pages:
// the host's browser runs the match simulation and friends connect straight to it.
// PeerJS's free public broker is only used to find each other (signaling); game traffic is peer-to-peer.
const PEER_SRC = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.5/dist/peerjs.min.js';
const PREFIX = 'dustline-mp-';
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_BUFFER = 256 * 1024; // skip snapshots to a guest whose channel is backed up

export const makeCode = () => Array.from({ length: 5 }, () => CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0]).join('');
export const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);

let peerLib = null;
function loadPeer() {
  if (window.Peer) return Promise.resolve(window.Peer);
  if (peerLib) return peerLib;
  peerLib = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = PEER_SRC; s.async = true;
    s.onload = () => (window.Peer ? res(window.Peer) : rej(new Error('PeerJS failed to load')));
    s.onerror = () => { peerLib = null; rej(new Error('Could not load the networking library (check your connection)')); };
    document.head.appendChild(s);
  });
  return peerLib;
}

// ---------------------------------------------------------------- host
// `conn` is the local game created by createLocalGame(); its room gets remote players added to it.
export async function startHost(conn, { onStatus, onGuests, code } = {}) {
  const Peer = await loadPeer();
  let tries = 0;
  const guests = new Map(); // DataConnection -> player
  const open = () => new Promise((res, rej) => {
    const peer = new Peer(PREFIX + code, { debug: 0 });
    const fail = (e) => { peer.destroy(); rej(e); };
    peer.once('open', () => { peer.off('error', fail); res(peer); });
    peer.once('error', fail);
  });
  let peer;
  for (;;) {
    try { peer = await open(); break; } catch (e) {
      if (e?.type === 'unavailable-id' && ++tries < 5) { code = makeCode(); continue; }
      throw new Error(e?.type === 'network' || e?.type === 'server-error' ? 'Could not reach the matchmaking server' : (e?.message || 'Hosting failed'));
    }
  }
  const room = conn.room;
  if (room) room.code = code;
  const report = () => onGuests?.(guests.size);

  peer.on('connection', (dc) => {
    let player = null;
    const sock = {
      readyState: 0, local: false,
      send(s) {
        if (sock.readyState !== 1) return;
        try {
          if (dc.dataChannel?.bufferedAmount > MAX_BUFFER && s.startsWith('{"t":"snap"')) return;
          dc.send(s);
        } catch { /* channel closing */ }
      },
    };
    dc.on('open', () => { sock.readyState = 1; });
    dc.on('data', (raw) => {
      let m; try { m = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return; }
      if (!m || typeof m !== 'object') return;
      try {
        if (!player) {
          if (m.t !== 'join') return;
          const r = conn.room;
          if (!r) { sock.send(JSON.stringify({ t: 'error', msg: 'The host has not started yet' })); return; }
          const name = String(m.name || 'Player').replace(/[<>]/g, '').slice(0, 14) || 'Player';
          player = r.addHuman(sock, name, m.team, m.role);
          if (!player) { sock.send(JSON.stringify({ t: 'error', msg: 'This match is full (10 players)' })); setTimeout(() => dc.close(), 300); return; }
          guests.set(dc, player); report();
          sock.send(JSON.stringify({ t: 'welcome', id: player.id, room: code, team: player.team, difficulty: r.diffKey, online: 1, guest: 1 }));
          r.sendSnap(true);
          return;
        }
        if (m.t === 'ping') { player.rtt = Math.max(0, Math.min(1, +m.rtt || 0)); sock.send(JSON.stringify({ t: 'pong', ts: m.ts })); return; }
        // only the host changes match settings; cheats are off for everyone online
        if (m.t === 'join' || m.t === 'difficulty' || m.t === 'mode' || m.t === 'game' || m.t === 'ff' || m.t === 'cheat') return;
        conn.room?.onMessage(player, m);
      } catch (e) { console.error(e); }
    });
    const drop = () => {
      if (sock.readyState === 3) return;
      sock.readyState = 3;
      if (player) { conn.room?.removeHuman(player); guests.delete(dc); report(); }
    };
    dc.on('close', drop);
    dc.on('error', drop);
    dc.peerConnection?.addEventListener?.('connectionstatechange', () => {
      const st = dc.peerConnection?.connectionState;
      if (st === 'failed' || st === 'closed') drop();
    });
  });
  // losing the broker only stops new joins; reconnect quietly
  peer.on('disconnected', () => { if (!peer.destroyed) setTimeout(() => { try { peer.reconnect(); } catch {} }, 1500); });
  peer.on('error', (e) => onStatus?.(e?.type === 'network' ? 'Matchmaking server lost, retrying…' : ''));
  const close = () => { for (const dc of guests.keys()) try { dc.close(); } catch {} peer.destroy(); };
  addEventListener?.('pagehide', close);
  return { code, peer, close, get guests() { return guests.size; } };
}

// ---------------------------------------------------------------- guest
// Returns a socket-like object with the same surface game.js uses for the local game.
export function joinOnline(code, { onStatus } = {}) {
  let dc = null, peer = null, opened = false;
  const conn = {
    readyState: 0, online: true, guest: true, paused: false,
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send(m) { if (conn.readyState === 1) try { dc.send(typeof m === 'string' ? m : JSON.stringify(m)); } catch {} },
    close() { conn.readyState = 3; try { peer?.destroy(); } catch {} },
    setPaused() {}, // the match keeps running for a guest
    room: null,
  };
  const fail = (msg) => {
    if (conn.readyState === 3) return;
    const was = opened;
    conn.readyState = 3;
    try { peer?.destroy(); } catch {}
    if (was) conn.onclose?.(msg); else conn.onerror?.(msg);
  };
  const timeout = setTimeout(() => { if (!opened) fail('Could not reach the host. Check the room code, or the host may be behind a strict firewall.'); }, 15000);
  onStatus?.('Loading network…');
  loadPeer().then((Peer) => {
    if (conn.readyState === 3) return;
    onStatus?.('Finding room ' + code + '…');
    peer = new Peer({ debug: 0 });
    peer.on('open', () => {
      onStatus?.('Connecting to host…');
      dc = peer.connect(PREFIX + code, { serialization: 'raw', reliable: true });
      dc.on('open', () => { opened = true; clearTimeout(timeout); conn.readyState = 1; conn.onopen?.(); });
      dc.on('data', (d) => conn.onmessage?.({ data: d }));
      dc.on('close', () => fail('The host ended the match or the connection dropped.'));
      dc.on('error', () => fail('Connection to the host failed.'));
    });
    peer.on('error', (e) => {
      if (e?.type === 'peer-unavailable') fail('No match found with code ' + code + '.');
      else if (!opened) fail(e?.type === 'network' || e?.type === 'server-error' ? 'Could not reach the matchmaking server.' : 'Connection failed (' + (e?.type || 'error') + ').');
    });
  }).catch((e) => { clearTimeout(timeout); fail(e.message); });
  return conn;
}
