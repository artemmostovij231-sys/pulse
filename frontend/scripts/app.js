'use strict';
/* Pulse — клиент. Весь пользовательский текст вставляется через textContent (защита от XSS). */

const $ = (s, r = document) => r.querySelector(s);
const root = $('#app');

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

// Иконки — только статичные константы.
const ICONS = {
  chats: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2l-7 20-4-9-9-4z"/>',
  back: '<path d="M15 18l-6-6 6-6"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'
};
const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.innerHTML = ICONS[name];
  return s;
};

async function api(url, method = 'GET', body) {
  const r = await fetch(url, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || 'Ошибка запроса'), { status: r.status, data: d });
  return d;
}

const fmtTime = (d) => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtList = (d) => {
  const x = new Date(), y = new Date(d);
  return x.toDateString() === y.toDateString() ? fmtTime(d) : y.toLocaleDateString([], { day: '2-digit', month: '2-digit' });
};
const lastSeen = (d) => 'был(а) ' + (new Date(d).toDateString() === new Date().toDateString() ? 'сегодня в ' + fmtTime(d) : new Date(d).toLocaleDateString());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function avatar(name, id, cls = '', online = false, v = 0) {
  const a = el('div', { class: `avatar ${cls} ${online ? 'on' : ''}`.trim(), style: `--h:${(Number(id) * 67) % 360}` });
  a.textContent = ([...(name || '?').trim()][0] || '?').toUpperCase();
  if (v) { const img = el('img', { src: `/api/avatars/${Number(id)}?v=${Number(v)}`, alt: '' }); img.addEventListener('error', () => img.remove()); a.append(img); }
  return a;
}

/* ───────── Личные настройки интерфейса (хранятся на устройстве) ───────── */
const PREFS_KEY = 'pulse_prefs';
const prefs = Object.assign({ theme: 'dark', accent: 'violet', notify: true, sound: true },
  (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; } })());
const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* ignore */ } };
function applyPrefs() {
  const t = prefs.theme === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : prefs.theme;
  document.documentElement.dataset.theme = t;
  document.documentElement.dataset.accent = prefs.accent;
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.setAttribute('content', t === 'light' ? '#f4f4fa' : '#0c0c12');
}
applyPrefs();
let actx;
function beep() {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const o = actx.createOscillator(), g = actx.createGain();
    o.frequency.value = 880; g.gain.value = 0.04; o.connect(g); g.connect(actx.destination);
    o.start(); o.stop(actx.currentTime + 0.12);
  } catch { /* ignore */ }
}

/* ───────── Состояние ───────── */
const S = { me: null, chats: [], activeId: null, msgs: {}, ws: null, online: false,
  reply: null, editing: null, typing: {}, adding: false, tab: 'chats', page: null, query: '', results: null };

/* ───────── Заставка ───────── */
async function boot() {
  root.replaceChildren(el('div', { class: 'splash' },
    el('img', { src: '/assets/logo.svg', alt: 'Pulse' }),
    el('h1', {}, 'Pulse'),
    el('p', {}, 'Общайся на одной волне'),
    el('div', { class: 'bar' }, el('i'))));
  const t0 = Date.now();
  try { S.me = (await api('/api/me')).user; } catch { S.me = null; }
  await wait(Math.max(0, 1700 - (Date.now() - t0)));
  $('.splash').classList.add('out');
  await wait(400);
  S.me ? startMain() : authPhone();
}

/* ───────── Регистрация и вход ───────── */
function afterLogin() { if (S.adding) location.reload(); else startMain(); }

function authCard(...kids) {
  root.replaceChildren(el('div', { class: 'auth' }, el('div', { class: 'card' },
    el('img', { class: 'lg', src: '/assets/logo.svg', alt: '' }), ...kids,
    S.adding ? el('button', { class: 'linkbtn', onclick: () => location.reload() }, '← Вернуться к аккаунту') : null)));
}

function authLogin() {
  const un = el('input', { placeholder: 'Username', autocapitalize: 'none', autocomplete: 'username', required: true });
  const pw = el('input', { type: 'password', placeholder: 'Пароль', autocomplete: 'current-password', required: true });
  const err = el('div', { class: 'err' });
  const btn = el('button', { class: 'btn', type: 'submit' }, 'Войти');
  authCard(
    el('h2', {}, 'Вход в Pulse'),
    el('p', { class: 'sub' }, 'Для аккаунтов без номера, которые создал владелец.'),
    el('form', { class: 'card', style: 'padding:0;border:0;background:none;box-shadow:none', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ''; btn.disabled = true;
      try {
        await api('/api/auth/login', 'POST', { username: un.value, password: pw.value });
        S.me = (await api('/api/me')).user; afterLogin();
      } catch (x) { err.textContent = x.message; btn.disabled = false; }
    } }, el('label', {}, 'Username', un), el('label', {}, 'Пароль', pw), err, btn,
      el('button', { class: 'btn ghost', type: 'button', onclick: authPhone }, 'Войти или зарегистрироваться по номеру')));
  un.focus();
}

