/* /support/ give panel: amount picker drives the one-tap USDC links and their
 * pre-generated QR codes (assets/img/qr/<rail>-<usd>.svg); QR reveal; a hint
 * when a wallet link opens nothing (desktop with no wallet app). */
(function () {
  'use strict';
  var root = document.querySelector('[data-give]');

  function amount() {
    var r = root && root.querySelector('[name="give-amount"]:checked');
    return r ? Number(r.value) : 5;
  }
  function apply() {
    var usd = amount();
    root.querySelectorAll('[data-give-amount-text]').forEach(function (el) { el.textContent = '$' + usd; });
    root.querySelectorAll('[data-give-link]').forEach(function (a) {
      var param = a.getAttribute('data-param').replace('{units}', String(usd * 1e6)).replace('{amount}', String(usd));
      a.setAttribute('href', a.getAttribute('data-uri') + param);
    });
    root.querySelectorAll('[data-give-qr]').forEach(function (img) {
      img.src = img.getAttribute('data-base') + '-' + usd + '.svg';
      img.alt = img.alt.replace(/\$\d+/, '$' + usd);
    });
  }

  if (root) {
    root.addEventListener('change', function (e) { if (e.target.name === 'give-amount') apply(); });
    root.querySelectorAll('[data-give-qr-toggle]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var box = document.getElementById(btn.getAttribute('aria-controls'));
        var open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (box) box.hidden = !open;
      });
    });
    apply();
  }

  // A custom-scheme link (solana:, ethereum:, bitcoin:) does nothing when no
  // wallet app is installed. If the page still has focus shortly after the
  // click, nothing took over: say what to do instead.
  var hint = document.querySelector('[data-wallet-hint]');
  document.querySelectorAll('[data-wallet-link]').forEach(function (a) {
    a.addEventListener('click', function () {
      var inPanel = root && root.contains(a);
      setTimeout(function () {
        if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
        if (inPanel && hint) { hint.hidden = false; return; }
        if (window.doaiaToast) window.doaiaToast('No wallet opened? Use Copy or the QR code instead.');
      }, 1600);
    });
  });
})();
