import express from 'express';
import { q } from './db.js';
import { hashPassword } from './passwords.js';

const RANK = { user: 0, moderator: 1, admin: 2, owner: 3 };

export function mountAdmin(app, { auth, clients, USERNAME_RE }) {
  const r = express.Router();
  const need = (role) => (req, res, next) =>
    RANK[req.user.role] >= RANK[role] ? next() : res.status(403).json({ error: 'Недостаточно прав' });
  // Все проверки прав выполняются здесь, на сервере. Роль берётся из базы, а не из запроса клиента.
  r.use(auth, need('moderator'));

  const log = (actor, action, target, details = {}) =>
    q('insert into admin_log (actor_id, action, target_id, details) values ($1, $2, $3, $4)',
      [actor, action, target || null, JSON.stringify(details)]).catch(console.error);
  const kick = (id) => { for (const ws of clients.get(Number(id)) || []) ws.close(4001, 'blocked'); };
  const mask = (p, viewer) => !p ? null : viewer === 'owner' ? p : p.slice(0, 4) + '••••' + p.slice(-3);

  r.get('/stats', need('admin'), async (req, res) => {
    const one = async (sql) => Number((await q(sql)).rows[0].c);
    const [users, messages, groups, channels, blocked, today] = await Promise.all([
      one('select count(*) c from users'),
      one('select count(*) c from messages'),
      one(`select count(*) c from chats where type = 'group'`),
      one(`select count(*) c from chats where type = 'channel'`),
      one('select count(*) c from users where is_blocked'),
      one('select count(*) c from users where created_at::date = current_date')
    ]);
    const days = (await q(
      `select to_char(d, 'DD.MM') as day,
              (select count(*) from messages m where m.created_at::date = d::date) as messages,
              (select count(*) from users u where u.created_at::date = d::date) as signups
       from generate_series((current_date - 6)::timestamp, current_date::timestamp, interval '1 day') d`)).rows
      .map((x) => ({ day: x.day, messages: Number(x.messages), signups: Number(x.signups) }));
    res.json({ users, online: clients.size, messages, groups, channels, blocked, today, days });
  });

  r.get('/users', async (req, res) => {
    const s = String(req.query.q || '').trim().replace(/^@/, '');
    const like = '%' + s.replace(/[\\%_]/g, '\\$&') + '%';
    const rows = (await q(
      `select id, username, display_name, phone, role, is_blocked, created_at, last_seen,
              (password_hash is not null) as has_password
       from users
       where ($1 = '' or username ilike $2 escape '\\' or display_name ilike $2 escape '\\' or phone like $2 escape '\\')
       order by created_at desc limit 100`, [s, like])).rows;
    res.json({
      users: rows.map((u) => ({
        id: Number(u.id), username: u.username, displayName: u.display_name,
        phone: mask(u.phone, req.user.role), role: u.role, blocked: u.is_blocked,
        createdAt: u.created_at, lastSeen: u.last_seen, online: clients.has(Number(u.id)),
        canManage: RANK[req.user.role] > RANK[u.role] && Number(u.id) !== Number(req.user.id)
      }))
    });
  });

  r.post('/users/:id/block', async (req, res) => {
    const id = Number(req.params.id);
    const blocked = !!req.body.blocked;
    const t = (await q('select id, role from users where id = $1', [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Пользователь не найден' });
    if (id === Number(req.user.id)) return res.status(400).json({ error: 'Нельзя заблокировать себя' });
    if (RANK[req.user.role] <= RANK[t.role]) return res.status(403).json({ error: 'Недостаточно прав' });
    await q('update users set is_blocked = $1 where id = $2', [blocked, id]);
    if (blocked) { await q('delete from sessions where user_id = $1', [id]); kick(id); }
    await log(req.user.id, blocked ? 'block' : 'unblock', id);
    res.json({ ok: true });
  });

  // Только OWNER. Роль 'owner' назначить нельзя ни одним запросом.
  r.post('/users/:id/role', need('owner'), async (req, res) => {
    const id = Number(req.params.id);
    const role = String(req.body.role || '');
    if (!['user', 'moderator', 'admin'].includes(role)) return res.status(400).json({ error: 'Недопустимая роль' });
    const t = (await q('select id, role from users where id = $1', [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Пользователь не найден' });
    if (t.role === 'owner' || id === Number(req.user.id)) return res.status(403).json({ error: 'Роль владельца изменить нельзя' });
    await q('update users set role = $1 where id = $2', [role, id]);
    await log(req.user.id, 'role', id, { from: t.role, to: role });
    res.json({ ok: true });
  });

  // Только OWNER: аккаунт без номера телефона.
  r.post('/accounts', need('owner'), async (req, res) => {
    const username = String(req.body.username || '').toLowerCase();
    const displayName = String(req.body.displayName || '').trim().slice(0, 50);
    const password = String(req.body.password || '');
    const bio = String(req.body.bio || '').trim().slice(0, 200);
    if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'Username: 4–20 символов, a–z, 0–9, _, начинается с буквы' });
    if (!displayName) return res.status(400).json({ error: 'Введите имя' });
    if (password.length < 8 || password.length > 128) return res.status(400).json({ error: 'Пароль: от 8 до 128 символов' });
    try {
      const u = (await q(
        `insert into users (phone, password_hash, username, display_name, bio) values (null, $1, $2, $3, $4) returning id`,
        [await hashPassword(password), username, displayName, bio])).rows[0];
      await log(req.user.id, 'create_account', u.id, { username });
      res.json({ ok: true, id: Number(u.id) });
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'Такой username уже занят' });
      throw e;
    }
  });

  r.get('/logs', need('admin'), async (req, res) => {
    const rows = (await q(
      `select l.id, l.action, l.details, l.created_at, a.username as actor, t.username as target
       from admin_log l left join users a on a.id = l.actor_id left join users t on t.id = l.target_id
       order by l.id desc limit 100`)).rows;
    res.json({ logs: rows.map((x) => ({ id: Number(x.id), action: x.action, details: x.details, at: x.created_at, actor: x.actor, target: x.target })) });
  });

  app.use('/api/admin', r);
}