function authPhone() {
  const phone = el('input', { type: 'tel', inputmode: 'tel', autocomplete: 'tel', placeholder: '+7 999 123 45 67', required: true });
  const err = el('div', { class: 'err' });
  const btn = el('button', { class: 'btn', type: 'submit' }, 'Получить код');
  authCard(
    el('h2', {}, 'Вход в Pulse'),
    el('p', { class: 'sub' }, 'Введите номер телефона. Код придёт в Telegram-бота Pulse: один раз откройте его, нажмите Start и «Поделиться номером».'),
    el('form', { class: 'card', style: 'padding:0;border:0;background:none;box-shadow:none', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ''; btn.disabled = true;
      try {
        const r = await api('/api/auth/request-code', 'POST', { phone: phone.value });
        authCode(phone.value, r.dev);
      } catch (x) {
        err.replaceChildren(x.message + ' ', x.data && x.data.bot ? el('a', { href: 'https://t.me/' + x.data.bot, target: '_blank', rel: 'noopener', style: 'color:var(--a2)' }, 'Открыть @' + x.data.bot) : '');
        btn.disabled = false;
      }
    } }, el('label', {}, 'Номер телефона', phone), err, btn,
      el('button', { class: 'btn ghost', type: 'button', onclick: authLogin }, 'Войти по паролю')));
  phone.focus();
}

function authCode(phoneValue, dev) {
  const code = el('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '000000', required: true });
  const err = el('div', { class: 'err' });
  const btn = el('button', { class: 'btn', type: 'submit' }, 'Подтвердить');
  authCard(
    el('h2', {}, 'Введите код'),
    el('p', { class: 'sub' }, `Код отправлен на ${phoneValue}`),
    el('p', { class: 'hint dev' }, dev ? 'Режим разработки: код выведен в консоль сервера.' : 'Код отправлен в Telegram-бота Pulse.'),
    el('form', { class: 'card', style: 'padding:0;border:0;background:none;box-shadow:none', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ''; btn.disabled = true;
      try {
        const r = await api('/api/auth/verify-code', 'POST', { phone: phoneValue, code: code.value.trim() });
        if (r.registered) { S.me = (await api('/api/me')).user; afterLogin(); }
        else authProfile(r.ticket);
      } catch (x) { err.textContent = x.message; btn.disabled = false; }
    } }, el('label', {}, 'Код из SMS', code), err, btn,
      el('button', { class: 'btn ghost', type: 'button', onclick: authPhone }, 'Изменить номер')));
  code.focus();
}

function authProfile(ticket) {
  const un = el('input', { placeholder: 'например, alex_pulse', maxlength: 20, autocapitalize: 'none', required: true });
  const hint = el('div', { class: 'hint' });
  const name = el('input', { placeholder: 'Как вас зовут', maxlength: 50, required: true });
  const bio = el('textarea', { rows: 3, maxlength: 200, placeholder: 'Пара слов о себе' });
  const err = el('div', { class: 'err' });
  const btn = el('button', { class: 'btn', type: 'submit', disabled: true }, 'Начать');
  let timer, available = false;
  un.addEventListener('input', () => {
    clearTimeout(timer); available = false; btn.disabled = true;
    const v = un.value.toLowerCase();
    if (!v) { hint.textContent = ''; return; }
    timer = setTimeout(async () => {
      try {
        const r = await api('/api/username/check?u=' + encodeURIComponent(v));
        available = r.available;
        hint.className = 'hint ' + (r.available ? 'ok' : 'bad');
        hint.textContent = r.available ? 'Username свободен' : r.reason === 'format' ? '4–20 символов: a–z, 0–9, _, начинается с буквы' : 'Username занят';
        btn.disabled = !available;
      } catch { /* сеть */ }
    }, 350);
  });
  authCard(
    el('h2', {}, 'Создайте профиль'),
    el('p', { class: 'sub' }, 'Фото профиля можно будет добавить на следующем этапе.'),
    el('form', { class: 'card', style: 'padding:0;border:0;background:none;box-shadow:none', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ''; btn.disabled = true;
      try {
        await api('/api/auth/register', 'POST', { ticket, username: un.value, displayName: name.value, bio: bio.value });
        S.me = (await api('/api/me')).user; afterLogin();
      } catch (x) { err.textContent = x.message; btn.disabled = !available; }
    } }, el('label', {}, 'Username', un), hint, el('label', {}, 'Имя', name), el('label', {}, 'О себе', bio), err, btn));
  un.focus();
}

/* ───────── Главный экран ───────── */
async function startMain() {
  connect();
  renderShell();
  await loadChats();
}

function renderShell() {
  root.replaceChildren(el('div', { class: 'shell' + (S.activeId ? ' chat-open' : ''), id: 'shell' },
    el('aside', { class: 'side', id: 'side' }), el('section', { class: 'pane', id: 'pane' })));
  renderSide(); renderPane();
}

