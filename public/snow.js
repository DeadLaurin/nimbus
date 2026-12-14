// Shared by the dashboard and the standalone Rust share pages.
class NimbusSnow extends HTMLElement {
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
    let width, height, scale, flakes, bank, position;
    let direction = 1;
    let time = 0;
    let frame = 0;
    let last = 0;
    const spacing = 4;
    const intensity = Math.min(800, Math.max(5, Number(this.dataset.intensity) || 100)) / 100;
    const preview = document.querySelector('main > figure, main > .pdf');
    const desktop = matchMedia('(any-pointer: fine)');
    let screenX = window.screenX;
    let screenY = window.screenY;
    let swayX = 0;
    let swayY = 0;
    let ridge = [];

    function updateSway(delta) {
      // Flakes lag behind the window, then settle back into their normal drift.
      const decay = Math.exp(-5 * delta);
      const clamp = value => Math.max(-65, Math.min(65, value));
      const dx = window.screenX - screenX;
      const dy = window.screenY - screenY;
      screenX = window.screenX;
      screenY = window.screenY;
      swayX = clamp(swayX * decay - dx * 0.6);
      swayY = clamp(swayY * decay - dy * 0.6);
    }

    function previewEdge() {
      if (!preview) return;
      const rect = preview.getBoundingClientRect();
      if (rect.top < 0 || rect.top > height + 12 || rect.width < 40) return;
      const inset = Math.min(rect.width / 4, parseFloat(getComputedStyle(preview).borderTopLeftRadius) || 0);
      const length = rect.width - 2 * inset;
      const count = Math.ceil(length / spacing) + 1;
      if (ridge.length !== count) {
        ridge = Array.from({ length: count }, (_, i) =>
          scale * Math.min(1, Math.sqrt(intensity)) * (3 + Math.sin(i / 8) + 0.8 * Math.cos(i / 3) + 0.5 * Math.sin(i * 1.7)));
      }
      return { left: rect.left + inset, top: rect.top + 0.5, step: length / (count - 1) };
    }

    function drawRidge(edge) {
      const frost = ctx.createLinearGradient(0, edge.top - 5 * scale, 0, edge.top);
      frost.addColorStop(0, '#fff');
      frost.addColorStop(1, '#d4e6f7');
      ctx.fillStyle = frost;
      ctx.beginPath();
      ctx.moveTo(edge.left, edge.top);
      for (let i = 0; i < ridge.length; i++) {
        const taper = Math.min(1, i / 3, (ridge.length - 1 - i) / 3);
        ctx.lineTo(edge.left + i * edge.step, edge.top - ridge[i] * taper);
      }
      ctx.fill();
    }

    function resize() {
      width = window.innerWidth;
      height = window.innerHeight;
      scale = width < 600 ? 0.72 : 1;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      position = width * 0.24;
      bank = Array.from({ length: Math.ceil(width / spacing) + 1 }, (_, i) =>
        scale * (8 + 2.4 * Math.sin(i / 13) + 1.6 * Math.cos(i / 6) + Math.sin(i / 3)));
      const normalCount = Math.min(210, Math.ceil(width * height / 8500));
      flakes = Array.from({ length: Math.ceil(normalCount * intensity) }, () => ({
        x: Math.random() * width, y: Math.random() * height,
        radius: 0.7 + 1.9 * Math.random(), phase: Math.random() * Math.PI * 2,
      }));
      draw(0);
    }

