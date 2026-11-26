// Отправка SMS. Провайдер выбирается через SMS_PROVIDER.
export async function sendSms(phone, text) {
  const provider = process.env.SMS_PROVIDER || 'console';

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
