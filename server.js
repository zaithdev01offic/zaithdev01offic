// Dust Arena online server (v3.6) - oda rölesi + HESAP SİSTEMİ + geç katılana maç başlatma
// Node.js 18+ | npm install ws | npm start
// Hesap verileri DATA_DIR/accounts.json dosyasında tutulur (varsayılan: ./data).
// ÖNEMLİ: Barındırma servisinde bu klasörün kalıcı (silinmeyen) bir diskte olduğundan emin ol.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');
const crypto = require('crypto');

const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 11318);
const MAX_PLAYERS = 10, MAX_MAP = 19;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'accounts.json');
const MAX_DATA = 300 * 1024;
const TOKEN_DAYS = 60;
const rooms = new Map();
const clients = new Map();

/* ---------------- hesap deposu ---------------- */
let DB = { accounts: {}, tokens: {}, codeClaims: {}, charClaims: {} };
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
try { if (fs.existsSync(DB_FILE)) DB = Object.assign(DB, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { console.error('Hesap dosyası okunamadı:', e.message); }
DB.codeClaims = DB.codeClaims || {};
DB.charClaims = DB.charClaims || {};
let saveTimer = null;
function writeDB() { try { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(DB)); fs.renameSync(tmp, DB_FILE); } catch (e) { console.error('Hesap dosyası yazılamadı:', e.message); } }
function saveDB() { if (saveTimer) return; saveTimer = setTimeout(() => { saveTimer = null; writeDB(); }, 1500); }
process.on('SIGTERM', () => { writeDB(); process.exit(0); });
process.on('SIGINT', () => { writeDB(); process.exit(0); });

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, (e, k) => e ? rej(e) : res(k.toString('hex'))));
function safeEq(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function newToken(email) {
  const tok = crypto.randomBytes(32).toString('hex');
  DB.tokens[sha(tok)] = { e: email, x: Date.now() + TOKEN_DAYS * 864e5 };
  saveDB(); return tok;
}
function tokenEmail(tok) {
  if (typeof tok !== 'string' || tok.length < 20 || tok.length > 80) return null;
  const k = sha(tok), t = DB.tokens[k]; if (!t) return null;
  if (t.x < Date.now() || !DB.accounts[t.e]) { delete DB.tokens[k]; saveDB(); return null; }
  t.x = Date.now() + TOKEN_DAYS * 864e5; return t.e;
}
const attempts = new Map();
function tooMany(key) { const now = Date.now(), a = (attempts.get(key) || []).filter(t => now - t < 600000); attempts.set(key, a); return a.length >= 8; }
function addAttempt(key) { const a = attempts.get(key) || []; a.push(Date.now()); attempts.set(key, a); }
setInterval(() => { const now = Date.now(); for (const [k, a] of attempts) { const f = a.filter(t => now - t < 600000); f.length ? attempts.set(k, f) : attempts.delete(k); } for (const k in DB.tokens) if (DB.tokens[k].x < now) delete DB.tokens[k]; }, 600000);

const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,200}\.[^@\s]{2,20}$/;
// Kullanıcı adları Unicode uyumlu ve büyük/küçük harf duyarsız karşılaştırılır.
const usernameKey = value => String(value == null ? '' : value).normalize('NFKC').trim().toLowerCase();
function ensureFriendState(account) {
  if (!Array.isArray(account.friends)) account.friends = [];
  if (!Array.isArray(account.friendRequestsIn)) account.friendRequestsIn = [];
  if (!Array.isArray(account.friendRequestsOut)) account.friendRequestsOut = [];
  return account;
}
function findAccountEmailByUsername(username) {
  const key = usernameKey(username);
  if (!key) return null;
  for (const email of Object.keys(DB.accounts)) {
    const account = DB.accounts[email];
    if (account && usernameKey(account.u) === key) return email;
  }
  return null;
}
function cleanEmailRefs(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter(e => typeof e === 'string' && DB.accounts[e]))].slice(0, 100);
}
function validData(d) {
  if (typeof d !== 'string' || d.length > MAX_DATA) return false;
  try {
    const o = JSON.parse(d); if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    const ks = Object.keys(o); if (ks.length > 80) return false;
    for (const k of ks) if (typeof o[k] !== 'string' || k.length > 60) return false;
    return true;
  } catch { return false; }
}


/* ---------------- sunucu kontrollü kasa sistemi ----------------
   Ödüller yalnızca kozmetiktir, her ödül hesap başına bir kez verilir.
   Ödülün mağaza değeri hiçbir koşulda açılan kasanın fiyatını aşamaz.
*/
const CASE_SAVE_KEY = 'csc_classic_v2_settings';
const CASE_CONFIG = {
  dust:  { price: 500,  rewards: ['DA_CASE_USP_SAND', 'DA_CASE_GLOCK_ICE', 'DA_CASE_P228_COBALT'] },
  ops:   { price: 1000, rewards: ['DA_CASE_MP5_VENOM', 'DA_CASE_MAC10_SAND', 'DA_CASE_UMP_REDLINE'] },
  elite: { price: 1500, rewards: ['DA_CASE_AK47_CARBON', 'DA_CASE_M4A1_ARCTIC', 'DA_CASE_GALIL_JADE'] },
  relic: { price: 2000, rewards: ['DA_CASE_FAMAS_NIGHT', 'DA_CASE_AUG_SOLAR', 'DA_CASE_SG552_VIOLET'] }
};
const CASE_REWARD_INFO = {
  DA_CASE_USP_SAND:       { name: 'USP • KUM KAMUFLAJI', value: 150 },
  DA_CASE_GLOCK_ICE:      { name: 'GLOCK-18 • BUZ HATTI', value: 280 },
  DA_CASE_P228_COBALT:    { name: 'P228 • KOBALT', value: 450 },
  DA_CASE_MP5_VENOM:      { name: 'MP5 • VENOM', value: 300 },
  DA_CASE_MAC10_SAND:     { name: 'MAC-10 • ÇÖL', value: 550 },
  DA_CASE_UMP_REDLINE:    { name: 'UMP-45 • KIRMIZI HAT', value: 900 },
  DA_CASE_AK47_CARBON:    { name: 'AK-47 • KARBON', value: 450 },
  DA_CASE_M4A1_ARCTIC:    { name: 'M4A1 • ARCTIC', value: 850 },
  DA_CASE_GALIL_JADE:     { name: 'GALIL • YEŞİM', value: 1350 },
  DA_CASE_FAMAS_NIGHT:    { name: 'FAMAS • GECE', value: 600 },
  DA_CASE_AUG_SOLAR:      { name: 'AUG • SOLAR', value: 1200 },
  DA_CASE_SG552_VIOLET:   { name: 'SG-552 • AMETİST', value: 1800 },
  DA27_0_KAR_FROSTFANG:   { name: 'KARAMBİT • FROSTFANG', value: 2000 },
  DA400_KAR_27:           { name: 'KARAMBİT • SAF ALTIN', value: 2000 },
  DA400_KAR_28:           { name: 'KARAMBİT • ALTIN EJDERHA', value: 2000 }
};

