const express = require('express');
const crypto = require('crypto');
const path = require('path');

const { PLAYFAB_TITLE_ID, PLAYFAB_SECRET, ADMIN_PASSWORD, PORT = 3000 } = process.env;
if (!PLAYFAB_TITLE_ID || !PLAYFAB_SECRET || !ADMIN_PASSWORD) {
  console.error('Zet PLAYFAB_TITLE_ID, PLAYFAB_SECRET en ADMIN_PASSWORD in .env');
  process.exit(1);
}

async function playfab(endpoint, body) {
  const r = await fetch(`https://${PLAYFAB_TITLE_ID}.playfabapi.com/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-SecretKey': PLAYFAB_SECRET },
    body: JSON.stringify(body),
  });
  const json = await r.json();
  if (!r.ok) throw new Error(json.errorMessage || 'PlayFab-fout');
  return json.data;
}

const players = new Map();     // id -> { id, name, room, muted, banned, kick, seen }
const tickets = new Map();     // sessionTicket -> { id, until }
const closedRooms = new Map(); // kamer -> gesloten tot (ms)

async function loadPlayer(id, name) {
  const [bans, data] = await Promise.all([
    playfab('Server/GetUserBans', { PlayFabId: id }),
    playfab('Server/GetUserReadOnlyData', { PlayFabId: id, Keys: ['Muted'] }),
  ]);
  const p = {
    id, name,
    banned: (bans.BanData || []).some(b => b.Active),
    muted: data.Data?.Muted?.Value === 'true',
  };
  players.set(id, p);
  return p;
}

const app = express();
app.use(express.json({ limit: '10kb' }));
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(400).json({ error: e.message }));

// Wordt elke 5 seconden door de game aangeroepen
app.post('/game/heartbeat', wrap(async (req, res) => {
  const { ticket, room } = req.body || {};
  if (typeof ticket !== 'string') return res.status(400).json({ error: 'Geen ticket' });

  let session = tickets.get(ticket);
  if (!session || session.until < Date.now()) {
    const auth = await playfab('Server/AuthenticateSessionTicket', { SessionTicket: ticket });
    const info = auth.UserInfo;
    await loadPlayer(info.PlayFabId, info.TitleInfo?.DisplayName || info.PlayFabId);
    session = { id: info.PlayFabId, until: Date.now() + 5 * 60000 };
    tickets.set(ticket, session);
  }
  const p = players.get(session.id);
  p.room = String(room || '').slice(0, 100);
  p.seen = Date.now();
  const leave = p.banned || p.kick || (closedRooms.get(p.room) || 0) > Date.now();
  p.kick = false;
  res.json({ muted: p.muted, banned: p.banned, leave });
}));

// Alles onder dit punt is alleen voor jou
const hash = s => crypto.createHash('sha256').update(s).digest();
let fails = 0;
setInterval(() => (fails = 0), 60000);
app.use((req, res, next) => {
  const pass = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64')
    .toString().split(':').slice(1).join(':');
  if (fails < 20 && crypto.timingSafeEqual(hash(pass), hash(ADMIN_PASSWORD))) return next();
  if (pass) fails++;
  res.set('WWW-Authenticate', 'Basic realm="Dashboard"').status(401).send('Inloggen vereist');
});
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/state', (req, res) => {
  const online = [...players.values()].filter(p => Date.now() - p.seen < 15000);
  res.json(online);
});

app.post('/api/find', wrap(async (req, res) => {
  const q = String(req.body.query || '').trim();
  let info;
  try {
    info = (await playfab('Admin/GetUserAccountInfo', { TitleDisplayName: q })).UserInfo;
  } catch {
    info = (await playfab('Admin/GetUserAccountInfo', { PlayFabId: q })).UserInfo;
  }
  const p = await loadPlayer(info.PlayFabId, info.TitleInfo?.DisplayName || info.PlayFabId);
  res.json({ ...players.get(p.id) });
}));

app.post('/api/action', wrap(async (req, res) => {
  const { action, id, room, hours, reason } = req.body;
  if (action === 'close') {
    closedRooms.set(room, Date.now() + 10 * 60000);
    return res.json({ ok: true });
  }
  const p = players.get(id) || await loadPlayer(id, id);
  if (action === 'mute' || action === 'unmute') {
    const muted = action === 'mute';
    await playfab('Server/UpdateUserReadOnlyData', { PlayFabId: id, Data: { Muted: String(muted) } });
    p.muted = muted;
  } else if (action === 'kick') {
    p.kick = true;
  } else if (action === 'ban') {
    const ban = { PlayFabId: id, Reason: String(reason || 'Geen reden').slice(0, 140) };
    if (Number(hours) > 0) ban.DurationInHours = Math.ceil(Number(hours));
    await playfab('Server/BanUsers', { Bans: [ban] });
    p.banned = true;
  } else if (action === 'unban') {
    await playfab('Server/RevokeAllBansForUser', { PlayFabId: id });
    p.banned = false;
  } else {
    return res.status(400).json({ error: 'Onbekende actie' });
  }
  res.json({ ok: true });
}));

// Tijdelijke bans lopen vanzelf af: regelmatig opnieuw ophalen
setInterval(() => tickets.clear(), 10 * 60000);
app.listen(PORT, () => console.log(`Dashboard op http://localhost:${PORT}`));
