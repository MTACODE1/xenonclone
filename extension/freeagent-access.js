// The page the extension opens the first time a FreeAgent read is asked for (see zoho-access.js for why a site is
// asked for from a click here rather than listed as required). Only FreeAgent's site is asked for.
(function () {
  'use strict';
  const origins = ['https://*.freeagent.com/*'];
  const result = document.getElementById('result');
  const button = document.getElementById('allow');
  const done = () => {
    button.hidden = true;
    result.textContent = 'FreeAgent is allowed. You can close this tab and try again in Akrio Verify.';
  };
  chrome.permissions.contains({ origins }).then(allowed => { if (allowed) done(); }).catch(() => {});
  button.addEventListener('click', async () => {
    try {
      if (await chrome.permissions.request({ origins })) done();
      else result.textContent = 'FreeAgent was not allowed, so the extension cannot read it. Click the button to try again.';
    } catch (error) {
      result.textContent = 'Chrome could not ask for the permission: ' + String((error && error.message) || error);
    }
  });
})();
