/* Motion: count-ups, 3D tilt cards, parallax, gold dust, hero video. */
const Motion = (() => {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function countTo(node, to, decimals = 2, ms = 1200) {
    if (to == null || !node) return;
    const from = Number(node.dataset.v || 0);
    node.dataset.v = to;
    if (still) { node.textContent = fmt.gold(to, decimals); return; }
    const t0 = performance.now();
    const step = (t) => {
      const p = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - p, 4);
      node.textContent = fmt.gold(from + (to - from) * e, decimals);
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function tilt() {
    if (still || matchMedia('(hover: none)').matches) return;
    document.querySelectorAll('.tilt').forEach((card) => {
      card.addEventListener('pointermove', (e) => {
        const r = card.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
        card.style.transform = `perspective(1000px) rotateX(${(0.5 - y) * 7}deg) rotateY(${(x - 0.5) * 9}deg) translateY(-4px)`;
        card.style.setProperty('--gx', x * 100 + '%'); card.style.setProperty('--gy', y * 100 + '%');
      });
      card.addEventListener('pointerleave', () => { card.style.transform = ''; });
    });
  }

  function parallax() {
    if (still) return;
    const v = document.getElementById('vaultImg'), stage = document.querySelector('.hero-art .stage');
    let ticking = false;
    addEventListener('scroll', () => {
      if (ticking) return; ticking = true;
      requestAnimationFrame(() => {
        if (v) { const r = v.parentElement.getBoundingClientRect(); v.style.transform = `translateY(${(r.top + r.height / 2 - innerHeight / 2) * -0.12}px)`; }
        if (stage) stage.style.transform = `translateY(${scrollY * 0.12}px)`;
        ticking = false;
      });
    }, { passive: true });
  }

  function dust() {
    const cv = document.getElementById('dust');
    if (!cv || still) return;
    const ctx = cv.getContext('2d');
    let W, H, P = [];
    const size = () => {
      const d = Math.min(devicePixelRatio || 1, 2);
      W = cv.clientWidth; H = cv.clientHeight; cv.width = W * d; cv.height = H * d; ctx.setTransform(d, 0, 0, d, 0, 0);
      P = Array.from({ length: Math.round(W * H / 9000) }, () => ({ x: Math.random() * W, y: Math.random() * H, r: Math.random() * 1.6 + .3, s: Math.random() * .25 + .05, t: Math.random() * 6, w: Math.random() * .6 + .2 }));
    };
    size(); addEventListener('resize', size);
    const draw = (t) => {
      ctx.clearRect(0, 0, W, H);
      for (const p of P) {
        p.y -= p.s; p.x += Math.sin(t * .0005 + p.t) * .15;
        if (p.y < -5) { p.y = H + 5; p.x = Math.random() * W; }
        const a = (.25 + .75 * Math.max(0, Math.sin(t * .0015 * p.w + p.t))) * .8;
        ctx.fillStyle = `rgba(250,220,140,${a})`;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
      }
      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
  }

  function heroVideo() {
    const v = document.getElementById('heroVid'), poster = document.getElementById('heroPoster');
    if (!v || still) return;
    v.addEventListener('canplay', () => { v.hidden = false; v.play().catch(() => {}); poster.style.transition = 'opacity .8s'; poster.style.opacity = 0; }, { once: true });
    v.addEventListener('error', () => v.remove(), true);
  }

  addEventListener('DOMContentLoaded', () => { tilt(); parallax(); dust(); heroVideo(); });
  return { countTo };
})();
