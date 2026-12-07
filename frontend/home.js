/* Home v3: quiet scroll reveal and the method timeline's progress line.
   No dependencies. Without JS (or with reduced motion) everything simply
   renders in place. */
(function () {
  'use strict';
  var body = document.body;
  if (!body || !body.classList.contains('v3')) return;
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (!reduce && 'IntersectionObserver' in window) {
    var items = document.querySelectorAll('.v3 .rv, .v3-fact, .v3-stair, .v3-head');
    body.classList.add('js-reveal');
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        io.unobserve(entry.target);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    Array.prototype.forEach.call(items, function (el, i) {
      el.classList.add('rv');
      var sib = el.parentElement ? Array.prototype.indexOf.call(el.parentElement.children, el) : 0;
      el.style.setProperty('--d', Math.min(sib, 5) * 0.08 + 's');
      io.observe(el);
    });
  }

  var steps = document.getElementById('v3Steps');
  if (steps) {
    var ticking = false;
    var update = function () {
      ticking = false;
      var r = steps.getBoundingClientRect();
      var vh = window.innerHeight || 800;
      var p = (vh * 0.6 - r.top) / r.height;
      steps.style.setProperty('--p', Math.max(0, Math.min(1, p)).toFixed(3));
    };
    var onScroll = function () { if (!ticking) { ticking = true; window.requestAnimationFrame(update); } };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    update();
  }
})();
