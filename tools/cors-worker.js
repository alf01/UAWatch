/*
 * CORS-проксі для плагіна UAWatch (потрібен лише у звичайному браузері; на Android і Samsung Tizen — ні).
 * Cloudflare → Workers → Create → вставити цей код → Deploy.
 * У Lampa: Налаштування → UAWatch → CORS-проксі = https://<ваш-воркер>.workers.dev/?url={url}
 * Пропускає лише uaserials.com і tortuga.tw, щоб не бути відкритим проксі.
 */
export default {
    async fetch(request) {
        const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
        if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

        const target = new URL(request.url).searchParams.get('url');
        if (!target) return new Response('missing ?url=', { status: 400, headers: cors });

        let host;
        try { host = new URL(target).hostname; } catch { return new Response('bad url', { status: 400, headers: cors }); }
        if (!/(^|\.)(uaserials\.com|tortuga\.tw)$/.test(host)) return new Response('forbidden', { status: 403, headers: cors });

        const upstream = await fetch(target, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36',
                'Referer': 'https://uaserials.com/'
            }
        });
        const headers = new Headers(upstream.headers);
        for (const [k, v] of Object.entries(cors)) headers.set(k, v);
        return new Response(upstream.body, { status: upstream.status, headers });
    }
};
