// Наскрізна перевірка на живому сайті: пошук → розшифровка → плеєр → m3u8,
// плюс сценарій «сайт змінив ключ» (стартуємо з неправильним паролем і чекаємо, що плагін знайде правильний).
const P = require('../uawatch.js');
const CryptoJS = require('crypto-js');
const UA = { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36' } };

const store = {};
const ctx = {
  get: (url, ok, fail, h) => fetch(url, h ? { headers: Object.assign({}, UA.headers, h) } : UA).then(r => r.text()).then(ok, e => fail(String(e))),
  crypto: (cb) => cb(CryptoJS),
  storage: { get: (k, d) => (k in store ? store[k] : d), set: (k, v) => { store[k] = v; } }
};
const S = P.UASerials;
const p = (fn, ...a) => new Promise((res, rej) => fn(ctx, ...a, res, rej));
const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } };

(async () => {
  const cases = [
    { movie: { original_name: 'South Park', name: 'Південний парк', first_air_date: '1997-08-13' }, type: 'series' },
    { movie: { original_title: 'Black Phone 2', title: 'Чорний телефон 2', release_date: '2025-10-16' }, type: 'movie' }
  ];
  for (const c of cases) {
    const q = c.movie.original_title || c.movie.original_name;
    const results = await p(S.search, q);
    const best = P.Util.pickBest(results, c.movie);
    assert(best, 'автовибір для ' + q);
    const media = await p(S.load, best);
    assert(media.type === c.type, q + ': тип ' + media.type);
    const v = media.type === 'series' ? media.seasons[0].episodes[0].variants[0] : media.variants[0];
    const m3u = await fetch(v.url, UA).then(r => r.text());
    assert(m3u.startsWith('#EXTM3U'), q + ': m3u8');
    console.log('ok:', q, '→', best.title, media.type === 'series' ? `(${media.seasons.length} сезонів)` : '');
  }

  // Ключ змінився: кладемо в Storage неправильний пароль і підміняємо вбудований
  store['uawatch_uaserials_pass'] = 'WRONGPASS';
  const realDefault = S.DEFAULT_PASS;
  const page = await fetch('https://uaserials.com/915-pivdennyi-park.html', UA).then(r => r.text());
  const tags = S.extractTags(page);
  let threw = false;
  try { S.decryptAll(tags, 'WRONGPASS', CryptoJS); } catch (e) { threw = true; }
  assert(threw, 'неправильний пароль має давати помилку');

  // Пошук пароля в скриптах сайту (статичний розбір)
  let found = null;
  for (const u of S.scriptUrls(page)) {
    const js = await fetch(u, UA).then(r => r.text());
    try { found = S.passwordFromScript(js); console.log('пароль знайдено в', u.replace(/\?.*/, '')); break; } catch (e) { }
  }
  assert(found === realDefault, 'знайдений пароль ' + found + ' ≠ ' + realDefault);
  console.log('ok: автопошук ключа →', found);

  // Повний шлях load(): і збережений, і вбудований паролі неправильні → плагін має сам знайти ключ і зберегти його
  S.DEFAULT_PASS = 'ALSO_WRONG';
  store['uawatch_uaserials_pass'] = 'WRONGPASS';
  const media = await p(S.load, { url: 'https://uaserials.com/915-pivdennyi-park.html', title: 'South Park' });
  S.DEFAULT_PASS = realDefault;
  assert(media.type === 'series' && media.seasons.length > 0, 'load після зміни ключа');
  assert(store['uawatch_uaserials_pass'] === realDefault, 'новий ключ збережено');
  console.log('ok: load() із «зміненим» ключем → знайшов і зберіг', store['uawatch_uaserials_pass']);
  console.log('ALL OK');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