// Nadir düşüş: yalnızca en pahalı kutuda (USTA KUTUSU) ~%2 ihtimalle efsane karambit.
const RARE_DROP_CRATE = 'relic';
const RARE_DROP_CHANCE = 0.02;
const RARE_DROPS = [
  { id: 'DA27_0_KAR_FROSTFANG', w: 50 },
  { id: 'DA400_KAR_27', w: 30 },
  { id: 'DA400_KAR_28', w: 20 }
];
// Sunucu açılışında ödül havuzlarının kasa fiyat sınırını aşmadığını doğrula.
for (const [crateId, crate] of Object.entries(CASE_CONFIG)) {
  for (const rewardId of crate.rewards) {
    const reward = CASE_REWARD_INFO[rewardId];
    if (!reward || reward.value > crate.price) {
      throw new Error(`Kasa ödül değeri kasa fiyatını aşıyor: ${crateId}/${rewardId}`);
    }
  }
}
for (const d of RARE_DROPS) {
  const info = CASE_REWARD_INFO[d.id];
  if (!info || info.value > CASE_CONFIG[RARE_DROP_CRATE].price) {
    throw new Error(`Nadir kasa ödülü geçersiz: ${d.id}`);
  }
}


/* ---------------- tek kullanımlık promosyon kodları (v3.6) ----------------
   Kodlar rastgele üretilmiştir, tahmin edilemez. Her kod TÜM OYUN genelinde
   yalnızca bir hesaba verilir; sunucuda yalnızca sha256 hali saklanır.
   500000 COIN : VLK9-72XQ-MZPA
   50000  COIN : TR4M-8QZ6-KD19
   1000   COIN : FJ83-HB62-XW47
   500    COIN : CQ59-YD28-NL76
*/
const CREATOR_CODES = {
  [sha('VLK9-72XQ-MZPA')]: { coin: 500000, msg: '500000 COIN hesabına eklendi!' },
  [sha('TR4M-8QZ6-KD19')]: { coin: 50000,  msg: '50000 COIN hesabına eklendi!' },
  [sha('FJ83-HB62-XW47')]: { coin: 1000,   msg: '1000 COIN hesabına eklendi!' },
  [sha('CQ59-YD28-NL76')]: { coin: 500,    msg: '500 COIN hesabına eklendi!' },
  [sha('DUST200')]:       { coin: 200,    msg: '200 COIN hesabına eklendi!' },
  [sha('DUST300')]:       { coin: 300,    msg: '300 COIN hesabına eklendi!' },
  [sha('DUST2000')]:      { coin: 2000,   msg: '2000 COIN hesabına eklendi!' },
  // Karakter kodu: her hesap bir kez kullanabilir (tüm oyun genelinde tek değil).
  [sha('GOLD-PADISAH')]: { coin: 0, char: 'ALTIN IMPARATOR', msg: '👑 ALTIN İMPARATOR karakteri hesabına eklendi!' },
};
async function redeemCreatorCode(ws, rid, token, rawCode) {
  const email = tokenEmail(token);
  if (!email) return reply(ws, rid, { ok: false, expired: true, msg: 'Kod kullanmak için hesabına giriş yap.' });
  const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '').slice(0, 32);
  if (!code) return reply(ws, rid, { ok: false, msg: 'Bir kod yaz.' });
  const codeHash = sha(code), reward = CREATOR_CODES[codeHash];
  if (!reward) return reply(ws, rid, { ok: false, msg: 'Geçersiz kod.' });
  if (reward.char) {
    const ck = codeHash + '|' + email;
    if (DB.charClaims[ck]) return reply(ws, rid, { ok: false, msg: 'Bu kodu bu hesapta zaten kullandın.' });
  } else if (DB.codeClaims[codeHash + '|' + email] || DB.codeClaims[codeHash + '|' + email + '|v2']) {
    return reply(ws, rid, { ok: false, msg: 'Bu kodu bu hesapta zaten kullandın. Her kod hesap başına bir kez.' });
  }
  const account = DB.accounts[email];
  let data = {}; try { data = JSON.parse(account.d || '{}') || {}; } catch { data = {}; }
  const saveKey = 'csc_classic_v2_settings';
  let settings = {}; try { settings = JSON.parse(data[saveKey] || '{}') || {}; } catch { settings = {}; }
  settings.COINS = Math.max(0, Math.floor(Number(settings.COINS) || 0)) + (reward.coin || 0);
  if (reward.char) {
    const gi = 31;
    settings.OWNED_CHARS_CT = [...new Set([...(Array.isArray(settings.OWNED_CHARS_CT) ? settings.OWNED_CHARS_CT : [0]), gi])];
    settings.OWNED_CHARS_T = [...new Set([...(Array.isArray(settings.OWNED_CHARS_T) ? settings.OWNED_CHARS_T : [0]), gi])];
  }
  data[saveKey] = JSON.stringify(settings);
  account.d = JSON.stringify(data); account.ts = Date.now();
  if (reward.char) { DB.charClaims[codeHash + '|' + email] = { email, at: account.ts }; }
  else { DB.codeClaims[codeHash + '|' + email] = { email, at: account.ts }; }
  saveDB(); writeDB();
  return reply(ws, rid, { ok: true, coin: reward.coin || 0, msg: reward.msg, char: reward.char || null, ts: account.ts });
}

/* ---------------- http / ws ---------------- */
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: clients.size, accounts: Object.keys(DB.accounts).length }));
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Dust Arena multiplayer relay is online. Friends + server crates v3.6 active.');
});
const wss = new WebSocketServer({ server, maxPayload: 400 * 1024 });

