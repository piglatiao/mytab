class ImmersiveController {
  constructor() {
    this.root = document.documentElement;
    this.hero = document.getElementById('hero');
    this.bar = document.getElementById('topbar');
    this.search = document.getElementById('searchOpen');
    this.origin = document.getElementById('searchOrigin');
    this.dock = document.getElementById('searchDock');
    this.marquee = document.getElementById('marquee');
    this.library = document.getElementById('library');
    this.background = document.querySelector('.bg');
    this.mode = 'full';
    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.folder = false;
    this.ready = false;
    this.raf = 0;
    this.introRun = 0;
    this.lastScroll = window.scrollY;
    this.lastTime = performance.now();
    this.marqueePaused = false;
    this.previousHeroProgress = -1;
    this.previousBackgroundDepth = -1;
    this.previousSearchProgress = -1;
    this.marqueeTimer = 0;
    this.bind();
    this.syncClock();
    this.measure();
    this.playIntro(false);
  }

  clamp(value, min = 0, max = 1) {
    return Math.max(min, Math.min(max, value));
  }

  /** 尺寸与滚动共用一个待执行帧，避免重复计算同一帧布局。 */
  queue() {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.paint());
  }

  bind() {
    document.addEventListener('tab:ready', (event) => {
      this.ready = true;
      const root = event.detail.root;
      let folders = 0;
      const count = (folder) => folder.children.forEach((item) => {
        if (item.type === 'folder') { folders++; count(item); }
      });
      count(root);
      document.getElementById('heroIndex').textContent = root.count + ' 个书签 / ' + folders + ' 个目录';
      this.showOverview();
    });
    document.addEventListener('tab:view', (event) => {
      this.folder = Boolean(event.detail.path);
      this.root.dataset.view = this.folder ? 'folder' : 'overview';
      document.getElementById('dockContext').textContent = event.detail.name;
      this.showOverview();
      if (!this.folder && this.replayPending) {
        this.replayPending = false;
        this.playIntro(true);
      }
    });
    document.addEventListener('tab:motion', (event) => {
      this.mode = event.detail.mode;
      this.reduced = event.detail.reduced;
      document.getElementById('motionReplay').disabled = this.reduced || this.mode === 'still';
      if (this.reduced || this.mode === 'still') this.root.classList.remove('is-intro');
      this.measure();
    });
    document.getElementById('motionReplay').addEventListener('click', () => this.playIntro(true));
    document.getElementById('marqueePause').addEventListener('click', () => {
      this.marqueePaused = !this.marqueePaused;
      this.marquee.classList.toggle('is-paused', this.marqueePaused);
      const button = document.getElementById('marqueePause');
      button.setAttribute('aria-pressed', String(this.marqueePaused));
      button.setAttribute('aria-label', this.marqueePaused ? '继续流动' : '暂停流动');
      button.querySelector('span').textContent = this.marqueePaused ? '继续流动' : '暂停流动';
      button.querySelector('use').setAttribute('href', this.marqueePaused ? '#i-play' : '#i-pause');
    });
    document.addEventListener('click', (event) => {
      const link = event.target.closest('a[href="#library"], a[href="#main"]');
      if (!link) return;
      event.preventDefault();
      const target = document.querySelector(link.getAttribute('href'));
      if (!target || target.hidden) return;
      target.scrollIntoView({ behavior: this.reduced || this.mode === 'still' ? 'instant' : 'smooth', block: 'start' });
      if (target.id === 'main') target.focus({ preventScroll: true });
    });
    window.addEventListener('scroll', () => {
      this.queue();
      clearTimeout(this.marqueeTimer);
      this.marqueeTimer = window.setTimeout(() => this.setMarqueeSpeed(1), 160);
    }, { passive: true });
    window.addEventListener('resize', () => this.measure(), { passive: true });
    document.addEventListener('visibilitychange', () => {
      this.lastTime = performance.now();
      this.lastScroll = window.scrollY;
      this.root.classList.toggle('is-background', document.hidden);
      if (!document.hidden) this.queue();
    });
    new MutationObserver(() => this.syncClock()).observe(document.getElementById('clock'), { childList: true, subtree: true });
    if ('ResizeObserver' in window) {
      this.resizeObserver = new ResizeObserver(() => this.measure());
      this.resizeObserver.observe(this.origin);
      this.resizeObserver.observe(this.dock);
    }
    if (document.fonts) document.fonts.ready.then(() => this.measure());
  }

  /** 目录详情复用原列表，总览展示首屏和收藏速览。 */
  showOverview() {
    this.hero.hidden = this.folder;
    this.marquee.hidden = this.folder || !this.ready;
    this.library.querySelector('.library__intro').hidden = this.folder;
    this.measure();
  }

  syncClock() {
    const clock = document.getElementById('clock');
    const digits = Array.from(clock.querySelectorAll('.digit')).map((digit) => {
      const values = digit.querySelectorAll('.digit__in:not(.is-leaving)');
      return values.length ? values[values.length - 1].textContent : digit.textContent;
    });
    document.getElementById('dockClock').textContent = digits.length ? digits.join('') : clock.textContent;
  }

  /** 尺寸变化后缓存搜索入口的位置，滚动期间只写变换。 */
  measure() {
    this.heroTop = this.folder ? 0 : this.hero.getBoundingClientRect().top + scrollY;
    this.heroHeight = this.hero.offsetHeight || innerHeight;
    const origin = this.origin.getBoundingClientRect();
    const dock = this.dock.getBoundingClientRect();
    this.searchGeometry = { left: origin.left, top: origin.top + scrollY, width: origin.width, height: this.origin.offsetHeight || 64,
      dockLeft: dock.left, dockTop: innerWidth > 900 ? 22 : 18, dockWidth: dock.width };
    this.previousSearchProgress = -1;
    this.queue();
  }

  /** 根据原生滚动进度同步视差与搜索归位。 */
  paint() {
    this.raf = 0;
    const y = scrollY;
    const time = performance.now();
    const elapsed = Math.max(16, time - this.lastTime);
    const velocity = (y - this.lastScroll) / elapsed;
    this.lastTime = time;
    this.lastScroll = y;
    const animated = this.mode === 'full' && !this.reduced;
    const heroProgress = this.clamp((y - this.heroTop) / this.heroHeight);
    const heroDepth = animated ? heroProgress.toFixed(3) : '0';
    if (this.previousHeroProgress !== heroDepth) {
      this.previousHeroProgress = heroDepth;
      this.hero.style.setProperty('--hero-progress', heroDepth);
    }
    const backgroundDepth = animated ? Math.min(y / innerHeight, 4).toFixed(3) : '0';
    if (this.previousBackgroundDepth !== backgroundDepth) {
      this.previousBackgroundDepth = backgroundDepth;
      this.background.style.setProperty('--scroll-depth', backgroundDepth);
    }
    this.paintSearch(y, animated);

    if (animated && Math.abs(velocity) > .05 && !this.marquee.hidden) this.setMarqueeSpeed(1 + Math.min(2, Math.abs(velocity) * .7));
  }

  /** 真实搜索按钮保持同一节点，几何插值从首屏入口移到吸顶导航。 */
  paintSearch(y, animated) {
    const geometry = this.searchGeometry;
    if (!geometry) return;
    const source = { left: geometry.left, top: geometry.top - y, width: geometry.width };
    const end = Math.max(120, geometry.top - geometry.dockTop - 20);
    const raw = this.folder ? 1 : this.clamp((y - 48) / Math.max(1, end - 48));
    const progress = animated ? raw * raw * (3 - 2 * raw) : raw >= 1 ? 1 : 0;
    const fixed = progress > 0 || this.folder;
    this.bar.classList.toggle('is-docked', raw > .65 || this.folder);
    this.root.classList.toggle('has-docked-search', raw > .95 || this.folder);
    if (progress === this.previousSearchProgress) return;
    this.previousSearchProgress = progress;
    this.search.classList.toggle('is-docked', fixed);
    const focused = document.activeElement === this.search;
    if (!fixed) {
      if (this.search.parentElement !== this.origin) this.origin.appendChild(this.search);
      if (focused) this.search.focus({ preventScroll: true });
      ['position', 'left', 'top', 'width', 'height', 'margin', 'transform', 'z-index'].forEach((name) => this.search.style.removeProperty(name));
      return;
    }
    if (this.search.parentElement !== this.bar) this.dock.after(this.search);
    if (focused) this.search.focus({ preventScroll: true });
    const p = this.folder ? 1 : progress;
    const targetTop = geometry.dockTop;
    const fromHeight = geometry.height;
    this.search.style.position = 'fixed';
    this.search.style.left = (source.left + (geometry.dockLeft - source.left) * p) + 'px';
    this.search.style.top = (source.top + (targetTop - source.top) * p) + 'px';
    this.search.style.width = Math.max(80, source.width + (geometry.dockWidth - source.width) * p) + 'px';
    this.search.style.height = (fromHeight + (44 - fromHeight) * p) + 'px';
    this.search.style.margin = '0';
    this.search.style.transform = 'none';
    this.search.style.zIndex = '25';
  }

  setMarqueeSpeed(speed) {
    this.marquee.querySelectorAll('.marquee__track').forEach((track) => {
      track.getAnimations().forEach((animation) => animation.updatePlaybackRate(speed));
    });
  }

  /** 开场动画可重播；完成或取消后只清理状态，不阻塞页面操作。 */
  async playIntro(replay) {
    if (this.reduced || this.mode === 'still') return;
    if (replay) {
      if (this.folder) {
        this.replayPending = true;
        document.dispatchEvent(new CustomEvent('tab:navigate', { detail: { path: '' } }));
        return;
      }
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    const run = ++this.introRun;
    this.root.classList.remove('is-intro');
    void this.hero.offsetWidth;
    this.root.classList.add('is-intro');
    this.queue();
    const animations = this.hero.getAnimations({ subtree: true }).filter((animation) => {
      const timing = animation.effect && animation.effect.getTiming();
      return timing && Number.isFinite(timing.iterations);
    });
    await Promise.allSettled(animations.map((animation) => animation.finished));
    if (run === this.introRun) this.root.classList.remove('is-intro');
  }
}

new ImmersiveController();
