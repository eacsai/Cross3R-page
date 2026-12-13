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

  // A click-to-play video (data-click-to-play: the narrated intro video) never starts on its own.
  // The large play button in its slot starts it with sound and hides while it plays (the slot gets
  // is-playing, whichever control started it). It comes back on pause and at the end, where it
  // turns into a replay button (is-ended), also when a player reports the end without pausing.
  // A refused play() leaves the button up.
  var PLAY_LABEL = 'Play the video with sound';
  var REPLAY_LABEL = 'Replay the video with sound';

  function setupClickToPlay(v, slot) {
    var button = slot ? slot.querySelector('.video-play') : null;
    if (!button) return;
    function update() {
      var ended = v.ended;
      var playing = !v.paused && !ended;
      slot.classList.toggle('is-playing', playing);
      slot.classList.toggle('is-ended', ended);
      button.setAttribute('aria-label', ended ? REPLAY_LABEL : PLAY_LABEL);
    }
    button.addEventListener('click', function () {
      var hadFocus = document.activeElement === button;
      v.muted = false;
      // Rewind through currentTime: it leaves the ended state at once, where play() alone
      // rewinds only when its own seek completes, so update() below already sees the restart.
      if (v.ended) v.currentTime = 0;
      var p = v.play();
      if (p && p.catch) p.catch(update);
      update();
      // The button hides while the video plays; keyboard users keep their place on the player.
      if (hadFocus && !v.paused && v.focus) v.focus();
    });
    v.addEventListener('play', update);
    v.addEventListener('pause', update);
    v.addEventListener('ended', update);
    v.addEventListener('seeked', update);
    slot.classList.add('has-play-button');
    update();
  }

  // A video slot shows a short note instead of a broken player when its file is missing;
  // other videos without autoplay play (muted) while they are on screen. A click-to-play video
  // is never observed, so scrolling never starts it with sound.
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
      if (v.hasAttribute('data-click-to-play')) setupClickToPlay(v, slot);
      else if (observer && !v.autoplay) observer.observe(v);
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
