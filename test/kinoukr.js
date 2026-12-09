// KinoUkr (kinoukr.tv → плеєр Ashdi): пошук, автовибір, сезони/озвучки, фільм з кількома озвучками, m3u8.
const P = require('../uawatch.js');
const UA = { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36' } };
const ctx = {
  get: (url, ok, fail, h) => fetch(url, h ? { headers: Object.assign({}, UA.headers, h) } : UA).then(r => r.ok ? r.text() : Promise.reject('HTTP ' + r.status)).then(ok, e => fail(String(e))),
  crypto: (cb) => cb(require('crypto-js')),
  storage: { get: (k, d) => d, set: () => {} }
};
const K = P.KinoUkr;
const p = (fn, ...a) => new Promise((res, rej) => fn(ctx, ...a, res, rej));
const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } };

(async () => {
  const cases = [
    { movie: { original_name: 'South Park', name: 'Південний парк', first_air_date: '1997-08-13' }, type: 'series' },
    { movie: { original_title: 'Black Phone 2', title: 'Чорний телефон 2', release_date: '2025-10-16' }, type: 'movie' }
  ];
  for (const c of cases) {
    const q = c.movie.original_title || c.movie.original_name;
    const results = await p(K.search, q);
    const best = P.Util.pickBest(results, c.movie);
    assert(best, 'автовибір для ' + q + ': ' + JSON.stringify(results.map(r => [r.title, r.original, r.year])));
    const media = await p(K.load, best);
    assert(media.type === c.type, q + ': тип ' + media.type);
    let v;
    if (media.type === 'series') {
      const S = media.seasons[0];
      const voices = P.Media.voicesOf(S);
      console.log(`ok: ${q} → ${best.title}: ${media.seasons.length} сезонів, s1: ${S.episodes.length} серій, озвучки: ${voices.join(', ')}`);
      assert(voices.length > 1, 'кілька озвучок');
      v = S.episodes[0].variants[0];
    } else {
      console.log(`ok: ${q} → ${best.title}: озвучки: ${media.variants.map(x => x.voice).join(', ')}`);
      v = media.variants[0];
    }
    const m3u = await fetch(v.url, UA).then(r => r.text());
    assert(m3u.startsWith('#EXTM3U'), q + ': m3u8');
  }
  // запит кирилицею не повинен ламати пошук (помилка або порожньо — але без винятку)
  await p(K.search, 'Південний парк').then(r => console.log('ok: кирилиця →', r.length, 'результатів'), e => console.log('ok: кирилиця → помилка обробляється:', e));
  console.log('KINOUKR OK');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
