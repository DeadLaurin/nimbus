// Shared by the dashboard and the standalone Rust share pages.
// Arrakis over Nimbus: twin moons, wind-blown sand, and Shai-Hulud
// crossing the dunes.
class NimbusDune extends HTMLElement {
  connectedCallback() {
    const host = this;
    host.setAttribute('aria-hidden', 'true');
    host.style.display = 'contents';
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:40';
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.replaceChildren(canvas);

    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const desktop = matchMedia('(any-pointer: fine)');
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const TAU = Math.PI * 2;
    const CYCLE = 36;
    const PHASE = 0.3;
    const SPACING = 4;
    let width, height, scale, intensity, wind;
    let stars, grains, dust, ridge = [];
    let time = 0;
    let frame = 0;
    let last = 0;
    let screenX = window.screenX;
    let screenY = window.screenY;
    let swayX = 0;
    let swayY = 0;

    const preview = document.querySelector('main > figure, main > .pdf');

    function clamp(value, min, max) {
      return Math.max(min, Math.min(max, value));
    }
    function mod(value, divisor) {
      return ((value % divisor) + divisor) % divisor;
    }
    function smooth(value) {
      const t = clamp(value, 0, 1);
      return t * t * (3 - 2 * t);
    }

    function updateSway(delta) {
      const decay = Math.exp(-5 * delta);
      const dx = window.screenX - screenX;
      const dy = window.screenY - screenY;
      screenX = window.screenX;
      screenY = window.screenY;
      swayX = clamp(swayX * decay - dx * 0.6, -65, 65);
      swayY = clamp(swayY * decay - dy * 0.6, -65, 65);
    }

    // Foreground dune crest, shared by the sand, the worm and the Fremen.
    function duneHeight(x, t) {
      const u = x / scale;
      return scale * (
        25 +
        7.5 * Math.sin(u / 150 + t * 0.07) +
        3.4 * Math.sin(u / 61 - t * 0.11) +
        1.8 * Math.sin(u / 24 + t * 0.19)
      );
    }
    function duneTop(x, t) {
      return height - duneHeight(x, t);
    }
    function backDuneHeight(x, t) {
      const u = x / scale;
      return scale * (
        55 +
        15 * Math.sin(u / 210 - t * 0.05) +
        7 * Math.sin(u / 83 + t * 0.08) +
        2.5 * Math.sin(u / 31 - t * 0.14)
      );
    }

    // 0 -> hidden under the dune, 1 -> fully breaching.
    function wormLift(p) {
      const a = 0.13;
      const b = 0.87;
      if (p <= a || p >= b) return 0;
      const q = (p - a) / (b - a);
      return Math.pow(Math.sin(Math.PI * q), 1.35);
    }

    function resize() {
      width = window.innerWidth;
      height = window.innerHeight;
      scale = width < 600 ? 0.72 : 1;
      intensity = Math.min(800, Math.max(5, Number(host.dataset.intensity) || 100)) / 100;
      wind = 0.72 + 0.28 * Math.sqrt(intensity);
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

      const starCount = width < 600 ? 24 : 46;
      stars = Array.from({ length: starCount }, () => ({
        x: Math.random() * width,
        y: Math.random() * height * 0.58,
        radius: 0.35 + Math.random() * 0.85,
        phase: Math.random() * TAU,
        speed: 0.35 + Math.random() * 0.8,
      }));

      const base = Math.min(190, Math.ceil(width * height / 9500));
      grains = Array.from({ length: Math.ceil(base * intensity) }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        size: 0.5 + Math.random() * 1.5,
        speed: 48 + Math.random() * 92,
        fall: 2 + Math.random() * 16,
        phase: Math.random() * TAU,
        depth: 0.35 + Math.random() * 0.65,
      }));