function renderSide() {
  const side = $('#side');
  const conn = el('div', { class: 'conn' + (S.online ? ' on' : ''), id: 'conn' }, el('i'), S.online ? 'В сети' : 'Подключение…');
  const nav = el('nav', { class: 'nav' },
    ...[['chats', 'Чаты'], ['profile', 'Профиль'], ['settings', 'Настройки']].map(([id, label]) =>
      el('button', { class: S.tab === id ? 'on' : '', onclick: () => { S.tab = id; S.page = null; renderSide(); } },
        icon({ chats: 'chats', profile: 'user', settings: 'gear' }[id]), label)));
  const head = el('div', { class: 'side-head' }, el('img', { src: '/assets/logo.svg', alt: '' }), el('b', {}, 'Pulse'), conn,
    el('button', { class: 'hbtn', 'aria-label': 'Аккаунты', onclick: accountsSheet }, avatar(S.me.displayName, S.me.id, 'sm', false, S.me.avatarV)));
  if (S.tab === 'profile') { side.replaceChildren(head, profileView(), nav); return; }
  if (S.tab === 'settings') { side.replaceChildren(head, settingsView(), nav); return; }

  const search = el('input', { type: 'search', placeholder: 'Поиск людей по username или имени', value: S.query, id: 'q' });
  let timer;
  search.addEventListener('input', () => {
    S.query = search.value; clearTimeout(timer);
    timer = setTimeout(async () => {
      if (S.query.trim().length < 2) { S.results = null; return renderList(); }
      try { S.results = (await api('/api/users/search?q=' + encodeURIComponent(S.query))).users; } catch { S.results = []; }
      renderList();
    }, 250);
  });
  side.replaceChildren(head, el('div', { class: 'search' }, search), el('div', { class: 'list', id: 'list' }), nav);
  renderList();
}

function renderList() {
  const list = $('#list'); if (!list) return;
  if (S.results) {
    list.replaceChildren(...(S.results.length ? S.results.map((u) =>
      el('button', { class: 'row', onclick: () => openWith(u.id) }, avatar(u.displayName, u.id, '', false, u.avatarV),
        el('div', { class: 'mid' }, el('b', {}, u.displayName), el('div', { class: 'p' }, u.username ? '@' + u.username : ''))))
      : [el('div', { class: 'empty' }, 'Никого не найдено')]));
    return;
  }
  if (!S.chats.length) { list.replaceChildren(el('div', { class: 'empty' }, 'Чатов пока нет. Найдите человека по username и напишите первым.')); return; }
  list.replaceChildren(...S.chats.map((c) => {
    const typing = S.typing[c.id];
    const prefix = c.lastSender === S.me.id ? 'Вы: ' : '';
    return el('button', { class: 'row' + (c.id === S.activeId ? ' active' : ''), onclick: () => openChat(c.id) },
      avatar(c.peer.displayName, c.peer.id, '', c.peer.online, c.peer.avatarV),
      el('div', { class: 'mid' },
        el('div', { class: 't' }, el('b', {}, c.peer.displayName), el('small', {}, c.lastAt ? fmtList(c.lastAt) : '')),
        el('div', { class: 'p' }, el('span', {}, typing ? 'печатает…' : c.lastText ? prefix + c.lastText : 'Нет сообщений'),
          c.unread ? el('span', { class: 'badge' }, String(c.unread)) : null)));
  }));
}

const CUR = '✦';

