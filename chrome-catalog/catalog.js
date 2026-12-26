document.documentElement.setAttribute('data-uaw-catalog','1');
window.addEventListener('uaw-search', async event => {
    const {id, source, q} = event.detail || {};
    if (typeof id !== 'string' || typeof q !== 'string') return;
    let html = '';
    try { html = await chrome.runtime.sendMessage({source, q}) || ''; } catch {}
    window.dispatchEvent(new CustomEvent('uaw-result', {detail:{id, html}}));
});