const num = (v, lo, hi, d = 0) => { v = Number(v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
const str = (v, n, d = '') => String(v == null ? d : v).slice(0, n);
const send = (ws, o) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
const reply = (ws, rid, o) => send(ws, Object.assign({ type: 'acc', rid }, o));
const roomSummary = r => ({ id: r.id, name: r.name, map: r.map, mapName: 'Harita ' + (r.map + 1), players: r.players.size, maxPlayers: MAX_PLAYERS });
const list = ws => send(ws, { type: 'rooms', rooms: [...rooms.values()].map(roomSummary) });

async function handleAccount(ws, c, m, ip) {
  const rid = m.rid | 0, act = m.action;
  const email = String(m.email || '').trim().toLowerCase().slice(0, 254);

  // Arkadaş sistemi: kimlik her istekte sunucu token'ından doğrulanır.
  if (act.startsWith('acc_friend_')) {
    const meEmail = tokenEmail(m.token);
    if (!meEmail) return reply(ws, rid, { ok: false, expired: true, msg: 'Arkadaşların için hesabına giriş yapmalısın.' });
    const me = ensureFriendState(DB.accounts[meEmail]);
    me.friends = cleanEmailRefs(me.friends);
    me.friendRequestsIn = cleanEmailRefs(me.friendRequestsIn);
    me.friendRequestsOut = cleanEmailRefs(me.friendRequestsOut);
    const targetName = String(m.username || m.target || '').normalize('NFKC').trim().slice(0, 32);
    const targetEmail = targetName ? findAccountEmailByUsername(targetName) : null;
    const target = targetEmail && targetEmail !== meEmail ? ensureFriendState(DB.accounts[targetEmail]) : null;
    const finish = result => { saveDB(); writeDB(); return reply(ws, rid, result); };
    const addUnique = (arr, value) => { if (!arr.includes(value) && arr.length < 100) arr.push(value); };
    const removeValue = (arr, value) => { let i; while ((i = arr.indexOf(value)) >= 0) arr.splice(i, 1); };
    const friendNames = arr => arr.map(e => DB.accounts[e] && DB.accounts[e].u).filter(Boolean);

    if (act === 'acc_friend_list') {
      return reply(ws, rid, { ok: true, friends: friendNames(me.friends), incoming: friendNames(me.friendRequestsIn), outgoing: friendNames(me.friendRequestsOut) });
    }
    if (!targetEmail) return reply(ws, rid, { ok: false, msg: targetName ? 'Bu kullanıcı adıyla kayıtlı oyuncu bulunamadı.' : 'Bir kullanıcı adı yaz.' });
    if (!target) return reply(ws, rid, { ok: false, msg: 'Kendini arkadaş olarak ekleyemezsin.' });
    target.friends = cleanEmailRefs(target.friends);
    target.friendRequestsIn = cleanEmailRefs(target.friendRequestsIn);
    target.friendRequestsOut = cleanEmailRefs(target.friendRequestsOut);

    if (act === 'acc_friend_add') {
      if (me.friends.includes(targetEmail)) return reply(ws, rid, { ok: false, msg: 'Bu oyuncu zaten arkadaş listenizde.' });
      // Karşı taraf önceden istek gönderdiyse karşılıklı istek otomatik kabul edilir.
      if (me.friendRequestsIn.includes(targetEmail)) {
        removeValue(me.friendRequestsIn, targetEmail); removeValue(target.friendRequestsOut, meEmail);
        addUnique(me.friends, targetEmail); addUnique(target.friends, meEmail);
        return finish({ ok: true, accepted: true, msg: target.u + ' artık arkadaşın.' });
      }
      if (me.friendRequestsOut.includes(targetEmail)) return reply(ws, rid, { ok: true, requested: true, msg: 'Arkadaşlık isteğin zaten gönderilmiş.' });
      addUnique(me.friendRequestsOut, targetEmail); addUnique(target.friendRequestsIn, meEmail);
      return finish({ ok: true, requested: true, msg: target.u + ' adlı oyuncuya arkadaşlık isteği gönderildi.' });
    }
    if (act === 'acc_friend_accept') {
      if (!me.friendRequestsIn.includes(targetEmail)) return reply(ws, rid, { ok: false, msg: 'Bu oyuncudan bekleyen bir arkadaşlık isteği yok.' });
      removeValue(me.friendRequestsIn, targetEmail); removeValue(target.friendRequestsOut, meEmail);
      addUnique(me.friends, targetEmail); addUnique(target.friends, meEmail);
      return finish({ ok: true, msg: target.u + ' arkadaş listene eklendi.' });
    }
    if (act === 'acc_friend_decline') {
      if (!me.friendRequestsIn.includes(targetEmail)) return reply(ws, rid, { ok: false, msg: 'Bekleyen bir arkadaşlık isteği bulunamadı.' });
      removeValue(me.friendRequestsIn, targetEmail); removeValue(target.friendRequestsOut, meEmail);
      return finish({ ok: true, msg: target.u + ' adlı oyuncunun isteği reddedildi.' });
    }
    if (act === 'acc_friend_remove') {
      if (!me.friends.includes(targetEmail)) return reply(ws, rid, { ok: false, msg: 'Bu oyuncu arkadaş listende değil.' });
      removeValue(me.friends, targetEmail);
      return finish({ ok: true, msg: target.u + ' arkadaş listenden çıkarıldı.' });
    }
  }

  if (act === 'acc_register') {
    const pw = String(m.password || ''), un = String(m.username || '').normalize('NFKC').trim();
    if (tooMany('r|' + ip)) return reply(ws, rid, { ok: false, msg: 'Çok fazla deneme. 10 dakika sonra tekrar dene.' });
    addAttempt('r|' + ip);
    if (!EMAIL_RE.test(email)) return reply(ws, rid, { ok: false, msg: 'Geçerli bir e-posta yaz.' });
    if (pw.length < 6 || pw.length > 100) return reply(ws, rid, { ok: false, msg: 'Şifre 6-100 karakter olmalı.' });
    if (!/^[\p{L}\p{N} _\-\.]{3,16}$/u.test(un)) return reply(ws, rid, { ok: false, msg: 'Kullanıcı adı 3-16 karakter (harf, rakam, boşluk, _ - .).' });
    if (DB.accounts[email]) return reply(ws, rid, { ok: false, msg: 'Bu e-posta zaten kayıtlı. Giriş yap.' });
    const lu = un.toLowerCase();
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = await scrypt(pw, salt);
    // scrypt asenkron çalıştığı için aynı anda gelen kayıtları tekrar denetle.
    if (DB.accounts[email]) return reply(ws, rid, { ok: false, msg: 'Bu e-posta zaten kayıtlı. Giriş yap.' });
    for (const k in DB.accounts) if (usernameKey(DB.accounts[k] && DB.accounts[k].u) === lu) return reply(ws, rid, { ok: false, msg: 'Bu kullanıcı adı alınmış. Her kullanıcı adı yalnızca bir hesapta kullanılabilir.' });
    const data = validData(m.data) ? m.data : '{}';
    const ts = Date.now();
    DB.accounts[email] = ensureFriendState({ u: un, salt, h: passwordHash, c: ts, ts, d: data });
    const token = newToken(email); saveDB();
    return reply(ws, rid, { ok: true, token, user: un, ts, data: null });
  }

  if (act === 'acc_login') {
    const pw = String(m.password || ''), key = 'l|' + ip + '|' + email;
    if (tooMany(key)) return reply(ws, rid, { ok: false, msg: 'Çok fazla yanlış deneme. 10 dakika sonra tekrar dene.' });
    const a = DB.accounts[email];
    if (!a) { addAttempt(key); return reply(ws, rid, { ok: false, msg: 'E-posta veya şifre yanlış.' }); }
    const h = await scrypt(pw, a.salt);
    if (!safeEq(h, a.h)) { addAttempt(key); return reply(ws, rid, { ok: false, msg: 'E-posta veya şifre yanlış.' }); }
    const token = newToken(email);
    return reply(ws, rid, { ok: true, token, user: a.u, ts: a.ts, data: a.d });
  }

  if (act === 'acc_resume') {
    const e = tokenEmail(m.token); if (!e) return reply(ws, rid, { ok: false, expired: true, msg: 'Oturum süresi doldu, tekrar giriş yap.' });
    const a = DB.accounts[e];
    return reply(ws, rid, { ok: true, user: a.u, ts: a.ts, data: m.light ? null : a.d });
  }

  if (act === 'acc_crate_open') {
    const e = tokenEmail(m.token);
    if (!e) return reply(ws, rid, { ok: false, expired: true, msg: 'Kasa açmak için hesabına giriş yapmalısın.' });
    const crateId = String(m.crate || '');
    const crate = CASE_CONFIG[crateId];
    if (!crate) return reply(ws, rid, { ok: false, msg: 'Geçersiz kasa.' });
    if (tradeByEmail.has(e))
      return reply(ws, rid, { ok: false, msg: 'Takas sürüyor. Bitince kutu açabilirsin.' });

    const account = DB.accounts[e];
    let data = {}; try { data = JSON.parse(account.d || '{}') || {}; } catch { data = {}; }
    let settings = {}; try { settings = JSON.parse(data[CASE_SAVE_KEY] || '{}') || {}; } catch { settings = {}; }
    const balance = Math.max(0, Math.floor(Number(settings.COINS) || 0));
    if (balance < crate.price) return reply(ws, rid, { ok: false, msg: 'Yetersiz COIN. Gerekli: ' + crate.price });

    const owned = Array.isArray(settings.OWNED_SKINS) ? settings.OWNED_SKINS.filter(x => typeof x === 'string') : [];
    const claims = Array.isArray(account.caseClaims) ? account.caseClaims.filter(x => typeof x === 'string') : [];
    const available = crate.rewards.filter(id => CASE_REWARD_INFO[id] && CASE_REWARD_INFO[id].value <= crate.price && !owned.includes(id) && !claims.includes(id));
    if (!available.length) return reply(ws, rid, { ok: false, msg: 'Bu kasadaki tüm ödüllere zaten sahipsin. Tekrar açarak COIN harcayamazsın.' });

    let rewardId = null;
    if (crateId === RARE_DROP_CRATE && Math.random() < RARE_DROP_CHANCE) {
      const rareAvail = RARE_DROPS.filter(d => { const info = CASE_REWARD_INFO[d.id]; return info && info.value <= crate.price && !owned.includes(d.id) && !claims.includes(d.id); });
      if (rareAvail.length) {
        const tot = rareAvail.reduce((a, d) => a + d.w, 0); let t = Math.random() * tot;
        rewardId = rareAvail[rareAvail.length - 1].id;
        for (const d of rareAvail) { t -= d.w; if (t < 0) { rewardId = d.id; break; } }
      }
    }
    if (!rewardId) rewardId = available[crypto.randomInt(available.length)];
    const reward = CASE_REWARD_INFO[rewardId];
    settings.COINS = balance - crate.price;
    settings.OWNED_SKINS = [...new Set([...owned, rewardId])];
    account.caseClaims = [...new Set([...claims, rewardId])];
    data[CASE_SAVE_KEY] = JSON.stringify(settings);
    account.d = JSON.stringify(data);
    account.ts = Date.now();
    // Eski istemci kaydı, satın almanın ardından bakiyeyi/ödülü geri alamaz.
    tradeLock.set(e, Date.now() + TRADE_LOCK_MS);
    saveDB(); writeDB();
    return reply(ws, rid, { ok: true, crate: crateId, price: crate.price, balance: settings.COINS,
      reward: { id: rewardId, name: reward.name, value: reward.value }, ts: account.ts });
  }

  if (act === 'acc_save') {
    const e = tokenEmail(m.token); if (!e) return reply(ws, rid, { ok: false, expired: true, msg: 'Oturum süresi doldu.' });
    if (!validData(m.data)) return reply(ws, rid, { ok: false, msg: 'Geçersiz veri.' });
    if (tradeByEmail.has(e) || (tradeLock.get(e) || 0) > Date.now()) return reply(ws, rid, { ok: false, msg: 'Takas sürüyor, kayıt birazdan yapılacak.' });
    const a = DB.accounts[e];
    // Kasa ödülleri istemci eski kayıt gönderse de hesapta kalır.
    let incoming = {}; try { incoming = JSON.parse(m.data) || {}; } catch { incoming = {}; }
    const claims = Array.isArray(a.caseClaims) ? a.caseClaims.filter(x => typeof x === 'string' && CASE_REWARD_INFO[x]) : [];
    if (claims.length) {
      let settings = {}; try { settings = JSON.parse(incoming[CASE_SAVE_KEY] || '{}') || {}; } catch { settings = {}; }
      const owned = Array.isArray(settings.OWNED_SKINS) ? settings.OWNED_SKINS.filter(x => typeof x === 'string') : [];
      settings.OWNED_SKINS = [...new Set([...owned, ...claims])].slice(0, 1200);
      incoming[CASE_SAVE_KEY] = JSON.stringify(settings);
    }
    a.d = JSON.stringify(incoming); a.ts = Date.now(); saveDB();
    return reply(ws, rid, { ok: true, ts: a.ts });
  }

  if (act === 'acc_logout') {
    if (typeof m.token === 'string') { delete DB.tokens[sha(m.token)]; saveDB(); }
    return reply(ws, rid, { ok: true });
  }

  if (act === 'code_redeem') {
    return redeemCreatorCode(ws, rid, m.token, m.code);
  }

  if (act === 'acc_auth') {
    const e = tokenEmail(m.token);
    if (e) { c.user = DB.accounts[e].u; c.email = e; } else { c.user = null; c.email = null; }
    return reply(ws, rid, { ok: !!e, user: c.user });
  }
  /* ---------- SIRALAMA (v3.2) ---------- */
  if (act === 'lb_submit') {
    const e = tokenEmail(m.token); if (!e) return reply(ws, rid, { ok: false, expired: true, msg: 'Oturum süresi doldu.' });
    const a = DB.accounts[e], now = Date.now();
    const clean = o => { o = o && typeof o === 'object' ? o : {}; const r = {}; for (const k of ['k', 'd', 'hs', 'm', 'w']) r[k] = Math.max(0, Math.min(10000000, Math.floor(Number(o[k]) || 0))); return r; };
    const nw = { off: clean(m.off), on: clean(m.on) };
    const old = a.st || { off: clean({}), on: clean({}) };
    const el = Math.max(1, (now - (a.stt || now - 60000)) / 1000);
    const lim = a.st ? Math.floor(200 + el * 1.5) : 20000;
    const out = { off: {}, on: {} };
    for (const md of ['off', 'on']) for (const k in nw[md]) { const o0 = (old[md] && old[md][k]) || 0; out[md][k] = Math.max(o0, Math.min(nw[md][k], o0 + lim)); }
    // boost imzasi: yanlislikla 4320/2001 yazilmis baska hesaplar kendi gercek degerine inebilsin
    if (e !== 'omertas0147@gmail.com') {
      if (out.on.k === 4320 && nw.on.k < 4320) out.on.k = nw.on.k;
      if (out.off.k === 2001 && nw.off.k < 2001) out.off.k = nw.off.k;
    }
    const dn = String(m.name || '').trim();
    if (/^[\p{L}\p{N} _\-\.]{3,16}$/u.test(dn)) a.dn = dn;
    a.st = out; a.stt = now; saveDB();
    return reply(ws, rid, { ok: true });
  }

  if (act === 'lb_top') {
    const e = tokenEmail(m.token); if (!e) return reply(ws, rid, { ok: false, expired: true, msg: 'Oturum süresi doldu.' });
    const md = m.mode === 'on' ? 'on' : 'off';
    const arr = Object.keys(DB.accounts).map(k => { const a = DB.accounts[k]; return { e: k, u: a.dn || a.u, k: (a.st && a.st[md] && a.st[md].k) || 0 }; });
    arr.sort((x, y) => y.k - x.k);
    const top = arr.filter(x => x.k > 0).slice(0, 20).map(x => ({ u: x.u, k: x.k }));
    const idx = arr.findIndex(x => x.e === e);
    return reply(ws, rid, { ok: true, mode: md, list: top, me: { rank: idx + 1, k: idx >= 0 ? arr[idx].k : 0 } });
  }
}

/* ---------------- TAKAS SİSTEMİ (v3.3) ----------------
   İstemci (index.html) ile birebir uyumlu protokol:
   istek : { action:'trade_*', rid, ... }  -> cevap : { type:'trade', rid, ok, ... }
   olay  : { type:'trade', event:'queued|matched|offer_update|ready_update|completed|cancelled|partner_left|error', ... }
   Skin/coin doğrulaması ve devri tamamen sunucuda yapılır (istemciye güvenilmez).
*/
const TRADE_SAVE_KEY = 'csc_classic_v2_settings';
const TRADE_MAX_SKINS = 12, TRADE_LOCK_MS = 20000;
const tradeQueue = [];            // takas arayan ws'ler
const trades = new Map();         // tradeId -> takas
const tradeByEmail = new Map();   // email -> aktif takas
const tradeLock = new Map();      // email -> acc_save'in engelleneceği son zaman

const tsend = (ws, o) => send(ws, Object.assign({ type: 'trade' }, o));
const treply = (ws, rid, o) => send(ws, Object.assign({ type: 'trade', rid }, o));
const tname = email => { const a = DB.accounts[email]; return a ? (a.dn || a.u) : 'Oyuncu'; };

function removeFromQueue(ws) { const i = tradeQueue.indexOf(ws); if (i >= 0) tradeQueue.splice(i, 1); }

function readTradeData(acc) {
  let data = {}; try { data = JSON.parse(acc.d || '{}') || {}; } catch { data = {}; }
  let s = {}; try { s = JSON.parse(data[TRADE_SAVE_KEY] || '{}') || {}; } catch { s = {}; }
  const owned = Array.isArray(s.OWNED_SKINS) ? s.OWNED_SKINS.map(String) : [];
  return { data, s, owned };
}

function cleanOffer(o) {
  o = o && typeof o === 'object' ? o : {};
  const ids = [];
  if (Array.isArray(o.skinIds)) for (const x of o.skinIds) {
    const id = str(x, 40);
    if (id && id !== 'STD' && !ids.includes(id)) ids.push(id);
    if (ids.length >= TRADE_MAX_SKINS) break;
  }
  return { skinIds: ids, coins: Math.max(0, Math.min(100000000, Math.floor(Number(o.coins) || 0))) };
}

// teklif, hesabın sunucudaki gerçek envanteriyle uyuşuyor mu?
function checkOffer(email, offer) {
  const acc = DB.accounts[email]; if (!acc) return 'Hesap bulunamadı.';
  const { s, owned } = readTradeData(acc);
  for (const id of offer.skinIds) if (!owned.includes(id)) return 'Teklifteki skin envanterinde görünmüyor (' + id + '). Önce "ŞİMDİ EŞİTLE" yap.';
  if (offer.coins > Math.max(0, Math.floor(Number(s.COINS) || 0))) return 'Teklif ettiğin coin hesabında yok. Önce "ŞİMDİ EŞİTLE" yap.';
  return null;
}

function getTrade(ws, tradeId) {
  const t = trades.get(String(tradeId || ''));
  if (!t || t.done || (t.a.ws !== ws && t.b.ws !== ws)) return null;
  return t;
}
const sides = (t, ws) => t.a.ws === ws ? [t.a, t.b] : [t.b, t.a];

function endTrade(t, leaver) {
  t.done = true; trades.delete(t.id);
  if (tradeByEmail.get(t.a.email) === t) tradeByEmail.delete(t.a.email);
  if (tradeByEmail.get(t.b.email) === t) tradeByEmail.delete(t.b.email);
  if (leaver) { const other = t.a.ws === leaver ? t.b : t.a; tsend(other.ws, { event: 'partner_left', tradeId: t.id }); }
}

function tradeLeave(ws, c) {
  removeFromQueue(ws);
  const t = c && c.email ? tradeByEmail.get(c.email) : null;
  if (t && (t.a.ws === ws || t.b.ws === ws)) endTrade(t, ws);
}

function executeTrade(t) {
  const A = t.a, B = t.b;
  const fail = msg => {
    A.ready = B.ready = A.confirm = B.confirm = false;
    tsend(A.ws, { event: 'error', tradeId: t.id, message: msg });
    tsend(B.ws, { event: 'error', tradeId: t.id, message: msg });
  };
  const accA = DB.accounts[A.email], accB = DB.accounts[B.email];
  if (!accA || !accB) return fail('Bir hesap bulunamadı.');
  if (!A.offer.skinIds.length && !B.offer.skinIds.length && !A.offer.coins && !B.offer.coins) return fail('Boş takas yapılamaz.');
  let err = checkOffer(A.email, A.offer); if (err) return fail(A.user + ': ' + err);
  err = checkOffer(B.email, B.offer); if (err) return fail(B.user + ': ' + err);
  const ra = readTradeData(accA), rb = readTradeData(accB);
  for (const id of A.offer.skinIds) if (rb.owned.includes(id) && !B.offer.skinIds.includes(id)) return fail(B.user + ' bu skine zaten sahip (' + id + ').');
  for (const id of B.offer.skinIds) if (ra.owned.includes(id) && !A.offer.skinIds.includes(id)) return fail(A.user + ' bu skine zaten sahip (' + id + ').');

  const apply = (r, give, get, coinsGive, coinsGet) => {
    const owned = r.owned.filter(x => !give.includes(x));
    for (const id of get) if (!owned.includes(id)) owned.push(id);
    r.s.OWNED_SKINS = owned;
    if (r.s.EQUIPPED_SKINS && typeof r.s.EQUIPPED_SKINS === 'object')
      for (const k of Object.keys(r.s.EQUIPPED_SKINS)) if (give.includes(String(r.s.EQUIPPED_SKINS[k]))) delete r.s.EQUIPPED_SKINS[k];
    r.s.COINS = Math.max(0, Math.floor(Number(r.s.COINS) || 0) - coinsGive + coinsGet);
  };
  apply(ra, A.offer.skinIds, B.offer.skinIds, A.offer.coins, B.offer.coins);
  apply(rb, B.offer.skinIds, A.offer.skinIds, B.offer.coins, A.offer.coins);
  const now = Date.now();
  for (const [acc, r] of [[accA, ra], [accB, rb]]) { r.data[TRADE_SAVE_KEY] = JSON.stringify(r.s); acc.d = JSON.stringify(r.data); acc.ts = now; }
  DB.tradeLog = DB.tradeLog || [];
  DB.tradeLog.push({ t: now, a: A.email, b: B.email, ao: A.offer, bo: B.offer });
  if (DB.tradeLog.length > 500) DB.tradeLog.splice(0, DB.tradeLog.length - 500);
  saveDB(); writeDB();
  // eski/bayat bir istemci kaydı takas sonucunu ezmesin
  tradeLock.set(A.email, now + TRADE_LOCK_MS); tradeLock.set(B.email, now + TRADE_LOCK_MS);
  endTrade(t, null);
  tsend(A.ws, { event: 'completed', tradeId: t.id, ts: now });
  tsend(B.ws, { event: 'completed', tradeId: t.id, ts: now });
}

function handleTrade(ws, c, m) {
  const rid = m.rid | 0, act = m.action;
  if (!c.email || !DB.accounts[c.email]) return treply(ws, rid, { ok: false, expired: true, message: 'Takas için hesabına giriş yapmalısın.' });

  if (act === 'trade_queue_join') {
    if (tradeByEmail.has(c.email)) return treply(ws, rid, { ok: false, message: 'Zaten aktif bir takastasın.' });
    removeFromQueue(ws);
    // aynı hesabın eski bağlantısı kuyrukta kaldıysa temizle
    for (const q of [...tradeQueue]) { const qc = clients.get(q); if (!qc || q.readyState !== WebSocket.OPEN || qc.email === c.email) removeFromQueue(q); }
    const peerWs = tradeQueue.find(q => { const qc = clients.get(q); return qc && qc.email && qc.email !== c.email && !tradeByEmail.has(qc.email); });
    if (!peerWs) {
      tradeQueue.push(ws);
      return treply(ws, rid, { ok: true, event: 'queued', queueCount: tradeQueue.length, searching: tradeQueue.length });
    }
    removeFromQueue(peerWs);
    const pc = clients.get(peerWs);
    const mk = (ws2, email) => ({ ws: ws2, email, user: tname(email), offer: { skinIds: [], coins: 0 }, ready: false, confirm: false });
    const t = { id: crypto.randomBytes(6).toString('hex'), a: mk(peerWs, pc.email), b: mk(ws, c.email), done: false };
    trades.set(t.id, t); tradeByEmail.set(t.a.email, t); tradeByEmail.set(t.b.email, t);
    tsend(peerWs, { event: 'matched', tradeId: t.id, peer: { username: t.b.user } });
    return treply(ws, rid, { ok: true, matched: true, event: 'matched', tradeId: t.id, peer: { username: t.a.user } });
  }

  if (act === 'trade_queue_leave') { removeFromQueue(ws); return treply(ws, rid, { ok: true }); }

  if (act === 'trade_cancel') {
    const t = getTrade(ws, m.tradeId); if (t) endTrade(t, ws);
    return treply(ws, rid, { ok: true });
  }

  const t = getTrade(ws, m.tradeId);
  if (!t) return treply(ws, rid, { ok: false, message: 'Takas bulunamadı veya sona erdi.' });
  const [me, other] = sides(t, ws);

  if (act === 'trade_offer_update') {
    const offer = cleanOffer(m.offer);
    const err = checkOffer(me.email, offer); if (err) return treply(ws, rid, { ok: false, message: err });
    me.offer = offer;
    me.ready = other.ready = false; me.confirm = other.confirm = false;   // teklif değişince herkesin onayı sıfırlanır
    tsend(other.ws, { event: 'offer_update', tradeId: t.id, offer, ready: false });
    return treply(ws, rid, { ok: true });
  }

  if (act === 'trade_ready') {
    const err = checkOffer(me.email, me.offer); if (err) return treply(ws, rid, { ok: false, message: err });
    me.ready = true; me.confirm = false;
    tsend(other.ws, { event: 'ready_update', tradeId: t.id, peerReady: true });
    return treply(ws, rid, { ok: true, peerReady: other.ready });
  }

  if (act === 'trade_confirm') {
    if (!(me.ready && other.ready)) return treply(ws, rid, { ok: false, message: 'İki taraf da hazır olmadan onaylanamaz.' });
    me.confirm = true;
    treply(ws, rid, { ok: true, waiting: !other.confirm });
    if (me.confirm && other.confirm) executeTrade(t);
    return;
  }

  return treply(ws, rid, { ok: false, message: 'Bilinmeyen takas isteği.' });
}

let listTimer = null;
function listAll() {
  if (listTimer) return;
  listTimer = setTimeout(() => { listTimer = null; for (const ws of clients.keys()) list(ws); }, 300);
}

function leave(ws) {
  const c = clients.get(ws); if (!c || !c.roomId) return;
  const r = rooms.get(c.roomId);
  c.roomId = null;
  if (!r) { c.host = false; return; }
  if(c.host&&r.started){broadcast(r,ws,{type:'relay',data:{type:'rnd',k:'hostleft'}});r.started=null;r.phase='lobby';}
  r.players.delete(ws); c.spawnIndex = null;
  for (const peer of r.players) send(peer, { type: 'relay', data: { type: 'leave', id: c.playerId } });
  if (r.players.size === 0) { rooms.delete(r.id); }
  else if (c.host) {
    const next = r.players.values().next().value;
    const nc = clients.get(next);
    if (nc) { nc.host = true; r.host = next; send(next, { type: 'hostChanged', host: true }); }
  }
  c.host = false;
}

function broadcast(r, from, obj) { for (const peer of r.players) if (peer !== from) send(peer, obj); }
function broadcastAll(r, obj) { for (const peer of r.players) send(peer, obj); }

function findPlayer(r, playerId) {
  for (const peer of r.players) { const pc = clients.get(peer); if (pc && pc.playerId === playerId) return peer; }
  return null;
}

function cleanState(p, c) {
  p = p && typeof p === 'object' ? p : {};
  return {
    id: c.playerId, name: c.user || str(p.name || c.name, 18, 'Oyuncu'),
    x: num(p.x, -5, 64, 28), y: num(p.y, -5, 64, 28), a: num(p.a, -1000, 1000, 0),
    hp: num(p.hp, 0, 200, 100), ar: num(p.ar, 0, 100, 0),
    team: p.team === 'T' ? 'T' : 'CT',
    wid: num(p.wid, 0, 60, 1) | 0, alive: p.alive !== false,
    character: num(p.character, 0, 31, 0) | 0, KC: num(p.KC, 0, 31, 0) | 0, KT: num(p.KT, 0, 31, 0) | 0,
    nc: num(p.nc, 0, 40, 0) | 0
  };
}

wss.on('connection', (ws, req) => {
  const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?');
  const c = { playerId: crypto.randomBytes(6).toString('hex'), roomId: null, spawnIndex: null, name: 'Oyuncu', host: false,
    alive: true, tokens: 90, hitTokens: 10, last: Date.now(), user: null, email: null, chatAt: 0, lastState: null, lastHitBy: null };
  clients.set(ws, c);
  ws.on('pong', () => { c.alive = true; });

  ws.on('message', raw => {
    const now = Date.now(), dt = (now - c.last) / 1000; c.last = now;
    c.tokens = Math.min(90, c.tokens + dt * 90); c.hitTokens = Math.min(10, c.hitTokens + dt * 10);
    if (--c.tokens < 0) return;

    if (raw.length > 8192) { const h = raw.toString('utf8', 0, 40); if (h.indexOf('acc_save') < 0 && h.indexOf('acc_register') < 0) return; }

    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;

    if (typeof m.action === 'string' && (m.action.startsWith('acc_') || m.action.startsWith('lb_') || m.action === 'code_redeem')) {
      handleAccount(ws, c, m, ip).catch(e => { console.error('acc hata:', e.message); reply(ws, m.rid | 0, { ok: false, msg: 'Sunucu hatası.' }); });
      return;
    }

    if (typeof m.action === 'string' && m.action.startsWith('trade_')) { try { handleTrade(ws, c, m); } catch (e) { console.error('takas hata:', e.message); treply(ws, m.rid | 0, { ok: false, message: 'Takas sunucu hatası.' }); } return; }

    if (m.action === 'list') { list(ws); return; }

    if (m.action === 'create') {
      leave(ws);
      const id = crypto.randomBytes(3).toString('hex').toUpperCase();
      const r = { id, name: str(m.roomName, 24, 'Dust Arena'), map: num(m.map, 0, MAX_MAP, 0) | 0, host: ws, players: new Set([ws]), started: null, phase: 'lobby' };
      rooms.set(id, r); c.roomId = id; c.spawnIndex = 0; c.host = true; c.name = c.user || str(m.name, 18, 'Host');
      send(ws, { type: 'joined', host: true, playerId: c.playerId, spawnIndex: c.spawnIndex, room: roomSummary(r) });
      listAll(); return;
    }

    if (m.action === 'join') {
      leave(ws);
      const r = rooms.get(str(m.roomId, 12).toUpperCase());
      if (!r) { send(ws, { type: 'error', message: 'Bu sunucu artık açık değil.' }); list(ws); return; }
      if (r.players.size >= MAX_PLAYERS) { send(ws, { type: 'error', message: 'Sunucu dolu.' }); return; }
      const usedSlots = new Set([...r.players].map(peer => clients.get(peer)?.spawnIndex).filter(Number.isInteger));
      let spawnIndex = 0; while (usedSlots.has(spawnIndex) && spawnIndex < 8) spawnIndex++;
      c.roomId = r.id; c.spawnIndex = spawnIndex; c.host = false; c.name = c.user || str(m.name, 18, 'Oyuncu'); r.players.add(ws);
      send(ws, { type: 'joined', host: false, playerId: c.playerId, spawnIndex: c.spawnIndex, room: roomSummary(r) });
      if (r.started) {
        // maç zaten başlamış: geç katılan oyuncuyu doğrudan karakter seçimine al
        send(ws, { type: 'relay', data: Object.assign({ type: 'start' }, r.started) });
      } else {
        send(ws, { type: 'error', message: 'Odaya katıldın. Sunucu sahibinin maçı başlatmasını bekle…' });
      }
      broadcastAll(r, { type: 'relay', data: { type: 'chat', id: crypto.randomBytes(6).toString('hex'),
        name: 'SİSTEM', text: str(c.user || c.name, 18, 'Oyuncu') + ' odaya katıldı', sys: true, at: Date.now() } });
      listAll(); return;
    }

    if (m.action === 'start') {
      const r = rooms.get(c.roomId); if (!r || !c.host) return;
      r.map = num(m.map, 0, MAX_MAP, 0) | 0;
      const bots = Array.isArray(m.bots) ? [num(m.bots[0], 0, 8, 0) | 0, num(m.bots[1], 0, 8, 0) | 0] : [0, 0];
      r.started = { map: r.map, bots, diff: num(m.diff, 0, 3, 1) | 0 }; r.phase = 'live';
      broadcast(r, ws, { type: 'relay', data: Object.assign({ type: 'start' }, r.started) });
      listAll(); return;
    }

    if (m.action === 'setmap') {
      const r = rooms.get(c.roomId); if (!r || !c.host) return;
      r.map = num(m.map, 0, MAX_MAP, 0) | 0;
      broadcastAll(r, { type: 'relay', data: { type: 'chat', id: crypto.randomBytes(6).toString('hex'),
        name: 'SİSTEM', text: 'Harita ' + (r.map + 1) + ' olarak seçildi', sys: true, at: Date.now() } });
      listAll(); return;
    }

    if (m.action === 'relay') {
      const r = rooms.get(c.roomId); if (!r) return;
      const d = m.data; if (!d || typeof d !== 'object') return;
      if (d.type === 'state') {
        const state = cleanState(d.player, c), previous = c.lastState;
        c.lastState = state;
        // The victim's own state transition is the signal for a player death.
        if (previous && previous.alive && !state.alive) {
          const lastHit = c.lastHitBy && now - c.lastHitBy.at < 15000 ? c.lastHitBy : null;
          if (lastHit) broadcastAll(r, { type: 'relay', data: { type: 'kill', id: crypto.randomBytes(6).toString('hex'),
            killerId: lastHit.id, killerName: lastHit.name, killerTeam: lastHit.team,
            victimId: c.playerId, victimName: c.user || c.name, victimTeam: state.team, bot: false } });
          c.lastHitBy = null;
        } else if (!previous || (!previous.alive && state.alive)) c.lastHitBy = null;
        broadcast(r, ws, { type: 'relay', data: { type: 'state', player: state } });
      } else if (d.type === 'hit') {
        if (--c.hitTokens < 0) return;
        const target = findPlayer(r, str(d.target, 32));
        if (!target || target === ws) return;
        const targetClient = clients.get(target);
        if (!targetClient) return;
        targetClient.lastHitBy = { id: c.playerId, name: c.user || c.name, team: d.team === 'T' ? 'T' : 'CT', at: now };
        send(target, { type: 'relay', data: { type: 'hit', target: targetClient.playerId,
          amount: num(d.amount, 1, 150, 1), name: c.user || c.name, team: targetClient.lastHitBy.team, weapon: num(d.weapon, 0, 60, 1) | 0 } });
      } else if (d.type === 'chat') {
        const message = str(d.text, 220).normalize('NFKC').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 160);
        const hasEmoji = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0E\uFE0F\u200D\u20E3\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]/u.test(message);
        if (!message) return;
        if (hasEmoji) { send(ws, { type: 'relay', data: { type: 'chatError', message: 'Sohbette emoji kullanılamaz.' } }); return; }
        if (now - c.chatAt < 800) { send(ws, { type: 'relay', data: { type: 'chatError', message: 'Mesaj göndermeden önce kısa bir süre bekle.' } }); return; }
        c.chatAt = now;
        broadcastAll(r, { type: 'relay', data: { type: 'chat', id: crypto.randomBytes(6).toString('hex'),
          name: str(c.user || c.name, 18, 'Oyuncu'), text: message, at: now } });
      } else if (d.type === 'lobby') {
        // Lobi varligi: karakter onizlemesi icin hafif paket (2s'de bir, tuslarla sinirli).
        broadcast(r, ws, { type: 'relay', data: { type: 'lobby', id: c.playerId,
          name: str(c.user || c.name, 18, 'Oyuncu'), team: d.team === 'T' ? 'T' : 'CT',
          character: num(d.character, 0, 31, 0) | 0 } });
      } else if (d.type === 'botKill') {
        // Bot simulations remain client-side; relay the confirmed local kill so every scoreboard agrees.
        const victimName = str(d.victimName, 40, 'BOT').replace(/[\u0000-\u001F\u007F]/g, '').trim() || 'BOT';
        broadcast(r, ws, { type: 'relay', data: { type: 'kill', id: crypto.randomBytes(6).toString('hex'),
          killerId: c.playerId, killerName: str(c.user || c.name, 18, 'Oyuncu'),
          killerTeam: d.killerTeam === 'T' ? 'T' : 'CT', victimId: '', victimName,
          victimTeam: d.victimTeam === 'T' ? 'T' : 'CT', bot: true, headshot: !!d.headshot } });
      } else if (d.type === 'botDeath') {
        c.lastHitBy = null;
        broadcast(r, ws, { type: 'relay', data: { type: 'kill', id: crypto.randomBytes(6).toString('hex'),
          killerId: 'bot:' + crypto.randomBytes(4).toString('hex'), killerName: str(d.killerName, 40, 'BOT'),
          killerTeam: d.killerTeam === 'T' ? 'T' : 'CT', victimId: c.playerId,
          victimName: c.user || c.name, victimTeam: d.victimTeam === 'T' ? 'T' : 'CT', bot: true, botKiller: true } });
      } else if (d.type === 'rnd') {
        // Only the room host controls round/match transitions; clients cannot fake a winner.
        if (!c.host) return;
        const k = str(d.k, 16);
        if (k === 'end') {
          const winner = d.w === 'T' ? 'T' : d.w === 'CT' ? 'CT' : null;
          if (!winner) return;
          r.phase = 'round-end';
          broadcast(r, ws, { type: 'relay', data: { type: 'rnd', k: 'end', w: winner, m: str(d.m, 80, 'RAUNT TAMAMLANDI') } });
        } else if (k === 'new') {
          r.phase = 'live';
          const sc = d.sc && typeof d.sc === 'object' ? { CT: num(d.sc.CT, 0, 99, 0) | 0, T: num(d.sc.T, 0, 99, 0) | 0 } : { CT: 0, T: 0 };
          broadcast(r, ws, { type: 'relay', data: { type: 'rnd', k: 'new', round: num(d.round, 1, 30, 1) | 0, sc } });
        } else if (k === 'fin') {
          r.phase = 'post';
          broadcast(r, ws, { type: 'relay', data: { type: 'rnd', k: 'fin' } });
        } else if (k === 'hostleft') {
          r.phase = 'lobby'; r.started = null;
          broadcast(r, ws, { type: 'relay', data: { type: 'rnd', k: 'hostleft' } });
        }
      } else if (d.type === 'leave') {
        leave(ws); listAll();
      }
      return;
    }

    if (m.action === 'leave') { leave(ws); listAll(); }
  });

  const gone = () => { tradeLeave(ws, c); leave(ws); clients.delete(ws); listAll(); };
  ws.on('close', gone);
  ws.on('error', gone);
});

setInterval(() => {
  for (const ws of wss.clients) {
    const c = clients.get(ws);
    if (c && !c.alive) { ws.terminate(); continue; }
    if (c) c.alive = false;
    try { ws.ping(); } catch {}
  }
}, 25000);

server.listen(PORT, '0.0.0.0', () => console.log(`Dust Arena server v3.6 listening on ${PORT} | hesaplar: ${Object.keys(DB.accounts).length}`));
