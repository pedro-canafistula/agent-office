// Service worker of the office: only handles clicks on notifications (shown by app.js). It has no network access of
// its own: the Aprovar/Negar buttons are relayed to an open office page, which answers over its own WebSocket
// (same checks as the approval card). No HTTP endpoint, no stored data.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', (e) => {
  const n = e.notification;
  const { kind, id, caseId } = n.data ?? {};
  n.close();
  e.waitUntil((async () => {
    const pages = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .filter((c) => new URL(c.url).pathname === '/');
    if (e.action === 'allow' || e.action === 'deny') {
      // Decision from the button: the page sends it. Without an open page nothing is decided: open it instead.
      if (kind === 'approval' && pages.length) {
        pages[0].postMessage({ type: 'office-approval', id, allow: e.action === 'allow' });
        return;
      }
    }
    const page = pages[0] ?? (await self.clients.openWindow('/'));
    if (!page) return;
    await page.focus?.();
    if (caseId) page.postMessage({ type: 'office-open', caseId });
  })());
});
