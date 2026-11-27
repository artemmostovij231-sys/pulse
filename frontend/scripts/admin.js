'use strict';
const $ = (s, r = document) => r.querySelector(s);
const root = $('#admin');
const NS = 'http://www.w3.org/2000/svg';
const RANK = { user: 0, moderator: 1, admin: 2, owner: 3 };

const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c);
  return e;
};
async function api(url, method = 'GET', body) {
  const r = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || 'Ошибка запроса'), { status: r.status });
  return d;
}
const fmt = (d) => new Date(d).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const avatar = (u) => { const a = el('div', { class: 'avatar sm', style: `--h:${(Number(u.id) * 67) % 360}` }); a.textContent = ([...(u.displayName || '?')][0] || '?').toUpperCase(); return a; };

let me, tab;
const content = el('div');

function login(note) {
  const pw = el('input', { type: 'password', placeholder: 'Пароль панели', autocomplete: 'current-password', required: true });
  const err = el('div', { class: 'err' }, note || '');
  const btn = el('button', { class: 'btn', type: 'submit' }, 'Войти');
  root.replaceChildren(el('div', { class: 'auth' }, el('div', { class: 'card' },
    el('img', { class: 'lg', src: '/assets/logo.svg', alt: '' }), el('h2', {}, 'Админ-панель Pulse'),
    el('p', { class: 'sub' }, 'Введите пароль администратора.'),
    el('form', { class: 'card', style: 'padding:0;border:0;background:none;box-shadow:none', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ''; btn.disabled = true;
      try { await api('/api/admin/login', 'POST', { password: pw.value }); init(); }
      catch (x) { err.textContent = x.message; btn.disabled = false; }
    } }, pw, err, btn), el('a', { href: '/', style: 'color:var(--muted);text-align:center' }, '← В мессенджер'))));
  pw.focus();
}

async function init() {
  try { await api('/api/admin/session'); } catch (e) { return login(e.status === 503 ? e.message : ''); }
  me = { role: 'owner', displayName: 'Владелец', username: 'owner', phone: null, id: 0 };
  const tabs = [['stats', 'Обзор'], ['users', 'Пользователи'], ['create', 'Создать аккаунт'], ['logs', 'Журнал'], ['security', 'Безопасность']];
  const bar = el('div', { class: 'tabs' }, ...tabs.map(([id, label]) => el('button', { 'data-t': id, onclick: () => show(id) }, label)));
  root.replaceChildren(el('div', { class: 'adm' },
    el('div', { class: 'top' }, el('img', { src: '/assets/logo.svg', alt: '' }), el('b', {}, 'Pulse · Админ-панель'),
      el('a', { href: '/' }, '← Мессенджер'),
      el('a', { href: '#', onclick: async (e) => { e.preventDefault(); await api('/api/admin/logout', 'POST').catch(() => {}); init(); } }, 'Выйти')),
    ownerCard(), bar, content));
  show('stats');
}

function ownerCard() {
  return el('div', { class: 'owner' }, avatar(me),
    el('div', {}, el('h2', {}, me.displayName), el('p', {}, 'Системный владелец Pulse'),
      el('span', { class: 'tag' }, 'OWNER'), el('p', { style: 'margin-top:6px' }, 'Полный доступ: роли, аккаунты без номера, журнал.')));
}

function show(id) {
  tab = id;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === id));
  content.replaceChildren(el('div', { class: 'empty' }, 'Загрузка…'));
  ({ stats, users, create, logs, security })[id]().catch((e) => content.replaceChildren(el('div', { class: 'empty' }, e.message)));
}