function pickAvatar(onDone) {
  const inp = el('input', { type: 'file', accept: 'image/*' });
  inp.addEventListener('change', async () => {
    const f = inp.files[0]; if (!f) return;
    try {
      const bmp = await createImageBitmap(f);
      const side = Math.min(bmp.width, bmp.height);
      const c = document.createElement('canvas'); c.width = c.height = 256;
      c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
      const res = await fetch('/api/me/avatar', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Не удалось загрузить');
      S.me.avatarV = d.avatarV; onDone();
    } catch (x) { alert(x.message || 'Не удалось загрузить фото'); }
  });
  inp.click();
}

function giftCells(gifts) {
  return gifts.length ? gifts.map((g) => el('div', { class: 'gchip', title: g.name }, el('span', {}, g.emoji), g.count > 1 ? el('small', {}, '×' + g.count) : null))
    : [el('span', { class: 'sub', style: 'color:var(--muted)' }, 'Подарков пока нет')];
}

function editProfile() {
  const body = openSheet();
  const close = () => body.closest('.sheet-back').remove();
  const name = el('input', { value: S.me.displayName, maxlength: 50 });
  const bio = el('textarea', { rows: 4, maxlength: 200, placeholder: 'Пара слов о себе' }); bio.value = S.me.bio || '';
  const msg = el('div', { class: 'err' });
  body.replaceChildren(
    el('h3', {}, 'Редактировать профиль'),
    el('div', { class: 'phead' }, avatar(S.me.displayName, S.me.id, 'xl', false, S.me.avatarV),
      el('div', { class: 'acts' },
        el('button', { class: 'btn ghost', onclick: () => pickAvatar(() => { close(); renderSide(); }) }, 'Выбрать фото'),
        S.me.avatarV ? el('button', { class: 'btn ghost', onclick: async () => { await api('/api/me/avatar', 'DELETE'); S.me.avatarV = 0; close(); renderSide(); } }, 'Удалить') : null)),
    el('label', {}, 'Имя', name), el('label', {}, 'О себе', bio), msg,
    el('button', { class: 'btn', onclick: async () => {
      try { S.me = { ...S.me, ...(await api('/api/me', 'PATCH', { displayName: name.value, bio: bio.value })).user }; close(); renderSide(); }
      catch (x) { msg.textContent = x.message; }
    } }, 'Сохранить'));
}

function profileView() {
  const me = S.me;
  const mine = el('div', { class: 'gift-row' }, ...giftCells([]));
  api('/api/users/' + me.id).then((d) => mine.replaceChildren(...giftCells(d.gifts))).catch(() => {});
  const bal = el('b', {}, `${me.balance} ${CUR}`);
  const bmsg = el('div', { class: 'hint' });
  const bonus = el('button', { class: 'btn ghost', onclick: async () => {
    try { const r = await api('/api/bonus/claim', 'POST'); S.me.balance = r.balance; bal.textContent = `${r.balance} ${CUR}`; bmsg.className = 'hint ok'; bmsg.textContent = 'Бонус получен!'; }
    catch (x) { bmsg.className = 'hint bad'; bmsg.textContent = x.message; }
  } }, 'Бонус дня');
  const info = (k, v) => el('div', { class: 'prow' }, el('small', {}, k), el('span', {}, v));
  return el('div', { class: 'pscreen' },
    el('div', { class: 'hero' }, el('div', { class: 'banner' }),
      el('button', { class: 'avbtn', 'aria-label': 'Сменить фото', onclick: () => pickAvatar(renderSide) },
        avatar(me.displayName, me.id, 'xl', false, me.avatarV), el('span', { class: 'camera' }, 'Фото')),
      el('h2', {}, me.displayName),
      el('div', { class: 'un' }, me.username ? '@' + me.username : ''),
      el('p', { class: 'bio' + (me.bio ? '' : ' muted') }, me.bio || 'Добавьте описание о себе'),
      el('button', { class: 'btn ghost', onclick: editProfile }, 'Редактировать профиль')),
    el('div', { class: 'card2' }, el('div', { class: 'balance' }, el('div', {}, el('small', {}, 'Баланс'), bal), bonus), bmsg),
    el('div', { class: 'card2' }, el('small', { class: 'cap' }, 'Мои подарки'), mine),
    el('div', { class: 'card2' }, info('Номер', me.phone || 'Не привязан'), info('Username', me.username ? '@' + me.username : '—')));
}

/* ───────── Переключение аккаунтов ───────── */
async function accountsSheet() {
  const body = openSheet();
  const close = () => body.closest('.sheet-back').remove();
  try {
    const { accounts } = await api('/api/accounts');
    body.replaceChildren(
      el('h3', {}, 'Аккаунты'),
      el('div', { class: 'group' }, ...accounts.map((a) => el('button', { class: 'srow', onclick: async () => {
        if (a.current) return close();
        try { await api('/api/accounts/switch', 'POST', { userId: a.id }); location.reload(); } catch (x) { alert(x.message); }
      } }, avatar(a.displayName, a.id, 'sm', false, a.avatarV),
        el('div', { class: 'mid' }, el('b', {}, a.displayName), el('small', {}, a.username ? '@' + a.username : '')),
        a.current ? el('span', { class: 'chev' }, '✓') : null))),
      el('button', { class: 'btn', onclick: () => { close(); S.adding = true; authPhone(); } }, '＋ Добавить аккаунт'));
  } catch (x) { body.replaceChildren(el('div', { class: 'empty' }, x.message)); }
}

/* ───────── Настройки ───────── */
const ACCENTS = [['violet', '#7c5cff'], ['blue', '#2f7bff'], ['green', '#18b97a'], ['pink', '#ff5c9d'], ['orange', '#ff8a3c']];

function tgl(label, sub, checked, onchange) {
  const i = el('input', { type: 'checkbox', class: 'switch', checked });
  i.addEventListener('change', () => onchange(i.checked, i));
  return el('label', { class: 'trow' }, el('div', { class: 'mid' }, el('b', {}, label), sub ? el('small', {}, sub) : null), i);
}
async function savePrivacy(extra) {
  try { S.me = { ...S.me, ...(await api('/api/me', 'PATCH', extra)).user }; } catch (x) { alert(x.message); }
}

function settingsView() {
  const wrap = (title, ...kids) => el('div', { class: 'settings' },
    el('div', { class: 'spage-head' }, el('button', { class: 'back2', onclick: () => { S.page = null; renderSide(); } }, '‹ Назад'), el('h3', {}, title)), ...kids);
  const info = (k, v) => el('div', { class: 'prow' }, el('small', {}, k), el('span', {}, v));

  if (S.page === 'account') {
    return wrap('Аккаунт',
      el('div', { class: 'group' }, info('Имя', S.me.displayName), info('Username', S.me.username ? '@' + S.me.username : '—'), info('Номер', S.me.phone || 'Не привязан')),
      el('button', { class: 'btn ghost', onclick: () => { S.tab = 'profile'; S.page = null; renderSide(); editProfile(); } }, 'Изменить имя и описание'),
      el('button', { class: 'btn danger', onclick: logout }, 'Выйти из аккаунта'),
      el('button', { class: 'linkbtn', onclick: async () => {
        const w = prompt('Аккаунт и все ваши сообщения будут удалены безвозвратно. Для подтверждения введите слово УДАЛИТЬ');
        if (w === null) return;
        try { await api('/api/me/delete', 'POST', { confirm: w }); await logout(); } catch (x) { alert(x.message); }
      } }, 'Удалить аккаунт'));
  }
  if (S.page === 'privacy') {
    return wrap('Приватность', el('div', { class: 'group' },
      tgl('Показывать мой номер', 'Другие увидят его в вашем профиле', S.me.showPhone, (v) => savePrivacy({ showPhone: v })),
      tgl('Показывать username', 'Если выключить, вас не найдут по username', S.me.showUsername, (v) => savePrivacy({ showUsername: v })),
      tgl('Скрывать «онлайн»', 'Никто не увидит, когда вы в сети', S.me.hideLastSeen, (v) => savePrivacy({ hideLastSeen: v }))));
  }
  if (S.page === 'notify') {
    const hint = el('div', { class: 'hint bad' }, ('Notification' in window && Notification.permission === 'denied') ? 'Уведомления запрещены в настройках браузера' : '');
    return wrap('Уведомления', el('div', { class: 'group' },
      tgl('Уведомления в браузере', 'Показывать, когда вкладка закрыта или скрыта', prefs.notify, async (v) => {
        prefs.notify = v; savePrefs();
        if (v && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
        hint.textContent = (v && 'Notification' in window && Notification.permission === 'denied') ? 'Уведомления запрещены в настройках браузера' : '';
      }),
      tgl('Звук сообщений', 'Короткий сигнал при новом сообщении', prefs.sound, (v) => { prefs.sound = v; savePrefs(); if (v) beep(); })), hint);
  }
  if (S.page === 'look') {
    const seg = el('div', { class: 'seg' }, ...[['dark', 'Тёмная'], ['light', 'Светлая'], ['system', 'Системная']].map(([id, label]) =>
      el('button', { class: prefs.theme === id ? 'on' : '', onclick: () => { prefs.theme = id; savePrefs(); applyPrefs(); renderSide(); } }, label)));
    const sw = el('div', { class: 'swatches' }, ...ACCENTS.map(([id, color]) =>
      el('button', { class: 'sw-c' + (prefs.accent === id ? ' on' : ''), style: `background:${color}`, 'aria-label': id, onclick: () => { prefs.accent = id; savePrefs(); applyPrefs(); renderSide(); } })));
    return wrap('Внешний вид', el('small', { class: 'cap' }, 'Тема'), seg, el('small', { class: 'cap' }, 'Цвет акцента'), sw);
  }
  if (S.page === 'security') {
    const cur = el('input', { type: 'password', placeholder: 'Текущий пароль', autocomplete: 'current-password' });
    const nxt = el('input', { type: 'password', placeholder: 'Новый пароль (от 8 символов)', autocomplete: 'new-password' });
    const pmsg = el('div', { class: 'hint' });
    return wrap('Безопасность',
      el('p', { class: 'sub', style: 'color:var(--muted);font-size:14px' }, S.me.hasPassword ? 'Смена пароля завершит вход на других устройствах.' : 'Задайте пароль, чтобы входить по username без кода.'),
      S.me.hasPassword ? cur : null, nxt, pmsg,
      el('button', { class: 'btn', onclick: async () => {
        try { await api('/api/me/password', 'POST', { current: cur.value, next: nxt.value }); S.me.hasPassword = true; pmsg.className = 'hint ok'; pmsg.textContent = 'Пароль изменён'; cur.value = ''; nxt.value = ''; }
        catch (x) { pmsg.className = 'hint bad'; pmsg.textContent = x.message; }
      } }, 'Сохранить пароль'));
  }
  if (S.page === 'about') {
    return wrap('О Pulse', el('div', { class: 'group' }, info('Версия', '0.1'), info('Сервер', location.host)),
      el('p', { class: 'sub', style: 'color:var(--muted);font-size:14px' }, 'Pulse: мессенджер с личными чатами, подарками и профилями.'));
  }

  const item = (ic, label, sub, pg) => el('button', { class: 'srow', onclick: () => { S.page = pg; renderSide(); } },
    el('span', { class: 'sic' }, ic), el('div', { class: 'mid' }, el('b', {}, label), el('small', {}, sub)), el('span', { class: 'chev' }, '›'));
  const staff = S.me.panel || ['owner', 'admin', 'moderator'].includes(S.me.role);
  return el('div', { class: 'settings' }, el('h3', { class: 'stitle' }, 'Настройки'),
    el('div', { class: 'group' },
      el('button', { class: 'srow', onclick: accountsSheet }, el('span', { class: 'sic' }, '👥'), el('div', { class: 'mid' }, el('b', {}, 'Аккаунты'), el('small', {}, 'Переключение без пароля')), el('span', { class: 'chev' }, '›')),
      item('👤', 'Аккаунт', 'Данные, выход, удаление', 'account'),
      item('🔒', 'Приватность', 'Номер, username, онлайн', 'privacy'),
      item('🔔', 'Уведомления', 'Браузер и звук', 'notify'),
      item('🎨', 'Внешний вид', 'Тема и цвет', 'look'),
      item('🛡️', 'Безопасность', 'Пароль', 'security')),
    el('div', { class: 'group' },
      staff ? el('a', { class: 'srow', href: '/admin.html' }, el('span', { class: 'sic' }, '⚙️'), el('div', { class: 'mid' }, el('b', {}, 'Админ-панель'), el('small', {}, 'Управление сервером')), el('span', { class: 'chev' }, '›')) : null,
      item('ℹ️', 'О Pulse', 'Версия и сервер', 'about')));
}

/* ───────── Профиль другого человека и подарки ───────── */
function openSheet() {
  const body = el('div', { class: 'sheet-body' });
  const back = el('div', { class: 'sheet-back', onclick: (e) => { if (e.target === back) back.remove(); } },
    el('div', { class: 'sheet' }, el('button', { class: 'sheet-x', 'aria-label': 'Закрыть', onclick: () => back.remove() }, '✕'), body));
  document.body.append(back);
  return body;
}

async function openProfile(id) {
  const body = openSheet();
  const render = async () => {
    body.replaceChildren(el('div', { class: 'empty' }, 'Загрузка…'));
    try {
      const { user: u, gifts } = await api('/api/users/' + id);
      const self = u.id === S.me.id;
      const phone = u.phoneState === 'none' ? 'Не привязан' : u.phoneState === 'hidden' ? 'Скрыт' : u.phone;
      const status = u.online ? 'онлайн' : u.lastSeen ? lastSeen(u.lastSeen) : 'был(а) недавно';
      const row = (k, v) => el('div', { class: 'prow' }, el('small', {}, k), el('span', {}, v));
      body.replaceChildren(
        el('div', { class: 'phead' }, avatar(u.displayName, u.id, 'xl', u.online, u.avatarV), el('h3', {}, u.displayName), el('div', { class: 'un' }, status)),
        row('О себе', u.bio || '—'),
        row('Username', u.username ? '@' + u.username : 'Скрыт'),
        row('Номер', phone),
        el('div', { class: 'prow' }, el('small', {}, 'Подарки'), el('div', { class: 'gift-row' }, ...giftCells(gifts))),
        self ? null : el('button', { class: 'btn', onclick: () => giftPicker(u, body, render) }, '🎁 Подарить подарок'));
    } catch (x) { body.replaceChildren(el('div', { class: 'empty' }, x.message)); }
  };
  render();
}

async function giftPicker(u, body, done) {
  const g = await api('/api/gifts');
  let sel = null;
  const note = el('input', { placeholder: 'Подпись (необязательно)', maxlength: 100 });
  const err = el('div', { class: 'err' });
  const send = el('button', { class: 'btn', disabled: true, onclick: async () => {
    send.disabled = true; err.textContent = '';
    try { const r = await api('/api/gifts/send', 'POST', { toId: u.id, giftId: sel.id, note: note.value }); S.me.balance = r.balance; done(); }
    catch (x) { err.textContent = x.message; send.disabled = false; }
  } }, 'Выберите подарок');
  const cells = g.catalog.map((it) => {
    const b = el('button', { class: 'gift', onclick: () => {
      sel = it; cells.forEach((c) => c.classList.toggle('on', c === b));
      send.disabled = false; send.textContent = `Отправить за ${it.price} ${CUR}`;
    } }, el('span', { class: 'ge' }, it.emoji), el('b', {}, it.name), el('small', {}, `${it.price} ${CUR}`));
    return b;
  });
  body.replaceChildren(
    el('h3', {}, 'Подарок для ' + u.displayName),
    el('p', { class: 'sub', style: 'color:var(--muted)' }, `Ваш баланс: ${g.balance} ${CUR}` + (g.bonusReady ? ' · в профиле ждёт ежедневный бонус' : '')),
    el('div', { class: 'gift-grid' }, ...cells), note, err, send,
    el('button', { class: 'btn ghost', onclick: done }, 'Назад'));
}

async function logout() {
  let out = {};
  try { out = await api('/api/auth/logout', 'POST'); } catch { /* ignore */ }
  if (out.switched) { location.reload(); return; }
  const ws = S.ws; S.ws = null; S.me = null; ws && ws.close();
  Object.assign(S, { chats: [], activeId: null, msgs: {}, reply: null, editing: null, tab: 'chats', page: null, query: '', results: null });
  authPhone();
}

/* ───────── Чаты и сообщения ───────── */
async function loadChats() {
  try { S.chats = (await api('/api/chats')).chats; } catch (e) { if (e.status === 401) return logout(); }
  renderList();
}

async function openWith(userId) {
  const { id } = await api('/api/chats/direct', 'POST', { userId });
  S.query = ''; S.results = null;
  await loadChats(); renderSide();
  openChat(id);
}

async function openChat(id) {
  S.activeId = id; S.reply = null; S.editing = null;
  $('#shell').classList.add('chat-open');
  if (!S.msgs[id]) S.msgs[id] = (await api(`/api/chats/${id}/messages`)).messages;
  renderPane(); renderList(); markRead();
}

function chat() { return S.chats.find((c) => c.id === S.activeId); }

function markRead() {
  const list = S.msgs[S.activeId]; if (!list || !list.length) return;
  const last = list[list.length - 1].id;
  const c = chat();
  if (c && c.unread && S.ws && S.ws.readyState === 1) {
    S.ws.send(JSON.stringify({ t: 'read', chatId: c.id, upTo: last }));
    c.unread = 0; renderList();
  }
}

function statusText(c) {
  if (S.typing[c.id]) return 'печатает…';
  return c.peer.online ? 'онлайн' : c.peer.lastSeen ? lastSeen(c.peer.lastSeen) : 'был(а) недавно';
}

function renderPane() {
  const pane = $('#pane'); if (!pane) return;
  const c = chat();
  if (!c) {
    pane.replaceChildren(el('div', { class: 'pane-empty' }, el('img', { src: '/assets/logo.svg', alt: '' }), 'Выберите чат или найдите человека по username'));
    return;
  }
  const status = el('small', { id: 'status', class: S.typing[c.id] ? 'typing' : '' }, statusText(c));
  const input = el('textarea', { rows: 1, id: 'input', placeholder: 'Сообщение', maxlength: 4000 });
  let lastTyping = 0;
  input.addEventListener('input', () => {
    input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px';
    if (Date.now() - lastTyping > 2500 && S.ws && S.ws.readyState === 1) {
      lastTyping = Date.now(); S.ws.send(JSON.stringify({ t: 'typing', chatId: c.id }));
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) { e.preventDefault(); submit(); }
  });
  const submit = () => {
    const text = input.value.trim();
    if (!text || !S.ws || S.ws.readyState !== 1) return;
    if (S.editing) S.ws.send(JSON.stringify({ t: 'edit', id: S.editing.id, text }));
    else S.ws.send(JSON.stringify({ t: 'send', chatId: c.id, text, replyTo: S.reply ? S.reply.id : null }));
    S.reply = null; S.editing = null; input.value = ''; input.style.height = 'auto'; renderBar();
  };
  const bar = el('div', { id: 'bar' });
  pane.replaceChildren(
    el('header', { class: 'chat-head' },
      el('button', { class: 'back', 'aria-label': 'Назад', onclick: () => { S.activeId = null; $('#shell').classList.remove('chat-open'); renderPane(); renderList(); } }, icon('back')),
      el('button', { class: 'hbtn', 'aria-label': 'Профиль', onclick: () => openProfile(c.peer.id) }, avatar(c.peer.displayName, c.peer.id, 'sm', c.peer.online, c.peer.avatarV)),
      el('div', { class: 'who hbtn', onclick: () => openProfile(c.peer.id) }, el('b', {}, c.peer.displayName), status)),
    el('div', { class: 'msgs', id: 'msgs' }),
    el('div', { class: 'composer' }, bar,
      el('div', { class: 'inrow' }, input, el('button', { class: 'send', 'aria-label': 'Отправить', onclick: submit }, icon('send')))));
  renderMsgs(true); renderBar();
  if (!('ontouchstart' in window)) input.focus();
}

function renderBar() {
  const bar = $('#bar'); if (!bar) return;
  const ctx = S.editing ? { label: 'Редактирование: ' + S.editing.text } : S.reply ? { label: 'Ответ: ' + (S.reply.text || '') } : null;
  bar.replaceChildren(...(ctx ? [el('div', { class: 'replybar' }, el('span', {}, ctx.label),
    el('button', { 'aria-label': 'Отмена', onclick: () => { S.reply = null; if (S.editing) { S.editing = null; $('#input').value = ''; } renderBar(); } }, '✕'))] : []));
  if (S.editing) { const i = $('#input'); i.value = S.editing.text; i.focus(); }
}

function renderMsgs(scroll) {
  const box = $('#msgs'); if (!box) return;
  const c = chat(); const list = S.msgs[S.activeId] || [];
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren(...list.map((m) => {
    const own = m.senderId === S.me.id;
    const b = el('div', { class: 'msg' + (own ? ' own' : '') + (m.deleted ? ' del' : '') });
    if (m.replyTo && !m.deleted) b.append(el('div', { class: 'rp' }, m.replyText || 'Сообщение удалено'));
    b.append(document.createTextNode(m.deleted ? 'Сообщение удалено' : m.text));
    const read = own && c && c.peerRead >= m.id;
    b.append(el('div', { class: 'meta' }, (m.editedAt ? 'изменено · ' : '') + fmtTime(m.createdAt) + (own ? (read ? ' ✓✓' : ' ✓') : '')));
    if (!m.deleted) b.addEventListener('click', (e) => { e.stopPropagation(); showMenu(b, m, own); });
    return b;
  }));
  if (scroll || atBottom) box.scrollTop = box.scrollHeight;
}

function showMenu(bubble, m, own) {
  document.querySelectorAll('.menu').forEach((x) => x.remove());
  const close = () => menu.remove();
  const item = (label, fn, cls) => el('button', { class: cls, onclick: () => { close(); fn(); } }, label);
  const menu = el('div', { class: 'menu' },
    item('Ответить', () => { S.reply = m; S.editing = null; renderBar(); $('#input').focus(); }),
    ...(own ? [item('Изменить', () => { S.editing = m; S.reply = null; renderBar(); }),
      item('Удалить', () => S.ws.send(JSON.stringify({ t: 'delete', id: m.id })), 'd')] : []));
  bubble.append(menu);
  setTimeout(() => document.addEventListener('click', close, { once: true }), 0);
}

/* ───────── WebSocket ───────── */
function setConn(on) {
  S.online = on;
  const c = $('#conn'); if (c) { c.classList.toggle('on', on); c.lastChild.textContent = on ? 'В сети' : 'Подключение…'; }
}

function connect() {
  if (S.ws || !S.me) return;
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  S.ws = ws;
  ws.onopen = () => { setConn(true); if (S.me) loadChats(); };
  ws.onclose = () => {
    setConn(false); if (S.ws === ws) S.ws = null;
    if (S.me) { api('/api/me').catch((e) => { if (e.status === 401) logout(); }); setTimeout(connect, 2000); }
  };
  ws.onmessage = (e) => { try { onWs(JSON.parse(e.data)); } catch { /* ignore */ } };
}

function onWs(m) {
  if (m.t === 'message') {
    const msg = m.message;
    if (prefs.sound && msg.senderId !== S.me.id) beep();
    const list = S.msgs[msg.chatId];
    if (list && !list.some((x) => x.id === msg.id)) list.push(msg);
    delete S.typing[msg.chatId];
    const known = S.chats.some((c) => c.id === msg.chatId);
    const done = () => {
      if (msg.chatId === S.activeId) { renderMsgs(msg.senderId === S.me.id); if (msg.senderId !== S.me.id) { const c = chat(); if (c) c.unread = 1; markRead(); } }
      renderList();
    };
    // обновляем превью и счётчики из базы
    loadChats().then(() => { if (!known) renderSide(); done(); });
    notify(msg);
  } else if (m.t === 'typing') {
    S.typing[m.chatId] = true; refreshStatus();
    clearTimeout(onWs.t?.[m.chatId]); (onWs.t ||= {})[m.chatId] = setTimeout(() => { delete S.typing[m.chatId]; refreshStatus(); }, 3500);
  } else if (m.t === 'read') {
    const c = S.chats.find((x) => x.id === m.chatId);
    if (c && m.userId !== S.me.id) { c.peerRead = Math.max(c.peerRead, m.upTo); if (m.chatId === S.activeId) renderMsgs(false); }
  } else if (m.t === 'edited' || m.t === 'deleted') {
    const id = m.t === 'edited' ? m.message.id : m.id, chatId = m.t === 'edited' ? m.message.chatId : m.chatId;
    const list = S.msgs[chatId]; if (!list) return;
    const i = list.findIndex((x) => x.id === id);
    if (i >= 0) { if (m.t === 'edited') list[i] = m.message; else Object.assign(list[i], { deleted: true, text: null }); }
    if (chatId === S.activeId) renderMsgs(false);
    loadChats();
  } else if (m.t === 'presence') {
    const c = S.chats.find((x) => x.peer.id === m.userId);
    if (c) { c.peer.online = m.online; c.peer.lastSeen = m.lastSeen; renderList(); refreshStatus(); const h = $('.chat-head .avatar'); if (h && c.id === S.activeId) h.classList.toggle('on', m.online); }
  }
}

function refreshStatus() {
  renderList();
  const c = chat(), s = $('#status'); if (!c || !s) return;
  s.textContent = statusText(c); s.className = S.typing[c.id] ? 'typing' : '';
}

/* Уведомления браузера: показываем, если вкладка скрыта */
function notify(msg) {
  if (!S.me || !prefs.notify || msg.senderId === S.me.id || !document.hidden || !('Notification' in window)) return;
  if (Notification.permission === 'default') Notification.requestPermission();
  if (Notification.permission !== 'granted') return;
  const c = S.chats.find((x) => x.id === msg.chatId);
  new Notification(c ? c.peer.displayName : 'Pulse', { body: msg.text || '', icon: '/assets/logo.svg' });
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
boot();
