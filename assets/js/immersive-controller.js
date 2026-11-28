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
    this.searchFrame = null;
    this.marqueeSpeed = 1;
    this.targetMarqueeSpeed = 1;
    this.bind();
    this.syncClock();
    this.measure();
    this.dock.after(this.search);
    this.search.classList.add('is-floating');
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
      if (!this.root.classList.contains('is-scrolling')) this.root.classList.add('is-scrolling');
      clearTimeout(this.marqueeTimer);
      this.marqueeTimer = window.setTimeout(() => {
        this.targetMarqueeSpeed = 1;
        this.queue();
        this.root.classList.remove('is-scrolling');
      }, 160);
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

  /** 缓存入口与停靠槽布局，滚动时只读取导航的实际视口位置。 */
  measure() {
    this.heroTop = this.folder ? 0 : this.hero.getBoundingClientRect().top + scrollY;
    this.heroHeight = this.hero.offsetHeight || innerHeight;
    const origin = this.origin.getBoundingClientRect();
    const dock = this.dock.getBoundingClientRect();
    const bar = this.bar.getBoundingClientRect();
    const stickyTop = parseFloat(getComputedStyle(this.bar).top) || 0;
    this.searchGeometry = { left: origin.left, top: origin.top + scrollY, width: origin.width, height: this.origin.offsetHeight || 64,
      dockLeft: dock.left - bar.left, dockOffsetTop: dock.top - bar.top, dockTop: stickyTop + dock.top - bar.top,
      dockWidth: dock.width, borderLeft: this.bar.clientLeft, borderTop: this.bar.clientTop };
    this.queue();
  }

  /** 根据原生滚动进度同步视差与搜索归位。 */
  paint() {
    this.raf = 0;
    const y = scrollY;
    const bar = this.bar.getBoundingClientRect();
    const time = performance.now();
    const elapsed = Math.min(64, Math.max(1, time - this.lastTime));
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
    const moving = this.paintSearch(y, !this.reduced && this.mode !== 'still', bar, elapsed);

    if (animated && Math.abs(velocity) > .05 && !this.marquee.hidden) this.targetMarqueeSpeed = 1 + Math.min(1, Math.abs(velocity) * .18);
    this.marqueeSpeed += (this.targetMarqueeSpeed - this.marqueeSpeed) * (1 - Math.exp(-elapsed / 160));
    const speedMoving = Math.abs(this.targetMarqueeSpeed - this.marqueeSpeed) > .005;
    if (!speedMoving) this.marqueeSpeed = this.targetMarqueeSpeed;
    this.setMarqueeSpeed(this.marqueeSpeed);
    if (moving || speedMoving) this.queue();
  }

  /** 搜索始终位于同一父级，连续跟随目标矩形，急停及反向滚动也从当前帧接续。 */
  paintSearch(y, animated, bar, elapsed) {
    const geometry = this.searchGeometry;
    if (!geometry) return;
    const source = { left: geometry.left, top: geometry.top - y, width: geometry.width };
    const end = Math.max(120, geometry.top - geometry.dockTop);
    const start = Math.max(48, end - 220);
    const raw = this.folder ? 1 : this.clamp((y - start) / Math.max(1, end - start));
    const progress = raw * raw * (3 - 2 * raw);
    this.bar.classList.toggle('is-docked', raw > .65 || this.folder);
    const p = this.folder ? 1 : progress;
    const targetLeft = bar.left + geometry.dockLeft;
    const targetTop = bar.top + geometry.dockOffsetTop;
    const fromHeight = geometry.height;
    const target = {
      x: source.left + (targetLeft - source.left) * p - bar.left - geometry.borderLeft,
      y: source.top + (targetTop - source.top) * p - bar.top - geometry.borderTop,
      width: Math.max(64, source.width + (geometry.dockWidth - source.width) * p),
      height: fromHeight + (44 - fromHeight) * p,
      progress: p
    };
    if (!this.searchFrame || !animated) this.searchFrame = { ...target };
    const blend = 1 - Math.exp(-elapsed / 65);
    let moving = false;
    Object.keys(target).forEach((key) => {
      const difference = target[key] - this.searchFrame[key];
      const tolerance = key === 'progress' ? .0001 : .03;
      if (Math.abs(difference) > tolerance) {
        this.searchFrame[key] += difference * blend;
        moving = true;
      } else this.searchFrame[key] = target[key];
    });
    const frame = this.searchFrame;
    this.search.style.transform = 'translate3d(' + frame.x.toFixed(3) + 'px,' + frame.y.toFixed(3) + 'px,0)';
    this.search.style.width = frame.width.toFixed(3) + 'px';
    this.search.style.height = frame.height.toFixed(3) + 'px';
    this.search.style.setProperty('--search-dock-progress', frame.progress.toFixed(5));
    this.search.classList.toggle('is-docked', frame.progress >= .9999);
    this.search.classList.toggle('is-morphing', moving);
    this.root.classList.toggle('has-docked-search', frame.progress >= .9999);
    return moving;
  }

  setMarqueeSpeed(speed) {
    if (Math.abs((this.appliedMarqueeSpeed || 0) - speed) < .003) return;
    this.appliedMarqueeSpeed = speed;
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
