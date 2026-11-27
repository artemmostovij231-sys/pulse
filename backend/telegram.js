// Доставка кодов через Telegram-бота. Человек один раз открывает бота и нажимает «Поделиться номером».
// Telegram сам подтверждает, что номер принадлежит этому аккаунту (contact.user_id === from.id).
import { q } from './db.js';

const api = (m) => `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${m}`;
export let botUsername = '';

async function call(method, body) {
  const r = await fetch(api(method), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(`Telegram ${method}: ${d.description || r.status}`);
  return d.result;
}
export const tgSend = (chat_id, text, extra = {}) => call('sendMessage', { chat_id, text, ...extra });

async function handle(m) {
  if (!m || !m.from || m.chat.type !== 'private') return;
  const chat = m.chat.id;
  if (m.contact) {
    if (m.contact.user_id !== m.from.id) return tgSend(chat, 'Поделитесь своим номером кнопкой «Поделиться номером».');
    const phone = '+' + String(m.contact.phone_number).replace(/\D/g, '');
    await q(`insert into telegram_links (phone, chat_id) values ($1, $2)
             on conflict (phone) do update set chat_id = excluded.chat_id`, [phone, chat]);
    return tgSend(chat, `Готово! Номер ${phone} привязан. Вернитесь в Pulse и нажмите «Получить код».`, { reply_markup: { remove_keyboard: true } });
  }
  return tgSend(chat, 'Привет! Это бот кодов Pulse. Нажмите кнопку ниже, чтобы поделиться номером. Коды входа будут приходить сюда.',
    { reply_markup: { keyboard: [[{ text: 'Поделиться номером', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
}

export async function startBot() {
  if (process.env.SMS_PROVIDER !== 'telegram' || !process.env.TELEGRAM_BOT_TOKEN) return;
  try { botUsername = (await call('getMe')).username; await call('deleteWebhook'); }
  catch (e) { console.error('Telegram-бот не запущен:', e.message); return; }
  console.log('Telegram-бот запущен: @' + botUsername);
  let offset = 0;
  (async () => {
    for (;;) {
      try {
        const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
        for (const u of updates) { offset = u.update_id + 1; await handle(u.message).catch((e) => console.error('tg:', e.message)); }
      } catch (e) { console.error('tg poll:', e.message); await new Promise((r) => setTimeout(r, 5000)); }
    }
  })();
}
