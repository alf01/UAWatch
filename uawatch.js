/*
 * UAWatch — онлайн-джерела з українською озвучкою для Lampa.
 *
 * Кнопка «UAWatch» у картці фільму/серіалу відкриває екран з фільтрами (як у популярних онлайн-плагінах):
 * Балансер / Сезон / Переклад + «Уточнити» назву пошуку. Серії — списком із прогресом перегляду,
 * відтворення плеєром Lampa з плейлистом сезону.
 *
 * Балансери:
 *   - UASerials — uaserials.com (плеєр tortuga.tw)
 *   - KinoUkr   — kinoukr.tv (плеєри ashdi.vip і tortuga.tw)
 *   - Kinotron  — kinotron.tv (плеєр ashdi.vip; свій каталог і релізи)
 *   - AniTube   — anitube.in.ua (аніме; плеєри ashdi.vip і mp4upload)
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

    var VERSION = '2.4.1';
    var STORE_PROXY = 'uawatch_proxy';
    // Вбудований проксі UAWatch (Cloudflare Worker, код — tools/cors-worker.js).
    // Використовується, лише коли прямий запит не вдався. Свій проксі — у налаштуваннях; «-» — вимкнути.
    var DEFAULT_PROXY = 'https://uawatch-proxy.uawatch.workers.dev/?url={url}';
    var STORE_VOICE = 'uawatch_voice';
    var STORE_SOURCE = 'uawatch_source';
    var STORE_PLAYER = 'uawatch_player';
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

        /**
         * Грубий «скелет» назви для порівняння латиниці з кирилицею:
         * «Дорохедоро» і «Dorohedoro» → «dorohedoro».
         */
        skeleton: function (s) {
            var map = {
                'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'ґ': 'g', 'д': 'd', 'е': 'e', 'є': 'e', 'ё': 'e', 'э': 'e', 'ж': 'zh', 'з': 'z',
                'и': 'i', 'і': 'i', 'ї': 'i', 'й': 'i', 'ы': 'i', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
                'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'c', 'ч': 'ch', 'ш': 'sh', 'щ': 'sh', 'ь': '', 'ъ': '', 'ю': 'u', 'я': 'a'
            };
            var out = '', n = Util.norm(s);
            for (var i = 0; i < n.length; i++) {
                var c = n.charAt(i);
                out += map.hasOwnProperty(c) ? map[c] : c;
            }
            return out.replace(/kh/g, 'h').replace(/ts/g, 'c').replace(/y/g, 'i').replace(/ya|ia/g, 'a').replace(/yu|iu/g, 'u');
        },

        /** Відмова сайту чи плеєра, що прийшла звичайною сторінкою (HTTP 200): текст причини або ''. */
        denied: function (html) {
            html = String(html || '');
            if (/недоступн[а-яіїє]*\s+(?:у|в)\s+вашому\s+регіоні/i.test(html)) return 'недоступно у вашому регіоні (обмеження сайту)';
            if (html.length < 300 && /403\s+forbidden/i.test(html)) return 'плеєр не дає доступу до цього відео: воно обмежене сайтом';
            return '';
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

        /**
         * Автовибір тайтлу за назвою + роком. null — якщо однозначного збігу немає.
         * titles — додаткові назви фільму (українська, англійська з TMDB тощо).
         * У результату порівнюються title, original і aliases (альтернативні назви).
         */
        pickBest: function (results, movie, titles) {
            var wanted = {};
            [movie.original_title, movie.original_name, movie.title, movie.name].concat(titles || []).forEach(function (t) {
                var n = Util.skeleton(t);
                if (n.length > 1) wanted[n] = true;
            });
            var year = parseInt(String(movie.release_date || movie.first_air_date || '').slice(0, 4), 10) || 0;
            var hits = results.filter(function (r) {
                var names = [r.title, r.original].concat(r.aliases || []);
                var byName = names.some(function (n) { n = Util.skeleton(n); return n.length > 1 && wanted[n]; });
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
                if (!tags.length) return fail(Util.denied(html) || 'на сторінці немає плеєра');
                ctx.crypto(function (CryptoJS) {
                    var withTabs = function (tabs) {
                        var main = tabs.filter(function (t) { return t.url && !/трейлер/i.test(t.tabName || ''); });
                        if (!main.length) return fail('плеєр не знайдено');
                        // Кілька плеєрів — беремо перший, що віддав відео.
                        var tryTab = function (i, lastErr) {
                            if (i >= main.length) return fail(lastErr || 'не вдалося прочитати плеєр');
                            ctx.get(String(main[i].url).replace(/\\\//g, '/'), function (page) {
                                var media = api.parsePlayer(page);
                                if (!Media.isEmpty(media)) return ok(Media.tag(media, 'Tortuga'));
                                tryTab(i + 1, Util.denied(page) || 'не вдалося прочитати плеєр');
                            }, function (err) { tryTab(i + 1, err); });
                        };
                        tryTab(0);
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
     *  Медіа-модель (спільна для всіх балансерів)
     *  {type:'movie',  variants:[{voice, url, quality?, subtitles?}]}
     *  {type:'series', seasons:[{title, number, episodes:[{title, number, variants}]}]}
     * ===================================================================== */

    var Media = {
        isEmpty: function (m) {
            if (!m) return true;
            if (m.type === 'series') return !m.seasons || !m.seasons.length;
            return !m.variants || !m.variants.length;
        },

        voicesOf: function (season) {
            var list = [], seen = {};
            season.episodes.forEach(function (e) {
                e.variants.forEach(function (v) {
                    if (!seen[v.voice]) { seen[v.voice] = true; list.push(v.voice); }
                });
            });
            return list;
        },

        /** Плеєри, у яких є ця озвучка в сезоні (порядок — як у даних). */
        playersOf: function (season, voice) {
            var list = [], seen = {};
            season.episodes.forEach(function (e) {
                e.variants.forEach(function (v) {
                    if (v.voice === voice && v.player && !seen[v.player]) { seen[v.player] = true; list.push(v.player); }
                });
            });
            return list;
        },

        /** Позначає всі варіанти медіа назвою плеєра (якщо ще не позначені). */
        tag: function (media, player) {
            if (!media) return media;
            var mark = function (v) { if (!v.player) v.player = player; };
            if (media.type === 'series') media.seasons.forEach(function (s) { s.episodes.forEach(function (e) { e.variants.forEach(mark); }); });
            else (media.variants || []).forEach(mark);
            return media;
        },

        /** Об'єднує медіа з кількох плеєрів: сезони за номером, серії за номером, варіанти — разом. */
        /** Ключ озвучки для зведення назв з різних плеєрів: «НЛО-ТВ» = «НЛО TV». */
        voiceKey: function (name) {
            return Util.norm(name).replace(/tv/g, 'тв').replace(/studio|студія/g, '');
        },

        merge: function (list) {
            list = list.filter(function (m) { return !Media.isEmpty(m); });
            if (!list.length) return null;
            if (list.length === 1) return list[0];
            // однакові студії з різних плеєрів отримують одну назву (першу зустрінуту)
            var canon = {};
            var unify = function (v) {
                var k = Media.voiceKey(v.voice);
                if (!k) return;
                if (!canon[k]) canon[k] = v.voice;
                else v.voice = canon[k];
            };
            list.forEach(function (m) {
                if (m.type === 'series') m.seasons.forEach(function (s) { s.episodes.forEach(function (e) { e.variants.forEach(unify); }); });
                else m.variants.forEach(unify);
            });
            var series = list.filter(function (m) { return m.type === 'series'; });
            if (!series.length) {
                var vs = [];
                list.forEach(function (m) { vs = vs.concat(m.variants); });
                return { type: 'movie', variants: vs };
            }
            var seasons = {}, out = [];
            series.forEach(function (m) {
                m.seasons.forEach(function (s) {
                    var S = seasons[s.number];
                    if (!S) { S = seasons[s.number] = { number: s.number, title: s.title, episodes: [], map: {} }; out.push(S); }
                    s.episodes.forEach(function (e) {
                        var E = S.map[e.number];
                        if (!E) { E = S.map[e.number] = { number: e.number, title: e.title, variants: [] }; S.episodes.push(E); }
                        E.variants = E.variants.concat(e.variants);
                    });
                });
            });
            out.sort(function (a, b) { return a.number - b.number; });
            out.forEach(function (S) { S.episodes.sort(function (a, b) { return a.number - b.number; }); delete S.map; });
            return { type: 'series', seasons: out };
        },

        num: function (s) {
            var m = String(s || '').match(/\d+/);
            return m ? parseInt(m[0], 10) : 0;
        },

        /** Значення JS-рядка `key: '...'` або `key: "..."` зі сторінки плеєра (з урахуванням екранування). */
        jsString: function (html, key) {
            html = String(html || '');
            var m = new RegExp('\\b' + key + '\\s*:\\s*([\'"])').exec(html);
            if (!m) return null;
            var q = m[1], out = '';
            for (var i = m.index + m[0].length; i < html.length; i++) {
                var c = html.charAt(i);
                if (c === '\\' && i + 1 < html.length) {
                    var n = html.charAt(i + 1);
                    if (n === q || n === "'" || n === '"' || n === '/') out += n;
                    else if (n === '\\') out += '\\\\';
                    else if (n === 'n') out += '\n';
                    else out += '\\' + n;
                    i++;
                    continue;
                }
                if (c === q) return out;
                out += c;
            }
            return null;
        }
    };

    /* =====================================================================
     *  Плеєр Ashdi (ashdi.vip) — використовується KinoUkr та іншими укр. сайтами
     * ===================================================================== */

    var Ashdi = {
        is: function (url) { return /\/\/([a-z0-9-]+\.)*ashdi\.vip\//i.test(String(url || '')); },

        /** Для фільмів ?multivoice повертає всі озвучки, а не лише основну. */
        playerUrl: function (url) {
            url = String(url || '');
            if (/\/vod\//.test(url) && url.indexOf('multivoice') < 0) url += (url.indexOf('?') < 0 ? '?' : '&') + 'multivoice';
            return url;
        },

        parse: function (html) {
            var raw = Media.jsString(html, 'file');
            if (raw === null) return null;
            raw = raw.trim();
            var sub = Media.jsString(html, 'subtitle') || '';
            if (raw.charAt(0) === '[') {
                var data;
                try { data = JSON.parse(raw); } catch (e) { return null; }
                return Ashdi.fromJson(data);
            }
            return { type: 'movie', variants: Util.parseVariants(raw, sub) };
        },

        fromJson: function (data) {
            if (!Array.isArray(data) || !data.length) return null;
            var isFolder = function (x) { return x && Array.isArray(x.folder); };
            var first = data[0];
            if (!isFolder(first)) {
                // Фільм з кількома озвучками: [{title, file, subtitle}]
                var vs = [];
                data.forEach(function (v) {
                    Util.parseVariants(v.file || '', v.subtitle).forEach(function (x) {
                        x.voice = Util.text(v.title) || x.voice;
                        vs.push(x);
                    });
                });
                return { type: 'movie', variants: vs };
            }
            var seasons = {}, list = [];
            var addEp = function (voice, sTitle, sIdx, e, eIdx) {
                var sn = Media.num(sTitle) || sIdx + 1;
                var S = seasons[sn];
                if (!S) { S = seasons[sn] = { number: sn, title: 'Сезон ' + sn, episodes: [], map: {} }; list.push(S); }
                var en = Media.num(e.title) || eIdx + 1;
                var E = S.map[en];
                if (!E) { E = S.map[en] = { number: en, title: 'Серія ' + en, variants: [] }; S.episodes.push(E); }
                Util.parseVariants(e.file || '', e.subtitle).forEach(function (x) {
                    if (voice) x.voice = voice;
                    E.variants.push(x);
                });
            };
            var voiceFirst = isFolder(first.folder[0]); // озвучка → сезон → серія
            data.forEach(function (a, ai) {
                if (!isFolder(a)) return;
                if (voiceFirst) {
                    var voice = Util.text(a.title);
                    a.folder.forEach(function (s, si) {
                        (s.folder || []).forEach(function (e, ei) { addEp(voice, s.title, si, e, ei); });
                    });
                } else if (/сезон|season/i.test(a.title || '')) {
                    a.folder.forEach(function (e, ei) { addEp('', a.title, ai, e, ei); }); // сезон → серія
                } else {
                    var v2 = Util.text(a.title);
                    a.folder.forEach(function (e, ei) { addEp(v2, '1', 0, e, ei); }); // озвучка → серія
                }
            });
            list.sort(function (x, y) { return x.number - y.number; });
            list.forEach(function (S) {
                S.episodes.sort(function (x, y) { return x.number - y.number; });
                delete S.map;
            });
            return { type: 'series', seasons: list };
        }
    };

    /* =====================================================================
     *  Сторінки плеєрів (embed) → пряме посилання. Варіант із полем embed
     *  розв'язується лише перед відтворенням (сайти на кшталт AniTube дають
     *  окрему сторінку плеєра на кожну серію).
     * ===================================================================== */

    var Embeds = {
        isTortuga: function (u) { return /\/\/([a-z0-9-]+\.)*tortuga\.tw\//i.test(String(u || '')); },

        isMp4Upload: function (u) { return /\/\/([a-z0-9-]+\.)*mp4upload\.com\//i.test(String(u || '')); },

        supported: function (u) { return Ashdi.is(u) || Embeds.isTortuga(u) || Embeds.isMp4Upload(u); },

        name: function (u) {
            if (Ashdi.is(u)) return 'Ashdi';
            if (Embeds.isTortuga(u)) return 'Tortuga';
            if (Embeds.isMp4Upload(u)) return 'MP4Upload';
            var h = (String(u || '').match(/\/\/(?:www\.)?([^/.]+)/) || [])[1] || 'Плеєр';
            return h.charAt(0).toUpperCase() + h.slice(1);
        },

        /** ok({url, quality, subtitles}) */
        resolve: function (ctx, u, ok, fail) {
            var name = Embeds.name(u);
            if (!Embeds.supported(u)) return fail(name + ': плеєр не підтримується');
            ctx.get(u, function (html) {
                if (Embeds.isMp4Upload(u)) {
                    // пряме посилання на mp4 є у сторінці плеєра (атрибут src відео)
                    var mp4 = (/https?:\/\/[a-z0-9.-]*mp4upload\.com(?::\d+)?\/d\/[^"'\s<>]+\/video\.mp4/i.exec(String(html || '')) || [])[0];
                    return mp4 ? ok({ url: mp4 }) : fail(name + ': відео не знайдено');
                }
                var media = Ashdi.is(u) ? Ashdi.parse(html) : UASerials.parsePlayer(html);
                var v = media && media.type === 'movie' && media.variants[0];
                if (v && v.url) ok(v);
                else fail(name + ': ' + (Util.denied(html) || 'відео не знайдено'));
            }, function (err) { fail(name + ': ' + (err || 'недоступний')); });
        }
    };

    /* =====================================================================
     *  DLE-сайти з плеєрами Ashdi / Tortuga (KinoUkr, Kinotron): спільна логіка.
     *  cfg: { id, name, site, searchUrl(q), parseSearch(html) → [{url, title, year?}] }
     * ===================================================================== */

    function DleSite(cfg) {
        var SITE = cfg.site;
        var pages = {}; // url → html (сторінки, вже завантажені під час пошуку)

        var api = {
            id: cfg.id,
            name: cfg.name,
            SITE: SITE,
            searchUrl: cfg.searchUrl,

            parseSearch: function (html) {
                var out = [], seen = {};
                cfg.parseSearch(String(html || '')).forEach(function (r) {
                    var url = Util.absUrl(SITE, r.url);
                    if (!r.url || seen[url]) return;
                    seen[url] = true;
                    out.push({ url: url, id: (url.match(/\/(\d+)-/) || [])[1] || url, title: Util.text(r.title), original: '', year: r.year || 0 });
                });
                return out;
            },

            parseTitlePage: function (html) {
                html = String(html || '');
                return {
                    original: Util.text((/class="foriginal"[^>]*>([^<]*)/.exec(html) || [])[1]),
                    // «Рік:» в описі тайтлу; блоки з роками нижче — це рекомендації, не сам тайтл
                    year: parseInt((/<span>Рік:<\/span>[\s\S]{0,120}?(\d{4})/.exec(html) || [])[1], 10) || 0
                };
            },

            /** Плеєри сторінки (iframe src або data-src), без трейлерів; Ashdi — першим. */
            players: function (html) {
                html = String(html || '');
                var labels = [], frames = [], m;
                var tabs = (/<div class="tabs-sel">([\s\S]*?)<\/div>/.exec(html) || [])[1] || '';
                var reL = /<span[^>]*>([\s\S]*?)<\/span>/g;
                while ((m = reL.exec(tabs))) labels.push(Util.text(m[1]));
                var reF = /<iframe[^>]+?(?:data-)?src="([^"]+)"/g;
                while ((m = reF.exec(html))) frames.push(Util.absUrl(SITE, m[1]));
                var out = [], seen = {};
                frames.forEach(function (src, i) {
                    if (/youtube\.com|youtu\.be/i.test(src) || seen[src]) return;
                    seen[src] = true;
                    if (!/трейлер|trailer/i.test(labels[i] || '')) out.push({ url: src, label: labels[i] || '' });
                });
                out.sort(function (a, b) { return (Ashdi.is(b.url) ? 1 : 0) - (Ashdi.is(a.url) ? 1 : 0); });
                return out;
            }
        };

        /** Пошук + дочитування сторінок перших кандидатів (оригінальна назва є лише там). */
        api.search = function (ctx, query, ok, fail) {
            var parts = cfg.splitQuery ? cfg.splitQuery(query) : [query];
            var lists = [], waiting = parts.length, errors = 0, lastErr = '';
            parts.forEach(function (q, i) {
                ctx.get(api.searchUrl(q), function (html) { lists[i] = api.parseSearch(html); collected(); },
                    function (err) { errors++; lastErr = err; lists[i] = []; collected(); });
            });
            function collected() {
                if (--waiting > 0) return;
                if (errors === parts.length) return fail(lastErr);
                // результати різних частин назви — по черзі, без повторів
                var found = [], seen = {}, max = parts.length > 1 ? 14 : 6;
                for (var n = 0; n < 30 && found.length < max; n++) {
                    lists.forEach(function (l) {
                        if (l[n] && !seen[l[n].url] && found.length < max) { seen[l[n].url] = true; found.push(l[n]); }
                    });
                }
                if (!found.length) return ok([]);
                var left = found.length;
                var done = function () { if (--left === 0) ok(found); };
                found.forEach(function (r) {
                    ctx.get(r.url, function (page) {
                        pages[r.url] = page;
                        var info = api.parseTitlePage(page);
                        r.original = info.original;
                        r.year = info.year || r.year;
                        done();
                    }, done);
                });
            }
        };

        api.load = function (ctx, result, ok, fail) {
            // Усі плеєри сторінки завантажуються паралельно й об'єднуються:
            // у фільтрі «Плеєр» можна перемкнутися, якщо один не працює.
            var withPage = function (html) {
                var players = api.players(html).filter(function (p) { return Embeds.supported(p.url); });
                if (!players.length) return fail(Util.denied(html) || 'плеєр не знайдено');
                var results = [], left = players.length, lastErr = '';
                players.forEach(function (p, i) {
                    var ashdi = Ashdi.is(p.url);
                    ctx.get(ashdi ? Ashdi.playerUrl(p.url) : p.url, function (page) {
                        results[i] = Media.tag(ashdi ? Ashdi.parse(page) : UASerials.parsePlayer(page), Embeds.name(p.url));
                        if (!results[i] && /Файл не знайдено|File not found/i.test(String(page || ''))) lastErr = Embeds.name(p.url) + ': файл видалено';
                        else if (!results[i] && Util.denied(page)) lastErr = Util.denied(page);
                        done();
                    }, function (err) { lastErr = err; done(); });
                });
                function done() {
                    if (--left > 0) return;
                    var media = Media.merge(results.filter(Boolean));
                    if (Media.isEmpty(media)) return fail(lastErr || 'не вдалося прочитати плеєр');
                    ok(media);
                }
            };
            if (pages[result.url]) return withPage(pages[result.url]);
            ctx.get(result.url, function (html) { pages[result.url] = html; withPage(html); }, fail);
        };

        return api;
    }

    /* Балансер: KinoUkr (kinoukr.tv) — плеєри Ashdi і Tortuga (дзеркало) */
    function kinoParts(q) {
        q = String(q).trim();
        var parts = q.split(/[^A-Za-z0-9\u00c0-\u024f\u0400-\u04ff\s-]+/).map(function (s) { return s.trim(); })
            .filter(function (s) { return s.length > 2; });
        if (parts.length < 2) return [parts[0] || q];
        return parts.sort(function (a, b) { return b.length - a.length; }).slice(0, 2);
    }

    function siteTitle(b, url) {
        var base = b === KinoUkr ? 'https://kinoukr.tv/' : 'https://uaserials.com/';
        return typeof url === 'string' && url.indexOf(base) === 0 && /^[0-9]+-[a-z0-9_-]+[.]html$/i.test(url.slice(base.length)) ? url : '';
    }

    var KinoUkr = DleSite({
        id: 'kinoukr',
        name: 'KinoUkr',
        site: 'https://kinoukr.tv',
        // Пошук сайту дає 404 на розділові знаки («Dune: Part Two»): шукаємо за двома найдовшими частинами назви
        splitQuery: kinoParts,
        searchUrl: function (q) { return 'https://kinoukr.tv/xfsearch/' + encodeURIComponent(String(q).trim()) + '/'; },
        parseSearch: function (html) {
            var out = [], re = /<a class="short-title" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, m;
            while ((m = re.exec(html))) out.push({ url: m[1], title: m[2] });
            return out;
        }
    });

    /* Балансер: Kinotron (kinotron.tv) — плеєр Ashdi; свій каталог і свої релізи (інші озвучки/якість) */
    var Kinotron = DleSite({
        id: 'kinotron',
        name: 'Kinotron',
        site: 'https://kinotron.tv',
        searchUrl: function (q) { return 'https://kinotron.tv/index.php?do=search&subaction=search&story=' + encodeURIComponent(String(q).trim()); },
        parseSearch: function (html) {
            var out = [];
            html.split('class="th-item"').slice(1).forEach(function (p) {
                var url = (/href="([^"]+\.html)"/.exec(p) || [])[1];
                if (!url) return;
                out.push({
                    url: url,
                    title: (/th-title[^>]*>([\s\S]*?)<\/div>/.exec(p) || [])[1],
                    year: parseInt((/th-subtitle[\s\S]*?<span>\s*(\d{4})/.exec(p) || [])[1], 10) || 0
                });
            });
            return out;
        }
    });

    /* =====================================================================
     *  Балансер: AniTube (anitube.in.ua) — аніме з українською озвучкою/субтитрами.
     *  Кожен сезон — окрема сторінка («… (2 сезон)»): результати пошуку групуються
     *  в один тайтл із сезонами. Плейлист сторінки — дерево:
     *  тип (озвучення/субтитри) → студія → плеєр → серії (кожна — сторінка плеєра).
     * ===================================================================== */

    var AniTube = (function () {
        var SITE = 'https://anitube.in.ua';

        var api = {
            id: 'anitube',
            name: 'AniTube',
            SITE: SITE,

            searchUrl: function (q) {
                return SITE + '/index.php?do=search&subaction=search&story=' + encodeURIComponent(String(q).trim());
            },

            /** «Бруд до бруду / Дорохедоро (2 сезон)» → {base, aliases, season} */
            splitTitle: function (full) {
                full = Util.text(full);
                var season = Media.num((/\((\d+)\s*сезон\)/i.exec(full) || [])[1]);
                var clean = full.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
                var aliases = clean.split(/\s+\/\s+/).map(function (s) { return s.trim(); }).filter(Boolean);
                return { base: aliases[0] || clean, aliases: aliases, season: season };
            },

            parseSearch: function (html) {
                var groups = {}, out = [];
                // картка: нова верстка — .as-box з .title2, стара — article.story з h2
                String(html || '').split(/<article class="story">|<div class="box as-box">/).slice(1).forEach(function (part) {
                    var a = /<(?:h2|div class="title2")[^>]*>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(part);
                    if (!a) return;
                    var url = Util.absUrl(SITE, a[1]);
                    var t = api.splitTitle(a[2]);
                    var year = parseInt((/Рік виходу[^<]*<\/dt>[\s\S]{0,200}?(\d{4})/.exec(part) || [])[1], 10) || 0;
                    var key = Util.norm(t.base);
                    var g = groups[key];
                    if (!g) {
                        g = groups[key] = { id: 'g:' + key, url: url, title: t.base, original: t.aliases[1] || '', aliases: t.aliases, year: year, parts: [] };
                        out.push(g);
                    }
                    t.aliases.forEach(function (x) { if (g.aliases.indexOf(x) < 0) g.aliases.push(x); });
                    if (year && (!g.year || year < g.year)) g.year = year;
                    if (!g.parts.some(function (p) { return p.url === url; })) g.parts.push({ url: url, season: t.season, title: Util.text(a[2]) });
                });
                out.forEach(function (g) {
                    g.parts.sort(function (x, y) { return (x.season || 0) - (y.season || 0); });
                    g.url = g.parts[0].url;
                });
                return out;
            },

            /** Дерево плейлиста → [{voice, player, number, embed}] (лише плеєри, які вміємо відкрити). */
            parsePlaylist: function (html) {
                var labels = {}, leaves = [], re = /<li([^>]*)>([\s\S]*?)<\/li>/g, m;
                while ((m = re.exec(String(html || '')))) {
                    var id = (/data-id="([^"]+)"/.exec(m[1]) || [])[1];
                    if (!id) continue;
                    var file = (/data-file="([^"]+)"/.exec(m[1]) || [])[1];
                    if (file) leaves.push({ id: id, file: Util.text(file), text: Util.text(m[2]) });
                    else labels[id] = Util.text(m[2]);
                }
                var out = [], index = {};
                leaves.forEach(function (leaf) {
                    if (!Embeds.supported(leaf.file)) return;
                    var parts = leaf.id.split('_'), voice = '', subs = false, season = 0;
                    for (var i = 2; i <= parts.length; i++) {
                        var label = labels[parts.slice(0, i).join('_')];
                        if (!label) continue;
                        if (/плеєр|плеер|player/i.test(label)) continue;
                        if (/^субтит/i.test(label)) { subs = true; continue; }
                        if (/^озвуч/i.test(label)) continue;
                        if (/сезон|season/i.test(label)) { season = Media.num(label); continue; }
                        voice = label;
                    }
                    voice = (voice || 'Основна') + (subs ? ' (субтитри)' : '');
                    var key = leaf.id + '|' + voice;
                    index[key] = (index[key] || 0) + 1;
                    out.push({
                        voice: voice,
                        player: Embeds.name(leaf.file),
                        season: season,
                        number: Media.num(leaf.text) || index[key],
                        embed: leaf.file
                    });
                });
                return out;
            }
        };

        api.search = function (ctx, query, ok, fail) {
            ctx.get(api.searchUrl(query), function (html) { ok(api.parseSearch(html)); }, fail);
        };

        /** Плейлист однієї сторінки (сезону). */
        /**
         * Плейлист однієї сторінки (сезону).
         * user_hash на сторінці прив'язаний до IP, тож сторінка і плейлист мають іти одним шляхом:
         * спершу обидва напряму; якщо не вийшло (Referer не дозволено, CORS тощо) — обидва через проксі.
         */
        var loadPart = function (ctx, part, ok, fail) {
            var direct = ctx.direct || ctx.get;
            var attempt = function (getter, viaProxy) {
                var retry = function (err) {
                    if (!viaProxy && ctx.viaProxy) return attempt(ctx.viaProxy, true);
                    fail('на цьому пристрої недоступний: сайт не віддає плейлист напряму і блокує проксі');
                };
                getter(part.url, function (html) {
                    var hash = (/dle_login_hash\s*=\s*'([^']*)'/.exec(html) || [])[1] || '';
                    var newsId = (/data-news_id="(\d+)"/.exec(html) || [])[1] || (part.url.match(/\/(\d+)-/) || [])[1];
                    var xf = [], re = /class="playlists-ajax"[^>]*data-xfname="([^"]+)"/g, m;
                    while ((m = re.exec(html))) xf.push(m[1]);
                    if (!xf.length) xf.push('playlist');
                    var items = [], left = xf.length, bad = 0;
                    var finish = function () {
                        if (--left > 0) return;
                        if (!items.length && bad) return retry();
                        ok(items);
                    };
                    xf.forEach(function (x) {
                        // Як у JS самого сайту: AJAX-запит зі сторінки тайтлу
                        var headers = { 'X-Requested-With': 'XMLHttpRequest', 'Referer': part.url };
                        getter(SITE + '/engine/ajax/playlists.php?news_id=' + newsId + '&xfield=' + encodeURIComponent(x) + '&user_hash=' + hash, function (text) {
                            try {
                                var j = JSON.parse(text);
                                if (j && j.success) items = items.concat(api.parsePlaylist(j.response));
                                else bad++;
                            } catch (e) { bad++; }
                            finish();
                        }, function () { bad++; finish(); }, headers);
                    });
                }, retry);
            };
            attempt(direct, false);
        };

        api.load = function (ctx, result, ok, fail) {
            var parts = (result.parts && result.parts.length ? result.parts : [{ url: result.url, season: 0 }]).slice();
            parts.sort(function (x, y) { return (x.season || 0) - (y.season || 0); });
            var all = [], left = parts.length, lastErr = '';
            parts.forEach(function (part, pi) {
                loadPart(ctx, part, function (items) {
                    items.forEach(function (it) { it.season = it.season || part.season || (parts.length > 1 ? pi + 1 : 1); });
                    all = all.concat(items);
                    done();
                }, function (err) { lastErr = err; done(); });
            });
            function done() {
                if (--left > 0) return;
                if (!all.length) return fail(lastErr || 'немає плеєрів, які підтримує UAWatch (Ashdi/Tortuga)');
                var maxEp = 0;
                all.forEach(function (it) { if (it.number > maxEp) maxEp = it.number; });
                if (parts.length === 1 && maxEp <= 1) {
                    // фільм: одна «серія» на озвучку
                    return ok({ type: 'movie', variants: all.map(function (it) { return { voice: it.voice, player: it.player, embed: it.embed }; }) });
                }
                var seasons = {}, list = [];
                all.forEach(function (it) {
                    var S = seasons[it.season];
                    if (!S) { S = seasons[it.season] = { number: it.season, title: 'Сезон ' + it.season, episodes: [], map: {} }; list.push(S); }
                    var E = S.map[it.number];
                    if (!E) { E = S.map[it.number] = { number: it.number, title: 'Серія ' + it.number, variants: [] }; S.episodes.push(E); }
                    E.variants.push({ voice: it.voice, player: it.player, embed: it.embed });
                });
                list.sort(function (a, b) { return a.number - b.number; });
                list.forEach(function (S) { S.episodes.sort(function (a, b) { return a.number - b.number; }); delete S.map; });
                ok({ type: 'series', seasons: list });
            }
        };

        return api;
    })();

    var BALANCERS = [UASerials, KinoUkr, Kinotron, AniTube];

    var Exports = {
        VERSION: VERSION, Util: Util, Deob: Deob, Media: Media, Ashdi: Ashdi,
        BALANCERS: BALANCERS, UASerials: UASerials, KinoUkr: KinoUkr, Kinotron: Kinotron, AniTube: AniTube, Embeds: Embeds
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = Exports;
    if (typeof Lampa === 'undefined') return;

    /* =====================================================================
     *  Інтеграція з Lampa: мережа
     * ===================================================================== */

    var STORE_CHOICE = 'uawatch_choice';
    var STORE_QUERY = 'uawatch_query';
    var requests = [];

    function platformIs(name) {
        try { return Lampa.Platform.is(name); } catch (e) { return false; }
    }

    /** Звичайний браузер (діє CORS), а не застосунок на ТВ чи Android. */
    function isBrowser() {
        var apps = ['android', 'tizen', 'webos', 'orsay', 'netcast', 'apple', 'apple_tv', 'nw'];
        return !apps.some(platformIs) && /^https?:$/.test(location.protocol);
    }

    function proxied(url) {
        var p = String(Lampa.Storage.get(STORE_PROXY, '') || '').trim();
        if (p === '-' || /^(off|ні|нет|no)$/i.test(p)) return '';
        if (!p) p = DEFAULT_PROXY;
        return p.indexOf('{url}') >= 0 ? p.replace('{url}', encodeURIComponent(url)) : p + url;
    }

    /**
     * GET text. Кожен запит — окремий Lampa.Reguest (паралельні запити не перебивають один одного).
     * Нативно на Android, інакше напряму; при помилці — через CORS-проксі (якщо задано).
     */
    function get(url, ok, fail, headers, mode) {
        var net = new Lampa.Reguest();
        requests.push(net);
        var params = { dataType: 'text' };
        // На Android заголовки (зокрема Referer) передаються нативному запиту; у браузері/Tizen Referer
        // встановити не можна — такі запити підуть через проксі, якщо прямий не вдався.
        if (headers) params.headers = headers;
        var finish = function () {
            var i = requests.indexOf(net);
            if (i >= 0) requests.splice(i, 1);
        };
        var success = function (data) { finish(); ok(typeof data === 'string' ? data : (data && data.responseText) || String(data || '')); };
        var viaProxy = function () {
            var p = proxied(url);
            if (!p) {
                finish();
                return fail('сайт недоступний (проксі вимкнено в налаштуваннях)');
            }
            net.timeout(20000);
            net.silent(p, success, function () {
                finish();
                fail(isBrowser()
                    ? 'запит не вдався. У меню «Балансер» виберіть «на сайті ↗»'
                    : 'сайт недоступний ні напряму, ні через проксі');
            }, false, params);
        };
        if (mode === 'proxy') return viaProxy();
        // mode 'direct' — без запасного проксі (коли важливо, щоб усі запити йшли з одного IP)
        var onDirectFail = mode === 'direct' ? function () { finish(); fail('сайт недоступний напряму'); } : viaProxy;
        net.timeout(20000);
        if (platformIs('android') && typeof net['native'] === 'function') net['native'](url, success, onDirectFail, false, params);
        else net.silent(url, success, onDirectFail, false, params);
    }

    function abortAll() {
        requests.forEach(function (n) { try { n.clear(); } catch (e) { } });
        requests = [];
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
        direct: function (u, ok, fail, h) { get(u, ok, fail, h, 'direct'); },
        viaProxy: function (u, ok, fail, h) { get(u, ok, fail, h, 'proxy'); },
        crypto: withCrypto,
        storage: { get: function (k, d) { return Lampa.Storage.get(k, d); }, set: function (k, v) { Lampa.Storage.set(k, v); } }
    };

    /* =====================================================================
     *  Збережений вибір (тайтл, сезон, озвучка) і уточнені запити — на кожен фільм
     * ===================================================================== */

    function storeObj(name) {
        var v = Lampa.Storage.get(name, '{}');
        if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { v = {}; } }
        return v && typeof v === 'object' ? v : {};
    }

    function movieKey(movie) {
        return String(movie.id || '') + ':' + (movie.original_title || movie.original_name || movie.title || movie.name || '');
    }

    function getChoice(movie, bid) { return storeObj(STORE_CHOICE)[movieKey(movie) + '|' + bid] || {}; }

    function setChoice(movie, bid, c) {
        var all = storeObj(STORE_CHOICE);
        all[movieKey(movie) + '|' + bid] = c;
        Lampa.Storage.set(STORE_CHOICE, all);
    }

    function getQuery(movie) { return storeObj(STORE_QUERY)[movieKey(movie)] || ''; }

    function setQuery(movie, q) {
        var all = storeObj(STORE_QUERY);
        if (q) all[movieKey(movie)] = q; else delete all[movieKey(movie)];
        Lampa.Storage.set(STORE_QUERY, all);
    }

    /* =====================================================================
     *  Назви для пошуку: мова Lampa, оригінал, українська й англійська з TMDB
     * ===================================================================== */

    function isSerial(movie) { return !!(movie.name || movie.original_name || movie.number_of_seasons || movie.first_air_date); }

    function tmdbId(movie) {
        var id = movie.id;
        if (['cub', 'tmdb'].indexOf(movie.source || 'tmdb') < 0) id = movie.tmdb_id;
        return typeof id === 'number' || /^\d+$/.test(String(id || '')) ? id : 0;
    }

    function tmdbGet(path, ok, fail) {
        try {
            if (!Lampa.Api || !Lampa.Api.sources || !Lampa.Api.sources.tmdb) return fail();
            var done = false;
            var timer = setTimeout(function () { if (!done) { done = true; fail(); } }, 6000);
            Lampa.Api.sources.tmdb.get(path, {}, function (data) {
                if (done) return;
                done = true; clearTimeout(timer); ok(data || {});
            }, function () {
                if (done) return;
                done = true; clearTimeout(timer); fail();
            });
        } catch (e) { fail(); }
    }

    var titleCache = {};

    /** ok([назви]) — у порядку: уточнений запит, оригінал, українська, мова Lampa, англійська. */
    function titleVariants(movie, ok) {
        var key = movieKey(movie);
        var base = function (extra) {
            var list = [];
            var seen = {};
            var add = function (t) {
                t = String(t || '').trim();
                var k = t.toLowerCase();
                if (t && !seen[k]) { seen[k] = true; list.push(t); }
            };
            add(movie.original_title || movie.original_name);
            add(extra.uk);
            add(movie.title || movie.name);
            add(extra.en);
            return list;
        };
        if (titleCache[key]) return ok(titleCache[key]);
        var id = tmdbId(movie);
        if (!id) return ok(titleCache[key] = base({}));
        tmdbGet((isSerial(movie) ? 'tv/' : 'movie/') + id + '/translations', function (data) {
            var extra = {};
            ((data && data.translations) || []).forEach(function (t) {
                var name = t.data && (t.data.title || t.data.name);
                if (!name) return;
                if (t.iso_639_1 === 'uk') extra.uk = name;
                if (t.iso_639_1 === 'en' && (!extra.en || t.iso_3166_1 === 'US')) extra.en = name;
            });
            ok(titleCache[key] = base(extra));
        }, function () { ok(titleCache[key] = base({})); });
    }

    /* =====================================================================
     *  UI: екран «UAWatch» (Explorer + Filter, як у популярних онлайн-плагінах)
     * ===================================================================== */

    var CSS = '<style id="uawatch-css">' +
        '.uaw-item{position:relative;display:flex;align-items:stretch;background:rgba(0,0,0,.3);border-radius:.3em;min-height:5.5em}' +
        '.uaw-item+.uaw-item{margin-top:1.2em}' +
        '.uaw-item__num{position:relative;width:9em;flex-shrink:0;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.06);border-radius:.3em 0 0 .3em;overflow:hidden}' +
        '.uaw-item__num>span{position:relative;z-index:1;font-size:2em;font-weight:600;text-shadow:0 0 .4em rgba(0,0,0,.9)}' +
        '.uaw-item__num>img{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .3s}' +
        '.uaw-item__num--loaded>img{opacity:.8}' +
        '.uaw-item__body{flex-grow:1;min-width:0;padding:1em 1.2em;line-height:1.3}' +
        '.uaw-item__head{display:flex;justify-content:space-between;align-items:center}' +
        '.uaw-item__title{font-size:1.5em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.uaw-item__right{padding-left:1.5em;white-space:nowrap;opacity:.6}' +
        '.uaw-item__info{margin-top:.3em;opacity:.6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.uaw-item__timeline{margin-top:.6em}.uaw-item__timeline:empty{display:none}' +
        '.uaw-item__timeline>.time-line{display:block !important}' +
        '.uaw-item--current .uaw-item__title:before{content:"\\25B6  ";color:#ffd400}' +
        '.uaw-item.focus::after{content:"";position:absolute;top:-.5em;left:-.5em;right:-.5em;bottom:-.5em;border:solid .3em #fff;border-radius:.7em;z-index:-1;pointer-events:none}' +
        '.uaw-msg{padding:1em 0;line-height:1.4}' +
        '.uaw-msg__title{font-size:1.8em;margin-bottom:.3em}' +
        '.uaw-msg__text{font-size:1.2em;font-weight:300;opacity:.8;margin-bottom:1.6em}' +
        '.uaw-msg__buttons{display:flex;flex-wrap:wrap}' +
        '.uaw-msg__button{background:rgba(0,0,0,.3);font-size:1.2em;padding:.5em 1.2em;border-radius:.2em;margin:0 1em 1em 0}' +
        '.uaw-msg__button.focus{background:#fff;color:#000}' +
        '</style>';

    function timelineFor(movie, season, episode) {
        try {
            var orig = movie.original_title || movie.original_name || movie.title || movie.name || '';
            var hash = episode
                ? Lampa.Utils.hash([season, season > 10 ? ':' : '', episode, orig].join(''))
                : Lampa.Utils.hash(orig);
            return Lampa.Timeline.view(hash);
        } catch (e) { return null; }
    }

    /** Де продовжити: остання розпочата серія; якщо досмотрена (≥90%) — наступна. -1 — нічого. */
    function resumeIndex(views) {
        var last = -1;
        for (var i = 0; i < views.length; i++) if (views[i] && views[i].percent > 0) last = i;
        if (last >= 0 && views[last].percent >= 90 && last + 1 < views.length) last++;
        return last;
    }

    function qualityLabel(v) {
        if (!v.quality) return '';
        var keys = Object.keys(v.quality);
        return keys.length ? keys[0] : '';
    }

    function makeItem(o) {
        var el = $('<div class="uaw-item selector"><div class="uaw-item__num"></div><div class="uaw-item__body">' +
            '<div class="uaw-item__head"><div class="uaw-item__title"></div><div class="uaw-item__right"></div></div>' +
            '<div class="uaw-item__timeline"></div><div class="uaw-item__info"></div></div></div>');
        var num = el.find('.uaw-item__num');
        num.append($('<span></span>').text(o.num === undefined ? '' : String(o.num)));
        if (o.img) {
            var img = $('<img alt="">');
            img.on('load', function () { num.addClass('uaw-item__num--loaded'); });
            img.on('error', function () { img.remove(); });
            img.attr('src', o.img);
            num.prepend(img);
        }
        el.find('.uaw-item__title').text(o.title || '');
        el.find('.uaw-item__right').text(o.right || '');
        el.find('.uaw-item__info').text(o.info || '');
        if (o.timeline) { try { el.find('.uaw-item__timeline').append(Lampa.Timeline.render(o.timeline)); } catch (e) { } }
        if (o.current) el.addClass('uaw-item--current');
        return el;
    }

    /** Копія даних фільму: Lampa.Explorer дописує в object.movie заглушки (title «Фильм не найден» тощо). */
    function cloneMovie(m) {
        var out = {};
        for (var k in m) if (Object.prototype.hasOwnProperty.call(m, k)) out[k] = m[k];
        return out;
    }

    function Component(object) {
        var self = this;
        var movie = cloneMovie(object.movie || {}); // до створення Explorer!
        // Filter бере текст плашки пошуку з object.search лише при створенні
        var savedQuery = getQuery(movie);
        if (savedQuery) object.search = savedQuery;
        var scroll = new Lampa.Scroll({ mask: true, over: true });
        var files = new Lampa.Explorer(object);
        var filter = new Lampa.Filter(object);

        /** Оновити плашку пошуку (Lampa сама її не оновлює, бо ми шукаємо без перезапуску екрана). */
        function setSearchLabel(q) {
            object.search = q;
            var short = q;
            try { short = Lampa.Utils.shortText(q, 20); } catch (e) { }
            filter.render().find('.filter--search div').text(short).removeClass('hide');
        }
        var initialized = false;
        var last = null;      // елемент, на якому фокус
        var token = 0;        // відсікає застарілі асинхронні відповіді
        var balancer = null;
        var tried = {};       // балансери, які вже пробували для цього тайтлу
        var explicit = false; // користувач сам обрав балансер → не перемикати автоматично
        var st = {};          // { results, result, media, season, voice, player, focusEp }
        var stash = null;     // перший балансер із неточними результатами — повернемось до нього, якщо ніде немає точного збігу
        var tmdbSeasons = {}; // номер сезону → {номер серії: епізод TMDB}

        this.create = function () { return this.render(); };
        this.render = function () { return files.render(); };

        this.loading = function (on) {
            if (!this.activity) return;
            this.activity.loader(on);
            if (!on && Lampa.Activity.active().activity === this.activity) this.activity.toggle();
        };

        this.initialize = function () {
            filter.onSearch = function (value) {
                value = String(value || '').trim();
                if (!value) return;
                setQuery(movie, value);
                setSearchLabel(value);
                explicitSearch([value]);
            };
            filter.onBack = function () { self.start(); };
            filter.onSelect = function (type, a, b) {
                if (type === 'sort') {
                    Lampa.Select.close();
                    if (a.catalog) { self.start(); catalog(a.catalog); return; }
                    explicit = true;
                    stash = null;
                    Lampa.Storage.set(STORE_SOURCE, a.balancer.id);
                    useBalancer(a.balancer);
                    return;
                }
                if (type !== 'filter' || !b) return;
                if (a.stype === 'result') {
                    setTimeout(Lampa.Select.close, 10);
                    openResult(st.results[b.index]);
                    return;
                }
                if (a.stype === 'season') { st.season = b.index; st.focusEp = null; }
                if (a.stype === 'voice') { st.voice = b.voice; Lampa.Storage.set(STORE_VOICE, b.voice); }
                if (a.stype === 'player') { st.player = b.player; Lampa.Storage.set(STORE_PLAYER, b.player); }
                remember();
                setTimeout(Lampa.Select.close, 10);
                draw();
            };
            if (filter.addButtonBack) filter.addButtonBack();
            filter.render().find('.filter--sort span').text('Балансер');
            scroll.body().addClass('torrent-list');
            files.appendFiles(scroll.render());
            files.appendHead(filter.render());
            scroll.minus(files.render().find('.explorer__files-head'));

            titleVariants(movie, function (titles) { filter.similar(titles); });

            var saved = Lampa.Storage.get(STORE_SOURCE, '');
            var b = BALANCERS.filter(function (x) { return x.id === saved; })[0] || BALANCERS[0];
            useBalancer(b);
        };

        /* ---------- дані ---------- */

        // Публічний каталог у Chrome. Відео відкриває сам сайт.
        function webQuery(b) {
            var q = getQuery(movie) || movie.original_name || movie.original_title || movie.name || movie.title || '';
            return b === KinoUkr ? kinoParts(q)[0] : q;
        }

        function openSite(b, url) {
            var target = siteTitle(b, url) || b.searchUrl(webQuery(b));
            window.open(target, '_blank', 'noopener,noreferrer');
        }

        function catalogReady() {
            return isBrowser() && document.documentElement.hasAttribute('data-uaw-catalog');
        }

        function offerCatalog(reason) {
            if (!explicit || !catalogReady() || (balancer !== KinoUkr && balancer !== UASerials)) return false;
            if (/регіон|обмежене сайтом|premium/i.test(String(reason))) return false;
            Lampa.Noty.show('UAWatch: ' + balancer.name + ' · шукаю через розширення. Перегляд на сайті.');
            catalog(balancer);
            return true;
        }

        function catalog(b) {
            var q = webQuery(b);
            if (!catalogReady()) return openSite(b);
            var my = ++token;
            abortAll();
            balancer = b;
            stash = null;
            explicit = true;
            st = { catalog: true };
            clearList();
            updateSort();
            filter.set('filter', []);
            filter.chosen('filter', []);
            self.loading(true);
            var id = String(Date.now()) + '-' + my;
            var finish = function (html) {
                clearTimeout(timer);
                window.removeEventListener('uaw-result', receive);
                if (my !== token) return;
                self.loading(false);
                if (!html) return showMessage(b.name, 'Розширення не отримало сторінку. Перевірте доступ до сайту в Chrome або відкрийте сайт нижче.');
                var rows = b.parseSearch(html).filter(function (r) { return siteTitle(b, r.url); });
                if (!rows.length) return showMessage(b.name, 'Каталог не відповів або нічого не знайдено. Відкрийте пошук на сайті.');
                rows.forEach(function (r) {
                    var el = makeItem({ title: r.title, info: r.original, num: r.year || '', right: 'На сайті ↗' });
                    bindItem(el, function () { openSite(b, r.url); });
                    scroll.append(el);
                    if (!last) last = el[0];
                });
                refresh();
            };
            function receive(e) {
                if (e.detail && e.detail.id === id && typeof e.detail.html === 'string') finish(e.detail.html);
            }
            var timer = setTimeout(function () { finish(''); }, 12000);
            window.addEventListener('uaw-result', receive);
            window.dispatchEvent(new CustomEvent('uaw-search', { detail: { id: id, source: b.id, q: q } }));
        }

        function updateSort() {
            var options = BALANCERS.map(function (b) {
                return { title: b.name, balancer: b, selected: !st.catalog && b === balancer };
            });
            if (isBrowser()) [UASerials, KinoUkr].forEach(function (b) {
                options.push({ title: b.name + ' · на сайті ↗', subtitle: catalogReady() ? 'Розширення підключено' : 'Без розширення · нова вкладка', catalog: b, selected: !!st.catalog && b === balancer });
            });
            filter.set('sort', options);
            filter.chosen('sort', [balancer.name + (st.catalog ? ' ↗' : '')]);
        }

        function useBalancer(b) {
            token++;
            abortAll();
            balancer = b;
            tried[b.id] = true;
            st = {};
            updateSort();
            filter.set('filter', []);
            filter.chosen('filter', []);
            var c = getChoice(movie, b.id);
            if (c.result && c.result.url) return openResult(c.result, true);
            autoSearch();
        }

        function autoSearch() {
            var manual = getQuery(movie), pending = token;
            titleVariants(movie, function (titles) {
                if (pending !== token) return;
                search(manual ? [manual] : titles, !!manual);
            });
        }

        function explicitSearch(queries) {
            if (st.catalog && catalogReady()) return catalog(balancer);
            token++;
            abortAll();
            st = {}; // старий тайтл/сезон/озвучка не повинні лишатися у фільтрі
            filter.set('filter', []);
            filter.chosen('filter', []);
            search(queries, true);
        }

        function search(queries, manual) {
            var my = ++token;
            self.loading(true);
            var all = [], seen = {}, errors = 0, lastErr = '';
            var step = function (i) {
                if (my !== token) return;
                if (i >= queries.length) {
                    st.results = all;
                    var best = Util.pickBest(all, movie, queries);
                    if (best) { stash = null; return openResult(best); }
                    if (!manual) {
                        var next = nextBalancer();
                        if (next) {
                            if (!stash && all.length) stash = { balancer: balancer, results: all };
                            return useBalancer(next);
                        }
                        if (stash && !all.length) {
                            // точного збігу немає ніде — показуємо список першого балансера, де щось знайшлося
                            balancer = stash.balancer;
                            all = stash.results;
                            stash = null;
                            updateSort();
                            st = { results: all };
                            self.loading(false);
                            return showResults();
                        }
                    }
                    self.loading(false);
                    if (!all.length && errors === queries.length) return failed(lastErr);
                    if (!all.length) return nothing(manual ? 'За запитом «' + queries[0] + '» нічого не знайдено.' : 'Нічого не знайдено.');
                    return showResults();
                }
                balancer.search(ctx, queries[i], function (results) {
                    if (my !== token) return;
                    results.forEach(function (r) {
                        var k = r.id || r.url;
                        if (!seen[k]) { seen[k] = r; all.push(r); return; }
                        // той самий тайтл з іншого запиту — доповнюємо сезони (AniTube)
                        (r.parts || []).forEach(function (p) {
                            var own = seen[k].parts || (seen[k].parts = []);
                            if (!own.some(function (x) { return x.url === p.url; })) own.push(p);
                        });
                    });
                    if (Util.pickBest(all, movie, queries)) return step(queries.length);
                    step(i + 1);
                }, function (err) {
                    if (my !== token) return;
                    errors++;
                    lastErr = err;
                    step(i + 1);
                });
            };
            step(0);
        }

        function openResult(result, fromSaved) {
            var my = ++token;
            self.loading(true);
            st.result = result;
            balancer.load(ctx, result, function (media) {
                if (my !== token) return;
                if (Media.isEmpty(media)) {
                    self.loading(false);
                    return failed('відео не знайдено');
                }
                st.media = media;
                restoreChoice();
                remember();
                self.loading(false);
                draw();
            }, function (err) {
                if (my !== token) return;
                if (fromSaved) {
                    setChoice(movie, balancer.id, {});
                    return autoSearch();
                }
                self.loading(false);
                failed(err);
            });
        }

        function nextBalancer() {
            if (explicit) return null;
            return BALANCERS.filter(function (x) { return !tried[x.id]; })[0] || null;
        }

        function nothing(text) {
            if (offerCatalog(text)) return;
            var next = nextBalancer();
            if (next) return useBalancer(next);
            showMessage('Нічого не знайдено', text + ' Спробуйте інший балансер або уточніть назву.');
        }

        function failed(err) {
            if (offerCatalog(err)) return;
            var next = nextBalancer();
            if (next) {
                Lampa.Noty.show('UAWatch: ' + balancer.name + ' — ' + (err || 'помилка') + '. Пробую ' + next.name);
                return useBalancer(next);
            }
            if (stash) {
                balancer = stash.balancer;
                st = { results: stash.results };
                stash = null;
                updateSort();
                return showResults();
            }
            showMessage(balancer.name + ': помилка', String(err || 'невідома помилка'));
        }

        function seasonIndexToResume(seasons) {
            var idx = -1;
            seasons.forEach(function (s, i) {
                var views = s.episodes.map(function (e) { return timelineFor(movie, s.number, e.number); });
                if (resumeIndex(views) >= 0) idx = i;
            });
            if (idx >= 0 && idx + 1 < seasons.length) {
                var S = seasons[idx];
                var done = S.episodes.every(function (e) {
                    var v = timelineFor(movie, S.number, e.number);
                    return v && v.percent >= 90;
                });
                if (done) idx++;
            }
            return idx;
        }

        function restoreChoice() {
            var c = getChoice(movie, balancer.id);
            var m = st.media;
            st.voice = c.voice || Lampa.Storage.get(STORE_VOICE, '') || '';
            st.player = c.player || Lampa.Storage.get(STORE_PLAYER, '') || '';
            if (m.type !== 'series') return;
            var byNumber = -1;
            m.seasons.forEach(function (s, i) { if (s.number === c.season) byNumber = i; });
            var resume = seasonIndexToResume(m.seasons);
            st.season = resume >= 0 ? resume : (byNumber >= 0 ? byNumber : 0);
        }

        function remember() {
            if (!st.result) return;
            var r = st.result;
            var c = {
                result: { url: r.url, title: r.title, original: r.original || '', year: r.year || 0, id: r.id, aliases: r.aliases, parts: r.parts },
                voice: st.voice,
                player: st.player
            };
            if (st.media && st.media.type === 'series') {
                var S = st.media.seasons[st.season];
                if (S) c.season = S.number;
            }
            setChoice(movie, balancer.id, c);
        }

        /* ---------- відмальовка ---------- */

        function buildFilter() {
            var select = [], chosen = [];
            if (st.results && st.results.length && (st.results.length > 1 || !st.result)) {
                select.push({
                    title: 'Тайтл',
                    subtitle: st.result ? st.result.title : 'не обрано',
                    stype: 'result',
                    items: st.results.map(function (r, i) {
                        return {
                            title: r.title + (r.year ? ' (' + r.year + ')' : ''),
                            subtitle: r.original,
                            selected: !!st.result && r.url === st.result.url,
                            index: i
                        };
                    })
                });
            }
            if (st.media && st.media.type === 'series') {
                var seasons = st.media.seasons, S = seasons[st.season];
                var voices = Media.voicesOf(S);
                select.push({
                    title: 'Сезон',
                    subtitle: S.title,
                    stype: 'season',
                    items: seasons.map(function (s, i) {
                        return { title: s.title, subtitle: s.episodes.length + ' серій', selected: i === st.season, index: i };
                    })
                });
                if (voices.length) {
                    select.push({
                        title: 'Переклад',
                        subtitle: st.voice,
                        stype: 'voice',
                        items: voices.map(function (v, i) {
                            var count = S.episodes.filter(function (e) {
                                return e.variants.some(function (x) { return x.voice === v; });
                            }).length;
                            return { title: v, subtitle: count + ' з ' + S.episodes.length + ' серій', selected: v === st.voice, voice: v, index: i };
                        })
                    });
                }
                var players = Media.playersOf(S, st.voice);
                if (players.length > 1) {
                    select.push({
                        title: 'Плеєр',
                        subtitle: st.player,
                        stype: 'player',
                        items: players.map(function (p, i) {
                            return { title: p, selected: p === st.player, player: p, index: i };
                        })
                    });
                }
                chosen.push(S.title);
                if (st.voice) chosen.push(st.voice);
                if (players.length > 1 && st.player) chosen.push(st.player);
            }
            filter.set('filter', select);
            filter.chosen('filter', chosen);
        }

        function bindItem(el, onEnter) {
            el.on('hover:focus', function () {
                last = el[0];
                scroll.update(el, true);
            });
            el.on('hover:enter', onEnter);
        }

        function clearList() {
            scroll.clear();
            scroll.reset();
            last = null;
        }

        function draw() {
            if (!st.media) return;
            if (st.media.type === 'series') {
                var S = st.media.seasons[st.season] || st.media.seasons[0];
                var voices = Media.voicesOf(S);
                if (voices.indexOf(st.voice) < 0) st.voice = voices[0] || '';
                var players = Media.playersOf(S, st.voice);
                if (players.length && players.indexOf(st.player) < 0) st.player = players[0];
            }
            buildFilter();
            clearList();
            if (st.media.type === 'series') drawSeries(); else drawMovie();
        }

        /** Варіанти серії для обраної озвучки: спершу обраний плеєр, далі — інші (запасні). */
        function altsFor(variants, voice, player) {
            var same = variants.filter(function (x) { return x.voice === voice; });
            var first = same.filter(function (x) { return x.player === player; });
            return first.concat(same.filter(function (x) { return x.player !== player; }));
        }

        function drawSeries() {
            var S = st.media.seasons[st.season];
            var name = movie.title || movie.name || '';
            var tm = tmdbSeasons[S.number] || {};
            var list = [];
            S.episodes.forEach(function (e) {
                var alts = altsFor(e.variants, st.voice, st.player);
                if (!alts.length) return;
                list.push({
                    number: e.number,
                    title: name + ' — ' + S.title + ', ' + e.title,
                    alts: alts,
                    timeline: timelineFor(movie, S.number, e.number),
                    q: qualityLabel(alts[0])
                });
            });
            var current = resumeIndex(list.map(function (it) { return it.timeline; }));
            var focusEl = null;
            list.forEach(function (it, i) {
                var info = tm[it.number] || {};
                var other = st.player && it.alts[0].player && it.alts[0].player !== st.player ? it.alts[0].player : '';
                var el = makeItem({
                    num: it.number,
                    title: info.name ? it.number + '. ' + info.name : 'Серія ' + it.number,
                    right: other || it.q || (info.air_date ? info.air_date.split('-').reverse().join('.') : ''),
                    info: st.voice + (it.alts[0].player ? ' · ' + it.alts[0].player : ''),
                    timeline: it.timeline,
                    img: info.still_path ? Lampa.TMDB.image('t/p/w300' + info.still_path) : '',
                    current: i === current
                });
                bindItem(el, function () {
                    st.focusEp = it.number;
                    remember();
                    play(list, i);
                });
                el.on('hover:focus', function () { st.focusEp = it.number; });
                scroll.append(el);
                if (st.focusEp === it.number) focusEl = el[0];
                else if (!focusEl && st.focusEp == null && (i === current || (current < 0 && i === 0))) focusEl = el[0];
            });
            if (!list.length) return showMessage('Немає серій', 'Для цієї озвучки в сезоні немає серій — оберіть інший переклад.');
            last = focusEl || last;
            refresh();
            loadTmdbSeason(S.number);
        }

        function drawMovie() {
            var name = movie.title || movie.name || '';
            var variants = st.media.variants;
            var view = timelineFor(movie);
            var manyPlayers = variants.some(function (v) { return v.player && v.player !== variants[0].player; });
            variants.forEach(function (v, i) {
                var isCurrent = v.voice === st.voice && (!manyPlayers || v.player === st.player);
                var el = makeItem({
                    num: i + 1,
                    title: v.voice,
                    right: [manyPlayers ? v.player : '', qualityLabel(v)].filter(Boolean).join(' · '),
                    info: name + (v.subtitles && v.subtitles.length ? ' · субтитри' : ''),
                    timeline: i === 0 ? view : null,
                    current: isCurrent
                });
                bindItem(el, function () {
                    st.voice = v.voice;
                    st.player = v.player || '';
                    Lampa.Storage.set(STORE_VOICE, v.voice);
                    if (v.player) Lampa.Storage.set(STORE_PLAYER, v.player);
                    remember();
                    var alts = [v].concat(variants.filter(function (x) { return x !== v && x.voice === v.voice; }));
                    play([{ title: name + (variants.length > 1 ? ' — ' + v.voice : ''), alts: alts, timeline: view }], 0);
                });
                scroll.append(el);
            });
            last = scroll.render().find('.uaw-item--current')[0] || scroll.render().find('.uaw-item')[0];
            refresh();
        }

        function showResults() {
            buildFilter();
            clearList();
            st.results.forEach(function (r) {
                var el = makeItem({
                    num: r.year || '',
                    title: r.title,
                    info: r.original || '',
                    right: balancer.name
                });
                bindItem(el, function () { openResult(r); });
                scroll.append(el);
                if (!last) last = el[0];
            });
            refresh();
        }

        function showMessage(title, text) {
            clearList();
            var html = $('<div class="uaw-msg"><div class="uaw-msg__title"></div><div class="uaw-msg__text"></div><div class="uaw-msg__buttons"></div></div>');
            html.find('.uaw-msg__title').text(title);
            html.find('.uaw-msg__text').text(text);
            var buttons = [
                { title: 'Інший балансер', action: function () { filter.show('Балансер', 'sort'); } },
                { title: 'Уточнити назву', action: function () { filter.render().find('.filter--search').trigger('hover:enter'); } },
                {
                    title: 'Ввести назву', action: function () {
                        Lampa.Input.edit({ title: 'Пошук: ' + balancer.name, value: getQuery(movie) || movie.original_title || movie.original_name || movie.title || movie.name || '', free: true, nosave: true }, function (q) {
                            q = String(q || '').trim();
                            if (q) { setQuery(movie, q); setSearchLabel(q); explicitSearch([q]); } else self.start();
                        });
                    }
                }
            ];
            if (isBrowser()) [UASerials, KinoUkr].forEach(function (b) {
                var url = b === balancer && st.result && st.result.url;
                buttons.push({ title: b.name + ' ↗', action: function () { openSite(b, url); } });
            });
            buttons.forEach(function (b) {
                var el = $('<div class="uaw-msg__button selector"></div>').text(b.title);
                el.on('hover:enter', b.action);
                el.on('hover:focus', function () { last = el[0]; });
                html.find('.uaw-msg__buttons').append(el);
                if (!last) last = el[0];
            });
            scroll.append(html);
            refresh();
        }

        function loadTmdbSeason(n) {
            if (tmdbSeasons[n] || !isSerial(movie)) return;
            var id = tmdbId(movie);
            if (!id) return;
            tmdbSeasons[n] = {};
            var my = token;
            tmdbGet('tv/' + id + '/season/' + n, function (data) {
                var map = {};
                (data.episodes || []).forEach(function (e) { map[e.episode_number] = e; });
                tmdbSeasons[n] = map;
                if (my !== token || !st.media || st.media.type !== 'series') return;
                var S = st.media.seasons[st.season];
                if (S && S.number === n && (data.episodes || []).length) draw();
            }, function () { });
        }

        function refresh() {
            if (!self.activity || Lampa.Activity.active().activity !== self.activity) return;
            var en = Lampa.Controller.enabled();
            if (en && en.name === 'content') Lampa.Controller.toggle('content');
        }

        /**
         * Розв'язує варіант у пряме посилання. Якщо обраний плеєр не віддав відео —
         * пробує наступний плеєр тієї ж озвучки. ok(stream, використаний_варіант)
         */
        function resolveAlts(alts, ok, fail) {
            var i = 0, errs = [];
            var next = function () {
                if (i >= alts.length) return fail(errs.join('; ') || 'відео недоступне');
                var v = alts[i++];
                if (!v.embed) return ok(v, v);
                Embeds.resolve(ctx, v.embed, function (r) {
                    ok({ url: r.url, quality: r.quality, subtitles: r.subtitles && r.subtitles.length ? r.subtitles : v.subtitles }, v);
                }, function (err) { errs.push(err); next(); });
            };
            next();
        }

        function fillCell(cell, r) {
            cell.url = r.url;
            if (r.quality) cell.quality = r.quality;
            if (r.subtitles && r.subtitles.length) cell.subtitles = r.subtitles;
        }

        function play(list, index) {
            var cancelled = false;
            var item = list[index];
            Lampa.Loading.start(function () { cancelled = true; Lampa.Loading.stop(); });
            resolveAlts(item.alts, function (first, used) {
                if (cancelled) return;
                Lampa.Loading.stop();
                var wanted = item.alts[0].player;
                if (wanted && used.player && used.player !== wanted) Lampa.Noty.show('UAWatch: ' + wanted + ' не відповідає — відтворюю через ' + used.player);
                var playlist = list.map(function (it, i) {
                    var cell = { title: it.title, subtitles: [] };
                    if (it.timeline) cell.timeline = it.timeline;
                    if (i === index) fillCell(cell, first);
                    else if (!it.alts[0].embed) fillCell(cell, it.alts[0]);
                    else {
                        // наступні серії з embed-плеєрів розв'язуються, коли плеєр до них дійде
                        cell.url = function (call) {
                            resolveAlts(it.alts, function (r) { fillCell(cell, r); call(); }, function () { cell.url = ''; call(); });
                        };
                    }
                    return cell;
                });
                try { Lampa.Favorite.add('history', movie, 100); } catch (e) { }
                Lampa.Player.play(playlist[index]);
                Lampa.Player.playlist(playlist);
            }, function (err) {
                if (cancelled) return;
                Lampa.Loading.stop();
                Lampa.Noty.show('UAWatch: ' + err);
            });
        }

        /* ---------- життєвий цикл ---------- */

        this.start = function () {
            if (Lampa.Activity.active().activity !== this.activity) return;
            if (!initialized) {
                initialized = true;
                this.initialize();
            }
            try { Lampa.Background.immediately(Lampa.Utils.cardImgBackgroundBlur(movie)); } catch (e) { }
            Lampa.Controller.add('content', {
                toggle: function () {
                    Lampa.Controller.collectionSet(scroll.render(), files.render());
                    Lampa.Controller.collectionFocus(last || false, scroll.render());
                },
                up: function () {
                    if (Navigator.canmove('up')) Navigator.move('up');
                    else Lampa.Controller.toggle('head');
                },
                down: function () { Navigator.move('down'); },
                right: function () {
                    if (Navigator.canmove('right')) Navigator.move('right');
                    else filter.show('Фільтр', 'filter');
                },
                left: function () {
                    if (Navigator.canmove('left')) Navigator.move('left');
                    else Lampa.Controller.toggle('menu');
                },
                back: this.back.bind(this)
            });
            Lampa.Controller.toggle('content');
        };

        this.back = function () { Lampa.Activity.backward(); };
        this.pause = function () { };
        this.stop = function () { };
        this.destroy = function () {
            token++;
            abortAll();
            files.destroy();
            scroll.destroy();
        };
    }

    /* =====================================================================
     *  Реєстрація
     * ===================================================================== */

    var ICON = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="4" width="20" height="14" rx="2" stroke="currentColor" stroke-width="2"/><path d="M10 8.5v5l4.5-2.5L10 8.5z" fill="currentColor"/><path d="M7 21h10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

    function open(movie) {
        var local = movie.title || movie.name || '';
        var orig = movie.original_title || movie.original_name || '';
        Lampa.Activity.push({
            url: '',
            title: 'UAWatch',
            component: 'uawatch',
            movie: movie,
            search: local || orig,
            search_one: local,
            search_two: orig !== local ? orig : '',
            page: 1
        });
    }

    function addButton(e) {
        if (e.type !== 'complite' || !e.data || !e.data.movie) return;
        var render = e.object.activity.render();
        if (render.find('.view--uawatch').length) return;
        var btn = $('<div class="full-start__button selector view--uawatch">' + ICON + '<span>UAWatch</span></div>');
        btn.on('hover:enter', function () { open(e.data.movie); });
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
                description: 'Порожньо — вбудований проксі UAWatch (вмикається лише коли прямий запит не вдався). Свій проксі — його адреса ({url} замінюється на закодоване посилання). «-» — вимкнути проксі.'
            }
        });
    }

    function init() {
        if (window.uawatch_plugin_ready) return;
        window.uawatch_plugin_ready = true;
        if (!document.getElementById('uawatch-css')) $('body').append(CSS);
        Lampa.Component.add('uawatch', Component);
        addSettings();
        Lampa.Listener.follow('full', addButton);
        try {
            Lampa.Manifest.plugins = {
                type: 'video',
                version: VERSION,
                name: 'UAWatch',
                description: 'Онлайн-джерела з українською озвучкою',
                component: 'uawatch',
                onContextLauch: function (object) { open(object); }
            };
        } catch (e) { }
    }

    if (window.appready) init();
    else Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') init(); });
})();
