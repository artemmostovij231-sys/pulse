import 'dotenv/config';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { parse as parseCookie } from 'cookie';
import { WebSocketServer } from 'ws';
import { q, pool } from './db.js';
import { GIFTS, DAILY_BONUS } from './gifts.js';
import { sendSms } from './sms.js';
import { startBot, botUsername } from './telegram.js';
import { hashPassword, verifyPassword, DUMMY } from './passwords.js';
import { mountAdmin, seedAdminPassword, hasPanelSession, PANEL_COOKIE } from './admin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const PROD = process.env.NODE_ENV === 'production';
const COOKIE = 'pulse_sid';
const USERNAME_RE = /^[a-z][a-z0-9_]{3,19}$/;

const UCOLS = 'id, phone, password_hash, username, display_name, bio, role, is_blocked, has_avatar, avatar_v, show_phone, show_username, hide_last_seen, balance, last_bonus, created_at, last_seen';
const UCOLS_U = UCOLS.split(', ').map((c) => 'u.' + c).join(', ');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');
const normPhone = (p) => {
  const d = String(p || '').replace(/[\s()-]/g, '');
  return /^\+\d{10,15}$/.test(d) ? d : null;
};
const OWNER_PHONE = normPhone(process.env.OWNER_PHONE);
const likeEscape = (s) => s.replace(/[\\%_]/g, '\\$&');

const publicUser = (u) => ({
  id: Number(u.id), username: u.username, displayName: u.display_name, bio: u.bio,
  role: u.role, phone: u.phone, hasPassword: !!u.password_hash,
  avatarV: u.has_avatar ? u.avatar_v : 0, balance: Number(u.balance),
  showPhone: u.show_phone, showUsername: u.show_username, hideLastSeen: u.hide_last_seen
});

/* ───────── HTTP ───────── */
const app = express();
const clients = new Map(); // userId -> Set<ws>
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'", 'ws:', 'wss:'],
      upgradeInsecureRequests: PROD ? [] : null
    }
  }
}));
app.use(express.json({ limit: '50kb' }));
app.use(cookieParser());
app.use('/api', rateLimit({ windowMs: 60_000, limit: 180 }));
const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20 });

async function sessionUser(t) {
  if (!t) return null;
  const r = await q(
    `select ${UCOLS_U} from sessions s join users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > now() and not u.is_blocked`, [sha(t)]);
  return r.rows[0] || null;
}
const auth = async (req, res, next) => {
  const u = await sessionUser(req.cookies[COOKIE]);
  if (!u) return res.status(401).json({ error: 'Требуется вход' });
  req.user = u;
  next();
};
const DEV_COOKIE = 'pulse_dev';
// Запоминаем, что в этот аккаунт уже входили с этого устройства (cookie устройства хранится только как хеш).
async function touchDevice(req, res, userId) {
  let dev = req.cookies[DEV_COOKIE];
  if (!dev) {
    dev = token();
    res.cookie(DEV_COOKIE, dev, { httpOnly: true, sameSite: 'strict', secure: PROD, maxAge: 365 * 864e5 });
    req.cookies[DEV_COOKIE] = dev;
  }
  await q(`insert into device_accounts (device_hash, user_id) values ($1, $2)
           on conflict (device_hash, user_id) do update set last_used = now()`, [sha(dev), userId]);
}
async function startSession(req, res, userId) {
  const t = token();
  await q(`insert into sessions (token_hash, user_id, user_agent, expires_at)
           values ($1, $2, $3, now() + interval '30 days')`,
    [sha(t), userId, (req.get('user-agent') || '').slice(0, 200)]);
  await touchDevice(req, res, userId);
  res.cookie(COOKIE, t, { httpOnly: true, sameSite: 'strict', secure: PROD, maxAge: 30 * 864e5 });
}

