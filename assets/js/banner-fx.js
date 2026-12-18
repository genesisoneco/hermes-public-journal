/* ============================================================
   Home banner overlay: Trinity blinks at random moments, and all
   banner motion pauses while the banner is offscreen or the tab is hidden.
   Markup: _includes/banner-fx.html. Styles: site.css (.banner-fx*).
   ============================================================ */
(function () {
  'use strict';

  var fx = document.querySelector('[data-banner-fx]');
  if (!fx) return;

  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reduce && reduce.matches) return;

  var lids = fx.querySelectorAll('[data-bfx-lid]');
  var canAnimate = lids.length && typeof lids[0].animate === 'function';

  var onScreen = true;
  var timer = null;

  function visible() {
    return onScreen && !document.hidden && !(reduce && reduce.matches);
  }

  function blinkOnce(delay) {
    for (var i = 0; i < lids.length; i++) {
      lids[i].animate(
        [
          { transform: 'scaleY(0)' },
          { transform: 'scaleY(1)', offset: 0.45 },
          { transform: 'scaleY(1)', offset: 0.6 },
          { transform: 'scaleY(0)' }
        ],
        { duration: 190, delay: delay, easing: 'ease-in-out' }
      );
      var lash = lids[i].querySelector('.bfx-lash');
      if (lash) {
        lash.animate(
          [
            { opacity: 0 },
            { opacity: 0, offset: 0.35 },
            { opacity: 1, offset: 0.5 },
            { opacity: 1, offset: 0.6 },
            { opacity: 0, offset: 0.75 },
            { opacity: 0 }
          ],
          { duration: 190, delay: delay }
        );
      }
    }
  }

  function blink() {
    blinkOnce(0);
    // Roughly one blink in five is a quick double blink.
    if (Math.random() < 0.2) blinkOnce(290);
    fx.setAttribute('data-blinks', String((+fx.getAttribute('data-blinks') || 0) + 1));
  }

  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (!canAnimate || !visible()) return;
    timer = setTimeout(function () {
      if (visible()) blink();
      schedule();
    }, 2500 + Math.random() * 4500);
  }

  function update() {
    fx.classList.toggle('is-paused', !visible());
    schedule();
  }

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      onScreen = entries[entries.length - 1].isIntersecting;
      update();
    }).observe(fx);
  }
  document.addEventListener('visibilitychange', update);
  if (reduce && reduce.addEventListener) reduce.addEventListener('change', update);

  // Debug hook for tests: ?bfx=closed holds the eyelids shut.
  if (/[?&]bfx=closed\b/.test(location.search)) {
    for (var j = 0; j < lids.length; j++) {
      lids[j].style.transform = 'scaleY(1)';
      var l = lids[j].querySelector('.bfx-lash');
      if (l) l.style.opacity = '1';
    }
    return;
  }

  update();
})();