      dust = [];
      const count = Math.ceil(width / SPACING) + 1;
      ridge = Array.from({ length: count }, (_, i) =>
        scale * Math.min(1, Math.sqrt(intensity)) * (1.1 + 0.55 * Math.sin(i / 9) + 0.4 * Math.cos(i / 4) + 0.25 * Math.sin(i * 1.9)));
      if (motion.matches) time = (0.5 - PHASE) * CYCLE;
      draw(0);
    }

    function previewEdge() {
      if (!preview) return;
      const rect = preview.getBoundingClientRect();
      if (rect.top < -12 || rect.top > height + 12 || rect.width < 40) return;
      const inset = Math.min(rect.width / 4, parseFloat(getComputedStyle(preview).borderTopLeftRadius) || 0);
      const length = rect.width - 2 * inset;
      const count = Math.ceil(length / SPACING) + 1;
      if (ridge.length !== count) {
        ridge = Array.from({ length: count }, (_, i) =>
          scale * Math.min(1, Math.sqrt(intensity)) * (1.1 + 0.55 * Math.sin(i / 9) + 0.4 * Math.cos(i / 4) + 0.25 * Math.sin(i * 1.9)));
      }
      return { left: rect.left + inset, top: rect.top + 0.5, step: length / (count - 1) };
    }

    function drawPreviewSand(edge) {
      if (!edge) return;
      const drift = ctx.createLinearGradient(0, edge.top - 4 * scale, 0, edge.top);
      drift.addColorStop(0, 'rgba(232, 178, 108, .92)');
      drift.addColorStop(0.55, 'rgba(196, 132, 68, .9)');
      drift.addColorStop(1, 'rgba(122, 74, 34, .9)');
      ctx.fillStyle = drift;
      ctx.beginPath();
      ctx.moveTo(edge.left, edge.top);
      for (let i = 0; i < ridge.length; i++) {
        const taper = Math.min(1, i / 3, (ridge.length - 1 - i) / 3);
        ctx.lineTo(edge.left + i * edge.step, edge.top - ridge[i] * taper);
      }
      ctx.fill();
    }

    function drawSky(t) {
      // Stars.
      ctx.fillStyle = '#f6dfb2';
      for (const star of stars) {
        const shimmer = 0.5 + 0.5 * Math.sin(t * star.speed + star.phase);
        ctx.globalAlpha = 0.10 + shimmer * 0.32;
        ctx.beginPath();
        ctx.arc(star.x, star.y, star.radius * scale, 0, TAU);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      // Twin moons of Arrakis: Muad'Dib, small and blue, and the pale giant.
      const bigR = 23 * scale;
      const bigX = width - 66 * scale;
      const bigY = 112 * scale;
      const smallR = 9.5 * scale;
      const smallX = bigX - 43 * scale;
      const smallY = bigY + 21 * scale;

      const halo = ctx.createRadialGradient(bigX, bigY, bigR * 0.7, bigX, bigY, bigR * 2.1);
      halo.addColorStop(0, 'rgba(240, 200, 138, .16)');
      halo.addColorStop(1, 'rgba(240, 200, 138, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(bigX, bigY, bigR * 2.1, 0, TAU);
      ctx.fill();

      const big = ctx.createRadialGradient(bigX - bigR * 0.38, bigY - bigR * 0.42, bigR * 0.08, bigX, bigY, bigR);
      big.addColorStop(0, 'rgba(250, 232, 196, .92)');
      big.addColorStop(0.55, 'rgba(206, 160, 99, .78)');
      big.addColorStop(1, 'rgba(104, 68, 35, .38)');
      ctx.fillStyle = big;
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.arc(bigX, bigY, bigR, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = '#4a2d15';
      for (const [cx, cy, cr] of [[-0.35, 0.2, 0.24], [0.25, -0.3, 0.17], [0.3, 0.36, 0.2], [-0.05, -0.05, 0.13]]) {
        ctx.beginPath();
        ctx.arc(bigX + cx * bigR, bigY + cy * bigR, cr * bigR, 0, TAU);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      const blueHalo = ctx.createRadialGradient(smallX, smallY, smallR * 0.6, smallX, smallY, smallR * 2.4);
      blueHalo.addColorStop(0, 'rgba(151, 190, 215, .15)');
      blueHalo.addColorStop(1, 'rgba(151, 190, 215, 0)');
      ctx.fillStyle = blueHalo;
      ctx.beginPath();
      ctx.arc(smallX, smallY, smallR * 2.4, 0, TAU);
      ctx.fill();

      const small = ctx.createRadialGradient(smallX - smallR * 0.36, smallY - smallR * 0.38, smallR * 0.05, smallX, smallY, smallR);
      small.addColorStop(0, 'rgba(214, 235, 247, .96)');
      small.addColorStop(0.6, 'rgba(119, 160, 190, .82)');
      small.addColorStop(1, 'rgba(46, 70, 92, .45)');
      ctx.fillStyle = small;
      ctx.globalAlpha = 0.74;
      ctx.beginPath();
      ctx.arc(smallX, smallY, smallR, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    function drawBackDune(t) {
      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= width + 4; x += 4) {
        ctx.lineTo(x, height - backDuneHeight(x, t));
      }
      ctx.lineTo(width, height);
      ctx.closePath();
      const shade = ctx.createLinearGradient(0, height - 72 * scale, 0, height);
      shade.addColorStop(0, 'rgba(171, 104, 52, .55)');
      shade.addColorStop(1, 'rgba(82, 45, 21, .72)');
      ctx.fillStyle = shade;
      ctx.fill();
      // Wind-combed crest highlight.
      ctx.strokeStyle = 'rgba(255, 206, 140, .3)';
      ctx.lineWidth = 1.2 * scale;
      ctx.beginPath();
      for (let x = 0; x <= width + 4; x += 5) {
        const y = height - backDuneHeight(x, t);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    function wormGeometry(t) {
      const radius = 23 * scale;
      const spacing = 12 * scale;
      const segments = 36;
      const bodyLength = (segments - 1) * spacing;
      const totalSpan = width + bodyLength + 200 * scale;
      const headPhase = mod(t / CYCLE + PHASE, 1);
      const amplitude = 96 * scale;
      const points = [];
      for (let i = 0; i < segments; i++) {
        const p = mod(headPhase - (i * spacing) / totalSpan, 1);
        const x = -100 * scale + p * totalSpan;
        const lift = wormLift(p) * amplitude;
        const surface = duneTop(x, t);
        const taper = 1 - i / (segments - 1);
        const r = radius * (0.34 + 0.78 * Math.pow(taper, 0.42));
        points.push({ x, y: surface + radius * 1.06 - lift, r, lift, p });
      }
      return { points, headPhase, amplitude, radius };
    }

    function spawnDust(x, y, count, energy) {
      for (let i = 0; i < count && dust.length < 190; i++) {
        const angle = -Math.PI * (0.12 + Math.random() * 0.76);
        const speed = (22 + Math.random() * 95) * energy;
        dust.push({
          x: x + (Math.random() - 0.5) * 16 * scale,
          y: y + (Math.random() - 0.5) * 4 * scale,
          vx: Math.cos(angle) * speed + 26 * scale,
          vy: Math.sin(angle) * speed,
          size: (0.7 + Math.random() * 1.9) * scale,
          life: 0.45 + Math.random() * 0.65,
          max: 1,
        });
      }
    }

    function drawWorm(t, delta) {
      const { points, amplitude } = wormGeometry(t);
      const head = points[0];
      const radius = head.r;

      // Sand thrown up where the head breaks the surface.
      if (delta > 0) {
        const surface = duneTop(head.x, t);
        const lift = surface - head.y;
        if (lift > radius * 0.25 && lift < radius * 2.3) {
          const rate = 110 * delta * Math.min(2, Math.sqrt(intensity));
          let emit = Math.floor(rate + Math.random());
          while (emit-- > 0) spawnDust(head.x, surface, 1, 1);
        }
        // A thin stream of grains falls from the arch.
        const arch = points[Math.floor(points.length * 0.35)];
        if (arch.lift > amplitude * 0.35 && Math.random() < 0.35) {
          dust.push({
            x: arch.x + (Math.random() - 0.5) * arch.r,
            y: arch.y + arch.r * 0.7,
            vx: 10 + Math.random() * 25,
            vy: 20 + Math.random() * 35,
            size: (0.6 + Math.random() * 1.1) * scale,
            life: 0.4 + Math.random() * 0.5,
            max: 1,
          });
        }
      }

      // Body, tail towards head so each ring overlaps the one behind it.
      for (let i = points.length - 1; i >= 0; i--) {
        const { x, y, r } = points[i];
        if (y - r > height + 6) continue;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
        ctx.fillStyle = i % 2 === 0 ? '#4a2e18' : '#432814';
        ctx.fill();
        ctx.lineWidth = 1.7 * scale;
        ctx.strokeStyle = 'rgba(32, 17, 8, .85)';
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(x - r * 0.05, y - r * 0.04, r * 0.83, 0, TAU);
        ctx.fillStyle = i % 2 === 0 ? '#8a5c34' : '#7f522d';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(x - r * 0.16, y - r * 0.2, r * 0.5, 0, TAU);
        ctx.fillStyle = 'rgba(220, 166, 102, .36)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x + r * 0.12, y + r * 0.3, r * 0.45, 0, TAU);
        ctx.fillStyle = 'rgba(37, 20, 10, .28)';
        ctx.fill();
      }

      // The maw: three rings of teeth around a dark gullet.
      const mawX = head.x + radius * 0.12;
      const mawY = head.y - radius * 0.05;
      const mawR = radius * 0.92;
      ctx.save();
      ctx.beginPath();
      ctx.arc(mawX, mawY, mawR * 1.18, 0, TAU);
      ctx.fillStyle = '#3a2110';
      ctx.fill();
      ctx.lineWidth = 2 * scale;
      ctx.strokeStyle = 'rgba(26, 13, 6, .9)';
      ctx.stroke();

      const gullet = ctx.createRadialGradient(mawX, mawY, mawR * 0.08, mawX, mawY, mawR);
      gullet.addColorStop(0, '#080402');
      gullet.addColorStop(0.62, '#1a0c05');
      gullet.addColorStop(1, '#40230f');
      ctx.beginPath();
      ctx.arc(mawX, mawY, mawR, 0, TAU);
      ctx.fillStyle = gullet;
      ctx.fill();

      const rings = [
        { count: 14, radius: 0.9, length: 0.28, shade: '#ecd4ab' },
        { count: 11, radius: 0.64, length: 0.27, shade: '#cfad7e' },
        { count: 8, radius: 0.39, length: 0.26, shade: '#a17d55' },
      ];
      rings.forEach((ring, index) => {
        const spin = t * 0.16 * (index % 2 === 0 ? 1 : -1) + index * 0.4;
        const outer = mawR * ring.radius;
        const inner = outer - mawR * ring.length;
        const half = Math.PI / ring.count;
        ctx.fillStyle = ring.shade;
        for (let k = 0; k < ring.count; k++) {
          const angle = spin + (k / ring.count) * TAU;
          ctx.beginPath();
          ctx.moveTo(mawX + Math.cos(angle - half) * outer, mawY + Math.sin(angle - half) * outer);
          ctx.lineTo(mawX + Math.cos(angle + half) * outer, mawY + Math.sin(angle + half) * outer);
          ctx.lineTo(mawX + Math.cos(angle) * inner, mawY + Math.sin(angle) * inner);
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = 'rgba(34, 18, 9, .55)';
          ctx.lineWidth = 0.6 * scale;
          ctx.stroke();
        }
      });
      ctx.restore();

      // Update and draw the sand spray in front of the worm.
      if (delta > 0) {
        for (let i = dust.length - 1; i >= 0; i--) {
          const p = dust[i];
          p.vy += 170 * scale * delta;
          p.x += (p.vx + swayX * 0.5) * delta;
          p.y += p.vy * delta;
          p.life -= delta;
          if (p.life <= 0) dust.splice(i, 1);
        }
      }
      for (const p of dust) {
        ctx.globalAlpha = Math.min(1, p.life * 2.2) * 0.78;
        ctx.fillStyle = '#e7b070';
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, TAU);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    function drawForegroundDune(t) {
      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= width + 3; x += 3) {
        ctx.lineTo(x, duneTop(x, t));
      }
      ctx.lineTo(width, height);
      ctx.closePath();
      const sand = ctx.createLinearGradient(0, height - 44 * scale, 0, height);
      sand.addColorStop(0, 'rgba(222, 158, 88, .96)');
      sand.addColorStop(0.35, 'rgba(176, 108, 53, .96)');
      sand.addColorStop(1, 'rgba(72, 39, 18, .98)');
      ctx.fillStyle = sand;
      ctx.fill();

      // Bright edge where the low sun catches the crest.
      ctx.beginPath();
      for (let x = 0; x <= width + 3; x += 4) {
        const y = duneTop(x, t);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(255, 219, 159, .45)';
      ctx.lineWidth = 1.1 * scale;
      ctx.stroke();

      // Faint wind ripples sliding across the sand.
      ctx.lineWidth = 0.9 * scale;
      for (let row = 0; row < 2; row++) {
        const yBase = height - (10 + row * 11) * scale;
        ctx.strokeStyle = `rgba(255, 213, 150, ${0.11 - row * 0.035})`;
        ctx.beginPath();
        const shift = (t * (14 + row * 7) * scale) % (56 * scale);
        for (let x = -56 * scale + shift; x < width + 56 * scale; x += 56 * scale) {
          ctx.moveTo(x, yBase + 2 * scale * Math.sin(x / (19 * scale) + row));
          ctx.quadraticCurveTo(x + 18 * scale, yBase - 2.5 * scale, x + 36 * scale, yBase);
        }
        ctx.stroke();
      }
    }

    function drawFremen(t) {
      const x = width * (width < 600 ? 0.18 : 0.16);
      const y = duneTop(x, t) + 1;
      const flutter = Math.sin(t * 2.1) * 1.1 + Math.sin(t * 3.3 + 1) * 0.5;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale, scale);
      ctx.fillStyle = 'rgba(20, 11, 5, .55)';
      ctx.beginPath();
      ctx.ellipse(1, 0, 7.5, 1.4, 0, 0, TAU);
      ctx.fill();

      ctx.fillStyle = '#1c1008';
      // Legs.
      ctx.beginPath();
      ctx.moveTo(-2.4, -7);
      ctx.lineTo(-3.6, 0);
      ctx.lineTo(-1.6, 0);
      ctx.lineTo(-0.3, -6);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(0.3, -7);
      ctx.lineTo(1.1, 0);
      ctx.lineTo(3.1, 0);
      ctx.lineTo(2.1, -7);
      ctx.closePath();
      ctx.fill();
      // Stillsuit and robe.
      ctx.beginPath();
      ctx.moveTo(-3.2, -15.5);
      ctx.quadraticCurveTo(-4.8, -10, -3.4, -5.5);
      ctx.lineTo(3.3, -5.5);
      ctx.quadraticCurveTo(4.2, -10, 2.6, -15.5);
      ctx.closePath();
      ctx.fill();
      // Head and hood.
      ctx.beginPath();
      ctx.arc(0, -17.7, 2.5, 0, TAU);
      ctx.fill();
      // Cape streaming to the right in the wind.
      ctx.beginPath();
      ctx.moveTo(-2.6, -15.2);
      ctx.quadraticCurveTo(1, -16.2, 4.4, -14.6);
      ctx.bezierCurveTo(8 + flutter, -13.5, 10.5 + flutter, -9, 13 + flutter * 1.5, -7.2);
      ctx.bezierCurveTo(10 + flutter, -8.2, 7.2 + flutter * 0.5, -6.8, 5.2, -5.8);
      ctx.quadraticCurveTo(3.8, -8, 2.2, -6.2);
      ctx.lineTo(1.2, -12.2);
      ctx.closePath();
      ctx.fill();
      // Crysknife arm / hook silhouette.
      ctx.strokeStyle = '#1c1008';
      ctx.lineWidth = 1.3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(3, -13.3);
      ctx.quadraticCurveTo(5.8, -11.8, 5.4, -15.4);
      ctx.stroke();
      // Faint rim light along the windward side.
      ctx.strokeStyle = 'rgba(255, 190, 112, .28)';
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(-3.1, -15.2);
      ctx.quadraticCurveTo(-4.4, -10, -3.3, -6);
      ctx.stroke();
      ctx.restore();
    }

    function drawGrains(t, delta) {
      for (const g of grains) {
        const depth = g.depth;
        if (delta > 0) {
          g.x += (g.speed * wind + 10 * Math.sin(t * 1.3 + g.phase)) * delta;
          g.y += (g.fall * wind + 8 * Math.sin(t * 0.9 + g.phase)) * delta;
          if (g.x > width + 16) {
            g.x = -12;
            g.y = Math.random() * height;
          }
          if (g.y > height + 12) {
            g.y = -8;
            g.x = Math.random() * width;
          }
        }
        const x = (g.x + depth * swayX + width * 4) % width;
        const y = g.y + depth * swayY;
        if (y < -10 || y > height + 10) continue;
        ctx.globalAlpha = 0.14 + g.size * 0.18;
        if (depth > 0.68) {
          // Wind-drawn streaks for the grains closest to the viewer.
          ctx.strokeStyle = '#e8b274';
          ctx.lineWidth = g.size * 0.72 * scale;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x - g.size * (2.6 + 1.8 * wind), y - g.size * 0.55);
          ctx.stroke();
        } else {
          ctx.fillStyle = g.size > 1.2 ? '#f3cd92' : '#d79b58';
          ctx.beginPath();
          ctx.arc(x, y, g.size * scale, 0, TAU);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    }

    function draw(delta) {
      time += delta;
      const t = time;
      if (desktop.matches && delta) updateSway(delta);
      ctx.clearRect(0, 0, width, height);

      drawSky(t);
      drawBackDune(t);

      const { points } = wormGeometry(t);
      let peak = 0;
      for (const point of points) {
        const p = point.p;
        const lift = wormLift(p);
        if (lift > peak) peak = lift;
      }
      drawWorm(t, delta);
      drawForegroundDune(t);
      drawFremen(t);

      const edge = previewEdge();
      if (edge) {
        if (delta && peak > 0.2) {
          // Sand grains settling onto the preview frame only while the worm is up.
          for (let i = 0; i < grains.length; i += 9) {
            const g = grains[i];
            if (g.y > edge.top - 14 * scale && g.y < edge.top) {
              const slot = Math.round((g.x - edge.left) / edge.step);
              if (slot >= 0 && slot < ridge.length) {
                ridge[slot] = Math.min(6.5 * scale, ridge[slot] + 0.16);
              }
            }
          }
        }
      }

      drawGrains(t, delta);
      drawPreviewSand(edge);
    }

    function animate(now) {
      if (now - last >= 1000 / 30) {
        draw(Math.min((now - last) / 1000, 0.08));
        last = now;
      }
      frame = requestAnimationFrame(animate);
    }

    function sync() {
      cancelAnimationFrame(frame);
      if (document.hidden) return;
      screenX = window.screenX;
      screenY = window.screenY;
      swayX = swayY = 0;
      last = performance.now();
      if (motion.matches) {
        time = (0.5 - PHASE) * CYCLE;
        draw(0);
      } else {
        frame = requestAnimationFrame(animate);
      }
    }

    function redrawStill() {
      if (motion.matches && !document.hidden) draw(0);
    }
    const observer = preview && new ResizeObserver(redrawStill);
    if (preview) {
      observer.observe(preview);
      window.addEventListener('scroll', redrawStill, options);
    }
    window.addEventListener('resize', resize, options);
    document.addEventListener('visibilitychange', sync, options);
    motion.addEventListener('change', sync, options);
    resize();
    sync();
    this.dispose = () => {
      observer?.disconnect();
      listeners.abort();
      cancelAnimationFrame(frame);
    };
  }

  disconnectedCallback() {
    this.dispose?.();
  }
}

function hash(n) {
  const value = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

customElements.define('nimbus-dune', NimbusDune);
