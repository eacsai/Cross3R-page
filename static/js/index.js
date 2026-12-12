// Cross3R project page: small helpers (BibTeX copy, scroll-to-top, video slots).
(function () {
  'use strict';

  function copyBibTeX() {
    var el = document.getElementById('bibtex-code');
    var button = document.querySelector('.copy-bibtex-btn');
    if (!el || !button) return;
    var text = el.textContent;
    var label = button.querySelector('.copy-text');
    function done() {
      button.classList.add('copied');
      if (label) label.textContent = 'Copied';
      setTimeout(function () {
        button.classList.remove('copied');
        if (label) label.textContent = 'Copy';
      }, 2000);
    }
    function fallback() {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { document.execCommand('copy'); } catch (e) { /* nothing else to try */ }
      document.body.removeChild(area);
      done();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  function setupScrollToTop() {
    var button = document.querySelector('.scroll-to-top');
    if (!button) return;
    button.addEventListener('click', function () { window.scrollTo({ top: 0, behavior: 'smooth' }); });
    var onScroll = function () { button.classList.toggle('visible', window.pageYOffset > 300); };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  // A video slot shows a short note instead of a broken player when its file is missing;
  // videos without autoplay play while they are on screen.
  function setupVideos() {
    var videos = document.querySelectorAll('video[data-slot]');
    var observer = 'IntersectionObserver' in window ? new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        var v = entry.target;
        if (entry.isIntersecting) {
          var p = v.play();
          if (p && p.catch) p.catch(function () { /* autoplay can be refused; controls stay available */ });
        } else {
          v.pause();
        }
      });
    }, { threshold: 0.4 }) : null;
    Array.prototype.forEach.call(videos, function (v) {
      var slot = v.closest('.video-slot');
      var missing = function () { if (slot) slot.classList.add('is-missing'); };
      v.addEventListener('error', missing);
      var sources = v.querySelectorAll('source');
      if (sources.length) sources[sources.length - 1].addEventListener('error', missing);
      if (v.networkState === 3 /* NETWORK_NO_SOURCE */) missing();
      if (observer && !v.autoplay) observer.observe(v);
    });
  }

  function init() {
    var copy = document.querySelector('.copy-bibtex-btn');
    if (copy) copy.addEventListener('click', copyBibTeX);
    setupScrollToTop();
    setupVideos();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