function chart(title, rows, key) {
  const W = 320, H = 110, max = Math.max(1, ...rows.map((r) => r[key]));
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H + 28}`);
  svg.innerHTML = '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#3b9cff"/></linearGradient></defs>';
  const bw = W / rows.length;
  rows.forEach((r, i) => {
    const h = Math.max(3, Math.round((r[key] / max) * H));
    const rect = document.createElementNS(NS, 'rect');
    rect.setAttribute('x', i * bw + 7); rect.setAttribute('y', H - h + 14);
    rect.setAttribute('width', bw - 14); rect.setAttribute('height', h); rect.setAttribute('rx', 6); rect.setAttribute('fill', 'url(#bg)');
    const val = document.createElementNS(NS, 'text'); val.setAttribute('class', 'v'); val.setAttribute('x', i * bw + bw / 2); val.setAttribute('y', H - h + 10); val.textContent = r[key];
    const lab = document.createElementNS(NS, 'text'); lab.setAttribute('x', i * bw + bw / 2); lab.setAttribute('y', H + 26); lab.textContent = r.day;
    svg.append(rect, val, lab);
  });
  return el('div', { class: 'panel' }, el('h3', {}, title), svg);
}

async function stats() {
  const s = await api('/api/admin/stats');
  const card = (n, label) => el('div', { class: 'stat' }, el('b', {}, String(n)), el('span', {}, label));
  content.replaceChildren(el('div', { style: 'display:grid;gap:12px' },
    el('div', { class: 'grid' }, card(s.users, 'Пользователей'), card(s.online, 'Сейчас онлайн'), card(s.messages, 'Сообщений'),
      card(s.groups, 'Групп'), card(s.channels, 'Каналов'), card(s.blocked, 'Заблокировано'), card(s.today, 'Новых сегодня')),
    el('div', { class: 'charts' }, chart('Сообщения за 7 дней', s.days, 'messages'), chart('Регистрации за 7 дней', s.days, 'signups'))));
}

async function users() {
  const input = el('input', { type: 'search', placeholder: 'Поиск по username, имени или номеру' });
  const list = el('div', { style: 'display:grid;gap:10px' });
  let timer;
  const load = async () => {
    const { users: us } = await api('/api/admin/users?q=' + encodeURIComponent(input.value));
    list.replaceChildren(...(us.length ? us.map(row) : [el('div', { class: 'empty' }, 'Ничего не найдено')]));
  };
  const act = async (fn) => { try { await fn(); await load(); } catch (e) { alert(e.message); } };
  const row = (u) => el('div', { class: 'urow' }, avatar(u),
    el('div', { class: 'mid' },
      el('b', {}, u.displayName), el('span', { class: 'role ' + u.role }, u.role.toUpperCase()), u.blocked ? el('span', { class: 'blocked' }, 'заблокирован') : null,
      el('small', {}, '@' + u.username + ' · ' + (u.phone || 'Не привязан')),
      el('small', {}, (u.online ? 'онлайн' : 'был(а) ' + fmt(u.lastSeen)) + ' · с ' + fmt(u.createdAt))),
    u.canManage ? el('div', { class: 'acts' },
      el('button', { class: 'btn ' + (u.blocked ? 'ghost' : 'danger'), onclick: () => act(() => api(`/api/admin/users/${u.id}/block`, 'POST', { blocked: !u.blocked })) }, u.blocked ? 'Разблокировать' : 'Заблокировать'),
      me.role === 'owner' && u.role !== 'owner' ? (() => {
        const sel = el('select', {}, ...['user', 'moderator', 'admin'].map((r) => el('option', { value: r }, r)));
        sel.value = u.role;
        sel.addEventListener('change', () => act(() => api(`/api/admin/users/${u.id}/role`, 'POST', { role: sel.value })));
        return sel;
      })() : null) : null,
    el('button', { class: 'btn ghost', onclick: () => act(async () => { const a = prompt('Сколько искр выдать?'); if (a) await api(`/api/admin/users/${u.id}/grant`, 'POST', { amount: Number(a) }); }) }, '+ Искры'),
    u.phone === null && !u.blocked ? el('button', { class: 'btn', onclick: () => act(async () => { await api(`/api/admin/users/${u.id}/enter`, 'POST'); location.href = '/'; }) }, 'Войти в аккаунт') : null);
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => load().catch(() => {}), 250); });
  content.replaceChildren(el('div', { class: 'panel' }, input, list));
  await load();
}

async function create() {
  const f = {
    username: el('input', { placeholder: 'Username (a–z, 0–9, _)', autocapitalize: 'none', maxlength: 20 }),
    displayName: el('input', { placeholder: 'Имя пользователя', maxlength: 50 }),
    password: el('input', { type: 'text', placeholder: 'Пароль (от 8 символов)', autocomplete: 'off' }),
    bio: el('textarea', { rows: 2, placeholder: 'Описание (необязательно)', maxlength: 200 })
  };
  const msg = el('div', { class: 'hint' });
  const btn = el('button', { class: 'btn', onclick: async () => {
    msg.textContent = ''; btn.disabled = true;
    try {
      await api('/api/admin/accounts', 'POST', Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value])));
      msg.className = 'hint ok'; msg.textContent = 'Аккаунт создан. Передайте username и пароль пользователю.';
      Object.values(f).forEach((v) => { v.value = ''; });
    } catch (e) { msg.className = 'hint bad'; msg.textContent = e.message; }
    btn.disabled = false;
  } }, 'Создать аккаунт');
  content.replaceChildren(el('div', { class: 'panel' }, el('h3', {}, 'Создать аккаунт без номера'),
    el('p', { class: 'sub', style: 'color:var(--muted);font-size:14px' }, 'В профиле такого пользователя вместо номера будет «Не привязан». Входит по username и паролю.'),
    f.username, f.displayName, f.password, f.bio, msg, btn));
}

async function logs() {
  const { logs: ls } = await api('/api/admin/logs');
  const names = { panel_login: 'Вход в панель', panel_login_failed: 'Неудачная попытка входа в панель', panel_password_changed: 'Смена пароля панели', enter_account: 'Вход в аккаунт', grant: 'Выдача искр', block: 'Блокировка', unblock: 'Разблокировка', role: 'Смена роли', create_account: 'Создан аккаунт без номера' };
  content.replaceChildren(el('div', { class: 'panel' }, el('h3', {}, 'Журнал действий'),
    ...(ls.length ? ls.map((l) => el('div', { class: 'logrow' }, (names[l.action] || l.action) + (l.target ? ' → @' + l.target : ''),
      el('small', {}, fmt(l.at) + ' · @' + (l.actor || '—') + (l.details && l.details.to ? ' · ' + l.details.from + ' → ' + l.details.to : '')))) : [el('div', { class: 'empty' }, 'Записей пока нет')])));
}

async function security() {
  const cur = el('input', { type: 'password', placeholder: 'Текущий пароль', autocomplete: 'current-password' });
  const nxt = el('input', { type: 'password', placeholder: 'Новый пароль (от 8 символов)', autocomplete: 'new-password' });
  const msg = el('div', { class: 'hint' });
  const btn = el('button', { class: 'btn', onclick: async () => {
    try { await api('/api/admin/password', 'POST', { current: cur.value, next: nxt.value }); msg.className = 'hint ok'; msg.textContent = 'Пароль панели изменён'; cur.value = ''; nxt.value = ''; }
    catch (e) { msg.className = 'hint bad'; msg.textContent = e.message; }
  } }, 'Сменить пароль панели');
  content.replaceChildren(el('div', { class: 'panel' }, el('h3', {}, 'Пароль админ-панели'),
    el('p', { style: 'color:var(--muted);font-size:14px' }, 'Короткий пароль легко подобрать. Рекомендуем заменить его на длинный.'), cur, nxt, msg, btn));
}

init();
