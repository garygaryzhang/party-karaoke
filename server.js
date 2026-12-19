// Party Karaoke server
// - Serves the main screen (/) and the guest page (/join)
// - Keeps the song queue and pushes live updates over WebSocket
// - Searches YouTube (official API if YOUTUBE_API_KEY is set, otherwise no-key search)

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.YOUTUBE_API_KEY || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const STATE_FILE = path.join(__dirname, 'state.json');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || crypto.randomBytes(4).toString('hex');
// When ADMIN_TOKEN is set (e.g. when hosted online), the main screen also needs the key.
const LOCK_HOST = !!process.env.ADMIN_TOKEN;

// ---------------------------------------------------------------- state
let state = { nowPlaying: null, queue: [], history: [], fairRotation: true, blocked: {} };
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  state = { ...state, ...saved };
} catch { /* first run */ }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(STATE_FILE, JSON.stringify(state), () => {});
  }, 300);
}

function advance() {
  if (state.nowPlaying) {
    state.history.unshift({ ...state.nowPlaying, finishedAt: Date.now() });
    state.history = state.history.slice(0, 50);
  }
  state.nowPlaying = state.queue.shift() || null;
  if (state.nowPlaying) state.nowPlaying.startedAt = Date.now();
}

// Fair rotation: a singer's 2nd song goes after everyone's 1st, and so on.
function insertSong(song) {
  if (!state.fairRotation) {
    state.queue.push(song);
    return state.queue.length;
  }
  const counts = {};
  // The person singing right now has already used their turn this round.
  if (state.nowPlaying) counts[state.nowPlaying.clientId] = 1;
  const rounds = state.queue.map((s) => {
    counts[s.clientId] = (counts[s.clientId] || 0) + 1;
    return counts[s.clientId];
  });
  const myRound = (counts[song.clientId] || 0) + 1;
  let idx = rounds.findIndex((r) => r > myRound);
  if (idx === -1) idx = state.queue.length;
  state.queue.splice(idx, 0, song);
  return idx + 1;
}

// ---------------------------------------------------------------- helpers
function lanAddress() {
  const candidates = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) candidates.push(a.address);
    }
  }
  const score = (ip) =>
    ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  candidates.sort((a, b) => score(a) - score(b));
  return candidates[0] || 'localhost';
}

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const host = req.headers.host || '';
  // If the screen opened the app via localhost, give guests the LAN address instead.
  if (!host || /^(localhost|127\.|\[::1\])/.test(host)) return `http://${lanAddress()}:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${host}`;
}

const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);

function parseDuration(iso) {
  // PT4M13S -> 4:13
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '');
  if (!m) return '';
  const h = +m[1] || 0, min = +m[2] || 0, s = +m[3] || 0;
  const mm = h ? String(min).padStart(2, '0') : String(min);
  return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}

// ---------------------------------------------------------------- YouTube search
const searchCache = new Map();

