/* 书签导航页脚本：读取并解析书签文件、渲染目录树与卡片、搜索、背景设置、氛围流光 */
(function () {
  'use strict';

  // ---------- 常量 ----------
  const BOOKMARK_FILE = 'bookmarks.html';      // 浏览器导出的书签文件，更新书签时覆盖它即可
  const SETTINGS_KEY = 'tab.settings';         // 背景设置在 localStorage 中的键
  const DB_NAME = 'tab-bookmarks';             // IndexedDB 库名：保存上传的背景图与手动导入的书签
  const STORE = 'kv';
  const IMAGE_TIMEOUT = 15000;                 // 图片加载超时（毫秒）
  const MAX_UPLOAD = 20 * 1024 * 1024;         // 上传图片大小上限
  const DEFAULT_HUE = 36;                      // 默认强调色色相（琥珀色）
  const LETTER_HUES = [8, 28, 44, 150, 172, 190, 208, 222, 340]; // 首字字块可用的色相，不含紫色
  const MAX_RESULTS = 60;

  const $ = (id) => document.getElementById(id);
  const rootStyle = document.documentElement.style;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  // 光标位置与特效开关：背景流光、粒子、卡片追光共用
  const pointer = { x: window.innerWidth / 2, y: window.innerHeight / 2, inside: false };
  let fxOn = false;

  const tree = $('tree');
  const content = $('content');
  const crumbs = $('crumbs');
  const state = $('state');
  const sidebar = $('sidebar');
  const scrim = $('scrim');
  const menuToggle = $('menuToggle');
  const searchDialog = $('searchDialog');
  const searchInput = $('searchInput');
  const searchResults = $('searchResults');
  const settingsDialog = $('settingsDialog');
  const bgDrop = $('bgDrop');
  const bgUrl = $('bgUrl');
  const bgMsg = $('bgMsg');

  let root = null;      // 书签树的根目录
  let links = [];       // 全部书签的扁平列表，供搜索使用
  let current = [];     // 当前目录的索引路径，如 [3, 0] 表示第 4 个一级目录下的第 1 项
  let results = [];     // 当前搜索结果
  let activeResult = -1;

  // ============================================================
  // 本地存储
  // ============================================================

  /** 打开本地数据库 */
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * 在 kv 表上执行一次读写，事务完成后才返回结果
   * @param {IDBTransactionMode} mode 读写模式
   * @param {(store: IDBObjectStore) => IDBRequest} run 具体操作
   */
  async function idb(mode, run) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    });
  }
  const idbGet = (key) => idb('readonly', (s) => s.get(key));
  const idbSet = (key, value) => idb('readwrite', (s) => s.put(value, key));
  const idbDel = (key) => idb('readwrite', (s) => s.delete(key));

  // ============================================================
  // 书签解析
  // ============================================================

  /**
   * 解析浏览器导出的书签文件（Netscape 格式），层级与顺序与文件保持一致
   * @param {string} html 书签文件文本
   * @returns {{type: string, name: string, children: Array, count: number}} 根目录
   */
  function parseBookmarks(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const list = doc.querySelector('dl');
    if (!list) throw new Error('不是有效的书签文件');
    const children = readList(list);
    return { type: 'folder', name: '全部书签', children: children, count: countLinks(children) };
  }

  /** 读取一个 <DL> 下的直属条目，目录递归读取 */
  function readList(dl) {
    const items = [];
    // 只取直属于当前 <DL> 的 <DT>，不受导出文件里多余 <p> 标签的影响
    const rows = Array.from(dl.querySelectorAll('dt')).filter((dt) => dt.parentElement.closest('dl') === dl);
    for (const dt of rows) {
      const head = dt.firstElementChild;
      if (!head) continue;
      if (head.tagName === 'H3') {
        const sub = dt.querySelector('dl');
        const children = sub ? readList(sub) : [];
        items.push({ type: 'folder', name: head.textContent.trim(), children: children, count: countLinks(children) });
      } else if (head.tagName === 'A') {
        const url = head.getAttribute('href') || '';
        const icon = head.getAttribute('icon') || '';
        let host = url;
        let openable = false;
        try {
          const parsed = new URL(url);
          host = parsed.host.replace(/^www\./, '') || url;
          // 只有这几类地址能从网页中打开，chrome://、javascript: 等不生成链接
          openable = /^(https?|ftp|mailto):$/.test(parsed.protocol);
        } catch (e) { /* 地址不规范时按原文显示 */ }
        items.push({
          type: 'link',
          title: head.textContent.trim() || host,
          url: url,
          host: host,
          openable: openable,
          icon: /^data:image\//i.test(icon) ? icon : ''
        });
      }
    }
    return items;
  }

  /** 统计一组条目下的书签总数（含子目录） */
  function countLinks(items) {
    return items.reduce((sum, item) => sum + (item.type === 'link' ? 1 : item.count), 0);
  }

  /** 按索引路径取目录，路径无效时返回 null */
  function getFolder(path) {
    let node = root;
    for (const index of path) {
      node = node.children[index];
      if (!node || node.type !== 'folder') return null;
    }
    return node;
  }

  /** 把书签树展开成扁平列表，并记录每个书签所在的目录路径文字 */
  function flatten(folder, trail, out) {
    for (const item of folder.children) {
      if (item.type === 'folder') {
        flatten(item, trail.concat(item.name), out);
      } else {
        const path = trail.join(' / ');
        out.push({ link: item, path: path, hay: (item.title + ' ' + item.host + ' ' + item.url + ' ' + path).toLowerCase() });
      }
    }
    return out;
  }

  // ============================================================
  // 渲染
  // ============================================================

  /** 生成目录树的一行；withChildren 为 false 时只生成本行（用于根目录） */
  function treeItem(folder, path, withChildren) {
    const li = $('tplTreeItem').content.firstElementChild.cloneNode(true);
    const toggle = li.querySelector('.tree__toggle');
    const sub = li.querySelector('.tree__sub');
    const list = li.querySelector('.tree__children');
    li.querySelector('.tree__name').textContent = folder.name;
    li.querySelector('.tree__count').textContent = folder.count;
    li.querySelector('.tree__link').dataset.path = path.join('/');
    let subCount = 0;
    if (withChildren) {
      folder.children.forEach((child, index) => {
        if (child.type !== 'folder') return;
        const item = treeItem(child, path.concat(index), true);
        // 序号供展开时的依次落下动画使用
        item.style.setProperty('--n', subCount++);
        list.appendChild(item);
      });
    }
    if (!subCount) {
      toggle.disabled = true;
      sub.remove();
    }
    return li;
  }

  function renderTree() {
    tree.textContent = '';
    tree.appendChild(treeItem(root, [], false));
    root.children.forEach((child, index) => {
      if (child.type === 'folder') tree.appendChild(treeItem(child, [index], true));
    });
    Array.from(tree.children).forEach((item, i) => item.style.setProperty('--n', i));
  }

  /** 展开或收起目录树中的一项；收起时用 inert 让里面的按钮无法被聚焦 */
  function setExpanded(li, open) {
    const toggle = li.querySelector(':scope > .tree__row > .tree__toggle');
    const sub = li.querySelector(':scope > .tree__sub');
    if (!sub) return;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? '收起子目录' : '展开子目录');
    sub.classList.toggle('is-open', open);
    sub.inert = !open;
  }

  /** 让目录树的选中状态与当前目录一致，并展开当前目录及其上级 */
  function syncTree() {
    const now = current.join('/');
    tree.querySelectorAll('.tree__link').forEach((link) => {
      const path = link.dataset.path;
      const active = path === now;
      link.parentElement.classList.toggle('is-active', active);
      if (active) link.setAttribute('aria-current', 'true'); else link.removeAttribute('aria-current');
      if (path && (active || now.startsWith(path + '/'))) setExpanded(link.closest('.tree__item'), true);
    });
  }

  /** 给图标位填入书签自带图标；没有或加载失败时显示首字字块 */
  function fillIcon(node, link) {
    const img = node.querySelector('.card__img');
    const letter = node.querySelector('.card__letter');
    let hash = 0;
    for (let i = 0; i < link.host.length; i++) hash = (hash * 31 + link.host.charCodeAt(i)) >>> 0;
    letter.textContent = (Array.from(link.title)[0] || '#').toUpperCase();
    letter.style.setProperty('--h', LETTER_HUES[hash % LETTER_HUES.length]);
    if (!link.icon) return;
    img.onerror = () => { img.hidden = true; letter.hidden = false; };
    img.src = link.icon;
    img.hidden = false;
    letter.hidden = true;
  }

  function makeCard(link) {
    const card = $('tplCard').content.firstElementChild.cloneNode(true);
    fillIcon(card, link);
    card.querySelector('.card__title').textContent = link.title;
    card.querySelector('.card__host').textContent = link.host;
    if (link.openable) {
      card.href = link.url;
      card.title = link.title + '\n' + link.url;
    } else {
      card.removeAttribute('target');
      card.setAttribute('aria-disabled', 'true');
      card.title = '此类地址无法从网页中打开：' + link.url;
    }
    return card;
  }

  /**
   * 按文件顺序把一个目录的内容填入容器：连续的书签排成一组网格，子目录生成分组
   * @param {Element} box 容器
   * @param {object} folder 目录
   * @param {number[]} path 目录的索引路径
   * @param {number} level 分组标题的层级（3 起）
   */
  function fillFolder(box, folder, path, level) {
    let grid = null;
    folder.children.forEach((item, index) => {
      if (item.type === 'link') {
        if (!grid) {
          grid = document.createElement('div');
          grid.className = 'grid';
          box.appendChild(grid);
        }
        grid.appendChild(makeCard(item));
        return;
      }
      grid = null;
      const group = $('tplGroup').content.firstElementChild.cloneNode(true);
      const title = group.querySelector('.group__title');
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'link';
      jump.dataset.path = path.concat(index).join('/');
      jump.textContent = item.name;
      title.appendChild(jump);
      if (level > 3) title.setAttribute('aria-level', String(level));
      group.querySelector('.group__count').textContent = item.count + ' 个书签';
      fillFolder(group.querySelector('.group__body'), item, path.concat(index), level + 1);
      box.appendChild(group);
    });
    if (!folder.children.length) {
      const empty = document.createElement('p');
      empty.className = 'group__empty';
      empty.textContent = '这个目录是空的';
      box.appendChild(empty);
    }
  }

  function renderCrumbs() {
    crumbs.textContent = '';
    const chain = [{ name: root.name, path: [] }];
    let node = root;
    current.forEach((index, depth) => {
      node = node.children[index];
      chain.push({ name: node.name, path: current.slice(0, depth + 1) });
    });
    chain.forEach((step, i) => {
      if (i) {
        const sep = document.createElement('span');
        sep.className = 'crumbs__sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '/';
        crumbs.appendChild(sep);
      }
      const last = i === chain.length - 1;
      const el = document.createElement(last ? 'span' : 'button');
      el.textContent = step.name;
      if (last) {
        el.className = 'crumbs__current';
        el.setAttribute('aria-current', 'page');
      } else {
        el.type = 'button';
        el.className = 'link';
        el.dataset.path = step.path.join('/');
      }
      crumbs.appendChild(el);
    });
  }

  function renderContent() {
    const folder = getFolder(current);
    content.textContent = '';
    const head = document.createElement('div');
    head.className = 'content__head';
    const title = document.createElement('h2');
    title.className = 'content__title';
    title.textContent = folder.name;
    const count = document.createElement('span');
    count.className = 'content__count';
    count.textContent = folder.count + ' 个书签';
    head.append(title, count);
    content.appendChild(head);
    fillFolder(content, folder, current, 3);
    renderCrumbs();
    layoutCards();
    armReveal();
  }

  /** 记录每张卡片在内容区内的位置，边框追光据此算出各自的光斑位置 */
  function layoutCards() {
    const cards = Array.from(content.querySelectorAll('.card'));
    // 先统一读取再统一写入，避免反复触发布局计算
    const spots = cards.map((card) => [card.offsetLeft, card.offsetTop]);
    cards.forEach((card, i) => {
      card.style.setProperty('--cx', spots[i][0] + 'px');
      card.style.setProperty('--cy', spots[i][1] + 'px');
    });
  }

  // 卡片与分组标题进入视野时才播放入场动画，同一批按顺序错开
  const revealer = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    entries.filter((entry) => entry.isIntersecting).forEach((entry, i) => {
      entry.target.style.setProperty('--d', Math.min(i, 14) * 35 + 'ms');
      entry.target.classList.add('is-in');
      revealer.unobserve(entry.target);
    });
  }, { rootMargin: '0px 0px -5% 0px' }) : null;

  function armReveal() {
    if (!revealer || reduceMotion.matches) return;
    revealer.disconnect();
    content.querySelectorAll('.card, .group__head').forEach((el) => {
      el.classList.add('reveal');
      revealer.observe(el);
    });
  }

  /** 从地址栏的 #/3/0 读取当前目录，无效时回到根目录 */
  function readHash() {
    const path = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(Number);
    return getFolder(path) ? path : [];
  }

  /**
   * 显示地址栏指向的目录
   * @param {boolean} animate 是否使用页面过渡（首次显示不用）
   */
  function show(animate) {
    const before = current.length;
    current = readHash();
    // 进入更深的目录时内容从右侧滑入，返回上级时从左侧滑入
    document.documentElement.dataset.dir = current.length > before ? 'in' : current.length < before ? 'out' : 'same';
    const update = () => {
      renderContent();
      syncTree();
      // 页面已滚过面包屑时，回到内容开头
      if (crumbs.getBoundingClientRect().top < 0) crumbs.scrollIntoView();
    };
    if (animate && document.startViewTransition && !reduceMotion.matches) document.startViewTransition(update);
    else update();
  }

  function navigate(pathText) {
    setDrawer(false);
    const hash = '#/' + pathText;
    if (location.hash === hash) return;
    location.hash = hash;
  }

  // ============================================================
  // 书签读取
  // ============================================================

  /** 读取失败时显示提示和“导入书签文件”按钮 */
  function showImport(text) {
    $('stateText').textContent = text;
    $('importBtn').hidden = false;
    state.hidden = false;
  }

  /**
   * 解析并显示书签
   * @returns {boolean} 是否成功
   */
  function useBookmarks(html) {
    let parsed;
    try {
      parsed = parseBookmarks(html);
    } catch (e) {
      showImport('这个文件不是浏览器导出的书签文件，请重新选择。');
      return false;
    }
    root = parsed;
    links = flatten(root, [], []);
    let folderCount = 0;
    (function walk(folder) {
      folder.children.forEach((item) => { if (item.type === 'folder') { folderCount++; walk(item); } });
    })(root);
    renderTree();
    show(false);
    const total = document.createElement('span');
    const dirs = document.createElement('span');
    $('stats').replaceChildren(total, ' 个书签 · ', dirs, ' 个目录');
    countUp(total, links.length);
    countUp(dirs, folderCount);
    document.querySelector('.search-trigger__text').textContent = '搜索 ' + links.length + ' 个书签';
    state.hidden = true;
    return true;
  }

  /** 数字从 0 滚动到目标值 */
  function countUp(el, to) {
    if (reduceMotion.matches) {
      el.textContent = to;
      return;
    }
    const start = performance.now();
    (function step(now) {
      const progress = Math.min(1, (now - start) / 900);
      el.textContent = Math.round(to * (1 - Math.pow(1 - progress, 3)));
      if (progress < 1) requestAnimationFrame(step);
    })(start);
  }

  async function loadBookmarks() {
    let html = null;
    try {
      const res = await fetch(BOOKMARK_FILE, { cache: 'no-cache' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      html = await res.text();
    } catch (e) {
      // 本地双击打开或文件缺失时，改用上次手动导入的内容
      html = await idbGet('bookmarks').catch(() => null);
    }
    if (!html) {
      showImport('没有读取到 ' + BOOKMARK_FILE + '。本地直接打开页面时浏览器不允许读取文件，可以手动导入。');
      return;
    }
    useBookmarks(html);
  }

  async function importFile(file) {
    if (!file) return;
    const html = await file.text();
    if (!useBookmarks(html)) return;
    // 记住导入内容，下次打开无需重新选择；保存失败不影响本次显示
    idbSet('bookmarks', html).catch(() => {});
  }

  // ============================================================
  // 搜索
  // ============================================================

  function renderResults(query) {
    const text = query.trim().toLowerCase();
    const tokens = text.split(/\s+/).filter(Boolean);
    let list = links;
    if (tokens.length) {
      // 标题开头命中的排最前，其次是标题包含，其余保持文件顺序
      const rank = (x) => {
        const title = x.link.title.toLowerCase();
        return title.startsWith(text) ? 0 : title.includes(text) ? 1 : 2;
      };
      list = links.filter((x) => tokens.every((t) => x.hay.includes(t)))
        .map((x, i) => ({ x: x, i: i, r: rank(x) }))
        .sort((a, b) => a.r - b.r || a.i - b.i)
        .map((o) => o.x);
    }
    results = list.slice(0, MAX_RESULTS);
    searchResults.textContent = '';
    results.forEach((item, i) => {
      const li = $('tplResult').content.firstElementChild.cloneNode(true);
      li.id = 'result-' + i;
      li.dataset.index = i;
      li.style.setProperty('--i', i);
      fillIcon(li, item.link);
      markText(li.querySelector('.result__title'), item.link.title, tokens);
      li.querySelector('.result__path').textContent = (item.path ? item.path + ' · ' : '') + item.link.host;
      searchResults.appendChild(li);
    });
    $('searchEmpty').hidden = results.length > 0;
    searchInput.setAttribute('aria-expanded', String(results.length > 0));
    setActiveResult(results.length ? 0 : -1);
  }

  /** 把文字写入元素，并把命中的关键词用 <mark> 标出 */
  function markText(el, text, tokens) {
    const lower = text.toLowerCase();
    el.textContent = '';
    if (!tokens.length || lower.length !== text.length) {
      el.textContent = text;
      return;
    }
    const hit = new Array(text.length).fill(false);
    tokens.forEach((token) => {
      for (let at = lower.indexOf(token); at !== -1; at = lower.indexOf(token, at + token.length)) {
        hit.fill(true, at, at + token.length);
      }
    });
    for (let i = 0; i < text.length;) {
      let j = i;
      while (j < text.length && hit[j] === hit[i]) j++;
      const part = hit[i] ? document.createElement('mark') : document.createTextNode('');
      part.textContent = text.slice(i, j);
      el.appendChild(part);
      i = j;
    }
  }

  /**
   * 选中一条搜索结果，高亮条滑动到它的位置
   * @param {number} index 结果序号，-1 表示不选中
   * @param {boolean} [byPointer] 由鼠标悬停触发时不滚动列表
   */
  function setActiveResult(index, byPointer) {
    const glider = $('searchGlider');
    const old = searchResults.children[activeResult];
    if (old) old.setAttribute('aria-selected', 'false');
    activeResult = index;
    const now = searchResults.children[index];
    if (now) {
      now.setAttribute('aria-selected', 'true');
      if (!byPointer) now.scrollIntoView({ block: 'nearest' });
      searchInput.setAttribute('aria-activedescendant', now.id);
      glider.style.transform = 'translateY(' + now.offsetTop + 'px)';
      glider.style.height = now.offsetHeight + 'px';
      glider.style.opacity = '1';
    } else {
      searchInput.removeAttribute('aria-activedescendant');
      glider.style.opacity = '0';
    }
  }

  /** 播放关闭动画，动画结束（或超时）后才真正关闭面板 */
  function closeDialog(dialog) {
    if (!dialog.open || dialog.classList.contains('is-closing')) return;
    if (reduceMotion.matches) {
      dialog.close();
      return;
    }
    let done = false;
    const finish = (e) => {
      if (done || (e && e.target !== dialog)) return;
      done = true;
      dialog.removeEventListener('animationend', finish);
      dialog.classList.remove('is-closing');
      dialog.close();
    };
    dialog.addEventListener('animationend', finish);
    dialog.classList.add('is-closing');
    setTimeout(finish, 260);
  }

  function openResult(index) {
    const item = results[index];
    if (!item || !item.link.openable) return;
    window.open(item.link.url, '_blank', 'noopener,noreferrer');
    closeDialog(searchDialog);
  }

  function openSearch() {
    if (!root || searchDialog.open || settingsDialog.open) return;
    searchInput.value = '';
    activeResult = -1;
    // 先打开面板再渲染，结果才有尺寸，高亮条才能定位
    searchDialog.showModal();
    searchResults.classList.add('is-fresh');
    renderResults('');
  }

  // ============================================================
  // 背景设置
  // ============================================================

  const layers = [$('bgImage'), $('bgImageNext')];
  let activeLayer = 0;     // 当前显示的图片层
  let swapToken = 0;       // 换图序号，连续换图时只让最后一次收尾
  let bgRequest = 0;       // 背景请求序号，丢弃过期的加载结果
  let objectUrl = '';      // 当前上传图片的临时地址

  const settings = Object.assign({ mode: 'default', url: '', blur: 0, dim: 40, ambient: true, fx: true }, (function () {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { return {}; }
  })());

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* 无痕模式下可能无法保存 */ }
  }

  function setMsg(text, isError) {
    bgMsg.textContent = text;
    bgMsg.classList.toggle('is-error', Boolean(isError));
  }

  /** 把模糊、暗度同步到样式变量和滑块 */
  function applyAdjust() {
    rootStyle.setProperty('--bg-blur', settings.blur + 'px');
    rootStyle.setProperty('--bg-dim', String(settings.dim / 100));
    $('bgBlur').value = settings.blur;
    $('bgDim').value = settings.dim;
    $('bgBlurValue').textContent = settings.blur;
    $('bgDimValue').textContent = settings.dim;
  }

  /** 紫色区间的色相就近改为蓝色或玫红 */
  function fixHue(hue) {
    return hue > 250 && hue < 320 ? (hue < 285 ? 222 : 340) : hue;
  }

  /**
   * 预加载图片，成功后才返回；失败或超时则拒绝
   * @param {string} src 图片地址
   * @param {boolean} cors 是否以跨域可读方式加载（取色需要）
   * @returns {Promise<HTMLImageElement>}
   */
  function loadImage(src, cors) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const timer = setTimeout(() => {
        img.onload = img.onerror = null;
        img.src = '';
        reject(new Error('timeout'));
      }, IMAGE_TIMEOUT);
      if (cors) img.crossOrigin = 'anonymous';
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); reject(new Error('load')); };
      img.src = src;
    });
  }

  /**
   * 从图片取主色相作为强调色
   * @returns {number|null} 色相；灰度图或跨域图片读不到像素时为 null
   */
  function pickHue(img) {
    try {
      const size = 24;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, size, size);
      const data = ctx.getImageData(0, 0, size, size).data;
      let x = 0, y = 0, weight = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
        const max = Math.max(r, g, b), chroma = max - Math.min(r, g, b);
        if (chroma < 0.08) continue;
        const sector = max === r ? ((g - b) / chroma) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
        const angle = sector * Math.PI / 3;
        x += Math.cos(angle) * chroma;
        y += Math.sin(angle) * chroma;
        weight += chroma;
      }
      if (weight < size * size * 0.03) return null;
      const hue = Math.atan2(y, x) * 180 / Math.PI;
      return fixHue(Math.round(hue < 0 ? hue + 360 : hue));
    } catch (e) {
      return null;
    }
  }

  function setAccent(hue) {
    const value = hue == null ? DEFAULT_HUE : hue;
    rootStyle.setProperty('--accent-h', String(value));
    ambient.setHue(value);
    particles.setHue(value);
  }

  /** 把已加载成功的图片换成背景：淡入的同时从光标位置圆形扩散揭开 */
  function showImage(src) {
    const next = layers[1 - activeLayer];
    const prev = layers[activeLayer];
    next.style.backgroundImage = 'url(' + JSON.stringify(src) + ')';
    next.style.zIndex = '2';
    prev.style.zIndex = '1';
    next.classList.add('is-visible');
    if (fxOn && next.animate) {
      const at = ' at ' + Math.round(pointer.x) + 'px ' + Math.round(pointer.y) + 'px)';
      next.animate([{ clipPath: 'circle(0%' + at }, { clipPath: 'circle(150%' + at }], { duration: 1100, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    }
    activeLayer = 1 - activeLayer;
    const token = ++swapToken;
    setTimeout(() => {
      if (token !== swapToken) return;
      prev.classList.remove('is-visible');
      prev.style.backgroundImage = '';
    }, 1200);
  }

  /** 记录新的上传图片临时地址，并在淡入结束后释放旧地址 */
  function keepObjectUrl(url) {
    const old = objectUrl;
    objectUrl = url;
    if (old) setTimeout(() => URL.revokeObjectURL(old), 1500);
  }

  /**
   * 使用图片链接作为背景：加载成功才切换并保存，失败保留原背景
   * @param {string} raw 用户输入或已保存的链接
   */
  async function applyUrl(raw) {
    let url;
    try { url = new URL(raw.trim()); } catch (e) { url = null; }
    if (!url || !/^https?:$/.test(url.protocol)) {
      setMsg('请输入完整的图片链接，以 http:// 或 https:// 开头。', true);
      return;
    }
    const request = ++bgRequest;
    setMsg('正在加载图片…');
    let img;
    try {
      img = await loadImage(url.href, true);
    } catch (e) {
      // 对方不允许跨域读取时，退回普通方式加载（能显示，但无法取色）
      try {
        img = await loadImage(url.href, false);
      } catch (e2) {
        if (request === bgRequest) setMsg('图片加载失败或超时，已保留原来的背景。请确认链接能直接打开图片，且对方允许外链。', true);
        return;
      }
    }
    if (request !== bgRequest) return;
    showImage(url.href);
    keepObjectUrl('');
    setAccent(pickHue(img));
    settings.mode = 'url';
    settings.url = url.href;
    saveSettings();
    idbDel('bg').catch(() => {});
    setMsg('背景已更新。');
  }

  /**
   * 使用本地图片（上传、拖拽、粘贴）作为背景：读取并保存成功才切换
   * @param {File} file 图片文件
   */
  async function applyFile(file) {
    if (!file || !/^image\//.test(file.type)) {
      setMsg('请选择图片文件。', true);
      return;
    }
    if (file.size > MAX_UPLOAD) {
      setMsg('图片超过 20MB，请换一张小一些的。', true);
      return;
    }
    const request = ++bgRequest;
    setMsg('正在处理图片…');
    const url = URL.createObjectURL(file);
    let img;
    try {
      img = await loadImage(url, false);
      await idbSet('bg', file);
    } catch (e) {
      URL.revokeObjectURL(url);
      if (request === bgRequest) {
        setMsg(img ? '浏览器不允许保存图片（可能处于无痕模式），已保留原来的背景。' : '这张图片无法读取，已保留原来的背景。', true);
      }
      return;
    }
    if (request !== bgRequest) {
      URL.revokeObjectURL(url);
      return;
    }
    showImage(url);
    keepObjectUrl(url);
    setAccent(pickHue(img));
    settings.mode = 'upload';
    settings.url = '';
    saveSettings();
    setMsg('背景已更新。');
  }

  function resetBackground() {
    bgRequest++;
    swapToken++;
    layers.forEach((layer) => layer.classList.remove('is-visible'));
    keepObjectUrl('');
    setAccent(null);
    settings.mode = 'default';
    settings.url = '';
    settings.blur = 0;
    settings.dim = 40;
    applyAdjust();
    saveSettings();
    idbDel('bg').catch(() => {});
    bgUrl.value = '';
    setMsg('已恢复默认背景。');
  }

  /** 页面打开时恢复上次保存的背景 */
  async function restoreBackground() {
    if (settings.mode === 'url' && settings.url) {
      bgUrl.value = settings.url;
      await applyUrl(settings.url);
      // 加载失败的提示保留，打开设置面板时能看到原因
      if (!bgMsg.classList.contains('is-error')) setMsg('');
    } else if (settings.mode === 'upload') {
      const request = ++bgRequest;
      const file = await idbGet('bg').catch(() => null);
      if (!file) return;
      const url = URL.createObjectURL(file);
      try {
        const img = await loadImage(url, false);
        if (request !== bgRequest) throw new Error('stale');
        showImage(url);
        keepObjectUrl(url);
        setAccent(pickHue(img));
      } catch (e) {
        URL.revokeObjectURL(url);
      }
    }
  }

  // ============================================================
  // 氛围流光：低分辨率画布上缓慢移动的几团柔光，可在设置中关闭
  // ============================================================

  const ambient = (function () {
    const canvas = $('bgAmbient');
    const ctx = canvas.getContext('2d');
    const blobs = [
      { x: .2, y: .3, r: .55, shift: 0, speed: .00007, phase: 0 },
      { x: .8, y: .25, r: .5, shift: 28, speed: .00005, phase: 2 },
      { x: .55, y: .85, r: .6, shift: -24, speed: .00006, phase: 4 }
    ];
    let hue = DEFAULT_HUE;
    let raf = 0;
    let last = 0;
    const light = { x: .5, y: .5, on: 0 };

    function resize() {
      canvas.width = Math.max(1, Math.round(window.innerWidth / 8));
      canvas.height = Math.max(1, Math.round(window.innerHeight / 8));
    }

    function draw(time) {
      const w = canvas.width, h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'lighter';
      for (const blob of blobs) {
        const cx = (blob.x + Math.sin(time * blob.speed + blob.phase) * .18) * w;
        const cy = (blob.y + Math.cos(time * blob.speed * 1.3 + blob.phase) * .14) * h;
        const color = fixHue((hue + blob.shift + 360) % 360);
        const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, blob.r * Math.max(w, h));
        glow.addColorStop(0, 'hsla(' + color + ', 70%, 55%, .38)');
        glow.addColorStop(1, 'hsla(' + color + ', 70%, 55%, 0)');
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, w, h);
      }
      // 光标柔光：缓缓追随光标，光标离开窗口或关闭特效时淡出
      light.on += ((fxOn && pointer.inside ? 1 : 0) - light.on) * .08;
      light.x += (pointer.x / window.innerWidth - light.x) * .12;
      light.y += (pointer.y / window.innerHeight - light.y) * .12;
      if (light.on > .01) {
        const spot = ctx.createRadialGradient(light.x * w, light.y * h, 0, light.x * w, light.y * h, .3 * Math.max(w, h));
        spot.addColorStop(0, 'hsla(' + hue + ', 80%, 62%, ' + (.42 * light.on).toFixed(3) + ')');
        spot.addColorStop(1, 'hsla(' + hue + ', 80%, 62%, 0)');
        ctx.fillStyle = spot;
        ctx.fillRect(0, 0, w, h);
      }
    }

    function frame(time) {
      raf = requestAnimationFrame(frame);
      // 限制在约 30 帧，流光移动很慢，不需要更高帧率
      if (time - last < 33) return;
      last = time;
      draw(time);
    }

    function stop() {
      cancelAnimationFrame(raf);
      raf = 0;
    }

    function start() {
      stop();
      canvas.hidden = false;
      resize();
      draw(0);
      // 系统要求减少动态效果时只画一帧静止画面
      if (!reduceMotion.matches) raf = requestAnimationFrame(frame);
    }

    window.addEventListener('resize', () => {
      if (canvas.hidden) return;
      resize();
      draw(last);
    });

    return {
      start: start,
      stop: function () { stop(); canvas.hidden = true; },
      setHue: function (value) { hue = value; if (!canvas.hidden) draw(last); }
    };
  })();

  // ============================================================
  // 粒子：漂浮的星点，彼此靠近时连线，会躲开光标，点击产生冲击波
  // ============================================================

  const particles = (function () {
    const canvas = $('bgParticles');
    const ctx = canvas.getContext('2d');
    const TAU = Math.PI * 2;
    const LINK = 110 * 110;      // 星点之间连线的距离平方
    const REACH = 180 * 180;     // 星点与光标连线的距离平方
    let w = 0, h = 0;
    let hue = DEFAULT_HUE;
    let list = [];
    let bursts = [];

    /** 生成一个星点：depth 越大越近，越亮、越大、移动越快 */
    function spawn() {
      const depth = .35 + Math.random() * .65;
      return {
        x: Math.random() * w, y: Math.random() * h,
        vx: (Math.random() - .5) * .28 * depth, vy: ((Math.random() - .5) * .28 - .05) * depth,
        ex: 0, ey: 0,
        r: .6 + depth * 1.3, a: .2 + depth * .5
      };
    }

    function resize() {
      const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      // 数量随屏幕面积变化，手机上只有十几个
      const want = Math.round(Math.min(90, (w * h) / 20000));
      while (list.length < want) list.push(spawn());
      list.length = want;
    }

    function draw(time) {
      ctx.clearRect(0, 0, w, h);
      // 冲击波：一圈向外扩散并淡出的光环
      for (let i = bursts.length - 1; i >= 0; i--) {
        const burst = bursts[i];
        burst.p = (time - burst.t) / 800;
        if (burst.p >= 1) { bursts.splice(i, 1); continue; }
        burst.radius = 16 + Math.max(0, burst.p) * 320;
        ctx.beginPath();
        ctx.arc(burst.x, burst.y, burst.radius, 0, TAU);
        ctx.strokeStyle = 'hsla(' + hue + ', 90%, 80%, ' + ((1 - burst.p) * .4).toFixed(3) + ')';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.lineWidth = 1;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        const dx = p.x - pointer.x, dy = p.y - pointer.y;
        const near = pointer.inside ? dx * dx + dy * dy : Infinity;
        // 躲开光标
        if (near < 19600 && near > 1) {
          const dist = Math.sqrt(near), force = (1 - dist / 140) * .6;
          p.ex += dx / dist * force;
          p.ey += dy / dist * force;
        }
        // 被冲击波推开
        for (const burst of bursts) {
          const bx = p.x - burst.x, by = p.y - burst.y, dist = Math.sqrt(bx * bx + by * by) || 1;
          if (Math.abs(dist - burst.radius) < 40) {
            const force = (1 - burst.p) * 1.2;
            p.ex += bx / dist * force;
            p.ey += by / dist * force;
          }
        }
        p.ex *= .92;
        p.ey *= .92;
        p.x += p.vx + p.ex;
        p.y += p.vy + p.ey;
        if (p.x < -10) p.x = w + 10; else if (p.x > w + 10) p.x = -10;
        if (p.y < -10) p.y = h + 10; else if (p.y > h + 10) p.y = -10;

        for (let j = i + 1; j < list.length; j++) {
          const q = list[j];
          const gap = (p.x - q.x) * (p.x - q.x) + (p.y - q.y) * (p.y - q.y);
          if (gap > LINK) continue;
          ctx.strokeStyle = 'rgba(255, 255, 255, ' + ((1 - gap / LINK) * .13).toFixed(3) + ')';
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          ctx.stroke();
        }
        if (near < REACH) {
          ctx.strokeStyle = 'hsla(' + hue + ', 90%, 78%, ' + ((1 - near / REACH) * .5).toFixed(3) + ')';
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(pointer.x, pointer.y);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(255, 255, 255, ' + p.a.toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, TAU);
        ctx.fill();
      }
    }

    return {
      resize: resize,
      draw: draw,
      clear: function () { ctx.clearRect(0, 0, w, h); },
      setHue: function (value) { hue = value; },
      burst: function (x, y) {
        bursts.push({ x: x, y: y, t: performance.now(), p: 0, radius: 16 });
        if (bursts.length > 4) bursts.shift();
      }
    };
  })();

  // ============================================================
  // 指针特效：背景视差、卡片倾斜与追光、磁吸按钮、点击水波纹
  // ============================================================

  const fx = (function () {
    const bg = document.querySelector('.bg');
    const heroTime = document.querySelector('.hero__time');
    const glowEls = Array.from(document.querySelectorAll('[data-glow]'));
    let raf = 0;
    let queued = false;
    let parX = 0, parY = 0;
    let tilted = null;   // 当前被倾斜的卡片
    let pulled = null;   // 当前被磁吸的按钮

    /** 让倾斜的卡片、被吸住的按钮回到原位 */
    function release() {
      if (tilted) { tilted.style.removeProperty('--rx'); tilted.style.removeProperty('--ry'); }
      if (pulled) { pulled.style.removeProperty('--tx'); pulled.style.removeProperty('--ty'); }
      tilted = pulled = null;
    }

    /** 光标移动或页面滚动后，在下一帧统一更新各处的光标坐标 */
    function paint() {
      queued = false;
      if (!fxOn || !pointer.inside) return;
      // 先读取所有位置，再统一写入
      const box = content.getBoundingClientRect();
      const glowBoxes = glowEls.map((el) => el.getBoundingClientRect());
      const tiltBox = tilted && tilted.getBoundingClientRect();
      const pullBox = pulled && pulled.getBoundingClientRect();
      content.style.setProperty('--gx', (pointer.x - box.left).toFixed(1) + 'px');
      content.style.setProperty('--gy', (pointer.y - box.top).toFixed(1) + 'px');
      glowEls.forEach((el, i) => {
        el.style.setProperty('--lx', (pointer.x - glowBoxes[i].left).toFixed(1) + 'px');
        el.style.setProperty('--ly', (pointer.y - glowBoxes[i].top).toFixed(1) + 'px');
      });
      if (tiltBox) {
        const px = Math.max(-.5, Math.min(.5, (pointer.x - tiltBox.left) / tiltBox.width - .5));
        const py = Math.max(-.5, Math.min(.5, (pointer.y - tiltBox.top) / tiltBox.height - .5));
        tilted.style.setProperty('--rx', (py * -12).toFixed(2) + 'deg');
        tilted.style.setProperty('--ry', (px * 9).toFixed(2) + 'deg');
      }
      if (pullBox) {
        pulled.style.setProperty('--tx', ((pointer.x - pullBox.left - pullBox.width / 2) * .35).toFixed(1) + 'px');
        pulled.style.setProperty('--ty', ((pointer.y - pullBox.top - pullBox.height / 2) * .35).toFixed(1) + 'px');
      }
    }

    function queue() {
      if (queued || !fxOn) return;
      queued = true;
      requestAnimationFrame(paint);
    }

    /** 每帧：背景与时钟的视差缓动，以及粒子绘制 */
    function loop(time) {
      raf = requestAnimationFrame(loop);
      if (finePointer.matches) {
        const tx = pointer.inside ? (pointer.x / window.innerWidth - .5) * -28 : 0;
        const ty = pointer.inside ? (pointer.y / window.innerHeight - .5) * -18 : 0;
        if (Math.abs(tx - parX) > .05 || Math.abs(ty - parY) > .05) {
          parX += (tx - parX) * .06;
          parY += (ty - parY) * .06;
          bg.style.setProperty('--par-x', parX.toFixed(2) + 'px');
          bg.style.setProperty('--par-y', parY.toFixed(2) + 'px');
          // 时钟向相反方向微移，与背景拉开前后层次
          heroTime.style.setProperty('--px', (parX * -.5).toFixed(2) + 'px');
          heroTime.style.setProperty('--py', (parY * -.5).toFixed(2) + 'px');
        }
      }
      particles.draw(time);
    }

    /** 在卡片或按钮的点击位置放一圈水波纹 */
    function ripple(target, e) {
      const host = target.classList.contains('card') ? target.querySelector('.card__fx') : target;
      const box = host.getBoundingClientRect();
      const dot = document.createElement('span');
      dot.className = 'ripple';
      dot.style.width = dot.style.height = Math.hypot(box.width, box.height) * 2 + 'px';
      dot.style.left = (e.clientX - box.left) + 'px';
      dot.style.top = (e.clientY - box.top) + 'px';
      host.appendChild(dot);
      setTimeout(() => dot.remove(), 750);
    }

    document.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      if (!pointer.inside) {
        pointer.inside = true;
        content.style.setProperty('--glow-on', '1');
      }
      queue();
    }, { passive: true });

    document.addEventListener('pointerover', (e) => {
      if (!fxOn || !finePointer.matches || !(e.target instanceof Element)) return;
      const card = e.target.closest('.card:not([aria-disabled="true"])');
      const magnet = e.target.closest('[data-magnetic]');
      if (card !== tilted || magnet !== pulled) {
        release();
        tilted = card;
        pulled = magnet;
      }
      queue();
    });

    document.documentElement.addEventListener('pointerleave', () => {
      pointer.inside = false;
      content.style.setProperty('--glow-on', '0');
      glowEls.forEach((el) => { el.style.setProperty('--lx', '-999px'); el.style.setProperty('--ly', '-999px'); });
      release();
    });

    document.addEventListener('pointerdown', (e) => {
      if (reduceMotion.matches || !(e.target instanceof Element)) return;
      const target = e.target.closest('.card:not([aria-disabled="true"]), .btn');
      if (target) ripple(target, e);
      if (fxOn) particles.burst(e.clientX, e.clientY);
    });

    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', () => {
      if (fxOn) particles.resize();
      if (root) layoutCards();
    });

    return {
      /** 开启或关闭全部动态特效；系统要求减少动态效果时始终关闭 */
      set: function (on) {
        fxOn = on && !reduceMotion.matches;
        document.documentElement.dataset.fx = fxOn ? 'on' : 'off';
        cancelAnimationFrame(raf);
        if (fxOn) {
          particles.resize();
          raf = requestAnimationFrame(loop);
          return;
        }
        release();
        particles.clear();
        parX = parY = 0;
        ['--par-x', '--par-y'].forEach((name) => bg.style.removeProperty(name));
        ['--px', '--py'].forEach((name) => heroTime.style.removeProperty(name));
      }
    };
  })();

  // ============================================================
  // 时钟与问候语
  // ============================================================

  /** 更新时钟：只有变化的那一位数字滚动切换；首次显示时各位依次滚入 */
  function setClock(text) {
    const clock = $('clock');
    const first = !clock.querySelector('.digit');
    if (first) clock.textContent = '';
    Array.from(text).forEach((ch, i) => {
      let cell = clock.children[i];
      if (!cell) {
        cell = document.createElement('span');
        cell.className = 'digit';
        clock.appendChild(cell);
      }
      const old = cell.lastElementChild;
      if (old && old.textContent === ch) return;
      const next = document.createElement('span');
      next.className = 'digit__in is-entering';
      next.textContent = ch;
      if (first) next.style.setProperty('--d', i * 70 + 'ms');
      cell.appendChild(next);
      if (!old) return;
      if (reduceMotion.matches) {
        old.remove();
        return;
      }
      old.classList.remove('is-entering');
      old.classList.add('is-leaving');
      setTimeout(() => old.remove(), 850);
    });
  }

  /** 更新问候语；首次显示时逐字浮现 */
  function setGreeting(text) {
    const title = $('greeting');
    if (title.getAttribute('aria-label') === text) return;
    const first = !title.hasAttribute('aria-label');
    title.setAttribute('aria-label', text);
    title.textContent = first && !reduceMotion.matches ? '' : text;
    if (title.textContent) return;
    Array.from(text).forEach((ch, i) => {
      const span = document.createElement('span');
      span.className = 'char';
      span.setAttribute('aria-hidden', 'true');
      span.style.setProperty('--i', i);
      span.textContent = ch;
      title.appendChild(span);
    });
  }

  function tick() {
    const now = new Date();
    const hour = now.getHours();
    setClock(String(hour).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'));
    // 秒数进度线与真实秒数对齐（只需在首次设置）
    if (!$('seconds').style.animationDelay) $('seconds').style.animationDelay = -(now.getSeconds() + now.getMilliseconds() / 1000).toFixed(2) + 's';
    setGreeting(hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : hour < 23 ? '晚上好' : '夜深了');
    $('date').textContent = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }).format(now);
    // 对齐到下一分钟再更新
    setTimeout(tick, (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50);
  }

  // ============================================================
  // 交互绑定
  // ============================================================

  /** 窄屏下打开或关闭目录抽屉 */
  function setDrawer(open) {
    if (sidebar.classList.contains('is-open') === open) return;
    sidebar.classList.toggle('is-open', open);
    scrim.hidden = !open;
    menuToggle.setAttribute('aria-expanded', String(open));
    if (open) $('sidebarClose').focus(); else menuToggle.focus();
  }

  /** 点击面板以外的遮罩区域或按 Esc 时，带动画关闭面板 */
  function closeOnBackdrop(dialog) {
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) closeDialog(dialog);
    });
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      closeDialog(dialog);
    });
  }

  function bind() {
    // 目录树：点名称进入目录，点箭头展开或收起
    tree.addEventListener('click', (e) => {
      const toggle = e.target.closest('.tree__toggle');
      if (toggle) {
        setExpanded(toggle.closest('.tree__item'), toggle.getAttribute('aria-expanded') !== 'true');
        return;
      }
      const link = e.target.closest('.tree__link');
      if (link) navigate(link.dataset.path);
    });
    // 面包屑与分组标题
    $('main').addEventListener('click', (e) => {
      const jump = e.target.closest('button[data-path]');
      if (jump) navigate(jump.dataset.path);
    });
    window.addEventListener('hashchange', () => { if (root) show(true); });

    menuToggle.addEventListener('click', () => setDrawer(true));
    $('sidebarClose').addEventListener('click', () => setDrawer(false));
    scrim.addEventListener('click', () => setDrawer(false));

    $('importBtn').addEventListener('click', () => $('importInput').click());
    $('importInput').addEventListener('change', (e) => {
      importFile(e.target.files[0]);
      e.target.value = '';
    });

    // 搜索
    $('searchOpen').addEventListener('click', openSearch);
    searchInput.addEventListener('input', () => {
      // 依次浮现的入场只在刚打开时播放一次，输入过程中不重复
      searchResults.classList.remove('is-fresh');
      renderResults(searchInput.value);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!results.length) return;
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setActiveResult((activeResult + step + results.length) % results.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        openResult(activeResult);
      } else if (e.key === 'Escape') {
        // 搜索框有文字时浏览器默认只清空文字，这里改为一次关闭面板
        e.preventDefault();
        closeDialog(searchDialog);
      }
    });
    searchResults.addEventListener('click', (e) => {
      const li = e.target.closest('.result');
      if (li) openResult(Number(li.dataset.index));
    });
    // 鼠标移到哪一条，高亮条就滑到哪一条
    searchResults.addEventListener('mousemove', (e) => {
      const li = e.target.closest('.result');
      if (li && Number(li.dataset.index) !== activeResult) setActiveResult(Number(li.dataset.index), true);
    });
    closeOnBackdrop(searchDialog);

    document.addEventListener('keydown', (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
      if ((e.ctrlKey || e.metaKey) && (e.key || '').toLowerCase() === 'k') {
        e.preventDefault();
        openSearch();
      } else if (e.key === '/' && !typing) {
        e.preventDefault();
        openSearch();
      } else if (e.key === 'Escape') {
        setDrawer(false);
      }
    });

    // 背景设置
    $('settingsOpen').addEventListener('click', () => {
      if (!settingsDialog.open && !searchDialog.open) settingsDialog.showModal();
    });
    closeOnBackdrop(settingsDialog);
    // “完成”和右上角关闭按钮会提交表单，改为带动画关闭
    settingsDialog.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      closeDialog(settingsDialog);
    });
    $('fxToggle').addEventListener('change', (e) => {
      settings.fx = e.target.checked;
      saveSettings();
      fx.set(settings.fx);
    });
    $('bgFile').addEventListener('change', (e) => {
      applyFile(e.target.files[0]);
      e.target.value = '';
    });
    $('bgUrlApply').addEventListener('click', () => applyUrl(bgUrl.value));
    bgUrl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      // 阻止回车提交表单导致面板关闭
      e.preventDefault();
      applyUrl(bgUrl.value);
    });
    ['bgBlur', 'bgDim'].forEach((id) => {
      const key = id === 'bgBlur' ? 'blur' : 'dim';
      $(id).addEventListener('input', (e) => { settings[key] = Number(e.target.value); applyAdjust(); });
      $(id).addEventListener('change', saveSettings);
    });
    $('ambientToggle').addEventListener('change', (e) => {
      settings.ambient = e.target.checked;
      saveSettings();
      if (settings.ambient) ambient.start(); else ambient.stop();
    });
    $('bgReset').addEventListener('click', resetBackground);
    // 拖拽：整个设置面板都接收图片，避免浏览器把图片当成页面打开
    settingsDialog.addEventListener('dragover', (e) => { e.preventDefault(); bgDrop.classList.add('is-over'); });
    settingsDialog.addEventListener('dragleave', (e) => { if (e.target === settingsDialog || !settingsDialog.contains(e.relatedTarget)) bgDrop.classList.remove('is-over'); });
    settingsDialog.addEventListener('drop', (e) => {
      e.preventDefault();
      bgDrop.classList.remove('is-over');
      applyFile(e.dataTransfer.files[0]);
    });
    // 粘贴：设置面板打开时，剪贴板里的图片直接作为背景
    document.addEventListener('paste', (e) => {
      if (!settingsDialog.open || !e.clipboardData) return;
      const file = Array.from(e.clipboardData.files).find((f) => /^image\//.test(f.type));
      if (!file) return;
      e.preventDefault();
      applyFile(file);
    });
  }

  // ============================================================
  // 启动
  // ============================================================

  tick();
  applyAdjust();
  $('ambientToggle').checked = settings.ambient;
  $('fxToggle').checked = settings.fx;
  fx.set(settings.fx);
  if (settings.ambient) ambient.start(); else ambient.stop();
  bind();
  restoreBackground();
  loadBookmarks();
})();
