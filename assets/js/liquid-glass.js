class LiquidGlass {
  /** 两块玻璃共用静态 SVG 定义；strength 为折射像素，edge 为边缘带宽。 */
  constructor({ strength = 5, edge = 10, enabled = true } = {}) {
    this.namespace = 'http://www.w3.org/2000/svg';
    this.strength = Math.max(4, Math.min(6, strength));
    this.edge = Math.max(6, Math.min(10, edge));
    this.enabled = enabled;
    this.supported = LiquidGlass.supportsRefraction();
    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.forced = window.matchMedia('(forced-colors: active)');
    this.mode = document.documentElement.dataset.motionMode || 'full';
    this.timer = 0;
    this.surfaces = ['topbar', 'searchOpen'].map((id) => document.getElementById(id)).filter(Boolean)
      .map((element) => {
        let layer = element.querySelector(':scope > .glass-surface');
        if (!layer) {
          layer = document.createElement('span');
          layer.className = 'glass-surface';
          layer.setAttribute('aria-hidden', 'true');
          element.prepend(layer);
        }
        const optics = document.createElement('span');
        optics.className = 'glass-surface__optics';
        const tint = document.createElement('span');
        tint.className = 'glass-surface__tint';
        layer.append(optics, tint);
        return { element, layer, optics, tint, filter: null, image: null, size: '' };
      });
    this.onPreference = () => this.sync();
    this.onMotion = (event) => {
      this.mode = event.detail.mode;
      this.sync();
    };
    this.reduced.addEventListener('change', this.onPreference);
    this.forced.addEventListener('change', this.onPreference);
    document.addEventListener('tab:motion', this.onMotion);
    if (this.supported) {
      this.svg = document.querySelector('svg.sprite');
      if (!this.svg) {
        this.svg = document.createElementNS(this.namespace, 'svg');
        this.svg.setAttribute('width', '0');
        this.svg.setAttribute('height', '0');
        this.svg.setAttribute('aria-hidden', 'true');
        this.svg.style.position = 'absolute';
        document.body.appendChild(this.svg);
        this.ownsSvg = true;
      }
      this.defs = document.createElementNS(this.namespace, 'defs');
      this.svg.appendChild(this.defs);
      this.observer = new ResizeObserver(() => {
        if (!this.active) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.refresh(), 180);
      });
      this.surfaces.forEach(({ layer }) => this.observer.observe(layer));
    }
    this.sync();
  }

  /** 语法检测不代表实际绘制支持，仅在支持 SVG 背景滤镜的 Chromium 路径启用。 */
  static supportsRefraction() {
    const chromium = /(?:Chrome|Chromium|Edg)\//.test(navigator.userAgent);
    return chromium && typeof ResizeObserver !== 'undefined' && typeof CSS !== 'undefined'
      && CSS.supports('backdrop-filter', 'url("#liquid-glass-probe")');
  }

  /** 中心轻微放大，窄边沿圆角法线弯折；纹理只在尺寸变化后生成。 */
  createMap(width, height, radius) {
    const ratio = Math.min(1, 1600 / width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const context = canvas.getContext('2d');
    const image = context.createImageData(canvas.width, canvas.height);
    const pixels = image.data;
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const index = (y * canvas.width + x) * 4;
        pixels[index] = pixels[index + 1] = pixels[index + 2] = 128;
        pixels[index + 3] = 255;
        const px = (x + .5) / ratio - halfWidth;
        const py = (y + .5) / ratio - halfHeight;
        const qx = Math.abs(px) - (halfWidth - radius);
        const qy = Math.abs(py) - (halfHeight - radius);
        const ax = Math.max(qx, 0);
        const ay = Math.max(qy, 0);
        const length = Math.hypot(ax, ay);
        const depth = radius - length - Math.min(Math.max(qx, qy), 0);
        if (depth < 0) continue;
        let offsetX = Math.max(-.9, Math.min(.9, -px * .003));
        let offsetY = Math.max(-.9, Math.min(.9, -py * .003));
        if (depth < this.edge) {
          const nx = length ? ax / length : qx > qy ? 1 : 0;
          const ny = length ? ay / length : qx > qy ? 0 : 1;
          const bend = Math.pow(Math.sin(depth / this.edge * Math.PI), .85) * this.strength;
          offsetX += Math.sign(px) * nx * bend;
          offsetY += Math.sign(py) * ny * bend;
        }
        pixels[index] = Math.round(128 + Math.max(-1, Math.min(1, offsetX / this.strength)) * 127);
        pixels[index + 1] = Math.round(128 + Math.max(-1, Math.min(1, offsetY / this.strength)) * 127);
      }
    }
    context.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  }

  /** 只读布局尺寸，transform 不参与位移图尺寸，防止首屏变形反复重建。 */
  refresh() {
    clearTimeout(this.timer);
    if (!this.active) return;
    this.surfaces.forEach((surface) => {
      const element = surface.element;
      // 收拢全程沿用同一透镜纹理，避免停靠时重建贴图造成高光跳动。
      if (surface.filter && element.id === 'searchOpen' && (element.classList.contains('is-morphing') || element.classList.contains('is-docked'))) {
        surface.optics.style.setProperty('--glass-refraction', 'url(#' + surface.filter.id + ')');
        element.classList.add('is-liquid-glass');
        return;
      }
      const width = surface.layer.offsetWidth;
      const height = surface.layer.offsetHeight;
      if (width < 24 || height < 24) return;
      const radius = Math.min(parseFloat(getComputedStyle(surface.layer).borderTopLeftRadius) || 14, height / 2, width / 2);
      const size = width + ':' + height + ':' + radius;
      if (surface.size !== size) {
        if (!surface.filter) {
          const filter = document.createElementNS(this.namespace, 'filter');
          const id = 'liquid-glass-' + element.id;
          filter.id = id;
          filter.setAttribute('filterUnits', 'objectBoundingBox');
          filter.setAttribute('primitiveUnits', 'userSpaceOnUse');
          filter.setAttribute('color-interpolation-filters', 'sRGB');
          filter.setAttribute('x', '0');
          filter.setAttribute('y', '0');
          filter.setAttribute('width', '100%');
          filter.setAttribute('height', '100%');
          const map = document.createElementNS(this.namespace, 'feImage');
          map.setAttribute('result', 'edge-map');
          map.setAttribute('preserveAspectRatio', 'none');
          const displacement = document.createElementNS(this.namespace, 'feDisplacementMap');
          displacement.setAttribute('in', 'SourceGraphic');
          displacement.setAttribute('in2', 'edge-map');
          displacement.setAttribute('scale', String(this.strength * 2));
          displacement.setAttribute('xChannelSelector', 'R');
          displacement.setAttribute('yChannelSelector', 'G');
          filter.append(map, displacement);
          this.defs.appendChild(filter);
          surface.filter = filter;
          surface.image = map;
        }
        const source = this.createMap(width, height, radius);
        surface.image.setAttribute('href', source);
        surface.size = size;
      }
      surface.optics.style.setProperty('--glass-refraction', 'url(#' + surface.filter.id + ')');
      element.classList.add('is-liquid-glass');
    });
  }

  sync() {
    this.active = this.supported && this.enabled && !this.reduced.matches && !this.forced.matches && this.mode !== 'still';
    if (this.active) this.refresh();
    else {
      clearTimeout(this.timer);
      this.surfaces.forEach(({ element }) => {
        element.classList.remove('is-liquid-glass');
      });
    }
  }

  /** 可由性能策略关闭折射，保留现有 CSS 玻璃回退。 */
  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    this.sync();
  }

  destroy() {
    this.setEnabled(false);
    if (this.observer) this.observer.disconnect();
    this.reduced.removeEventListener('change', this.onPreference);
    this.forced.removeEventListener('change', this.onPreference);
    document.removeEventListener('tab:motion', this.onMotion);
    if (this.defs) this.defs.remove();
    if (this.ownsSvg) this.svg.remove();
    this.surfaces.forEach(({ optics, tint }) => { optics.remove(); tint.remove(); });
  }
}
