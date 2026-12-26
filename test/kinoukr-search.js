// KinoUkr: назви з розділовими знаками мають знаходитись і вибиратись автоматично.
const P = require('../uawatch.js');
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36' };
const ctx = { get: (u, ok, no) => fetch(u, { headers: UA, signal: AbortSignal.timeout(20000) }).then(r => r.ok ? r.text() : Promise.reject('HTTP ' + r.status)).then(ok, e => no(String(e))) };
const films = [['Dune: Part Two', 2024], ['Spider-Man: No Way Home', 2021], ['Avatar: The Way of Water', 2022], ['Deadpool & Wolverine', 2024],
  ["Harry Potter and the Philosopher's Stone", 2001], ['Mission: Impossible - Fallout', 2018], ['Squid Game', 2021], ['Oppenheimer', 2023]];
(async () => {
  let found = 0;
  for (let i = 0; i < films.length; i += 2) await Promise.all(films.slice(i, i + 2).map(([t, y]) => new Promise(done => {
    P.KinoUkr.search(ctx, t, r => {
      const b = P.Util.pickBest(r, { original_title: t, release_date: y + '-06-01' });
      if (b) found++;
      console.log(b ? 'ok:' : '--:', t, '→', b ? b.title + ' (' + b.year + ')' : r.map(x => x.original + '/' + x.year).join(' | ') || 'пусто');
      done();
    }, e => { console.log('--:', t, e); done(); });
  })));
  console.log('знайдено', found, 'з', films.length);
  if (found < 6) { console.error('FAIL'); process.exit(1); }
})();
