/*
 * UAWatch — онлайн-джерела з українською озвучкою для Lampa.
 *
 * Кнопка «UAWatch» у картці фільму/серіалу → вибір джерела (балансера) → пошук →
 * сезон → озвучка → серія → відтворення плеєром Lampa (з плейлистом сезону і прогресом перегляду).
 *
 * Балансери:
 *   - uaserials — uaserials.com (плеєр tortuga.tw)
 * Як додати новий балансер — див. README.md, розділ «Новий балансер».
 *
 * Мережа: сторінки джерел зазвичай не віддають CORS-заголовків.
 *   - Android (нативні запити) і Samsung Tizen (застосунок Lampa не застосовує CORS) — працює напряму;
 *   - звичайний браузер блокує такі запити — потрібен CORS-проксі (Налаштування → UAWatch, tools/cors-worker.js).
 *   Плагін завжди спершу йде напряму, проксі — лише якщо прямий запит не вдався.
 *
 * Код — ES5 (старі телевізори).
 */
(function () {
    'use strict';

    var VERSION = '1.1.0';
    var STORE_PROXY = 'uawatch_proxy';
    var STORE_VOICE = 'uawatch_voice';
    var STORE_SOURCE = 'uawatch_source';
    var CRYPTO_URLS = ['https://cdnjs.cloudflare.com/ajax/libs/crypto-js/4.2.0/crypto-js.min.js'];

    /* =====================================================================
     *  Утиліти (без Lampa, придатні до тестів у node)
     * ===================================================================== */

    var Util = {
        text: function (s) {
            return String(s || '')
                .replace(/<[^>]+>/g, '')
                .replace(/&#0*39;/g, "'")
                .replace(/&quot;/g, '"')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&nbsp;/g, ' ')
                .replace(/&amp;/g, '&')
                .replace(/\s+/g, ' ')
                .trim();
        },

        norm: function (s) {
            return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-z0-9Ѐ-ӿ]+/g, '');
        },

        absUrl: function (base, u) {
            u = String(u || '');
            if (/^https?:\/\//i.test(u)) return u;
            if (u.indexOf('//') === 0) return 'https:' + u;
            return base + (u.charAt(0) === '/' ? '' : '/') + u;
        },

        /** "[Українські]url,[English]url" → [{label, url}] */
        parseSubs: function (s) {
            var out = [];
            String(s || '').split(/,(?=\[)|,(?=https?:)/).forEach(function (part) {
                part = part.trim();
                if (!part) return;
                var m = part.match(/^\[([^\]]*)\]\s*(\S+)$/);
                if (m) out.push({ label: m[1] || 'Субтитри', url: m[2] });
                else if (/^https?:/.test(part)) out.push({ label: 'Субтитри', url: part });
            });
            return out;
        },

        /** Рядок Playerjs "{Озвучка}url(subtitle:...);{Озвучка2}url" → [{voice, url, quality, subtitles}] */
        parseVariants: function (s, fallbackSubs) {
            var out = [];
            String(s || '').split(/;(?=\{)|,(?=\{)/).forEach(function (part) {
                part = part.trim();
                if (!part) return;
                var voice = '', rest = part;
                var vm = part.match(/^\{([^}]*)\}([\s\S]*)$/);
                if (vm) { voice = vm[1]; rest = vm[2]; }
                var subs = [];
                var sm = rest.match(/\(subtitle:([^)]*)\)\s*$/);
                if (sm) { subs = Util.parseSubs(sm[1]); rest = rest.slice(0, sm.index); }
                if (!subs.length && fallbackSubs) subs = Util.parseSubs(fallbackSubs);
                rest = rest.trim();
                var quality = null, url = rest;
                if (/^\[/.test(rest)) {
                    quality = {};
                    rest.split(/,(?=\[)/).forEach(function (q) {
                        var qm = q.match(/^\[([^\]]*)\](\S+)/);
                        if (qm) { quality[qm[1]] = qm[2]; if (url === rest) url = qm[2]; }
                    });
                }
                if (/^https?:/.test(url)) out.push({ voice: voice || 'Основна', url: url, quality: quality, subtitles: subs });
            });
            return out;
        },

        /** Масив сезонів Playerjs → [{title, number, episodes:[{title, number, variants}]}] */
        buildSeasons: function (data) {
            if (!Array.isArray(data)) return [];
            var mapEp = function (e, i) {
                return {
                    title: e.title || ('Серія ' + (i + 1)),
                    number: parseInt(e.number, 10) || (i + 1),
                    variants: Util.parseVariants(e.file || '')
                };
            };
            if (data.length && !data[0].folder) return [{ title: 'Сезон 1', number: 1, episodes: data.map(mapEp) }];
            return data.map(function (s, i) {
                return {
                    title: s.title || ('Сезон ' + (i + 1)),
                    number: parseInt(s.season || s.number, 10) || (i + 1),
                    episodes: (s.folder || []).map(mapEp)
                };
            }).filter(function (s) { return s.episodes.length; });
        },

        /** Автовибір тайтлу за назвою + роком. null — якщо однозначного збігу немає. */
        pickBest: function (results, movie) {
            var orig = Util.norm(movie.original_title || movie.original_name);
            var loc = Util.norm(movie.title || movie.name);
            var year = parseInt(String(movie.release_date || movie.first_air_date || '').slice(0, 4), 10) || 0;
            var hits = results.filter(function (r) {
                var byName = (orig && Util.norm(r.original) === orig) || (loc && Util.norm(r.title) === loc);
                var byYear = !year || !r.year || Math.abs(r.year - year) <= 1;
                return byName && byYear;
            });
            return hits.length === 1 ? hits[0] : null;
        }
    };

    /* =====================================================================
     *  Деобфускація obfuscator.io — СТАТИЧНО, без виконання коду сайту.
     *  Використовується, щоб самостійно знайти новий пароль uaserials, якщо його змінять.
     * ===================================================================== */

    var Deob = {
        /** Обчислення арифметики з hex/dec-літералів і викликів @0xNN@ (+ - * / дужки, унарні знаки). Без eval. */
        arith: function (src, call) {
            var s = String(src).replace(/\s+/g, ''), i = 0;
            var fail = function () { throw new Error('arith'); };
            var factor = function () {
                var c = s.charAt(i);
                if (c === '-') { i++; return -factor(); }
                if (c === '+') { i++; return +factor(); }
                if (c === '(') {
                    i++;
                    var v = expr();
                    if (s.charAt(i) !== ')') fail();
                    i++;
                    return v;
                }
                var m = /^@(0x[0-9a-f]+)@/i.exec(s.slice(i));
                if (m) { i += m[0].length; return call(Number(m[1])); }
                m = /^(0x[0-9a-f]+|\d+(?:\.\d+)?)/i.exec(s.slice(i));
                if (!m) fail();
                i += m[0].length;
                return Number(m[1]);
            };
            var term = function () {
                var v = factor();
                while (s.charAt(i) === '*' || s.charAt(i) === '/') {
                    var op = s.charAt(i++), r = factor();
                    v = op === '*' ? v * r : v / r;
                }
                return v;
            };
            var expr = function () {
                var v = term();
                while (s.charAt(i) === '+' || s.charAt(i) === '-') {
                    var op = s.charAt(i++), r = term();
                    v = op === '+' ? v + r : v - r;
                }
                return v;
            };
            var v = expr();
            if (i !== s.length) fail();
            return v;
        },

        /** Рядковий літерал JS у одинарних лапках → рядок. */
        unquote: function (body) {
            return body.replace(/\\x([0-9a-f]{2})|\\u([0-9a-f]{4})|\\(.)/gi, function (m, x, u, c) {
                if (x) return String.fromCharCode(parseInt(x, 16));
                if (u) return String.fromCharCode(parseInt(u, 16));
                return c;
            });
        },

        /** base64 obfuscator.io (алфавіт a-zA-Z0-9+/=) → рядок UTF-8. */
        b64: function (str) {
            var abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=';
            var out = '', bc = 0, bs = 0, buf, idx = 0;
            while ((buf = str.charAt(idx++))) {
                buf = abc.indexOf(buf);
                if (buf < 0) continue;
                bs = bc % 4 ? bs * 64 + buf : buf;
                if (bc++ % 4) out += String.fromCharCode(255 & bs >> (-2 * bc & 6));
            }
            try { return decodeURIComponent(escape(out)); } catch (e) { return out; }
        },

        /**
         * Розбирає обфускований скрипт: масив рядків, зсув декодера і поворот масиву.
         * Повертає функцію decode(0xNN) → рядок, або кидає помилку, якщо формат не впізнано.
         */
        decoder: function (js) {
            var arrFn = /function (_0x[0-9a-f]+)\(\)\{(?:var|const|let) _0x[0-9a-f]+=\[((?:'(?:[^'\\]|\\.)*',?)+)\]/i.exec(js);
            if (!arrFn) throw new Error('масив рядків не знайдено');
            var arrName = arrFn[1];
            var strings = [], re = /'((?:[^'\\]|\\.)*)'/g, m;
            while ((m = re.exec(arrFn[2]))) strings.push(Deob.unquote(m[1]));

            var dec = new RegExp('function (_0x[0-9a-f]+)\\((_0x[0-9a-f]+),?[^)]*\\)\\{\\2=\\2-\\(([^)]*)\\);(?:var|const|let) _0x[0-9a-f]+=' + arrName + '\\(\\)', 'i').exec(js);
            if (!dec) throw new Error('декодер не знайдено');
            var offset = Deob.arith(dec[3]);
            // RC4-варіант (виклики з другим рядковим аргументом) тут не впізнається — тоді нижче буде помилка.

            var rot = new RegExp('while\\(!!\\[\\]\\)\\{try\\{(?:var|const|let) (_0x[0-9a-f]+)=([^;]+);if\\(\\1===(_0x[0-9a-f]+)\\)break;[\\s\\S]{0,300}?\\}\\(' + arrName + ',([-+*/0-9a-fx()\\s]+)\\)\\);', 'i').exec(js);
            if (!rot) throw new Error('поворот масиву не знайдено');
            var checkExpr = rot[2].replace(/parseInt\(_0x[0-9a-f]+\((0x[0-9a-f]+)\)\)/gi, '@$1@');
            var target = Deob.arith(rot[4]);

            var n = strings.length;
            var at = function (shift, idx) {
                var k = idx - offset;
                if (k < 0 || k >= n) throw new Error('index');
                return Deob.b64(strings[(k + shift) % n]);
            };
            for (var shift = 0; shift < n; shift++) {
                try {
                    var v = Deob.arith(checkExpr, function (idx) { return parseInt(at(shift, idx), 10); });
                    if (v === target) {
                        return (function (sh) { return function (idx) { return at(sh, idx); }; })(shift);
                    }
                } catch (e) { /* як в оригіналі: наступний поворот */ }
            }
            throw new Error('поворот масиву не підібрано');
        },

        /** Обчислює `var NAME=<рядкові частини через +>;` у обфускованому скрипті. */
        stringVar: function (js, name, decode) {
            var m = new RegExp('(?:var|let|const)\\s+' + name + '\\s*=\\s*([^;]+);').exec(js);
            if (!m) throw new Error('змінну ' + name + ' не знайдено');
            var out = '', parts = m[1].split('+');
            for (var i = 0; i < parts.length; i++) {
                var p = parts[i].trim(), c;
                if ((c = /^_0x[0-9a-f]+\((0x[0-9a-f]+)\)$/i.exec(p))) out += decode(Number(c[1]));
                else if ((c = /^'((?:[^'\\]|\\.)*)'$/.exec(p)) || (c = /^"((?:[^"\\]|\\.)*)"$/.exec(p))) out += Deob.unquote(c[1]);
                else throw new Error('невідомий вираз: ' + p);
            }
            return out;
        }
    };

    /* =====================================================================
     *  Балансер: uaserials.com (плеєр tortuga.tw)
     * ===================================================================== */

    var UASerials = (function () {
        var SITE = 'https://uaserials.com';
        // Пароль, з якого сайт виводить AES-ключ для data-tag1. Якщо сайт його змінить,
        // плагін сам знайде новий у скрипті сайту (findPassword) і збереже в Storage.
        var DEFAULT_PASS = '297796CCB81D255125';
        var STORE_PASS = 'uawatch_uaserials_pass';

        var api = {
            id: 'uaserials',
            name: 'UASerials',
            SITE: SITE,
            DEFAULT_PASS: DEFAULT_PASS,

            searchUrl: function (q) {
                return SITE + '/index.php?do=search&subaction=search&story=' + encodeURIComponent(q);
            },

            parseSearch: function (html) {
                var out = [], seen = {};
                var parts = String(html || '').split('<a class="uas-card"');
                for (var i = 1; i < parts.length; i++) {
                    var p = parts[i];
                    var href = (p.match(/href="([^"]+\.html)"/) || [])[1];
                    if (!href) continue;
                    var id = (p.match(/data-uas-id="(\d+)"/) || [])[1] || href;
                    if (seen[id]) continue;
                    seen[id] = true;
                    out.push({
                        url: Util.absUrl(SITE, href),
                        id: id,
                        title: Util.text((p.match(/uas-card__title">([\s\S]*?)<\/span>/) || [])[1]),
                        original: Util.text((p.match(/uas-card__orig">([\s\S]*?)<\/span>/) || [])[1]),
                        year: parseInt((p.match(/uas-card__year">\s*(\d{4})/) || [])[1], 10) || 0
                    });
                }
                return out;
            },

            extractTags: function (html) {
                var tags = [], re = /data-tag[12]='([^']+)'/g, m;
                while ((m = re.exec(String(html || '')))) tags.push(m[1]);
                return tags;
            },

            /** PBKDF2-SHA512(999) → AES-256-CBC. Кидає помилку, якщо пароль не підходить. */
            decryptTag: function (tag, pass, CryptoJS) {
                var o = JSON.parse(tag);
                var key = CryptoJS.PBKDF2(pass, CryptoJS.enc.Hex.parse(o.salt), {
                    hasher: CryptoJS.algo.SHA512, keySize: 8, iterations: 999
                });
                var plain = CryptoJS.AES.decrypt(o.ciphertext, key, { iv: CryptoJS.enc.Hex.parse(o.iv) })
                    .toString(CryptoJS.enc.Utf8);
                var data = JSON.parse(plain.replace(/\\/g, ''));
                if (!Array.isArray(data)) throw new Error('bad data');
                return data;
            },

            decryptAll: function (tags, pass, CryptoJS) {
                var tabs = [];
                tags.forEach(function (t) { tabs = tabs.concat(api.decryptTag(t, pass, CryptoJS)); });
                return tabs;
            },

            /** Скрипти сторінки, серед яких шукати пароль (свої min.js шаблону, без бібліотек). */
            scriptUrls: function (html) {
                var out = [], re = /<script[^>]+src="([^"]+\.js[^"]*)"/g, m;
                while ((m = re.exec(String(html || '')))) {
                    var u = m[1];
                    if (!/^\/templates\//.test(u) && u.indexOf(SITE + '/templates/') !== 0) continue;
                    if (/jquery|crypto-js|polyfill|uasplayer|qrcode|lazysizes|notifications|rate3/i.test(u)) continue;
                    out.push(Util.absUrl(SITE, u.replace(/&amp;/g, '&')));
                }
                return out;
            },

            /** Знаходить пароль у тексті скрипту сайту (статично). Повертає рядок або кидає помилку. */
            passwordFromScript: function (js) {
                if (js.indexOf('CryptoJSAesDecrypt') < 0) throw new Error('не той скрипт');
                var decode = Deob.decoder(js);
                var nm = /CryptoJSAesDecrypt\((\w+)\s*,/.exec(js);
                return Deob.stringVar(js, nm ? nm[1] : 'dd', decode);
            },

            /* ---------- Tortuga (tortuga.tw) ---------- */

            /** Декодування рядків TortugaCore: base64 + XOR з ключем від першого байта. */
            tortuga: function (s) {
                s = String(s || '');
                if (!s) return '';
                if (s.slice(-2) === '==') s = s.slice(0, -2);
                var b;
                try { b = atob(s); } catch (e) { return s; }
                if (b.length < 1) return s;
                var k = b.charCodeAt(0), r = '';
                for (var i = 1; i < b.length; i++) r += String.fromCharCode(b.charCodeAt(i) ^ ((k + 7 * (i - 1) + 13) % 256));
                try { return decodeURIComponent(escape(r)); } catch (e2) { return r; }
            },

            /** Сторінка tortuga.tw/embed|vod → медіа {type:'series', seasons} | {type:'movie', variants} */
            parsePlayer: function (html) {
                html = String(html || '');
                var f = html.match(/\bfile\s*:\s*"([^"]*)"/);
                if (!f) return null;
                var file = api.tortuga(f[1]);
                var sub = html.match(/\bsubtitle\s*:\s*"([^"]*)"/);
                if (/^\s*\[/.test(file)) {
                    try { return { type: 'series', seasons: Util.buildSeasons(JSON.parse(file)) }; } catch (e) { }
                }
                return { type: 'movie', variants: Util.parseVariants(file, sub ? api.tortuga(sub[1]) : '') };
            }
        };

        /* ---------- інтерфейс балансера для UAWatch ---------- */

        api.search = function (ctx, query, ok, fail) {
            ctx.get(api.searchUrl(query), function (html) { ok(api.parseSearch(html)); }, fail);
        };

        /** Знаходить новий пароль: перебирає скрипти сторінки, перевіряє кандидата розшифровкою. */
        var findPassword = function (ctx, html, tags, CryptoJS, ok, fail) {
            var urls = api.scriptUrls(html);
            var next = function (i) {
                if (i >= urls.length) return fail('не вдалося знайти новий ключ сайту');
                ctx.get(urls[i], function (js) {
                    var pass;
                    try { pass = api.passwordFromScript(String(js)); } catch (e) { return next(i + 1); }
                    try {
                        var tabs = api.decryptAll(tags, pass, CryptoJS);
                        ctx.storage.set(STORE_PASS, pass);
                        ok(tabs);
                    } catch (e2) { next(i + 1); }
                }, function () { next(i + 1); });
            };
            next(0);
        };

        /** result → медіа або вибір між кількома плеєрами. */
        api.load = function (ctx, result, ok, fail) {
            ctx.get(result.url, function (html) {
                var tags = api.extractTags(html);
                if (!tags.length) return fail('на сторінці немає плеєра');
                ctx.crypto(function (CryptoJS) {
                    var withTabs = function (tabs) {
                        var main = tabs.filter(function (t) { return t.url && !/трейлер/i.test(t.tabName || ''); });
                        if (!main.length) return fail('плеєр не знайдено');
                        var loaders = main.map(function (t) {
                            return {
                                title: t.tabName || 'Плеєр',
                                load: function (ok2, fail2) {
                                    ctx.get(String(t.url).replace(/\\\//g, '/'), function (page) {
                                        var media = api.parsePlayer(page);
                                        if (!media) return fail2('не вдалося прочитати плеєр');
                                        ok2(media);
                                    }, fail2);
                                }
                            };
                        });
                        if (loaders.length === 1) return loaders[0].load(ok, fail);
                        ok({ type: 'choice', items: loaders });
                    };
                    var builtIn = api.DEFAULT_PASS;
                    var pass = ctx.storage.get(STORE_PASS, '') || builtIn;
                    var tabs = null;
                    try { tabs = api.decryptAll(tags, pass, CryptoJS); } catch (e) { tabs = null; }
                    if (!tabs && pass !== builtIn) {
                        try { tabs = api.decryptAll(tags, builtIn, CryptoJS); ctx.storage.set(STORE_PASS, ''); } catch (e) { tabs = null; }
                    }
                    if (tabs) return withTabs(tabs);
                    findPassword(ctx, html, tags, CryptoJS, withTabs, fail);
                }, fail);
            }, fail);
        };

        return api;
    })();

    /* =====================================================================
     *  Реєстр балансерів. Новий балансер — об'єкт з полями
     *  { id, name, search(ctx, query, ok(results), fail), load(ctx, result, ok(media), fail) }.
     *  results: [{title, original, year, url, ...}]
     *  media:   {type:'movie', variants:[{voice,url,quality,subtitles}]}
     *         | {type:'series', seasons:[{title, number, episodes:[{title, number, variants}]}]}
     *         | {type:'choice', items:[{title, load(ok, fail)}]}
     * ===================================================================== */

    var BALANCERS = [UASerials];

    var Exports = { VERSION: VERSION, Util: Util, Deob: Deob, BALANCERS: BALANCERS, UASerials: UASerials };
    if (typeof module !== 'undefined' && module.exports) module.exports = Exports;
    if (typeof Lampa === 'undefined') return;

    /* =====================================================================
     *  Інтеграція з Lampa
     * ===================================================================== */

    var net = new Lampa.Reguest();

    function platformIs(name) {
        try { return Lampa.Platform.is(name); } catch (e) { return false; }
    }

    function proxied(url) {
        var p = String(Lampa.Storage.get(STORE_PROXY, '') || '').trim();
        if (!p) return '';
        return p.indexOf('{url}') >= 0 ? p.replace('{url}', encodeURIComponent(url)) : p + url;
    }

    /** GET text: нативно на Android, інакше напряму; при помилці — через CORS-проксі (якщо задано). */
    function get(url, ok, fail) {
        var params = { dataType: 'text' };
        var viaProxy = function () {
            var p = proxied(url);
            if (!p) {
                return fail(platformIs('android') || platformIs('tizen')
                    ? 'сайт недоступний'
                    : 'запит заблоковано (CORS) — задайте проксі: Налаштування → UAWatch');
            }
            net.timeout(20000);
            net.silent(p, ok, function () { fail('помилка завантаження через проксі'); }, false, params);
        };
        net.timeout(20000);
        if (platformIs('android') && typeof net['native'] === 'function') net['native'](url, ok, viaProxy, false, params);
        else net.silent(url, ok, viaProxy, false, params);
    }

    var cryptoWaiters = null;
    function withCrypto(cb, fail) {
        if (window.CryptoJS && window.CryptoJS.PBKDF2) return cb(window.CryptoJS);
        if (cryptoWaiters) return cryptoWaiters.push([cb, fail]);
        cryptoWaiters = [[cb, fail]];
        var urls = CRYPTO_URLS.concat([UASerials.SITE + '/templates/common/js/crypto-js.min.js']);
        var done = function (err) {
            var list = cryptoWaiters;
            cryptoWaiters = null;
            list.forEach(function (w) { if (err) w[1](err); else w[0](window.CryptoJS); });
        };
        var tryAt = function (i) {
            if (i >= urls.length) return done('не вдалося завантажити crypto-js');
            var s = document.createElement('script');
            s.src = urls[i];
            s.onload = function () { if (window.CryptoJS && window.CryptoJS.PBKDF2) done(); else tryAt(i + 1); };
            s.onerror = function () { tryAt(i + 1); };
            document.head.appendChild(s);
        };
        tryAt(0);
    }

    var ctx = {
        get: get,
        crypto: withCrypto,
        storage: { get: function (k, d) { return Lampa.Storage.get(k, d); }, set: function (k, v) { Lampa.Storage.set(k, v); } }
    };

    function noty(msg) { Lampa.Noty.show('UAWatch: ' + msg); }

    function loading(on) {
        if (on) Lampa.Loading.start(function () { net.clear(); Lampa.Loading.stop(); });
        else Lampa.Loading.stop();
    }

    function select(title, items, onSelect, onBack) {
        Lampa.Select.show({ title: title, items: items, onSelect: onSelect, onBack: onBack });
    }

    function timelineFor(movie, season, episode) {
        try {
            var orig = movie.original_title || movie.original_name || movie.title || movie.name || '';
            var hash = episode
                ? Lampa.Utils.hash([season, season > 10 ? ':' : '', episode, orig].join(''))
                : Lampa.Utils.hash(orig);
            return Lampa.Timeline.view(hash);
        } catch (e) { return null; }
    }

    function percentLabel(view) {
        return view && view.percent ? ' · ' + view.percent + '%' : '';
    }

    function play(list, index, movie) {
        var playlist = list.map(function (it) {
            var p = { title: it.title, url: it.url, subtitles: it.subtitles || [] };
            if (it.quality) p.quality = it.quality;
            if (it.timeline) p.timeline = it.timeline;
            return p;
        });
        try { Lampa.Favorite.add('history', movie, 100); } catch (e) { }
        Lampa.Player.play(playlist[index]);
        Lampa.Player.playlist(playlist);
    }

    /* ---------- кроки UI ---------- */

    function start(movie) {
        var enabled = Lampa.Controller.enabled().name;
        var back = function () { Lampa.Controller.toggle(enabled); };
        if (BALANCERS.length === 1) return startWith(BALANCERS[0], movie, back);
        var saved = Lampa.Storage.get(STORE_SOURCE, '');
        select('UAWatch: джерело', BALANCERS.map(function (b) {
            return { title: b.name, selected: b.id === saved, balancer: b };
        }), function (a) {
            Lampa.Storage.set(STORE_SOURCE, a.balancer.id);
            startWith(a.balancer, movie, function () { start(movie); });
        }, back);
    }

    function startWith(balancer, movie, back) {
        var queries = [];
        [movie.original_title || movie.original_name, movie.title || movie.name].forEach(function (q) {
            if (q && queries.indexOf(q) < 0) queries.push(q);
        });
        search(balancer, queries, movie, back, false);
    }

    function search(balancer, queries, movie, back, manual) {
        var all = [], seen = {};
        loading(true);
        var step = function (i) {
            if (i >= queries.length) {
                loading(false);
                var best = manual ? null : Util.pickBest(all, movie);
                if (best) return openResult(balancer, best, movie, back);
                return showResults(balancer, all, queries[0] || '', movie, back);
            }
            balancer.search(ctx, queries[i], function (results) {
                results.forEach(function (r) {
                    var key = r.id || r.url;
                    if (!seen[key]) { seen[key] = true; all.push(r); }
                });
                if (!manual && Util.pickBest(all, movie)) return step(queries.length);
                step(i + 1);
            }, function (err) { loading(false); noty(err); });
        };
        step(0);
    }

    function showResults(balancer, results, query, movie, back) {
        var items = results.map(function (r) {
            return { title: r.title + (r.year ? ' (' + r.year + ')' : ''), subtitle: r.original, result: r };
        });
        items.push({ title: 'Пошук вручну…', manual: true });
        select(balancer.name + ': ' + (results.length ? 'оберіть тайтл' : 'нічого не знайдено'), items, function (a) {
            if (a.manual) {
                Lampa.Input.edit({ title: 'Пошук: ' + balancer.name, value: query, free: true, nosave: true }, function (q) {
                    if (q && q.trim()) search(balancer, [q.trim()], movie, back, true);
                    else showResults(balancer, results, query, movie, back);
                });
            } else {
                openResult(balancer, a.result, movie, function () { showResults(balancer, results, query, movie, back); });
            }
        }, back);
    }

    function openResult(balancer, result, movie, back) {
        loading(true);
        balancer.load(ctx, result, function (media) {
            loading(false);
            openMedia(media, movie, back, result.title);
        }, function (err) { loading(false); noty(err); });
    }

    function openMedia(media, movie, back, title) {
        if (media.type === 'choice') {
            return select(title || 'Плеєр', media.items.map(function (it) { return { title: it.title, item: it }; }), function (a) {
                loading(true);
                a.item.load(function (m) {
                    loading(false);
                    openMedia(m, movie, function () { openMedia(media, movie, back, title); }, title);
                }, function (err) { loading(false); noty(err); });
            }, back);
        }
        if (media.type === 'series') {
            if (!media.seasons.length) return noty('серій не знайдено');
            if (media.seasons.length === 1) return chooseVoice(media.seasons[0], movie, back);
            return chooseSeason(media.seasons, movie, back);
        }
        var variants = media.variants || [];
        if (!variants.length) return noty('посилання на відео не знайдено');
        var name = movie.title || movie.name || '';
        var playVariant = function (v) {
            play([{
                title: name + (variants.length > 1 ? ' — ' + v.voice : ''),
                url: v.url, quality: v.quality, subtitles: v.subtitles, timeline: timelineFor(movie)
            }], 0, movie);
        };
        if (variants.length === 1) return playVariant(variants[0]);
        var saved = Lampa.Storage.get(STORE_VOICE, '');
        select('Озвучка', variants.map(function (v) {
            return { title: v.voice, selected: v.voice === saved, variant: v };
        }), function (a) {
            Lampa.Storage.set(STORE_VOICE, a.variant.voice);
            playVariant(a.variant);
        }, back);
    }

    /** Де продовжити: остання розпочата серія; якщо досмотрена (≥90%) — наступна. -1 — нічого. */
    function resumeIndex(views) {
        var last = -1;
        for (var i = 0; i < views.length; i++) if (views[i] && views[i].percent > 0) last = i;
        if (last >= 0 && views[last].percent >= 90 && last + 1 < views.length) last++;
        return last;
    }

    function seasonViews(season, movie) {
        return season.episodes.map(function (e) { return timelineFor(movie, season.number, e.number); });
    }

    function voicesOf(episodes) {
        var list = [], seen = {};
        episodes.forEach(function (e) {
            e.variants.forEach(function (v) {
                if (!seen[v.voice]) { seen[v.voice] = true; list.push(v.voice); }
            });
        });
        return list;
    }

    function chooseSeason(seasons, movie, back) {
        var current = -1;
        seasons.forEach(function (s, i) {
            if (resumeIndex(seasonViews(s, movie)) >= 0) current = i;
        });
        if (current >= 0 && current + 1 < seasons.length) {
            var done = seasonViews(seasons[current], movie).every(function (v) { return v && v.percent >= 90; });
            if (done) current++;
        }
        select('Сезон', seasons.map(function (s, i) {
            return {
                title: (i === current ? '▶ ' : '') + s.title,
                subtitle: s.episodes.length + ' серій',
                selected: i === current,
                season: s
            };
        }), function (a) {
            chooseVoice(a.season, movie, function () { chooseSeason(seasons, movie, back); });
        }, back);
    }

    function chooseVoice(season, movie, back) {
        var voices = voicesOf(season.episodes);
        if (voices.length <= 1) return chooseEpisode(season, voices[0] || '', movie, back);
        var saved = Lampa.Storage.get(STORE_VOICE, '');
        select(season.title + ' — озвучка', voices.map(function (v) {
            var count = season.episodes.filter(function (e) {
                return e.variants.some(function (x) { return x.voice === v; });
            }).length;
            return { title: v, subtitle: count + ' з ' + season.episodes.length + ' серій', selected: v === saved, voice: v };
        }), function (a) {
            Lampa.Storage.set(STORE_VOICE, a.voice);
            chooseEpisode(season, a.voice, movie, function () { chooseVoice(season, movie, back); });
        }, back);
    }

    function chooseEpisode(season, voice, movie, back) {
        var name = movie.title || movie.name || '';
        var list = [];
        season.episodes.forEach(function (e) {
            var v = e.variants.filter(function (x) { return x.voice === voice; })[0];
            if (!v) return;
            list.push({
                title: name + ' — ' + season.title + ', ' + e.title,
                short: e.title,
                url: v.url,
                quality: v.quality,
                subtitles: v.subtitles,
                timeline: timelineFor(movie, season.number, e.number)
            });
        });
        if (!list.length) return noty('немає серій з цією озвучкою');
        var current = resumeIndex(list.map(function (it) { return it.timeline; }));
        select(season.title + (voice ? ' — ' + voice : ''), list.map(function (it, i) {
            return {
                title: (i === current ? '▶ ' : '') + it.short + percentLabel(it.timeline),
                selected: i === current,
                index: i
            };
        }), function (a) {
            play(list, a.index, movie);
        }, back);
    }

    /* ---------- реєстрація ---------- */

    var ICON = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="4" width="20" height="14" rx="2" stroke="currentColor" stroke-width="2"/><path d="M10 8.5v5l4.5-2.5L10 8.5z" fill="currentColor"/><path d="M7 21h10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

    function addButton(e) {
        if (e.type !== 'complite' || !e.data || !e.data.movie) return;
        var render = e.object.activity.render();
        if (render.find('.view--uawatch').length) return;
        var btn = $('<div class="full-start__button selector view--uawatch">' + ICON + '<span>UAWatch</span></div>');
        btn.on('hover:enter', function () { start(e.data.movie); });
        var torrent = render.find('.view--torrent');
        if (torrent.length) torrent.after(btn);
        else render.find('.full-start-new__buttons, .full-start__buttons').first().append(btn);
    }

    function addSettings() {
        if (!Lampa.SettingsApi) return;
        Lampa.SettingsApi.addComponent({ component: 'uawatch', name: 'UAWatch', icon: ICON });
        Lampa.SettingsApi.addParam({
            component: 'uawatch',
            param: { name: STORE_PROXY, type: 'input', values: '', default: '', placeholder: 'https://…/?url={url}' },
            field: {
                name: 'CORS-проксі',
                description: 'На Android і Samsung Tizen не потрібен (лиште порожнім). Для браузера — адреса проксі; {url} замінюється на закодоване посилання, без {url} — посилання дописується в кінець.'
            }
        });
    }

    function init() {
        if (window.uawatch_plugin_ready) return;
        window.uawatch_plugin_ready = true;
        addSettings();
        Lampa.Listener.follow('full', addButton);
        try {
            Lampa.Manifest.plugins = {
                type: 'video',
                version: VERSION,
                name: 'UAWatch',
                description: 'Онлайн-джерела з українською озвучкою',
                component: 'uawatch',
                onContextLauch: function (object) { start(object); }
            };
        } catch (e) { }
    }

    if (window.appready) init();
    else Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') init(); });
})();
