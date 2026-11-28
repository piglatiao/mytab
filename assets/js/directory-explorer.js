class DirectoryExplorer {
  constructor() {
    this.root = null;
    this.folders = new Map();
    this.openTimer = 0;
    this.closeTimer = 0;
    this.trigger = null;
    this.previewPath = null;
    this.keepFocus = false;
    this.suppressFocusPreview = false;
    this.previewRun = 0;
    this.previewAnimations = [];
    this.previewClosing = false;
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.marqueeTracks = new WeakSet();
    this.finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
    this.tree = document.getElementById('tree');
    this.panel = document.getElementById('folderPreview');
    this.directoryToggle = document.getElementById('directoryToggle');

    document.addEventListener('tab:ready', (event) => this.render(event.detail));
    document.addEventListener('tab:view', () => this.closePreview());
    if (this.panel && this.tree) this.bindPreview();
  }

  /** 使用已经解析的本地书签树生成目录与站点跑马灯。 */
  render(detail) {
    if (!detail || !detail.root || !Array.isArray(detail.root.children)) return;
    this.closePreview();
    this.root = detail.root;
    this.folders.clear();
    this.indexFolders(this.root, '');
    const directories = this.root.children
      .map((folder, index) => ({ folder, path: String(index) }))
      .filter((item) => item.folder.type === 'folder');

    this.renderMarquee(document.getElementById('marqueeTrackA'), directories.slice(0, 12), 'folder');
    const bookmarks = Array.isArray(detail.links)
      ? detail.links.map((item) => item.link).filter((link) => this.isOpenable(link)).slice(0, 12)
      : [];
    this.renderMarquee(document.getElementById('marqueeTrackB'), bookmarks, 'link');
    if (this.tree) {
      this.tree.querySelectorAll('.tree__link').forEach((button) => {
        if (!button.dataset.path) return;
        button.setAttribute('aria-controls', 'folderPreview');
        button.setAttribute('aria-expanded', 'false');
      });
    }
  }

  /** 保留原始子项索引，确保预览与主页面使用同一条目录路径。 */
  indexFolders(folder, path) {
    this.folders.set(path, folder);
    folder.children.forEach((item, index) => {
      if (item.type === 'folder') this.indexFolders(item, path ? path + '/' + index : String(index));
    });
  }

  /** 按书签原顺序读取可安全打开的链接，达到数量后停止遍历。 */
  collectLinks(folder, limit, result = []) {
    for (const item of folder.children) {
      if (result.length >= limit) break;
      if (item.type === 'folder') this.collectLinks(item, limit, result);
      else if (this.isOpenable(item)) result.push(item);
    }
    return result;
  }

  isOpenable(link) {
    if (!link || !link.openable) return false;
    try {
      return /^(https?|ftp|mailto):$/.test(new URL(link.url).protocol);
    } catch (error) {
      return false;
    }
  }

  icon(name, className = 'icon') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#' + name);
    svg.appendChild(use);
    return svg;
  }

  bookmarkLink(link, className) {
    const anchor = document.createElement('a');
    anchor.className = className;
    anchor.href = link.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.title = link.title + ' · ' + link.host;
    const title = document.createElement('span');
    title.className = className + '-title';
    title.textContent = link.title;
    const host = document.createElement('span');
    host.className = className + '-host';
    host.textContent = link.host;
    anchor.append(title, host);
    return anchor;
  }

  /** 副本保留鼠标入口，但不重复加入键盘与读屏顺序。 */
  renderMarquee(track, items, kind) {
    if (!track) return;
    if (!this.marqueeTracks.has(track)) {
      track.addEventListener('click', (event) => {
        const button = event.target.closest('[data-marquee-path]');
        if (button && track.contains(button)) this.navigate(button.dataset.marqueePath);
      });
      this.marqueeTracks.add(track);
    }
    track.replaceChildren();
    track.hidden = !items.length;
    if (!items.length) return;
    const set = document.createElement('div');
    set.className = 'marquee__set';
    items.forEach((item) => {
      const element = document.createElement(kind === 'folder' ? 'button' : 'a');
      element.className = 'marquee__item';
      const label = document.createElement('span');
      if (kind === 'folder') {
        element.type = 'button';
        element.dataset.marqueePath = item.path;
        label.textContent = item.folder.name;
        element.setAttribute('aria-label', '进入目录：' + item.folder.name);
        element.appendChild(this.icon('i-folder', 'marquee__item-icon'));
      } else {
        element.href = item.url;
        element.target = '_blank';
        element.rel = 'noopener noreferrer';
        label.textContent = item.title;
        element.title = item.host;
        const dot = document.createElement('span');
        dot.className = 'marquee__item-icon';
        dot.textContent = '·';
        dot.setAttribute('aria-hidden', 'true');
        element.appendChild(dot);
      }
      element.appendChild(label);
      set.appendChild(element);
    });
    const originals = Array.from(set.children);
    while (set.childElementCount < 8) {
      const clone = originals[set.childElementCount % originals.length].cloneNode(true);
      clone.setAttribute('aria-hidden', 'true');
      clone.tabIndex = -1;
      set.appendChild(clone);
    }
    const duplicate = set.cloneNode(true);
    duplicate.setAttribute('aria-hidden', 'true');
    duplicate.querySelectorAll('a, button').forEach((item) => { item.tabIndex = -1; });
    track.append(set, duplicate);
  }

  navigate(path) {
    this.closePreview();
    document.dispatchEvent(new CustomEvent('tab:navigate', { detail: { path } }));
  }

  /** 悬停延迟避免途经误展开；预览与目录之间留出进入面板的时间。 */
  bindPreview() {
    this.tree.addEventListener('pointerover', (event) => {
      if (!this.finePointer.matches || event.pointerType === 'touch') return;
      const button = event.target.closest('.tree__link');
      if (!button || !button.dataset.path || button.contains(event.relatedTarget)) return;
      clearTimeout(this.closeTimer);
      clearTimeout(this.openTimer);
      this.openTimer = window.setTimeout(() => this.openPreview(button.dataset.path, button), 120);
    });
    this.tree.addEventListener('pointerout', (event) => {
      const button = event.target.closest('.tree__link');
      if (!button || button.contains(event.relatedTarget)) return;
      clearTimeout(this.openTimer);
      if (!this.panel.contains(event.relatedTarget)) this.scheduleClose();
    });
    this.tree.addEventListener('focusin', (event) => {
      const button = event.target.closest('.tree__link');
      if (!this.suppressFocusPreview && button && button.dataset.path && button.matches(':focus-visible')) {
        this.openPreview(button.dataset.path, button);
      }
    });
    this.tree.addEventListener('focusout', (event) => {
      if (!this.panel.contains(event.relatedTarget)) this.scheduleClose();
    });
    this.tree.addEventListener('keydown', (event) => {
      const button = event.target.closest('.tree__link');
      if (event.key !== 'ArrowRight' || !button || !button.dataset.path) return;
      event.preventDefault();
      this.openPreview(button.dataset.path, button, true);
    });
    this.panel.addEventListener('pointerenter', () => {
      clearTimeout(this.closeTimer);
      if (this.previewClosing && this.trigger) this.openPreview(this.previewPath, this.trigger, this.keepFocus);
    });
    this.panel.addEventListener('pointerleave', (event) => {
      if ((!this.trigger || !this.trigger.contains(event.relatedTarget)) && !this.panel.contains(document.activeElement)) {
        this.scheduleClose();
      }
    });
    this.panel.addEventListener('focusin', () => { clearTimeout(this.closeTimer); });
    this.panel.addEventListener('focusout', (event) => {
      if (!this.panel.contains(event.relatedTarget)) this.scheduleClose();
    });
    this.panel.addEventListener('click', (event) => {
      const button = event.target.closest('[data-preview-navigation]');
      if (button) this.navigate(button.dataset.previewNavigation);
    });
    if (this.directoryToggle) {
      this.directoryToggle.setAttribute('aria-controls', 'folderPreview');
      this.directoryToggle.setAttribute('aria-expanded', 'false');
      this.directoryToggle.addEventListener('click', () => {
        if (!this.panel.hidden && !this.previewClosing && this.trigger === this.directoryToggle) this.closePreview(true);
        else this.openPreview('', this.directoryToggle, true);
      });
    }
    document.addEventListener('pointerdown', (event) => {
      if (this.panel.hidden) return;
      if (this.panel.contains(event.target) || (this.trigger && this.trigger.contains(event.target))) return;
      this.closePreview();
    });
    document.addEventListener('keydown', (event) => {
      if (this.panel.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        this.closePreview(true);
      } else if (event.key === 'Tab' && this.keepFocus && this.panel.contains(document.activeElement)) {
        const controls = Array.from(this.panel.querySelectorAll('button:not([disabled]), a[href]'));
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    });
    document.addEventListener('scroll', (event) => {
      if (event.target instanceof Node && this.panel.contains(event.target)) return;
      if (this.keepFocus && this.panel.contains(document.activeElement)) return;
      this.closePreview();
    }, { capture: true, passive: true });
    window.addEventListener('resize', () => this.closePreview(), { passive: true });
  }

  /** path 为原书签索引路径；focus 为真时把键盘焦点交给目录面板。 */
  async openPreview(path, trigger, focus = false) {
    const folder = this.folders.get(path);
    if (!folder || !this.panel) return;
    clearTimeout(this.openTimer);
    clearTimeout(this.closeTimer);
    if (!this.panel.hidden && !this.previewClosing && this.previewPath === path && this.trigger === trigger) {
      if (focus) {
        this.keepFocus = trigger === this.directoryToggle;
        this.panel.querySelector('button:not([disabled]), a[href]')?.focus({ preventScroll: true });
      }
      return;
    }
    const run = ++this.previewRun;
    const previousPath = this.previewPath;
    const previousTrigger = this.trigger;
    const previousKeepFocus = this.keepFocus;
    const previous = this.interruptPreview();
    const duration = this.previewDuration();
    this.previewClosing = false;
    this.panel.inert = false;
    if (this.trigger && this.trigger !== trigger) this.trigger.setAttribute('aria-expanded', 'false');
    this.trigger = trigger;
    this.previewPath = path;
    this.keepFocus = focus && trigger === this.directoryToggle;
    trigger.setAttribute('aria-expanded', 'true');
    if (previous && previousPath !== path && duration) {
      const outgoing = Array.from(this.panel.children).map((element) => {
        const opacity = getComputedStyle(element).opacity;
        element.style.opacity = '0';
        return [element, [{ opacity }, { opacity: 0 }]];
      });
      if (!await this.animatePreview(outgoing, 70, run)) {
        if (run === this.previewRun) {
          trigger.setAttribute('aria-expanded', 'false');
          this.trigger = previousTrigger;
          this.previewPath = previousPath;
          this.keepFocus = previousKeepFocus;
          if (previousTrigger) previousTrigger.setAttribute('aria-expanded', 'true');
          Array.from(this.panel.children).forEach((element) => element.style.removeProperty('opacity'));
        }
        return;
      }
    }
    if (run !== this.previewRun) return;
    document.getElementById('previewTitle').textContent = folder.name;
    document.getElementById('previewCount').textContent = folder.count + ' 个书签';
    const folders = document.getElementById('previewFolders');
    const links = document.getElementById('previewLinks');
    folders.replaceChildren();
    links.replaceChildren();
    folder.children.forEach((item, index) => {
      if (item.type !== 'folder') return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'folder-preview__folder';
      button.dataset.previewNavigation = path ? path + '/' + index : String(index);
      const label = document.createElement('span');
      label.textContent = item.name;
      const count = document.createElement('span');
      count.textContent = String(item.count);
      button.append(this.icon('i-folder'), label, count);
      folders.appendChild(button);
    });
    this.collectLinks(folder, 4).forEach((link) => {
      links.appendChild(this.bookmarkLink(link, 'folder-preview__link'));
    });
    if (!folders.childElementCount && !links.childElementCount) {
      const empty = document.createElement('p');
      empty.className = 'folder-preview__empty';
      empty.textContent = folder.count ? '进入目录查看全部书签' : '这个目录还没有书签';
      links.appendChild(empty);
    }
    const enter = document.getElementById('previewEnter');
    enter.dataset.previewNavigation = path;
    enter.setAttribute('aria-label', '进入目录：' + folder.name);
    this.panel.hidden = false;
    this.panel.classList.add('is-open');
    this.panel.style.opacity = '1';
    this.panel.style.removeProperty('height');
    this.panel.style.maxHeight = Math.max(160, window.innerHeight - 32) + 'px';
    this.panel.style.width = Math.min(360, window.innerWidth - 32) + 'px';
    const rect = trigger.getBoundingClientRect();
    const sidebar = document.getElementById('sidebar');
    const width = this.panel.offsetWidth;
    const height = this.panel.offsetHeight;
    const fromTopbar = trigger === this.directoryToggle;
    const left = fromTopbar ? rect.right - width : (sidebar ? sidebar.getBoundingClientRect().right : rect.right) + 12;
    const top = fromTopbar ? rect.bottom + 12 : rect.top;
    this.panel.style.left = Math.max(16, Math.min(left, window.innerWidth - width - 16)) + 'px';
    this.panel.style.top = Math.max(16, Math.min(top, window.innerHeight - height - 16)) + 'px';
    const target = this.panel.getBoundingClientRect();
    const incoming = Array.from(this.panel.children).map((element) => {
      const opacity = previous && previousPath === path ? getComputedStyle(element).opacity : 0;
      element.style.removeProperty('opacity');
      return [element, [{ opacity }, { opacity: 1 }]];
    });
    const from = previous
      ? { transform: 'translate(' + (previous.box.left - target.left) + 'px,' + (previous.box.top - target.top) + 'px)', height: previous.box.height + 'px', opacity: previous.opacity }
      : { transform: 'translateX(-8px)', height: height + 'px', opacity: 0 };
    const animations = this.animatePreview([
      [this.panel, [from, { transform: 'translate(0,0)', height: height + 'px', opacity: 1 }]], ...incoming
    ], duration, run);
    if (focus) {
      const first = this.panel.querySelector('button:not([disabled]), a[href]');
      if (first) first.focus({ preventScroll: true });
    }
    await animations;
  }

  /** 中断前保留当前可见几何与透明度，反向操作从这一帧继续。 */
  interruptPreview() {
    const state = this.panel.hidden ? null : { box: this.panel.getBoundingClientRect(), opacity: getComputedStyle(this.panel).opacity };
    const opacity = Array.from(this.panel.children, (element) => getComputedStyle(element).opacity);
    this.previewAnimations.forEach((animation) => animation.cancel());
    this.previewAnimations = [];
    this.panel.style.animation = 'none';
    this.panel.style.transform = 'none';
    if (state) {
      this.panel.style.left = state.box.left + 'px';
      this.panel.style.top = state.box.top + 'px';
      this.panel.style.width = state.box.width + 'px';
      this.panel.style.height = state.box.height + 'px';
      this.panel.style.opacity = state.opacity;
      Array.from(this.panel.children).forEach((element, index) => { element.style.opacity = opacity[index]; });
    }
    return state;
  }

  previewDuration() {
    const mode = document.documentElement.dataset.motionMode;
    return !this.panel.animate || this.reducedMotion.matches || mode === 'still' || document.hidden ? 0 : mode === 'light' ? 140 : 220;
  }

  /** entries 包含元素及关键帧；仅当前序号成功结束时才允许后续操作。 */
  async animatePreview(entries, duration, run) {
    if (!duration || !this.panel.animate) return run === this.previewRun;
    const animations = [];
    let timer;
    try {
      entries.forEach(([element, keyframes]) => {
        const animation = element.animate(keyframes, { duration, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
        animations.push(animation);
        this.previewAnimations.push(animation);
      });
      await Promise.race([
        Promise.all(animations.map((animation) => animation.finished)),
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), duration + 600); })
      ]);
      return run === this.previewRun;
    } catch (error) {
      return false;
    } finally {
      clearTimeout(timer);
      animations.forEach((animation) => animation.cancel());
      this.previewAnimations = this.previewAnimations.filter((animation) => !animations.includes(animation));
    }
  }

  scheduleClose() {
    clearTimeout(this.closeTimer);
    this.closeTimer = window.setTimeout(() => this.closePreview(), 200);
  }

  async closePreview(restoreFocus = false) {
    clearTimeout(this.openTimer);
    clearTimeout(this.closeTimer);
    if (!this.panel || this.panel.hidden || this.previewClosing) return;
    const run = ++this.previewRun;
    const visible = this.interruptPreview();
    const previous = this.trigger;
    const returnFocus = restoreFocus || this.panel.contains(document.activeElement);
    if (previous) previous.setAttribute('aria-expanded', 'false');
    this.previewClosing = true;
    this.panel.inert = true;
    this.panel.style.opacity = '0';
    if (returnFocus && previous && previous.isConnected) {
      this.suppressFocusPreview = true;
      previous.focus({ preventScroll: true });
      this.suppressFocusPreview = false;
    }
    await this.animatePreview([[this.panel, [
      { opacity: visible.opacity, transform: 'translate(0,0)' },
      { opacity: 0, transform: 'translateX(-6px)' }
    ]]], Math.min(150, this.previewDuration()), run);
    if (run !== this.previewRun) return;
    this.panel.hidden = true;
    this.panel.inert = false;
    this.panel.classList.remove('is-open');
    this.panel.style.removeProperty('height');
    this.trigger = null;
    this.previewPath = null;
    this.keepFocus = false;
    this.previewClosing = false;
  }
}

new DirectoryExplorer();
