/** 读取站点生成的壁纸明暗数据，跨域图片无需在浏览器中读取像素。 */
class WallpaperProfiles {
  constructor() {
    this.request = null;
  }

  /** 查询指定图片；失败不阻断换图，下次查询会重新尝试加载。 */
  async get(rawUrl) {
    let key;
    try {
      const url = new URL(rawUrl.trim());
      if (!/^https?:$/.test(url.protocol)) return null;
      url.hash = '';
      key = url.href;
    } catch (error) {
      return null;
    }
    if (!this.request) {
      this.request = this.load().catch(() => {
        this.request = null;
        return null;
      });
    }
    const data = await this.request;
    if (!data || !Object.prototype.hasOwnProperty.call(data.profiles, key)) return null;
    return WallpaperProfiles.validate(data.profiles[key]);
  }

  /** 共用一次请求，超时或格式错误允许后续重试。 */
  async load() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetch('./wallpaper-profiles.json', { cache: 'no-cache', signal: controller.signal });
      if (!response.ok) throw new Error('profiles-unavailable');
      const data = await response.json();
      if (!data || data.version !== 1 || !data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)) {
        throw new Error('profiles-format');
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 校验原图尺寸与线性亮度网格；仅复制界面实际需要的数据。 */
  static validate(profile) {
    if (!profile || !Number.isSafeInteger(profile.width) || profile.width <= 0
      || !Number.isSafeInteger(profile.height) || profile.height <= 0
      || !Number.isInteger(profile.columns) || profile.columns < 1 || profile.columns > 128
      || !Number.isInteger(profile.rows) || profile.rows < 1 || profile.rows > 128
      || !Array.isArray(profile.luminance) || profile.luminance.length !== profile.columns * profile.rows
      || profile.luminance.length > 16384
      || profile.luminance.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
      || !(profile.hue === null || Number.isFinite(profile.hue) && profile.hue >= 0 && profile.hue <= 360)) return null;
    return {
      width: profile.width, height: profile.height, columns: profile.columns, rows: profile.rows,
      luminance: profile.luminance.slice(), hue: profile.hue
    };
  }
}
