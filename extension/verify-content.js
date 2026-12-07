// Runs on Akrio Verify's own pages only (see manifest "matches"). It passes a "read this client's
// Xero bank page" (or Zoho Books Banking page) request from the page to the extension and hands the
// answer back to the same page.
// It never sees Verify's session cookie or form token; the page itself saves the reading to Verify.
(function () {
  'use strict';
  const FROM_PAGE = 'akrio-verify-page';
  const FROM_EXTENSION = 'akrio-verify-extension';
  const reply = message => window.postMessage({ source: FROM_EXTENSION, ...message }, window.location.origin);

  // Only one read runs at a time, so stage updates from the service worker belong to the newest request.
  let activeRequestId = null;
  chrome.runtime.onMessage.addListener(message => {
    if (message && message.type === 'READ_PROGRESS' && activeRequestId && typeof message.stage === 'string') {
      reply({ type: 'READ_PROGRESS', requestId: activeRequestId, stage: message.stage });
    }
  });

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== FROM_PAGE || typeof data.requestId !== 'string') return;
    // The daily FreeAgent run's result (public/freeagentScreen.js), for the extension to close its tab and show it.
    if (data.type === 'FREEAGENT_AUTO_DONE') {
      const pick = value => (Number.isInteger(value) && value >= 0 && value < 100000 ? value : 0);
      chrome.runtime.sendMessage({
        type: 'FREEAGENT_AUTO_DONE', done: pick(data.done), failed: pick(data.failed), skipped: pick(data.skipped),
        stoppedFor: typeof data.stoppedFor === 'string' ? data.stoppedFor.slice(0, 40) : null,
        message: typeof data.message === 'string' ? data.message.slice(0, 300) : null,
      }).catch(() => {});
      return;
    }
    if (data.type === 'PING') {
      reply({ type: 'PONG', requestId: data.requestId, version: chrome.runtime.getManifest().version });
    } else if (['READ_BANK_PAGE', 'READ_BANK_LINES', 'READ_ZOHO_BANKING', 'READ_FREEAGENT_CLIENTS', 'READ_FREEAGENT'].includes(data.type)) {
      activeRequestId = data.requestId;
      // Only the fields each request needs are passed on; the service worker checks them again.
      const request = data.type === 'READ_FREEAGENT'
        ? { type: 'READ_FREEAGENT', practiceHost: data.practiceHost, clientId: data.clientId, name: data.name, clientHost: data.clientHost }
        : data.type === 'READ_FREEAGENT_CLIENTS'
          ? { type: 'READ_FREEAGENT_CLIENTS', practiceHost: data.practiceHost }
          : data.type === 'READ_ZOHO_BANKING'
        ? { type: 'READ_ZOHO_BANKING', orgId: data.orgId, booksHost: data.booksHost }
        : data.type === 'READ_BANK_LINES'
          ? { type: 'READ_BANK_LINES', shortCode: data.shortCode, accountName: data.accountName }
          : { type: 'READ_BANK_PAGE', shortCode: data.shortCode };
      chrome.runtime.sendMessage(request, response => {
        if (activeRequestId === data.requestId) activeRequestId = null;
        const failed = chrome.runtime.lastError || !response;
        reply({ type: 'READ_RESULT', requestId: data.requestId,
          ...(failed ? { ok: false, error: 'extension_error', message: 'The extension did not answer. Reload this page and try again.' } : response) });
      });
    }
  });
})();
