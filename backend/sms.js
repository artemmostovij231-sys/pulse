import { q } from './db.js';
import { tgSend } from './telegram.js';

// Доставка кода входа. Провайдер выбирается через SMS_PROVIDER:
//   console  — в консоль/логи сервера (только для разработки)
//   telegram — сообщение от вашего Telegram-бота (бесплатно)
//   twilio   — настоящее SMS через Twilio
export async function sendSms(phone, text) {
  const provider = process.env.SMS_PROVIDER || 'console';

  if (provider === 'telegram') {
    const r = await q('select chat_id from telegram_links where phone = $1', [phone]);
    if (!r.rowCount) { const e = new Error('NO_LINK'); e.code = 'NO_LINK'; throw e; }
    await tgSend(r.rows[0].chat_id, text);
    return { dev: false };
  }

  if (provider === 'twilio') {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_FROM: from } = process.env;
    if (!sid || !token || !from) throw new Error('Twilio не настроен: проверьте .env');
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ To: phone, From: from, Body: text })
    });
    if (!res.ok) throw new Error('Twilio вернул ошибку ' + res.status);
    return { dev: false };
  }

  console.log(`[SMS dev] ${phone}: ${text}`);
  return { dev: true };
}
