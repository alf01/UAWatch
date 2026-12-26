// AniTube як на Tizen: прямий запит не може задати Referer (браузер його вирізає) → плейлист 403,
// плагін має перейти на вбудований проксі, причому і сторінку, і плейлист брати через нього (user_hash прив'язаний до IP).
const P = require('../uawatch.js');
const PROXY = 'https://uawatch-proxy.uawatch.workers.dev/?url=';
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36' };
const strip = h => { const o = Object.assign({}, UA, h || {}); delete o.Referer; return o; }; // як XHR у браузері/Tizen
const go = (url, ok, fail, h) => fetch(url, { headers: h }).then(r => r.ok ? r.text() : Promise.reject('HTTP ' + r.status)).then(ok, e => fail(String(e)));
let viaProxyUsed = 0;
const ctx = {
  direct: (u, ok, fail, h) => go(u, ok, fail, strip(h)),
  viaProxy: (u, ok, fail, h) => { viaProxyUsed++; go(PROXY + encodeURIComponent(u), ok, fail, strip(h)); },
  get: (u, ok, fail, h) => go(u, ok, fail, strip(h)),
  crypto: cb => cb(require('crypto-js')),
  storage: { get: (k, d) => d, set: () => {} }
};
const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } };
const part = 'https://anitube.in.ua/5810-brud-do-brudu-dorohedoro-2-sezon.html';
P.AniTube.load(ctx, { url: part, parts: [{ url: part, season: 2 }] }, media => {
  assert(media && media.type === 'series' && media.seasons[0].episodes.length > 0, 'серії через проксі');
  assert(viaProxyUsed >= 2, 'сторінка і плейлист мали піти через проксі (було ' + viaProxyUsed + ')');
  console.log('ok: AniTube без Referer → вбудований проксі: ' + media.seasons[0].episodes.length + ' серій, запитів через проксі: ' + viaProxyUsed);
  console.log('ANITUBE-PROXY OK');
}, err => {
  // З грудня 2026 AniTube віддає 403 нашому воркеру. Це не помилка плагіна: перевіряємо, що користувач бачить зрозумілу причину.
  assert(viaProxyUsed >= 1 && /блокує проксі/.test(err), 'зрозуміле повідомлення про блокування: ' + err);
  console.log('УВАГА: AniTube блокує проксі — на Tizen/у браузері джерело не працює (повідомлення показується)');
});
