// A small round "i" button that opens a dialog with a panel's explanation, so the dashboard panels show only
// their heading and buttons on one line. Used by bankScreen.js, zohoBankScreen.js and freeagentScreen.js.
(function () {
  'use strict';
  let dialog;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'info-dialog';
    dialog.setAttribute('aria-labelledby', 'infoDialogTitle');
    dialog.innerHTML = '<div class="info-dialog-head"><h5 id="infoDialogTitle"></h5>'
      + '<button type="button" class="info-dialog-close" aria-label="Close">&times;</button></div>'
      + '<div class="info-dialog-body"></div>';
    dialog.querySelector('.info-dialog-close').addEventListener('click', () => dialog.close());
    // A click on the dimmed background (outside the box) closes it too.
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    document.body.appendChild(dialog);
    return dialog;
  }

  // body: a string, a DOM node, or a function returning either (read when the dialog opens, so live text stays current).
  function open(title, body) {
    const box = ensureDialog();
    box.querySelector('#infoDialogTitle').textContent = title;
    const holder = box.querySelector('.info-dialog-body');
    holder.textContent = '';
    const content = typeof body === 'function' ? body() : body;
    const parts = Array.isArray(content) ? content : [content];
    parts.filter(part => part != null && part !== '').forEach(part => {
      if (typeof part === 'string') { const p = document.createElement('p'); p.textContent = part; holder.appendChild(p); } else holder.appendChild(part);
    });
    if (typeof box.showModal === 'function') box.showModal(); else box.setAttribute('open', '');
  }

  function button(title, body) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'info-button';
    node.textContent = 'i';
    node.title = 'About ' + title;
    node.setAttribute('aria-label', 'About ' + title);
    node.addEventListener('click', () => open(title, body));
    return node;
  }

  window.AkrioInfo = { button, open };
})();
