// AniTube: групування сезонів, дерево озвучок/плеєрів, розв'язання Ashdi-серії в m3u8.
const P = require('../uawatch.js');
const UA = { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36' } };
const ctx = {
  get: (url, ok, fail, h) => fetch(url, h ? { headers: Object.assign({}, UA.headers, h) } : UA).then(r => r.ok ? r.text() : Promise.reject('HTTP ' + r.status)).then(ok, e => fail(String(e))),
  crypto: (cb) => cb(require('crypto-js')),
  storage: { get: (k, d) => d, set: () => {} }
};
const A = P.AniTube;
const p = (fn, ...a) => new Promise((res, rej) => fn(ctx, ...a, res, rej));
const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } };

(async () => {
  // TMDB: Dorohedoro, оригінал японською — збіг має знайтись за українською назвою
  const movie = { original_name: 'ドロヘドロ', name: 'Дорохедоро', first_air_date: '2020-01-12' };
  const titles = ['ドロヘドロ', 'Бруд до бруду', 'Дорохедоро', 'Dorohedoro'];
  let all = [];
  for (const q of titles) {
    const r = await p(A.search, q).catch(() => []);
    r.forEach(x => { const own = all.find(y => y.id === x.id); if (!own) all.push(x); else x.parts.forEach(pt => { if (!own.parts.some(o => o.url === pt.url)) own.parts.push(pt); }); });
  }
  const best = P.Util.pickBest(all, movie, titles);
  assert(best, 'автовибір: ' + JSON.stringify(all.map(r => [r.title, r.year, r.parts.length])));
  console.log('ok: тайтл', best.title, '| частин (сезонів):', best.parts.map(x => x.season).join(','), '| рік', best.year);
  const media = await p(A.load, best);
  assert(media.type === 'series', 'серіал');
  for (const S of media.seasons) {
    const voices = P.Media.voicesOf(S);
    console.log(`ok: ${S.title}: ${S.episodes.length} серій; озвучки: ${voices.join(', ')}; плеєри(${voices[0]}): ${P.Media.playersOf(S, voices[0]).join(', ')}`);
  }
  const v = media.seasons[media.seasons.length - 1].episodes[0].variants[0];
  const stream = await new Promise((res, rej) => P.Embeds.resolve(ctx, v.embed, res, rej));
  const m3u = await fetch(stream.url, UA).then(r => r.text());
  assert(m3u.startsWith('#EXTM3U'), 'm3u8');
  console.log('ok: серія 1 →', v.player, '→ m3u8');
  // MP4Upload: пряме mp4 зі сторінки плеєра
  const S2 = media.seasons[media.seasons.length - 1];
  const mv = S2.episodes.map(e => e.variants.find(x => x.player === 'MP4Upload')).find(Boolean);
  assert(mv, 'є варіант MP4Upload');
  const mp4 = await new Promise((res, rej) => P.Embeds.resolve(ctx, mv.embed, res, rej));
  const head = await fetch(mp4.url, { headers: { Range: 'bytes=0-15' } });
  assert(head.status === 206 || head.status === 200, 'mp4 доступний: ' + head.status);
  console.log('ok: MP4Upload (' + mv.voice + ') → mp4');
  console.log('ANITUBE OK');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
