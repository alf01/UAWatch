/*
 * CORS-проксі для плагіна UAWatch.
 * Потрібен лише там, де Lampa не може ходити на сайти напряму:
 *   - звичайний браузер (CORS);
 *   - AniTube на Tizen/браузері (його AJAX-плейлист вимагає Referer сайту, а XHR не дозволяє його задати).
 * На Android проксі не потрібен.
 *
 * Cloudflare → Workers → Create → вставити цей код → Deploy.
 * У Lampa: Налаштування → UAWatch → CORS-проксі = https://<ваш-воркер>.workers.dev/?url={url}
 * Пропускає лише сайти балансерів, щоб не бути відкритим проксі.
 */
const ALLOWED = /(^|\.)(uaserials\.com|tortuga\.tw|kinoukr\.tv|kinotron\.(?:tv|top)|ashdi\.vip|anitube\.in\.ua|mp4upload\.com)$/;

export default {
    async fetch(request) {
        const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
        if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

        const target = new URL(request.url).searchParams.get('url');
        if (!target) return new Response('missing ?url=', { status: 400, headers: cors });

        let url;
        try { url = new URL(target); } catch { return new Response('bad url', { status: 400, headers: cors }); }
        if (!ALLOWED.test(url.hostname)) return new Response('forbidden', { status: 403, headers: cors });

        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36',
            // як браузер, що відкрив сторінку цього ж сайту
            'Referer': url.origin + '/'
        };
        const xrw = request.headers.get('X-Requested-With');
        if (xrw) headers['X-Requested-With'] = xrw;

        const upstream = await fetch(url.toString(), { headers });
        const out = new Headers(upstream.headers);
        for (const [k, v] of Object.entries(cors)) out.set(k, v);
        return new Response(upstream.body, { status: upstream.status, headers: out });
    }
};
