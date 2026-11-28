class PointerController {
  constructor() {
    this.root = document.documentElement;
    this.fine = window.matchMedia('(hover: hover) and (pointer: fine)');
    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.contrast = window.matchMedia('(forced-colors: active)');
    this.mode = this.root.dataset.motionMode || 'full';
    this.dialogs = Array.from(document.querySelectorAll('dialog'));
    this.targetX = 0;
    this.targetY = 0;
    this.x = 0;
    this.y = 0;
    this.raf = 0;
    this.lastTime = 0;
    this.visible = false;
    this.interactive = false;
    this.selecting = false;
    this.lastTarget = null;
    this.ring = document.createElement('div');
    this.ring.className = 'pointer-aura';
    this.ring.setAttribute('aria-hidden', 'true');
    const border = document.createElement('span');
    border.className = 'pointer-aura__ring';
    this.ring.appendChild(border);
    document.body.appendChild(this.ring);
    this.frame = (time) => this.paint(time);
    this.bind();
    this.sync();
  }

  /** 同步设备、动态档位与弹窗状态；弹窗位于顶层时停用装饰环。 */
  sync() {
    this.enabled = this.fine.matches && !this.reduced.matches && !this.contrast.matches && this.mode === 'full';
    this.blocked = this.root.dataset.overlay === 'true' || this.dialogs.some((dialog) => dialog.open);
    if (!this.enabled || this.blocked) this.hide();
  }

  bind() {
    document.addEventListener('tab:motion', (event) => {
      this.mode = event.detail.mode;
      this.sync();
    });
    [this.fine, this.reduced, this.contrast].forEach((query) => query.addEventListener('change', () => this.sync()));
    const observer = new MutationObserver(() => this.sync());
    observer.observe(this.root, { attributes: true, attributeFilter: ['data-overlay'] });
    this.dialogs.forEach((dialog) => observer.observe(dialog, { attributes: true, attributeFilter: ['open'] }));
    document.addEventListener('pointermove', (event) => this.move(event), { passive: true });
    document.addEventListener('pointerover', (event) => {
      if (this.visible && !this.classify(event.target)) this.hide();
    }, { passive: true });
    document.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'touch' || event.button !== 0) return;
      this.selecting = !this.classify(event.target);
      if (!this.interactive) this.selecting = true;
      if (this.selecting) this.hide();
      else this.ring.classList.add('is-pressed');
    }, { passive: true });
    window.addEventListener('pointerup', () => {
      this.selecting = false;
      this.ring.classList.remove('is-pressed');
    }, { passive: true });
    window.addEventListener('pointercancel', () => this.hide(), { passive: true });
    this.root.addEventListener('pointerleave', () => this.hide(), { passive: true });
    window.addEventListener('blur', () => this.hide());
    window.addEventListener('resize', () => this.hide(), { passive: true });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.hide(); });
    document.addEventListener('keydown', (event) => { if (event.key === 'Tab') this.hide(); });
    document.addEventListener('contextmenu', () => this.hide());
  }

  /** 根据目标控件选择反馈，不测量布局；文本、拖条与禁用项保留原生指针。 */
  classify(target) {
    if (!(target instanceof Element)) return false;
    if (target === this.lastTarget) return this.allowed;
    this.lastTarget = target;
    const excluded = target.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], :disabled, [aria-disabled="true"], dialog[open]');
    this.allowed = !excluded;
    this.interactive = this.allowed && Boolean(target.closest('a[href], button, select, summary, label[for], [role="button"], [role="option"], .dropzone, .switch'));
    this.ring.classList.toggle('is-link', this.interactive);
    return this.allowed;
  }

  /** 指针事件只更新坐标；停稳后不再申请动画帧。 */
  move(event) {
    if (this.selecting && !event.buttons) this.selecting = false;
    if (event.pointerType === 'touch' || !this.enabled || this.blocked || this.selecting || document.hidden || !this.classify(event.target)) {
      this.hide();
      return;
    }
    this.targetX = event.clientX;
    this.targetY = event.clientY;
    if (!this.visible) {
      this.x = this.targetX;
      this.y = this.targetY;
      this.ring.style.transform = 'translate3d(' + (this.x - 14) + 'px,' + (this.y - 14) + 'px,0)';
      this.ring.classList.add('is-visible');
      this.visible = true;
    }
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  /** 按真实帧间隔平滑跟随，仅更新小面积装饰层的变换。 */
  paint(time) {
    this.raf = 0;
    if (!this.visible) return;
    const elapsed = this.lastTime ? Math.min(48, time - this.lastTime) : 16.67;
    this.lastTime = time;
    const progress = 1 - Math.exp(-elapsed / 36);
    this.x += (this.targetX - this.x) * progress;
    this.y += (this.targetY - this.y) * progress;
    const moving = Math.abs(this.targetX - this.x) + Math.abs(this.targetY - this.y) > .15;
    if (!moving) {
      this.x = this.targetX;
      this.y = this.targetY;
      this.lastTime = 0;
    }
    this.ring.style.transform = 'translate3d(' + (this.x - 14).toFixed(2) + 'px,' + (this.y - 14).toFixed(2) + 'px,0)';
    if (moving) this.raf = requestAnimationFrame(this.frame);
  }

  hide() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.lastTime = 0;
    this.lastTarget = null;
    this.visible = false;
    this.ring.classList.remove('is-visible', 'is-pressed');
  }
}

new PointerController();
