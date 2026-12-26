chrome.runtime.onMessage.addListener(({source, q}, sender, reply) => {
    if (!sender.tab || !/^https?:\/\/lampa\.mx\//.test(sender.url) ||
        typeof q !== 'string' || !q.trim() || q.length > 180 || /^[.]+$/.test(q)) return;
    const term = encodeURIComponent(q);
    let url;
    if (source === 'kinoukr') url = 'https://kinoukr.tv/xfsearch/' + term + '/';
    else if (source === 'uaserials') url = 'https://uaserials.com/index.php?do=search&subaction=search&story=' + term;
    else return;
    fetch(url, {credentials:'omit', redirect:'error', signal:AbortSignal.timeout(10000)})
        .then(r => r.ok ? r.text() : '')
        .then(html => reply(html.length <= 1500000 ? html : ''), () => reply(''));
    return true;
});
