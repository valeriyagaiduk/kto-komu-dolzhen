// ============================================================
// cp-webhook.js
// Принимает уведомление "Pay" от CloudPayments после успешной оплаты.
// Проверяет подлинность подписи, генерирует одноразовую Telegram-ссылку,
// сохраняет её, при наличии email — отправляет письмо.
//
// НАСТРОЙКА В ЛИЧНОМ КАБИНЕТЕ CLOUDPAYMENTS:
// Сайты → [ваш сайт] → Уведомления → Pay:
//   Адрес: https://<ваш-сайт>.netlify.app/.netlify/functions/cp-webhook
//   HTTP-метод: POST
//   Кодировка: UTF8
// ============================================================

const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { getStore } = require('@netlify/blobs');

// ⚠️ Переменные окружения — заданы в Netlify: Site settings → Environment variables
const CP_API_SECRET = process.env.CP_API_SECRET;       // "Пароль для API" из личного кабинета CloudPayments (НЕ Public ID)
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN; // токен от @BotFather
const TELEGRAM_CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID; // числовой id канала (закрытый канал "Тест для пар")
const SMTP_EMAIL = process.env.SMTP_EMAIL;               // адрес отдельной почты на Яндексе
const SMTP_PASSWORD = process.env.SMTP_PASSWORD;         // пароль приложения из Яндекс ID → Безопасность → Пароли приложений
const NETLIFY_SITE_ID = process.env.NETLIFY_SITE_ID;    // Site ID из Project configuration → General
const NETLIFY_BLOBS_TOKEN = process.env.NETLIFY_BLOBS_TOKEN; // Personal Access Token из User settings → Applications

// Явная настройка Blobs — автоопределение не срабатывало в проде (MissingBlobsEnvironmentError)
function getPaymentsStore() {
  return getStore({
    name: 'cp-payments',
    siteID: NETLIFY_SITE_ID,
    token: NETLIFY_BLOBS_TOKEN,
  });
}

function verifySignature(rawBody, headers) {
  if (!CP_API_SECRET) return false;
  const sign = (text) => crypto.createHmac('sha256', CP_API_SECRET).update(text, 'utf8').digest('base64');
  // CloudPayments шлёт две подписи: X-Content-HMAC (от тела как есть)
  // и Content-HMAC (от раскодированного тела). Принимаем любую из них.
  const valid = [sign(rawBody)];
  try { valid.push(sign(decodeURIComponent(rawBody.replace(/\+/g, ' ')))); } catch (e) {}
  return [headers['x-content-hmac'], headers['content-hmac']].some((h) => h && valid.includes(h));
}

async function createTelegramInviteLink() {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/createChatInviteLink`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHANNEL_ID,
      member_limit: 2,          // ссылка на двоих — для пары, каждый партнёр заходит по ней
      name: 'Покупка теста'
    })
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error('Telegram API error: ' + JSON.stringify(data));
  }
  return data.result.invite_link;
}

let cachedTransporter = null;
function getTransporter() {
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: 'smtp.yandex.ru',
      port: 465,
      secure: true, // SSL
      auth: {
        user: SMTP_EMAIL,
        pass: SMTP_PASSWORD, // именно пароль приложения, не обычный пароль от почты
      },
    });
  }
  return cachedTransporter;
}

async function sendEmail(toEmail, inviteLink) {
  if (!SMTP_EMAIL || !SMTP_PASSWORD || !toEmail) return; // email не обязателен — если нет настроек/адреса, просто пропускаем
  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"Кто кому должен" <${SMTP_EMAIL}>`,
      to: toEmail,
      subject: 'Ваш доступ к тесту «Кто кому должен»',
      html: `
        <p>Спасибо за покупку!</p>
        <p>Вот ваша персональная ссылка на закрытый канал с тестом и материалами:</p>
        <p><a href="${inviteLink}">${inviteLink}</a></p>
        <p><b>Перешлите эту же ссылку партнёру</b> — она рассчитана на двоих, каждый заходит по ней сам, отдельно на своём телефоне. После того как по ней зайдут два человека, она перестанет работать — это нормально, так и должно быть.</p>
      `,
    });
  } catch (e) {
    // Не роняем весь webhook, если письмо не отправилось — ссылка всё равно сохранена и покажется на экране
    console.error('Email send failed:', e);
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : event.body || '';

  if (!verifySignature(rawBody, event.headers)) {
    // Подпись не совпала — это не настоящий запрос от CloudPayments
    return { statusCode: 401, body: 'Invalid signature' };
  }

  // Тело приходит в формате form-urlencoded (ключ=значение), парсим вручную
  const params = new URLSearchParams(rawBody);
  const transactionId = params.get('TransactionId');
  const email = params.get('Email');
  const testMode = params.get('TestMode');

  if (!transactionId) {
    return { statusCode: 400, body: 'Missing TransactionId' };
  }

  try {
    const inviteLink = await createTelegramInviteLink();

    const store = getPaymentsStore();
    await store.setJSON(transactionId, {
      link: inviteLink,
      key: params.get('InvoiceId') || null, // секрет покупателя, чтобы ссылку нельзя было забрать перебором номеров
      email: email || null,
      testMode: testMode === 'true',
      createdAt: new Date().toISOString()
    });

    if (email) {
      await sendEmail(email, inviteLink);
    }

    // CloudPayments ждёт именно такой ответ, чтобы считать уведомление обработанным
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 0 })
    };
  } catch (err) {
    console.error('cp-webhook error:', err);
    // code:0 всё равно возвращаем, чтобы CloudPayments не долбил повторными попытками
    // бесконечно из-за нашей внутренней ошибки — саму проблему смотрим в логах Netlify
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 0 })
    };
  }
};