async function searchWithApi(q) {
  const u = new URL('https://www.googleapis.com/youtube/v3/search');
  u.search = new URLSearchParams({
    part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '25', q, key: API_KEY,
  });
  const r = await fetch(u);
  if (!r.ok) throw new Error('YouTube API error ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const data = await r.json();
  const items = (data.items || []).map((it) => ({
    videoId: it.id.videoId,
    title: decodeEntities(it.snippet.title),
    channel: decodeEntities(it.snippet.channelTitle),
    thumb: it.snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${it.id.videoId}/mqdefault.jpg`,
    duration: '',
  }));
  // Fetch durations (cheap: 1 quota unit)
  if (items.length) {
    const v = new URL('https://www.googleapis.com/youtube/v3/videos');
    v.search = new URLSearchParams({ part: 'contentDetails', id: items.map((i) => i.videoId).join(','), key: API_KEY });
    try {
      const vr = await fetch(v);
      if (vr.ok) {
        const vd = await vr.json();
        const map = Object.fromEntries((vd.items || []).map((x) => [x.id, parseDuration(x.contentDetails.duration)]));
        items.forEach((i) => (i.duration = map[i.videoId] || ''));
      }
    } catch { /* durations are optional */ }
  }
  return items;
}

async function searchWithoutKey(q) {
  const u = 'https://www.youtube.com/results?sp=EgIQAQ%253D%253D&search_query=' + encodeURIComponent(q);
  const r = await fetch(u, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
      Cookie: 'CONSENT=YES+1; SOCS=CAI',
    },
  });
  if (!r.ok) throw new Error('YouTube returned ' + r.status);
  const html = await r.text();
  const m = html.match(/var ytInitialData\s*=\s*(\{.+?\});\s*<\/script>/s) || html.match(/ytInitialData"\]\s*=\s*(\{.+?\});/s);
  if (!m) throw new Error('Could not read YouTube search results');
  const data = JSON.parse(m[1]);
  const out = [];
  const seen = new Set();
  (function walk(node) {
    if (!node || typeof node !== 'object' || out.length >= 25) return;
    if (node.videoRenderer && node.videoRenderer.videoId) {
      const v = node.videoRenderer;
      if (!seen.has(v.videoId)) {
        seen.add(v.videoId);
        out.push({
          videoId: v.videoId,
          title: v.title?.runs?.map((x) => x.text).join('') || v.title?.simpleText || '',
          channel: v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || '',
          thumb: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
          duration: v.lengthText?.simpleText || '',
        });
      }
      return;
    }
    for (const k in node) walk(node[k]);
  })(data);
  return out;
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function videoIdFromText(text) {
  const m = String(text).match(/(?:youtu\.be\/|v=|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- Can it play outside YouTube?
// Many music videos are blocked from playing on other websites (YouTube error 150).
// Ask YouTube's embedded player directly before offering a video to guests.
const embedCache = new Map();
const EMBED_URL = PUBLIC_URL || 'http://localhost';

// Videos confirmed blocked by a real player (main screen or a guest's phone). Shared and saved.
const BLOCK_CODES = [100, 101, 150, 152];
function markBlocked(videoId) {
  if (!/^[\w-]{11}$/.test(videoId) || state.blocked[videoId]) return;
  state.blocked[videoId] = Date.now();
  const ids = Object.keys(state.blocked);
  if (ids.length > 3000) ids.sort((a, b) => state.blocked[a] - state.blocked[b]).slice(0, ids.length - 3000).forEach((id) => delete state.blocked[id]);
  save();
}

async function embedStatus(videoId) {
  if (state.blocked[videoId]) return false;
  const c = embedCache.get(videoId);
  if (c && Date.now() - c.t < 6 * 3600 * 1000) return c.ok;
  let ok = null;
  try {
    const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        Origin: 'https://www.youtube.com',
        Referer: 'https://www.youtube.com/embed/' + videoId,
      },
      body: JSON.stringify({
        videoId,
        context: {
          client: { clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: '1.20250101.01.00', hl: 'en', gl: 'US' },
          thirdParty: { embedUrl: EMBED_URL },
        },
        contentCheckOk: true,
        racyCheckOk: true,
      }),
    });
    if (r.ok) {
      const d = await r.json();
      const st = d.playabilityStatus?.status;
      const reason = d.playabilityStatus?.reason || '';
      if (st === 'OK') ok = true;
      else if (st === 'UNPLAYABLE' || st === 'ERROR') ok = false;
      else if (st === 'LOGIN_REQUIRED' && /age/i.test(reason)) ok = false; // age-restricted never plays embedded
      // Anything else (e.g. a bot check on the server) = unknown, so we don't hide good videos.
    }
  } catch { /* unknown */ }
  if (ok !== null) embedCache.set(videoId, { ok, t: Date.now() });
  return ok;
}

async function filterPlayable(results) {
  const statuses = await Promise.all(results.map((r) => embedStatus(r.videoId)));
  const kept = results.filter((r, i) => statuses[i] !== false).slice(0, 15);
  const stats = { ok: 0, blocked: 0, unknown: 0 };
  statuses.forEach((st) => stats[st === true ? 'ok' : st === false ? 'blocked' : 'unknown']++);
  console.log(`Embed check: ${stats.ok} playable, ${stats.blocked} blocked, ${stats.unknown} unknown`);
  kept.forEach((r) => (r.verified = embedCache.get(r.videoId)?.ok === true && embedCache.get(r.videoId)?.real === true));
  return { results: kept, hidden: stats.blocked };
}

async function findAlternative(song) {
  let q = song.title.replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s+/g, ' ').trim() || song.title;
  if (!/karaoke/i.test(q)) q += ' karaoke';
  const results = API_KEY ? await searchWithApi(q) : await searchWithoutKey(q);
  const candidates = results.filter((r) => !song.tried.includes(r.videoId)).slice(0, 8);
  let unknown = null;
  for (const r of candidates) {
    const st = await embedStatus(r.videoId);
    if (st === true) return r;
    if (st === null && !unknown) unknown = r;
  }
  return unknown;
}

// ---------------------------------------------------------------- HTTP
const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/join', (req, res) => res.sendFile(path.join(__dirname, 'public', 'join.html')));

app.get('/api/info', async (req, res) => {
  const joinUrl = baseUrl(req) + '/join';
  const qr = await QRCode.toDataURL(joinUrl, { margin: 1, width: 600, color: { dark: '#000000', light: '#ffffff' } });
  res.json({ joinUrl, qr, searchMode: API_KEY ? 'api' : 'nokey' });
});

app.get('/api/search', async (req, res) => {
  const q = clean(req.query.q, 150);
  if (!q) return res.json({ results: [] });

  // Pasted link? Look it up directly.
  const id = videoIdFromText(q);
  if (id) {
    if ((await embedStatus(id)) === false) {
      return res.status(422).json({ error: "That video's owner doesn't allow it to play outside YouTube. Try a different version." });
    }
    try {
      const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
      const d = r.ok ? await r.json() : {};
      return res.json({ results: [{ videoId: id, title: d.title || 'YouTube video', channel: d.author_name || '', thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, duration: '' }] });
    } catch {
      return res.json({ results: [{ videoId: id, title: 'YouTube video', channel: '', thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, duration: '' }] });
    }
  }

  const key = q.toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) {
    // Re-apply the shared blocklist: someone may have found a blocked video since this was cached.
    const results = hit.data.results.filter((r) => !state.blocked[r.videoId])
      .map((r) => ({ ...r, verified: embedCache.get(r.videoId)?.real === true && embedCache.get(r.videoId)?.ok === true }));
    return res.json({ results, hidden: hit.data.hidden + hit.data.results.length - results.length });
  }
  try {
    const raw = API_KEY ? await searchWithApi(q) : await searchWithoutKey(q);
    const data = await filterPlayable(raw);
    searchCache.set(key, { t: Date.now(), data });
    res.json(data);
  } catch (e) {
    console.error('Search failed:', e.message);
    res.status(502).json({ error: 'Search failed. Try again, or paste a YouTube link instead.' });
  }
});

// ---------------------------------------------------------------- WebSocket
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function viewFor(ws) {
  const strip = (s) => s && {
    id: s.id, videoId: s.videoId, title: s.title, channel: s.channel, thumb: s.thumb,
    duration: s.duration, singer: s.singer, mine: s.clientId === ws.clientId, error: s.error || 0, retry: !!s.retry,
  };
  return {
    type: 'state',
    privileged: !!(ws.isHost || ws.isAdmin),
    state: {
      nowPlaying: strip(state.nowPlaying),
      queue: state.queue.map(strip),
      history: state.history.slice(0, 10).map(strip),
      fairRotation: state.fairRotation,
      singers: new Set([state.nowPlaying, ...state.queue].filter(Boolean).map((s) => s.clientId)).size,
    },
  };
}

function broadcast() {
  save();
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(JSON.stringify(viewFor(ws)));
}

function toHosts(msg) {
  for (const ws of wss.clients) if (ws.readyState === 1 && ws.isHost) ws.send(JSON.stringify(msg));
}

function toSinger(song, text) {
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.clientId === song.clientId) c.send(JSON.stringify({ type: 'toast', text }));
  }
}

// A video refused to play: try up to 2 other versions of the same song, then give up and move on.
async function handlePlaybackError(np, code) {
  if (np.handlingError) return;
  np.handlingError = true;
  np.error = code;
  np.tried = [...(np.tried || []), np.videoId];
  if (BLOCK_CODES.includes(code)) markBlocked(np.videoId);
  console.log(`Video ${np.videoId} "${np.title}" failed with YouTube error ${code}`);

  let alt = null;
  if (np.tried.length <= 2) {
    try { alt = await findAlternative(np); } catch (e) { console.log('Alternative search failed:', e.message); }
  }
  if (state.nowPlaying !== np) return; // someone skipped meanwhile

  if (alt) {
    console.log(`  -> trying another version: ${alt.videoId} "${alt.title}"`);
    state.history.unshift({ ...np, finishedAt: Date.now() });
    state.history = state.history.slice(0, 50);
    state.nowPlaying = {
      ...np, id: crypto.randomUUID(), videoId: alt.videoId, title: clean(alt.title) || np.title,
      channel: clean(alt.channel, 80), thumb: `https://i.ytimg.com/vi/${alt.videoId}/mqdefault.jpg`,
      duration: clean(alt.duration, 10), retry: true, error: 0, handlingError: false, startedAt: Date.now(),
    };
    toSinger(np, "Your first version couldn't play on the big screen, so we found another one 🎤");
  } else {
    toSinger(np, `"${np.title.slice(0, 40)}" couldn't play on the big screen (error ${code}). Try adding a different version!`);
    advance();
  }
  broadcast();
}

wss.on('connection', (ws) => {
  ws.clientId = null;
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const priv = ws.isHost || ws.isAdmin;
    const reply = (obj) => ws.send(JSON.stringify(obj));

    switch (m.type) {
      case 'hello':
        ws.isAdmin = !!m.admin && m.admin === ADMIN_TOKEN;
        ws.isHost = m.role === 'host' && (!LOCK_HOST || ws.isAdmin);
        if (m.role === 'host' && !ws.isHost) reply({ type: 'needKey' });
        if (ws.isHost) console.log(`[screen] connected: ${clean(m.ua, 300)}`);
        ws.clientId = clean(m.clientId, 64) || null;
        reply(viewFor(ws));
        break;

      case 'add': {
        const s = m.song || {};
        if (!/^[\w-]{11}$/.test(s.videoId || '')) return reply({ type: 'toast', text: 'Invalid video' });
        if (!ws.clientId) return;
        const singer = clean(m.singer, 30) || 'Guest';
        const dup = state.queue.find((x) => x.videoId === s.videoId);
        if (dup) return reply({ type: 'toast', text: `Already in the queue (${dup.singer})` });
        const song = {
          id: crypto.randomUUID(), videoId: s.videoId, title: clean(s.title) || 'Untitled', channel: clean(s.channel, 80),
          thumb: `https://i.ytimg.com/vi/${s.videoId}/mqdefault.jpg`, duration: clean(s.duration, 10),
          singer, clientId: ws.clientId, addedAt: Date.now(),
        };
        let pos = insertSong(song);
        if (!state.nowPlaying) { advance(); pos = 0; }
        reply({ type: 'toast', text: pos === 0 ? "Added! You're up now 🎤" : `Added! You're #${pos} in line` });
        broadcast();
        break;
      }

      case 'remove': {
        const i = state.queue.findIndex((x) => x.id === m.id);
        if (i === -1) return;
        if (!priv && state.queue[i].clientId !== ws.clientId) return;
        state.queue.splice(i, 1);
        broadcast();
        break;
      }

      case 'skip': {
        const np = state.nowPlaying;
        if (!np || np.id !== m.id) return;
        if (!priv && np.clientId !== ws.clientId) return;
        advance();
        broadcast();
        break;
      }

      case 'checked': {
        // A guest's phone tested a search result in a real YouTube player.
        const vid = String(m.videoId || '');
        if (!/^[\w-]{11}$/.test(vid)) return;
        if (m.ok === true) embedCache.set(vid, { ok: true, real: true, t: Date.now() });
        else if (m.ok === false && BLOCK_CODES.includes(Number(m.code))) {
          console.log(`Phone check: ${vid} blocked (error ${m.code}), hiding it from searches`);
          markBlocked(vid);
        }
        break;
      }

      case 'log':
        if (ws.isHost) console.log(`[screen] ${clean(m.msg, 300)}`);
        break;

      case 'ended':
      case 'error': {
        if (!ws.isHost || !state.nowPlaying || state.nowPlaying.id !== m.id) return;
        if (m.type === 'ended') {
          const secs = Math.round((Date.now() - (state.nowPlaying.startedAt || Date.now())) / 1000);
          if (secs < 15) {
            console.log(`Ignored "ended" for ${state.nowPlaying.videoId} only ${secs}s after it started`);
            return;
          }
          console.log(`Song ended: ${state.nowPlaying.videoId} "${state.nowPlaying.title}" after ${secs}s (incl. 6s intro)`);
        }
        if (m.type === 'error') { handlePlaybackError(state.nowPlaying, Number(m.code) || 0); break; }
        advance();
        broadcast();
        break;
      }

      case 'playNext': {
        if (!priv) return;
        const i = state.queue.findIndex((x) => x.id === m.id);
        if (i > 0) { state.queue.unshift(state.queue.splice(i, 1)[0]); broadcast(); }
        break;
      }

      case 'fairRotation':
        if (!priv) return;
        state.fairRotation = !!m.value;
        broadcast();
        break;

      case 'clear':
        if (!priv) return;
        state.queue = [];
        broadcast();
        break;

      case 'control': {
        const np = state.nowPlaying;
        if (!priv && !(np && np.clientId === ws.clientId)) return;
        if (['toggle', 'restart'].includes(m.action)) toHosts({ type: 'control', action: m.action });
        break;
      }
    }
  });
});

// Keep connections alive behind proxies / sleepy Wi-Fi
setInterval(() => {
  for (const ws of wss.clients) if (ws.readyState === 1) ws.ping();
}, 25000);

server.listen(PORT, '0.0.0.0', () => {
  const lan = PUBLIC_URL || `http://${lanAddress()}:${PORT}`;
  console.log('\n🎤  Party Karaoke is running!\n');
  // Hosted (ADMIN_TOKEN set): never print the key, since hosting logs may be seen by others.
  const keyHint = LOCK_HOST ? '?admin=<your ADMIN_TOKEN>' : '';
  console.log(`   Main screen (open on iPad / TV):  ${lan}/${keyHint}`);
  console.log(`   Guests join at:                   ${lan}/join`);
  console.log(`   Your remote control (keep private): ${lan}/join?admin=${LOCK_HOST ? '<your ADMIN_TOKEN>' : ADMIN_TOKEN}`);
  console.log(`   Search mode: ${API_KEY ? 'YouTube Data API' : 'no API key (set YOUTUBE_API_KEY for the most reliable search)'}\n`);
});
