/** 根据壁纸可见区域的明暗同步玻璃界面与文字，滚动时不采样。 */
class WallpaperTheme {
  /** settings 为共享设置；onChange 由主脚本负责保存及播放过渡。 */
  constructor(settings, onChange) {
    this.settings = settings;
    this.profile = null;
    this.hasImage = false;
    this.resolved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    this.modeControl = document.getElementById('themeMode');
    this.dimControl = document.getElementById('dimAuto');
    this.status = document.getElementById('themeStatus');
    this.modeControl?.addEventListener('change', () => {
      if (!['auto', 'light', 'dark'].includes(this.modeControl.value)) return;
      this.settings.theme = this.modeControl.value;
      onChange();
    });
    this.dimControl?.addEventListener('change', () => {
      this.settings.dimMode = this.dimControl.checked ? 'auto' : 'manual';
      onChange();
    });
    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!this.hasImage || !this.profile?.grid) return;
        const previous = this.appearance(this.profile, true);
        const next = this.fromGrid(this.profile.grid, this.profile.source);
        this.profile = next;
        if (JSON.stringify(previous) !== JSON.stringify(this.appearance(next, true))) onChange();
      }, 200);
    }, { passive: true });
    this.apply(null, false);
  }

  /**
   * 图片加载完成后优先使用匹配尺寸的明暗数据，上传图片直接采样。
   * @param {HTMLImageElement} img 已加载成功的壁纸图片
   * @param {object|null} metadata 站点生成的原图亮度网格
   */
  analyze(img, metadata = null) {
    const unknown = { theme: null, hue: null, luminance: null, spread: null, regions: null, grid: null, source: null };
    if (!img.naturalWidth || !img.naturalHeight) return unknown;
    const prepared = WallpaperProfiles.validate(metadata);
    if (prepared && prepared.width === img.naturalWidth && prepared.height === img.naturalHeight) {
      return this.fromGrid(prepared, 'metadata');
    }
    try {
      const columns = 48, rows = 32;
      const canvas = document.createElement('canvas');
      canvas.width = columns;
      canvas.height = rows;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return unknown;
      context.drawImage(img, 0, 0, columns, rows);
      const pixels = context.getImageData(0, 0, columns, rows).data;
      const luminance = [];
      let x = 0, y = 0, weight = 0;
      const linear = (value) => value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
      for (let index = 0; index < pixels.length; index += 4) {
        const alpha = pixels[index + 3] / 255;
        const base = 128 / 255 * (1 - alpha);
        const r = pixels[index] / 255 * alpha + base, g = pixels[index + 1] / 255 * alpha + base, b = pixels[index + 2] / 255 * alpha + base;
        luminance.push(Math.round((0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)) * 255));
        const max = Math.max(r, g, b), chroma = max - Math.min(r, g, b);
        if (chroma < 0.08) continue;
        const sector = max === r ? ((g - b) / chroma) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
        const angle = sector * Math.PI / 3;
        x += Math.cos(angle) * chroma;
        y += Math.sin(angle) * chroma;
        weight += chroma;
      }
      let hue = null;
      if (weight >= luminance.length * 0.03 && Math.hypot(x, y) >= weight * 0.08) {
        const angle = Math.atan2(y, x) * 180 / Math.PI;
        hue = Math.round(angle < 0 ? angle + 360 : angle);
        if (hue > 250 && hue < 320) hue = hue < 285 ? 222 : 340;
      }
      return this.fromGrid({ width: img.naturalWidth, height: img.naturalHeight, columns, rows, luminance, hue }, 'canvas');
    } catch (error) {
      return unknown;
    }
  }

  /** 按当前视口的居中 cover 裁切重采样，远程元数据与本地图片共用同一判断。 */
  fromGrid(grid, source) {
    const ratio = Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight);
    const cropWidth = Math.min(grid.width, grid.height * ratio);
    const cropHeight = Math.min(grid.height, grid.width / ratio);
    const left = (grid.width - cropWidth) / 2, top = (grid.height - cropHeight) / 2;
    const all = [], header = [], hero = [], clock = [];
    for (let row = 0; row < 32; row++) {
      const v = (row + 0.5) / 32;
      const sy = Math.max(0, Math.min(grid.rows - 1, (top + v * cropHeight) / grid.height * grid.rows - 0.5));
      const y0 = Math.floor(sy), y1 = Math.min(grid.rows - 1, y0 + 1), dy = sy - y0;
      for (let column = 0; column < 48; column++) {
        const u = (column + 0.5) / 48;
        const sx = Math.max(0, Math.min(grid.columns - 1, (left + u * cropWidth) / grid.width * grid.columns - 0.5));
        const x0 = Math.floor(sx), x1 = Math.min(grid.columns - 1, x0 + 1), dx = sx - x0;
        const a = grid.luminance[y0 * grid.columns + x0] * (1 - dx) + grid.luminance[y0 * grid.columns + x1] * dx;
        const b = grid.luminance[y1 * grid.columns + x0] * (1 - dx) + grid.luminance[y1 * grid.columns + x1] * dx;
        const value = (a * (1 - dy) + b * dy) / 255;
        all.push(value);
        if (v <= 0.13) header.push(value);
        if (u <= 0.55 && v >= 0.12 && v <= 0.65) hero.push(value);
        if (u > 0.55 && v >= 0.15 && v <= 0.6) clock.push(value);
      }
    }
    const stats = this.statistics(all);
    const theme = stats.score >= 0.36 ? 'light' : stats.score <= 0.22 ? 'dark' : this.resolved;
    return {
      theme, hue: grid.hue, luminance: stats.mean, spread: stats.spread, grid, source,
      regions: { top: this.statistics(header).score, hero: this.statistics(hero).score, clock: this.statistics(clock).score }
    };
  }

  /** 中位数与低亮度分位共同判断，减少混合壁纸被少量高光误导。 */
  statistics(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const last = sorted.length - 1;
    const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
    const median = (sorted[Math.floor(last / 2)] + sorted[Math.ceil(last / 2)]) / 2;
    const lower = sorted[Math.floor(last * 0.25)], upper = sorted[Math.ceil(last * 0.75)];
    return { mean, spread: upper - lower, score: mean * 0.5 + median * 0.35 + lower * 0.15 };
  }

  /** 手动主题固定玻璃风格，外露文字仍结合局部亮度及用户暗度保护对比。 */
  appearance(profile, hasImage) {
    const manual = ['light', 'dark'].includes(this.settings.theme);
    const theme = manual ? this.settings.theme : !hasImage ? 'dark' : profile?.theme || this.resolved;
    const dim = this.dimValue(profile, hasImage, theme);
    const dimFactor = Math.pow(1 - dim / 100, 2.2);
    const high = hasImage && (!profile || profile.luminance === null || profile.spread > 0.5
      || theme === 'dark' && [profile.luminance, profile.regions?.top, profile.regions?.hero, profile.regions?.clock]
        .some((value) => Number.isFinite(value) && value * dimFactor > 0.28));
    const tone = (region) => {
      const value = profile?.regions?.[region];
      return Number.isFinite(value) ? value * dimFactor >= 0.2 ? 'light' : 'dark' : theme;
    };
    return { theme, contrast: high ? 'high' : 'normal', header: tone('top'), hero: tone('hero'), clock: tone('clock'), dim };
  }

  /** 应用准备好的结果，不加载图片、不保存设置；未知图片保留主题并使用文字衬底。 */
  apply(profile, hasImage = true) {
    this.profile = profile;
    this.hasImage = hasImage;
    const appearance = this.appearance(profile, hasImage);
    this.resolved = appearance.theme;
    const manual = ['light', 'dark'].includes(this.settings.theme);
    const root = document.documentElement;
    root.dataset.theme = this.resolved;
    root.dataset.wallpaper = String(hasImage);
    root.dataset.wallpaperAnalysis = !hasImage ? 'none' : profile?.theme ? 'ready' : 'unknown';
    root.dataset.wallpaperContrast = appearance.contrast;
    root.dataset.headerTone = appearance.header;
    root.dataset.heroTone = appearance.hero;
    root.dataset.clockTone = appearance.clock;
    root.dataset.dimMode = this.settings.dimMode === 'manual' ? 'manual' : 'auto';
    root.style.colorScheme = this.resolved;
    const colorScheme = document.querySelector('meta[name="color-scheme"]');
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (colorScheme) colorScheme.content = this.resolved;
    if (themeColor) themeColor.content = this.resolved === 'light' ? '#f3f1eb' : '#101819';
    if (this.modeControl) this.modeControl.value = manual ? this.settings.theme : 'auto';
    if (this.dimControl) this.dimControl.checked = this.settings.dimMode !== 'manual';
    const dimSlider = document.getElementById('bgDim');
    if (dimSlider) dimSlider.disabled = this.settings.dimMode !== 'manual';
    if (this.status) {
      const name = this.resolved === 'light' ? '浅色' : '深色';
      this.status.textContent = !hasImage ? '默认背景 · ' + name + '界面'
        : !profile?.theme ? '壁纸明暗数据暂不可用，已启用文字保护。'
          : manual ? '已固定为' + name + ' · 文字对比自动适配'
            : '已跟随壁纸切换为' + name + ' · 文字对比自动适配';
    }
  }

  /** 自动暗度不覆盖用户保存的手动值，恢复手动时仍使用原数值。 */
  dimValue(profile, hasImage, theme) {
    if (this.settings.dimMode === 'manual') {
      const value = Number(this.settings.dim);
      return Number.isFinite(value) ? Math.max(0, Math.min(90, value)) : 40;
    }
    if (!hasImage) return theme === 'light' ? 0 : 40;
    if (theme === 'light') return 0;
    return profile && profile.spread > 0.5 ? 20 : 14;
  }

  getDim() {
    return this.dimValue(this.profile, this.hasImage, this.resolved);
  }

  /** 换图前保存完整采样状态，以便加载、过渡或存储失败时整体恢复。 */
  state() {
    return { profile: this.profile, hasImage: this.hasImage, resolved: this.resolved };
  }

  /** 恢复图片状态，界面仍尊重用户此刻选择的手动主题。 */
  restore(state) {
    this.resolved = state.resolved;
    this.apply(state.profile, state.hasImage);
  }
}