    function draw(delta) {
      time += delta;
      if (desktop.matches && delta) updateSway(delta);
      const edge = previewEdge();
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = '#f6fbff';
      for (const flake of flakes) {
        const depth = flake.radius / 2.6;
        const previousY = flake.y + depth * swayY;
        flake.y += (19 + flake.radius * 15) * delta;
        flake.x = (flake.x + (6 + 14 * Math.sin(time + flake.phase)) * delta + width) % width;
        const x = (flake.x + depth * swayX + width) % width;
        const y = flake.y + depth * swayY;
        const index = Math.floor(x / spacing);
        // Smaller flakes land on the frame. Foreground flakes continue over the image.
        if (edge && depth < 0.55) {
          const slot = Math.round((x - edge.left) / edge.step);
          if (slot >= 0 && slot < ridge.length) {
            const surface = edge.top - ridge[slot];
            if (previousY <= surface && y >= surface) {
              for (let i = Math.max(0, slot - 3); i <= Math.min(ridge.length - 1, slot + 3); i++) {
                ridge[i] = Math.min(9 * scale, ridge[i] + (4 - Math.abs(i - slot)) * 0.38);
              }
              flake.y = -4;
              flake.x = Math.random() * width;
              continue;
            }
          }
        }
        if (y >= height - bank[index]) {
          bank[index] = Math.min(15 * scale, bank[index] + 0.8);
          flake.y = -4;
          flake.x = Math.random() * width;
          continue;
        }
        ctx.globalAlpha = 0.35 + flake.radius * 0.22;
        ctx.beginPath();
        ctx.arc(x, y, flake.radius * scale, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (edge) drawRidge(edge);

      position += direction * 38 * scale * delta;
      if (position > width + 35 || position < -35) direction *= -1;
      const blade = position + direction * 27 * scale;
      const drift = ctx.createLinearGradient(0, height - 19 * scale, 0, height);
      drift.addColorStop(0, '#fff');
      drift.addColorStop(1, '#c6dcef');
      ctx.fillStyle = drift;
      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let i = 0; i < bank.length; i++) {
        const x = i * spacing;
        const ahead = (x - blade) * direction / scale;
        // Leave a cleared track and push a rounded mound in front of the blade.
        if (ahead < 0 && ahead > -9) bank[i] = 2 * scale;
        else bank[i] = Math.min(14 * scale, bank[i] + delta * 0.34 * scale * intensity);
        const pile = 10 * scale * Math.exp(-(((ahead - 9) / 10) ** 2));
        ctx.lineTo(x, height - bank[i] - pile);
      }
      ctx.lineTo(width, height);
      ctx.fill();

      ctx.save();
      ctx.translate(position, height - 2 * scale);
      ctx.scale(direction * scale, scale);
      drawSnowman(ctx, Math.sin(time * 5));
      ctx.restore();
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
      if (motion.matches) draw(0);
      else frame = requestAnimationFrame(animate);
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

function drawSnowman(ctx, step) {
  function circle(x, y, radius, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  function line(color, thickness, ...points) {
    ctx.strokeStyle = color;
    ctx.lineWidth = thickness;
    ctx.beginPath();
    ctx.moveTo(points[0], points[1]);
    for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
    ctx.stroke();
  }
  const coal = '#192c43';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.translate(0, -Math.abs(step) * 1.3);
  ctx.rotate(0.06 + step * 0.04);
  circle(0, -13, 14, '#a7c7df');
  circle(1, -14, 12.8, '#f8fdff');
  for (const y of [-18, -12, -6]) circle(5, y, 1.4, coal);
  circle(1, -34, 11, '#b8d5ea');
  circle(2, -35, 10, '#fff');
  circle(4, -36, 1.4, coal);
  circle(9, -36, 1.1, coal);
  circle(2, -32, 1.8, '#ffc4be');
  line('#ed791e', 2, 8, -33, 17, -32);
  circle(8, -33, 2.1, '#ff962e');
  for (const [x, y] of [[4, -30], [6, -29], [8, -29.5]]) circle(x, y, 0.8, coal);
  line('#c73742', 5, -6, -24, -13, -20, -20, -22 + step * 2);
  line('#f0504a', 5, -8, -25, 1, -23, 10, -25);
  ctx.save();
  ctx.translate(0, -43);
  ctx.rotate(-0.15);
  ctx.fillStyle = coal;
  ctx.fillRect(-8, -13, 16, 13);
  ctx.fillStyle = '#ed5d47';
  ctx.fillRect(-8, -5, 16, 3);
  line(coal, 4, -12, 0, 12, 0);
  line('#dcefff', 1.6, -8, -13, 7, -13);
  ctx.restore();
  // Twig arm, mitten and shovel.
  line('#86532f', 2.8, -6, -18, 1, -15, 13, -22 + step);
  line('#bd8d57', 2.6, 9, -28 + step, 27, -4);
  circle(13, -22 + step, 3.8, '#d3313d');
  line('#992d35', 7, 23, -10, 26, -3, 30, -3);
  line('#ff6555', 4, 24, -11, 27, -4, 31, -4);
  line('#8fa8c1', 1.8, 24, -1, 32, -1);
}

customElements.define('nimbus-snow', NimbusSnow);