/* Авторизация */
app.post('/api/auth/request-code', authLimiter, async (req, res) => {
  const phone = normPhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: 'Введите номер в формате +79991234567' });
  const recent = await q(
    `select 1 from otp_codes where phone = $1 and created_at > now() - interval '60 seconds'`, [phone]);
  if (recent.rowCount) return res.status(429).json({ error: 'Новый код можно запросить через минуту' });
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const otpRow = (await q(`insert into otp_codes (phone, code_hash, expires_at)
           values ($1, $2, now() + interval '5 minutes') returning id`, [phone, sha(code + phone)])).rows[0];
  let info;
  try { info = await sendSms(phone, `Pulse: ваш код ${code}`); }
  catch (e) {
    await q('delete from otp_codes where id = $1', [otpRow.id]);
    if (e.code === 'NO_LINK') return res.status(409).json({ error: 'Сначала откройте бота Pulse в Telegram, нажмите Start и «Поделиться номером».', bot: botUsername });
    console.error(e);
    return res.status(502).json({ error: 'Не удалось отправить код' });
  }
  res.json({ ok: true, dev: info.dev });
});

app.post('/api/auth/verify-code', authLimiter, async (req, res) => {
  const phone = normPhone(req.body.phone);
  const code = String(req.body.code || '');
  if (!phone || !/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Неверные данные' });
  const r = await q(
    `select * from otp_codes where phone = $1 and not used and expires_at > now()
     order by created_at desc limit 1`, [phone]);
  const otp = r.rows[0];
  if (!otp) return res.status(400).json({ error: 'Код истёк. Запросите новый' });
  if (otp.attempts >= 5) return res.status(429).json({ error: 'Слишком много попыток. Запросите новый код' });
  await q('update otp_codes set attempts = attempts + 1 where id = $1', [otp.id]);
  const ok = crypto.timingSafeEqual(Buffer.from(otp.code_hash), Buffer.from(sha(code + phone)));
  if (!ok) return res.status(400).json({ error: 'Неверный код' });
  await q('update otp_codes set used = true where id = $1', [otp.id]);

  const u = (await q(`select ${UCOLS} from users where phone = $1`, [phone])).rows[0];
  if (u) {
    if (u.is_blocked) return res.status(403).json({ error: 'Аккаунт заблокирован' });
    // Первый OWNER: номер из OWNER_PHONE, подтверждённый кодом, получает роль, пока владельца нет.
    if (OWNER_PHONE && phone === OWNER_PHONE)
      await q(`update users set role = 'owner' where id = $1 and not exists (select 1 from users where role = 'owner')`, [u.id]);
    await startSession(req, res, u.id);
    return res.json({ registered: true });
  }
  const ticket = token();
  await q(`insert into signup_tickets (token_hash, phone, expires_at)
           values ($1, $2, now() + interval '15 minutes')`, [sha(ticket), phone]);
  res.json({ registered: false, ticket });
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const username = String(req.body.username || '').toLowerCase();
  const displayName = String(req.body.displayName || '').trim().slice(0, 50);
  const bio = String(req.body.bio || '').trim().slice(0, 200);
  if (!USERNAME_RE.test(username))
    return res.status(400).json({ error: 'Username: 4–20 символов, латиница, цифры и _, начинается с буквы' });
  if (!displayName) return res.status(400).json({ error: 'Введите имя' });
  const tk = sha(String(req.body.ticket || ''));
  const t = (await q('select phone from signup_tickets where token_hash = $1 and expires_at > now()', [tk])).rows[0];
  if (!t) return res.status(400).json({ error: 'Сессия регистрации истекла. Начните заново' });
  try {
    const u = (await q(
      `insert into users (phone, username, display_name, bio, role)
       values ($1, $2, $3, $4, case when $5::boolean and not exists (select 1 from users where role = 'owner') then 'owner' else 'user' end) returning id`,
      [t.phone, username, displayName, bio, Boolean(OWNER_PHONE) && t.phone === OWNER_PHONE])).rows[0];
    await q('delete from signup_tickets where token_hash = $1', [tk]);
    await startSession(req, res, u.id);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Этот username или номер уже занят' });
    throw e;
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const dev = req.cookies[DEV_COOKIE], t = req.cookies[COOKIE];
  const u = await sessionUser(t);
  if (t) await q('delete from sessions where token_hash = $1', [sha(t)]);
  if (u && dev) {
    await q('delete from device_accounts where device_hash = $1 and user_id = $2', [sha(dev), u.id]);
    const n = (await q(`select d.user_id from device_accounts d join users x on x.id = d.user_id
                        where d.device_hash = $1 and not x.is_blocked order by d.last_used desc limit 1`, [sha(dev)])).rows[0];
    if (n) { await startSession(req, res, n.user_id); return res.json({ ok: true, switched: true }); }
  }
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

app.get('/api/username/check', async (req, res) => {
  const u = String(req.query.u || '').toLowerCase();
  if (!USERNAME_RE.test(u)) return res.json({ available: false, reason: 'format' });
  const r = await q('select 1 from users where lower(username) = $1', [u]);
  res.json({ available: r.rowCount === 0 });
});

/* Профиль */
app.get('/api/me', auth, async (req, res) =>
  res.json({ user: { ...publicUser(req.user), panel: await hasPanelSession(req.cookies[PANEL_COOKIE]) } }));
app.patch('/api/me', auth, async (req, res) => {
  const bool = (v, d) => (typeof v === 'boolean' ? v : d);
  const displayName = String(req.body.displayName ?? req.user.display_name).trim().slice(0, 50);
  const bio = String(req.body.bio ?? req.user.bio).trim().slice(0, 200);
  if (!displayName) return res.status(400).json({ error: 'Имя не может быть пустым' });
  const u = (await q(
    `update users set display_name = $1, bio = $2, show_phone = $3, show_username = $4, hide_last_seen = $5
     where id = $6 returning ${UCOLS}`,
    [displayName, bio, bool(req.body.showPhone, req.user.show_phone), bool(req.body.showUsername, req.user.show_username),
      bool(req.body.hideLastSeen, req.user.hide_last_seen), req.user.id])).rows[0];
  res.json({ user: publicUser(u) });
});

/* Аватар хранится в базе (Render не хранит файлы). Клиент сжимает фото до 256x256 JPEG. */
app.get('/api/avatars/:id', auth, async (req, res) => {
  const u = (await q('select avatar from users where id = $1 and has_avatar', [Number(req.params.id) || 0])).rows[0];
  if (!u || !u.avatar) return res.status(404).end();
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
  res.send(u.avatar);
});
app.post('/api/me/avatar', auth, express.raw({ type: 'image/jpeg', limit: '300kb' }), async (req, res) => {
  const b = req.body;
  if (!Buffer.isBuffer(b) || b.length < 100 || b.length > 300 * 1024 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff)
    return res.status(400).json({ error: 'Нужен JPEG до 300 КБ' });
  const r = await q('update users set avatar = $1, has_avatar = true, avatar_v = avatar_v + 1 where id = $2 returning avatar_v', [b, req.user.id]);
  res.json({ avatarV: r.rows[0].avatar_v });
});
app.delete('/api/me/avatar', auth, async (req, res) => {
  await q('update users set avatar = null, has_avatar = false, avatar_v = avatar_v + 1 where id = $1', [req.user.id]);
  res.json({ avatarV: 0 });
});

/* Вход по паролю (для аккаунтов, созданных владельцем) */
const fails = new Map(); // username -> { n, until }
app.post('/api/auth/login', authLimiter, async (req, res) => {
  const username = String(req.body.username || '').toLowerCase().replace(/^@/, '').slice(0, 40);
  const password = String(req.body.password || '').slice(0, 200);
  const f = fails.get(username);
  if (f && f.until > Date.now()) return res.status(429).json({ error: 'Слишком много попыток. Подождите 15 минут' });
  const u = (await q(`select ${UCOLS} from users where lower(username) = $1`, [username])).rows[0];
  const ok = await verifyPassword(password, (u && u.password_hash) || DUMMY);
  if (!u || !u.password_hash || !ok) {
    if (u) { const n = (f && f.n || 0) + 1; fails.set(username, { n, until: n >= 5 ? Date.now() + 15 * 60_000 : 0 }); }
    return res.status(401).json({ error: 'Неверный username или пароль' });
  }
  if (u.is_blocked) return res.status(403).json({ error: 'Аккаунт заблокирован' });
  fails.delete(username);
  await startSession(req, res, u.id);
  res.json({ ok: true });
});

app.post('/api/me/password', auth, authLimiter, async (req, res) => {
  const next = String(req.body.next || '');
  if (next.length < 8 || next.length > 128) return res.status(400).json({ error: 'Пароль: от 8 до 128 символов' });
  if (req.user.password_hash && !(await verifyPassword(String(req.body.current || ''), req.user.password_hash)))
    return res.status(403).json({ error: 'Текущий пароль неверный' });
  await q('update users set password_hash = $1 where id = $2', [await hashPassword(next), req.user.id]);
  await q('delete from sessions where user_id = $1 and token_hash <> $2', [req.user.id, sha(req.cookies[COOKIE])]);
  res.json({ ok: true });
});

/* Поиск и чаты */
app.get('/api/users/search', auth, async (req, res) => {
  const t = String(req.query.q || '').trim().replace(/^@/, '');
  if (t.length < 2) return res.json({ users: [] });
  const r = await q(
    `select id, username, display_name, show_username, has_avatar, avatar_v from users
     where ((show_username and username ilike $1 escape '\\') or display_name ilike $1 escape '\\')
       and id <> $2 and not is_blocked order by display_name limit 20`,
    [likeEscape(t) + '%', req.user.id]);
  res.json({ users: r.rows.map((u) => ({ id: Number(u.id), username: u.show_username ? u.username : null, displayName: u.display_name, avatarV: u.has_avatar ? u.avatar_v : 0 })) });
});

/* Профиль другого пользователя с учётом приватности */
app.get('/api/users/:id', auth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Неверный id' });
  const u = (await q(`select ${UCOLS} from users where id = $1 and not is_blocked`, [id])).rows[0];
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  const self = id === Number(req.user.id);
  const gifts = (await q(`select gift_id, count(*) as c from gift_sends where to_id = $1 group by gift_id order by max(created_at) desc`, [id])).rows
    .map((g) => { const it = GIFTS.find((x) => x.id === g.gift_id); return it ? { id: it.id, emoji: it.emoji, name: it.name, count: Number(g.c) } : null; })
    .filter(Boolean);
  const seenHidden = u.hide_last_seen && !self;
  res.json({
    user: {
      id, displayName: u.display_name, bio: u.bio,
      username: self || u.show_username ? u.username : null,
      phoneState: !u.phone ? 'none' : self || u.show_phone ? 'visible' : 'hidden',
      phone: self || u.show_phone ? u.phone : null,
      online: clients.has(id) && !seenHidden, lastSeen: seenHidden ? null : u.last_seen,
      avatarV: u.has_avatar ? u.avatar_v : 0
    },
    gifts
  });
});

/* Подарки и валюта «искры» */
app.get('/api/gifts', auth, async (req, res) => {
  const r = (await q(`select balance, (last_bonus is null or last_bonus < now() - interval '20 hours') as ready from users where id = $1`, [req.user.id])).rows[0];
  res.json({ catalog: GIFTS, balance: Number(r.balance), bonusReady: r.ready, bonus: DAILY_BONUS });
});
app.post('/api/bonus/claim', auth, async (req, res) => {
  const r = await q(
    `update users set balance = balance + $1, last_bonus = now()
     where id = $2 and (last_bonus is null or last_bonus < now() - interval '20 hours') returning balance`, [DAILY_BONUS, req.user.id]);
  if (!r.rowCount) return res.status(429).json({ error: 'Бонус уже получен. Приходите позже' });
  res.json({ balance: Number(r.rows[0].balance) });
});
app.post('/api/gifts/send', auth, async (req, res) => {
  const gift = GIFTS.find((g) => g.id === req.body.giftId);
  const to = Number(req.body.toId);
  const me = Number(req.user.id);
  if (!gift || !Number.isInteger(to) || to === me) return res.status(400).json({ error: 'Неверный подарок или получатель' });
  if (!(await q('select 1 from users where id = $1 and not is_blocked', [to])).rowCount) return res.status(404).json({ error: 'Пользователь не найден' });
  const note = String(req.body.note || '').trim().slice(0, 100);
  const key = [me, to].sort((a, b) => a - b).join(':');
  const client = await pool.connect();
  try {
    await client.query('begin');
    const pay = await client.query('update users set balance = balance - $1 where id = $2 and balance >= $1 returning balance', [gift.price, me]);
    if (!pay.rowCount) { await client.query('rollback'); return res.status(402).json({ error: 'Не хватает искр' }); }
    await client.query('insert into gift_sends (from_id, to_id, gift_id, note) values ($1, $2, $3, $4)', [me, to, gift.id, note]);
    const c = (await client.query(`insert into chats (type, direct_key) values ('direct', $1)
      on conflict (direct_key) do update set direct_key = excluded.direct_key returning id`, [key])).rows[0];
    await client.query('insert into chat_members (chat_id, user_id) values ($1, $2), ($1, $3) on conflict do nothing', [c.id, me, to]);
    const text = `🎁 Подарок: ${gift.emoji} ${gift.name}` + (note ? ` — ${note}` : '');
    const m = (await client.query('insert into messages (chat_id, sender_id, text) values ($1, $2, $3) returning id', [c.id, me, text])).rows[0];
    await client.query('commit');
    const msg = shapeMsg((await q(`${MSG_SQL} where m.id = $1`, [m.id])).rows[0]);
    pushTo(await memberIds(c.id), { t: 'message', message: msg });
    res.json({ ok: true, balance: Number(pay.rows[0].balance) });
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally { client.release(); }
});

app.post('/api/chats/direct', auth, async (req, res) => {
  const other = Number(req.body.userId);
  if (!Number.isInteger(other) || other === Number(req.user.id)) return res.status(400).json({ error: 'Неверный пользователь' });
  const o = await q('select 1 from users where id = $1 and not is_blocked', [other]);
  if (!o.rowCount) return res.status(404).json({ error: 'Пользователь не найден' });
  const key = [Number(req.user.id), other].sort((a, b) => a - b).join(':');
  const c = (await q(
    `insert into chats (type, direct_key) values ('direct', $1)
     on conflict (direct_key) do update set direct_key = excluded.direct_key returning id`, [key])).rows[0];
  await q(`insert into chat_members (chat_id, user_id) values ($1, $2), ($1, $3) on conflict do nothing`,
    [c.id, req.user.id, other]);
  res.json({ id: Number(c.id) });
});

app.get('/api/chats', auth, async (req, res) => {
  const r = await q(
    `select c.id, u.id as peer_id, u.username, u.display_name, u.last_seen, u.has_avatar, u.avatar_v, u.hide_last_seen,
            pm.last_read_id as peer_read, lm.id as last_id, lm.text as last_text,
            lm.created_at as last_at, lm.sender_id as last_sender,
            (select count(*) from messages m where m.chat_id = c.id and m.id > cm.last_read_id
               and m.sender_id <> $1 and not m.deleted) as unread
     from chat_members cm
     join chats c on c.id = cm.chat_id and c.type = 'direct'
     join chat_members pm on pm.chat_id = c.id and pm.user_id <> $1
     join users u on u.id = pm.user_id
     left join lateral (select id, text, created_at, sender_id from messages
                        where chat_id = c.id and not deleted order by id desc limit 1) lm on true
     where cm.user_id = $1
     order by coalesce(lm.created_at, c.created_at) desc`, [req.user.id]);
  res.json({
    chats: r.rows.map((x) => ({
      id: Number(x.id),
      peer: { id: Number(x.peer_id), username: x.username, displayName: x.display_name,
        online: clients.has(Number(x.peer_id)) && !x.hide_last_seen,
        lastSeen: x.hide_last_seen ? null : x.last_seen, avatarV: x.has_avatar ? x.avatar_v : 0 },
      peerRead: Number(x.peer_read),
      lastText: x.last_text, lastAt: x.last_at, lastSender: x.last_sender ? Number(x.last_sender) : null,
      unread: Number(x.unread)
    }))
  });
});

const MSG_SQL = `select m.id, m.chat_id, m.sender_id, m.deleted,
    case when m.deleted then null else m.text end as text,
    m.reply_to, m.edited_at, m.created_at,
    case when r.deleted then null else left(r.text, 120) end as reply_text, r.sender_id as reply_sender
  from messages m left join messages r on r.id = m.reply_to`;
const shapeMsg = (m) => ({
  id: Number(m.id), chatId: Number(m.chat_id), senderId: Number(m.sender_id), text: m.text,
  deleted: m.deleted, replyTo: m.reply_to ? Number(m.reply_to) : null,
  replyText: m.reply_text, replySender: m.reply_sender ? Number(m.reply_sender) : null,
  editedAt: m.edited_at, createdAt: m.created_at
});
const isMember = async (chatId, userId) =>
  (await q('select 1 from chat_members where chat_id = $1 and user_id = $2', [chatId, userId])).rowCount > 0;

app.get('/api/chats/:id/messages', auth, async (req, res) => {
  const chatId = Number(req.params.id);
  if (!Number.isInteger(chatId) || !(await isMember(chatId, req.user.id))) return res.status(404).json({ error: 'Чат не найден' });
  const before = Number(req.query.before) || 9e15;
  const r = await q(`${MSG_SQL} where m.chat_id = $1 and m.id < $2 order by m.id desc limit 50`, [chatId, before]);
  res.json({ messages: r.rows.reverse().map(shapeMsg) });
});

/* Переключение между аккаунтами этого устройства без пароля */
app.get('/api/accounts', auth, async (req, res) => {
  await touchDevice(req, res, req.user.id);
  const rows = (await q(
    `select u.id, u.username, u.display_name, u.has_avatar, u.avatar_v from device_accounts d join users u on u.id = d.user_id
     where d.device_hash = $1 and not u.is_blocked order by d.last_used desc`, [sha(req.cookies[DEV_COOKIE])])).rows;
  res.json({ accounts: rows.map((u) => ({ id: Number(u.id), username: u.username, displayName: u.display_name,
    avatarV: u.has_avatar ? u.avatar_v : 0, current: Number(u.id) === Number(req.user.id) })) });
});
app.post('/api/accounts/switch', auth, async (req, res) => {
  const dev = req.cookies[DEV_COOKIE];
  const id = Number(req.body.userId);
  if (!dev || !Number.isInteger(id)) return res.status(400).json({ error: 'Неверный запрос' });
  const ok = await q(`select 1 from device_accounts d join users u on u.id = d.user_id
                      where d.device_hash = $1 and d.user_id = $2 and not u.is_blocked`, [sha(dev), id]);
  if (!ok.rowCount) return res.status(403).json({ error: 'В этот аккаунт нужно войти заново' });
  await q('delete from sessions where token_hash = $1', [sha(req.cookies[COOKIE])]);
  await startSession(req, res, id);
  res.json({ ok: true });
});

app.post('/api/me/delete', auth, async (req, res) => {
  if (String(req.body.confirm) !== 'УДАЛИТЬ') return res.status(400).json({ error: 'Введите слово УДАЛИТЬ' });
  if (req.user.role === 'owner') return res.status(403).json({ error: 'Владелец не может удалить аккаунт' });
  for (const ws of clients.get(Number(req.user.id)) || []) ws.close(4001, 'deleted');
  await q('delete from users where id = $1', [req.user.id]);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

mountAdmin(app, { clients, USERNAME_RE, startSession, PROD });
app.get('/healthz', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, '../frontend')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Не найдено' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

/* ───────── WebSocket ───────── */
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
function pushTo(ids, payload) {
  const s = JSON.stringify(payload);
  for (const id of ids) for (const ws of clients.get(Number(id)) || []) if (ws.readyState === 1) ws.send(s);
}
const memberIds = async (chatId) =>
  (await q('select user_id from chat_members where chat_id = $1', [chatId])).rows.map((r) => Number(r.user_id));

async function announce(userId, online) {
  if (!online) await q('update users set last_seen = now() where id = $1', [userId]);
  const hs = (await q('select hide_last_seen from users where id = $1', [userId])).rows[0];
  if (hs && hs.hide_last_seen) return;
  const peers = (await q(
    `select distinct b.user_id from chat_members a join chat_members b
       on b.chat_id = a.chat_id and b.user_id <> a.user_id where a.user_id = $1`, [userId])).rows;
  pushTo(peers.map((p) => p.user_id), { t: 'presence', userId, online, lastSeen: new Date() });
}

server.on('upgrade', async (req, socket, head) => {
  try {
    if (!req.url.startsWith('/ws')) return socket.destroy();
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return socket.destroy();
    const user = await sessionUser(parseCookie(req.headers.cookie || '')[COOKIE]);
    if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, user));
  } catch { socket.destroy(); }
});

wss.on('connection', (ws, user) => {
  const uid = Number(user.id);
  ws.alive = true; ws.win = Date.now(); ws.n = 0;
  let set = clients.get(uid);
  if (!set) { set = new Set(); clients.set(uid, set); announce(uid, true).catch(console.error); }
  set.add(ws);
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', async (raw) => {
    try {
      const now = Date.now();
      if (now - ws.win > 5000) { ws.win = now; ws.n = 0; }
      if (++ws.n > 40) return;
      const m = JSON.parse(raw.toString());
      const chatId = Number(m.chatId);

      if (m.t === 'send') {
        const text = String(m.text || '').trim();
        if (!text || text.length > 4000 || !(await isMember(chatId, uid))) return;
        let replyTo = null;
        if (m.replyTo) {
          const ok = await q('select 1 from messages where id = $1 and chat_id = $2', [Number(m.replyTo), chatId]);
          if (ok.rowCount) replyTo = Number(m.replyTo);
        }
        const ins = (await q(
          'insert into messages (chat_id, sender_id, text, reply_to) values ($1, $2, $3, $4) returning id',
          [chatId, uid, text, replyTo])).rows[0];
        const msg = shapeMsg((await q(`${MSG_SQL} where m.id = $1`, [ins.id])).rows[0]);
        pushTo(await memberIds(chatId), { t: 'message', message: msg });
      } else if (m.t === 'typing') {
        if (!(await isMember(chatId, uid))) return;
        pushTo((await memberIds(chatId)).filter((i) => i !== uid), { t: 'typing', chatId, userId: uid });
      } else if (m.t === 'read') {
        if (!(await isMember(chatId, uid))) return;
        const upTo = Number(m.upTo);
        if (!Number.isInteger(upTo)) return;
        await q('update chat_members set last_read_id = greatest(last_read_id, $1) where chat_id = $2 and user_id = $3',
          [upTo, chatId, uid]);
        pushTo(await memberIds(chatId), { t: 'read', chatId, userId: uid, upTo });
      } else if (m.t === 'edit') {
        const text = String(m.text || '').trim();
        if (!text || text.length > 4000) return;
        const r = await q(
          `update messages set text = $1, edited_at = now()
           where id = $2 and sender_id = $3 and not deleted returning id, chat_id`, [text, Number(m.id), uid]);
        if (!r.rowCount) return;
        const msg = shapeMsg((await q(`${MSG_SQL} where m.id = $1`, [r.rows[0].id])).rows[0]);
        pushTo(await memberIds(r.rows[0].chat_id), { t: 'edited', message: msg });
      } else if (m.t === 'delete') {
        const r = await q('update messages set deleted = true where id = $1 and sender_id = $2 returning id, chat_id',
          [Number(m.id), uid]);
        if (!r.rowCount) return;
        pushTo(await memberIds(r.rows[0].chat_id), { t: 'deleted', chatId: Number(r.rows[0].chat_id), id: Number(r.rows[0].id) });
      }
    } catch (e) { console.error('ws error', e.message); }
  });

  ws.on('close', () => {
    set.delete(ws);
    if (!set.size) { clients.delete(uid); announce(uid, false).catch(console.error); }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30_000);
setInterval(() => {
  q(`delete from otp_codes where expires_at < now() - interval '1 day'`).catch(() => {});
  q(`delete from signup_tickets where expires_at < now()`).catch(() => {});
  q(`delete from sessions where expires_at < now()`).catch(() => {});
  q(`delete from admin_sessions where expires_at < now()`).catch(() => {});
}, 3_600_000);

startBot();
await seedAdminPassword().catch((e) => console.error('seed admin:', e.message));
server.listen(PORT, () => console.log(`Pulse запущен: http://localhost:${PORT}`));
