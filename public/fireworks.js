// Shared by the dashboard and the standalone Rust share pages.
class NimbusFireworks extends HTMLElement {
  connectedCallback() {
    this.setAttribute('aria-hidden', 'true');
    this.style.display = 'contents';
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:40';
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.replaceChildren(canvas);

    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const TAU = Math.PI * 2;
    const PALETTES = [
      [[255, 214, 160], [255, 176, 106]],
      [[255, 140, 130], [212, 90, 84]],
      [[168, 230, 193], [127, 184, 146]],
      [[255, 236, 220], [255, 255, 255]],
      [[255, 183, 209], [233, 137, 176]],
      [[155, 215, 245], [107, 175, 224]],
    ];
    let width, height, scale, dpr;
    let rockets, sparks, trails, flashes;
    let stillSparks, stillFlashes;
    let launchIn = 0;
    let time = 0;
    let last = 0;
    let frame = 0;

    function rand(min, max) {
      return min + Math.random() * (max - min);
    }
    function pick(list) {
      return list[Math.floor(Math.random() * list.length)];
    }
    function rgba(color, alpha) {
      return `rgba(${color[0]},${color[1]},${color[2]},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
    }
    function paletteColor(palette) {
      return Math.random() < 0.62 ? palette[0] : palette[1];
    }

    function resize() {
      width = window.innerWidth;
      height = window.innerHeight;
      scale = width < 600 ? 0.72 : 1;
      dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      rockets = [];
      sparks = [];
      trails = [];
      flashes = [];
      launchIn = 0.35;
      time = 0;
      stillSparks = [];
      stillFlashes = [];
      if (motion.matches) buildStill();
      draw(0);
    }

    function addSpark(burst, angle, speed, options = {}) {
      const palette = options.palette || burst.palette;
      const color = options.color || paletteColor(palette);
      const life = options.life ?? rand(1.0, 1.8);
      sparks.push({
        x: burst.x + rand(-1.5, 1.5) * scale,
        y: burst.y + rand(-1.5, 1.5) * scale,
        px: burst.x,
        py: burst.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life,
        maxLife: life,
        size: options.size ?? rand(1.7, 3.2) * scale,
        color,
        gravity: options.gravity ?? rand(34, 46) * scale,
        drag: options.drag ?? 1.55,
        twinkle: options.twinkle ?? rand(0, TAU),
        glitter: options.glitter ?? Math.random() < 0.3,
      });
    }

    function explode(rocket) {
      const pal = rocket.palette;
      const x = rocket.x;
      const y = rocket.y;
      const baseCount = width < 600 ? 64 : 92;
      flashes.push({ x, y, life: 0.24, maxLife: 0.24, size: rand(100, 152) * scale, color: pal[0] });

      if (rocket.style === 'willow') {
        const count = Math.round(baseCount * 0.9);
        for (let i = 0; i < count; i++) {
          const angle = rand(0, TAU);
          const speed = rand(62, 224) * scale;
          addSpark({ x, y, palette: pal }, angle, speed, {
            color: pick([[255, 216, 152], [255, 191, 122], [255, 238, 206]]),
            life: rand(1.9, 3.0),
            gravity: rand(54, 72) * scale,
            drag: 1.15,
            size: rand(1.6, 2.9) * scale,
            twinkle: Math.random() < 0.55 ? rand(0, TAU) : 0,
          });
        }
        for (let i = 0; i < 18; i++) {
          addSpark({ x, y, palette: pal }, rand(0, TAU), rand(36, 100) * scale, {
            color: [255, 241, 214],
            life: rand(1.1, 1.8),
            gravity: rand(40, 58) * scale,
            drag: 1.8,
            size: rand(1.2, 2.1) * scale,
            twinkle: rand(0, TAU),
          });
        }
      } else if (rocket.style === 'ring') {
        const count = Math.round(baseCount * 0.88);
        for (let i = 0; i < count; i++) {
          const angle = (i / count) * TAU + rand(-0.025, 0.025);
          const speed = rand(292, 312) * scale;
          addSpark({ x, y, palette: pal }, angle, speed, {
            life: rand(1.15, 1.65),
            gravity: rand(28, 38) * scale,
            drag: 1.7,
            size: rand(1.6, 2.9) * scale,
          });
        }
        for (let i = 0; i < 22; i++) {
          addSpark({ x, y, palette: pal }, rand(0, TAU), rand(30, 84) * scale, {
            color: paletteColor(pal),
            life: rand(0.8, 1.3),
            gravity: rand(20, 30) * scale,
            drag: 2.2,
            size: rand(1.0, 1.9) * scale,
            twinkle: rand(0, TAU),
          });
        }
      } else if (rocket.style === 'crackle') {
        const count = Math.round(baseCount * 1.35);
        for (let i = 0; i < count; i++) {
          const angle = rand(0, TAU);
          const speed = rand(58, 330) * scale;
          addSpark({ x, y, palette: pal }, angle, speed, {
            color: Math.random() < 0.55 ? [255, 243, 222] : paletteColor(pal),
            life: rand(0.85, 1.45),
            gravity: rand(22, 34) * scale,
            drag: 2.25,
            size: rand(1.7, 3.2) * scale,
            twinkle: rand(0, TAU),
          });
        }
      } else {
        for (let i = 0; i < baseCount; i++) {
          const angle = rand(0, TAU);
          const speed = rand(108, 388) * scale * (Math.random() < 0.22 ? 1.18 : 1);
          addSpark({ x, y, palette: pal }, angle, speed, {
            life: rand(1.2, 2.05),
            gravity: rand(32, 44) * scale,
            drag: 1.55,
            size: rand(1.7, 3.2) * scale,
          });
        }
        for (let i = 0; i < 14; i++) {
          addSpark({ x, y, palette: pal }, rand(0, TAU), rand(36, 110) * scale, {
            color: [255, 242, 225],
            life: rand(0.8, 1.3),
            gravity: rand(22, 32) * scale,
            drag: 2.1,
            size: rand(1.2, 2.1) * scale,
            twinkle: rand(0, TAU),
          });
        }
      }
      if (sparks.length > 1500) sparks.splice(0, sparks.length - 1500);
    }

    function launchRocket() {
      const g = 108 * scale;
      const x = rand(width * 0.12, width * 0.88);
      const targetY = rand(height * 0.1, height * 0.4);
      const vy = -Math.sqrt(2 * g * (height - targetY));
      const styleRoll = Math.random();
      const style = styleRoll < 0.5 ? 'peony' : styleRoll < 0.7 ? 'ring' : styleRoll < 0.88 ? 'willow' : 'crackle';
      const palette = pick(PALETTES);
      rockets.push({
        x,
        y: height + 8,
        px: x,
        py: height + 8,
        vx: rand(-18, 18) * scale,
        vy,
        g,
        palette,
        style,
        age: 0,
        fuse: -vy / g,
        trailT: 0,
      });
    }

    function buildStill() {
      const spots = [
        { x: width * 0.24, y: height * 0.27, palette: PALETTES[0], style: 'willow', count: 54 },
        { x: width * 0.62, y: height * 0.2, palette: PALETTES[1], style: 'peony', count: 58 },
        { x: width * 0.82, y: height * 0.34, palette: PALETTES[2], style: 'ring', count: 42 },
        { x: width * 0.42, y: height * 0.42, palette: PALETTES[3], style: 'crackle', count: 48 },
      ];
      for (const spot of spots) {
        const burst = { x: spot.x, y: spot.y, palette: spot.palette };
        stillFlashes.push({ x: spot.x, y: spot.y, color: spot.palette[0], size: rand(46, 68) * scale });
        for (let i = 0; i < spot.count; i++) {
          const angle = (i / spot.count) * TAU + rand(-0.2, 0.2);
          const speed = spot.style === 'ring' ? rand(280, 300) * scale : rand(80, 270) * scale;
          const life = spot.style === 'willow' ? rand(1.6, 2.2) : rand(0.9, 1.5);
          const elapsed = life * rand(0.25, 0.68);
          const drag = 1.55;
          const dragFactor = (1 - Math.exp(-drag * elapsed)) / drag;
          const color = paletteColor(spot.palette);
          const vx = Math.cos(angle) * speed;
          const vy = Math.sin(angle) * speed;
          stillSparks.push({
            x: spot.x + vx * dragFactor,
            y: spot.y + vy * dragFactor + 0.5 * 38 * scale * elapsed * elapsed * 0.4,
            vx,
            vy,
            size: rand(1.6, 3.0) * scale,
            color,
            alpha: rand(0.45, 0.95),
            maxLife: life,
            max: life,
          });
        }
      }
    }

    function drawStill() {
      ctx.clearRect(0, 0, width, height);
      ctx.globalCompositeOperation = 'lighter';
      for (const flash of stillFlashes) {
        const glow = ctx.createRadialGradient(flash.x, flash.y, 0, flash.x, flash.y, flash.size);
        const c = flash.color;
        glow.addColorStop(0, `rgba(${c[0]},${c[1]},${c[2]},0.16)`);
        glow.addColorStop(1, `rgba(${c[0]},${c[1]},${c[2]},0)`);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(flash.x, flash.y, flash.size, 0, TAU);
        ctx.fill();
      }
      for (const spark of stillSparks) {
        const tailX = spark.x - spark.vx * 0.09;
        const tailY = spark.y - spark.vy * 0.09;
        ctx.strokeStyle = rgba(spark.color, spark.alpha * 0.3);
        ctx.lineWidth = spark.size * 2.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(tailX, tailY);
        ctx.lineTo(spark.x, spark.y);
        ctx.stroke();
        ctx.strokeStyle = rgba(spark.color, spark.alpha);
        ctx.lineWidth = spark.size;
        ctx.beginPath();
        ctx.moveTo(tailX, tailY);
        ctx.lineTo(spark.x, spark.y);
        ctx.stroke();
        ctx.fillStyle = rgba(spark.color, Math.min(1, spark.alpha * 1.15));
        ctx.beginPath();
        ctx.arc(spark.x, spark.y, spark.size * 0.65, 0, TAU);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }

    function update(dt) {
      time += dt;
      launchIn -= dt;
      const maxRockets = width < 600 ? 2 : 4;
      if (launchIn <= 0 && rockets.length < maxRockets) {
        launchRocket();
        if (Math.random() < 0.16 && rockets.length < maxRockets) launchRocket();
        const base = width < 600 ? 1.55 : 1.0;
        launchIn = rand(base * 0.7, base * 1.45) * (Math.random() < 0.08 ? 0.55 : 1);
      }

      for (let i = rockets.length - 1; i >= 0; i--) {
        const rocket = rockets[i];
        rocket.px = rocket.x;
        rocket.py = rocket.y;
        rocket.age += dt;
        rocket.vy += rocket.g * dt;
        rocket.x += rocket.vx * dt;
        rocket.y += rocket.vy * dt;
        rocket.trailT -= dt;
        while (rocket.trailT <= 0) {
          rocket.trailT += 0.018;
          trails.push({
            x: rocket.x + rand(-1.1, 1.1) * scale,
            y: rocket.y + rand(0, 4) * scale,
            vx: rand(-10, 10) * scale,
            vy: rand(18, 44) * scale,
            life: rand(0.24, 0.5),
            maxLife: 0.5,
            size: rand(0.8, 1.7) * scale,
            color: [255, 224, 190],
          });
        }
        if (rocket.vy >= 0 || rocket.age >= rocket.fuse) {
          explode(rocket);
          rockets.splice(i, 1);
        }
      }

      for (let i = sparks.length - 1; i >= 0; i--) {
        const spark = sparks[i];
        spark.px = spark.x;
        spark.py = spark.y;
        const damp = Math.exp(-spark.drag * dt);
        spark.vx *= damp;
        spark.vy = spark.vy * damp + spark.gravity * dt;
        spark.x += spark.vx * dt;
        spark.y += spark.vy * dt;
        spark.life -= dt;
        if (spark.life <= 0 || spark.y > height + 40) sparks.splice(i, 1);
      }

      for (let i = trails.length - 1; i >= 0; i--) {
        const trail = trails[i];
        trail.x += trail.vx * dt;
        trail.y += trail.vy * dt;
        trail.vy += 18 * scale * dt;
        trail.life -= dt;
        if (trail.life <= 0) trails.splice(i, 1);
      }
      if (trails.length > 320) trails.splice(0, trails.length - 320);

      for (let i = flashes.length - 1; i >= 0; i--) {
        flashes[i].life -= dt;
        if (flashes[i].life <= 0) flashes.splice(i, 1);
      }
    }

    function draw(dt) {
      if (motion.matches) {
        drawStill();
        return;
      }
      if (dt > 0) update(dt);
      ctx.clearRect(0, 0, width, height);
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';

      for (const flash of flashes) {
        const t = Math.max(0, flash.life / flash.maxLife);
        const radius = flash.size * (1.2 - t * 0.25);
        const glow = ctx.createRadialGradient(flash.x, flash.y, 0, flash.x, flash.y, radius);
        const c = flash.color;
        glow.addColorStop(0, `rgba(${c[0]},${c[1]},${c[2]},${(t * 0.34).toFixed(3)})`);
        glow.addColorStop(1, `rgba(${c[0]},${c[1]},${c[2]},0)`);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(flash.x, flash.y, radius, 0, TAU);
        ctx.fill();
      }

      for (const trail of trails) {
        const t = Math.max(0, trail.life / trail.maxLife);
        ctx.globalAlpha = t * 0.55;
        ctx.fillStyle = rgba(trail.color, 0.75);
        ctx.beginPath();
        ctx.arc(trail.x, trail.y, trail.size, 0, TAU);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      for (const rocket of rockets) {
        ctx.strokeStyle = 'rgba(255,238,216,0.86)';
        ctx.lineWidth = 2 * scale;
        ctx.beginPath();
        ctx.moveTo(rocket.px, rocket.py);
        ctx.lineTo(rocket.x, rocket.y);
        ctx.stroke();
        ctx.fillStyle = 'rgba(255,248,236,0.95)';
        ctx.beginPath();
        ctx.arc(rocket.x, rocket.y, 2.1 * scale, 0, TAU);
        ctx.fill();
      }

      for (const spark of sparks) {
        const ratio = Math.max(0, spark.life / spark.maxLife);
        const fade = Math.pow(ratio, 0.75);
        const twinkle = spark.twinkle && spark.life < spark.maxLife * 0.75
          ? 0.62 + 0.38 * Math.sin(time * 22 + spark.twinkle)
          : 1;
        const alpha = fade * twinkle * 0.92;
        if (alpha <= 0.02) continue;
        const tailX = spark.x - spark.vx * 0.09;
        const tailY = spark.y - spark.vy * 0.09;
        ctx.strokeStyle = rgba(spark.color, alpha * 0.32);
        ctx.lineWidth = spark.size * 2.55;
        ctx.beginPath();
        ctx.moveTo(tailX, tailY);
        ctx.lineTo(spark.x, spark.y);
        ctx.stroke();
        ctx.strokeStyle = rgba(spark.color, Math.min(1, alpha * 1.08));
        ctx.lineWidth = spark.size;
        ctx.beginPath();
        ctx.moveTo(tailX, tailY);
        ctx.lineTo(spark.x, spark.y);
        ctx.stroke();
        ctx.fillStyle = rgba(spark.color, Math.min(1, alpha * 1.15));
        ctx.beginPath();
        ctx.arc(spark.x, spark.y, spark.size * 0.62, 0, TAU);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }

    function animate(now) {
      if (now - last >= 1000 / 60) {
        draw(Math.min((now - last) / 1000, 0.05));
        last = now;
      }
      frame = requestAnimationFrame(animate);
    }

    function sync() {
      cancelAnimationFrame(frame);
      if (document.hidden) return;
      if (motion.matches) {
        drawStill();
      } else {
        last = performance.now();
        frame = requestAnimationFrame(animate);
      }
    }

    window.addEventListener('resize', resize, options);
    document.addEventListener('visibilitychange', sync, options);
    motion.addEventListener('change', () => {
      if (motion.matches) buildStill();
      resize();
      sync();
    }, options);
    resize();
    sync();

    this.dispose = () => {
      listeners.abort();
      cancelAnimationFrame(frame);
    };
  }

  disconnectedCallback() {
    this.dispose?.();
  }
}

customElements.define('nimbus-fireworks', NimbusFireworks);
