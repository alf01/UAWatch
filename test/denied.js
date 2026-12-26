// Причини відмови: регіон і обмежений плеєр розпізнаються, звичайні сторінки — ні.
const assert = require('assert');
const { Util, UASerials } = require('../uawatch.js');
assert(/регіоні/.test(Util.denied('<h2>Перегляд недоступний у вашому регіоні</h2>')));
assert(/обмежене/.test(Util.denied('<center>403 FORBIDDEN</center>')));
assert.strictEqual(Util.denied('<html>' + 'x'.repeat(500) + '403 forbidden</html>'), '');
assert.strictEqual(Util.denied('file: "abc"'), '');
const load = page => new Promise((ok, no) => UASerials.load({ get: (u, k) => k(page) }, { url: 'x' }, ok, no)).catch(e => e);
load('<div>Перегляд недоступний у вашому регіоні</div>').then(e => { assert(/регіоні/.test(e)); console.log('DENIED OK'); });
