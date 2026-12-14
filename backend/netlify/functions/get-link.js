// ============================================================
// get-link.js
// Страница "спасибо за покупку" опрашивает эту функцию каждые 1.5 сек,
// пока webhook (cp-webhook.js) не сохранит готовую ссылку по этому TransactionId.
// ============================================================

const { getStore } = require('@netlify/blobs');

const NETLIFY_SITE_ID = process.env.NETLIFY_SITE_ID;
const NETLIFY_BLOBS_TOKEN = process.env.NETLIFY_BLOBS_TOKEN;

// Лендинг живёт на GitHub Pages, поэтому разрешаем ему обращаться к этой функции
const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': 'https://valeriyagaiduk.github.io'
};

exports.handler = async (event) => {
  const transactionId = event.queryStringParameters && event.queryStringParameters.tx;

  if (!transactionId) {
    return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ ready: false, error: 'no tx' }) };
  }

  const store = getStore({
    name: 'cp-payments',
    siteID: NETLIFY_SITE_ID,
    token: NETLIFY_BLOBS_TOKEN,
  });

  const data = await store.get(transactionId, { type: 'json' });

  if (!data) {
    // Ссылка ещё не готова — webhook мог не успеть обработаться (обычно занимает 1-3 секунды)
    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ ready: false })
    };
  }

  if (data.key && data.key !== event.queryStringParameters.k) {
    return { statusCode: 403, headers: HEADERS, body: JSON.stringify({ ready: false }) };
  }

  return {
    statusCode: 200,
    headers: HEADERS,
    body: JSON.stringify({ ready: true, link: data.link })
  };
};
