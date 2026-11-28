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
    const list = li.querySelector('.tree__children');
    li.querySelector('.tree__name').textContent = folder.name;
    li.querySelector('.tree__count').textContent = folder.count;
    li.querySelector('.tree__link').dataset.path = path.join('/');
    let hasSub = false;
    if (withChildren) {
      folder.children.forEach((child, index) => {
        if (child.type !== 'folder') return;
        list.appendChild(treeItem(child, path.concat(index), true));
        hasSub = true;
      });
    }
    if (!hasSub) {
      toggle.disabled = true;
      list.remove();
    }
    return li;
  }

  function renderTree() {
    tree.textContent = '';
    tree.appendChild(treeItem(root, [], false));
    root.children.forEach((child, index) => {
      if (child.type === 'folder') tree.appendChild(treeItem(child, [index], true));
    });
  }

  /** 展开或收起目录树中的一项 */
  function setExpanded(li, open) {
    const toggle = li.querySelector(':scope > .tree__row > .tree__toggle');
    const list = li.querySelector(':scope > .tree__children');
    if (!list) return;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? '收起子目录' : '展开子目录');
    list.hidden = !open;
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
    // 序号供入场动画错开使用
    Array.from(content.children).forEach((child, i) => child.style.setProperty('--i', i));
    renderCrumbs();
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
    current = readHash();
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
    $('stats').textContent = links.length + ' 个书签 · ' + folderCount + ' 个目录';
    document.querySelector('.search-trigger__text').textContent = '搜索 ' + links.length + ' 个书签';
    state.hidden = true;
    return true;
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
      fillIcon(li, item.link);
      li.querySelector('.result__title').textContent = item.link.title;
      li.querySelector('.result__path').textContent = (item.path ? item.path + ' · ' : '') + item.link.host;
      searchResults.appendChild(li);
    });
    $('searchEmpty').hidden = results.length > 0;
    searchInput.setAttribute('aria-expanded', String(results.length > 0));
    setActiveResult(results.length ? 0 : -1);
  }

  function setActiveResult(index) {
    const old = searchResults.children[activeResult];
    if (old) old.setAttribute('aria-selected', 'false');
    activeResult = index;
    const now = searchResults.children[index];
    if (now) {
      now.setAttribute('aria-selected', 'true');
      now.scrollIntoView({ block: 'nearest' });
      searchInput.setAttribute('aria-activedescendant', now.id);
    } else {
      searchInput.removeAttribute('aria-activedescendant');
    }
  }

  function openResult(index) {
    const item = results[index];
    if (!item || !item.link.openable) return;
    window.open(item.link.url, '_blank', 'noopener,noreferrer');
    searchDialog.close();
  }

  function openSearch() {
    if (!root || searchDialog.open || settingsDialog.open) return;
    searchInput.value = '';
    activeResult = -1;
    renderResults('');
    searchDialog.showModal();
  }

  // ============================================================
  // 背景设置
  // ============================================================

  const layers = [$('bgImage'), $('bgImageNext')];
  let activeLayer = 0;     // 当前显示的图片层
  let swapToken = 0;       // 换图序号，连续换图时只让最后一次收尾
  let bgRequest = 0;       // 背景请求序号，丢弃过期的加载结果
  let objectUrl = '';      // 当前上传图片的临时地址

  const settings = Object.assign({ mode: 'default', url: '', blur: 0, dim: 40, ambient: true }, (function () {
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
  }

  /** 把已加载成功的图片交叉淡入为背景 */
  function showImage(src) {
    const next = layers[1 - activeLayer];
    const prev = layers[activeLayer];
    next.style.backgroundImage = 'url(' + JSON.stringify(src) + ')';
    next.style.zIndex = '2';
    prev.style.zIndex = '1';
    next.classList.add('is-visible');
    activeLayer = 1 - activeLayer;
    const token = ++swapToken;
    setTimeout(() => {
      if (token !== swapToken) return;
      prev.classList.remove('is-visible');
      prev.style.backgroundImage = '';
    }, 700);
  }

  /** 记录新的上传图片临时地址，并在淡入结束后释放旧地址 */
  function keepObjectUrl(url) {
    const old = objectUrl;
    objectUrl = url;
    if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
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
  // 时钟与问候语
  // ============================================================

  function tick() {
    const now = new Date();
    const hour = now.getHours();
    $('clock').textContent = String(hour).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    $('greeting').textContent = hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : hour < 23 ? '晚上好' : '夜深了';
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

  /** 点击面板以外的遮罩区域时关闭面板 */
  function closeOnBackdrop(dialog) {
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dialog.close();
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
    searchInput.addEventListener('input', () => renderResults(searchInput.value));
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
        searchDialog.close();
      }
    });
    searchResults.addEventListener('click', (e) => {
      const li = e.target.closest('.result');
      if (li) openResult(Number(li.dataset.index));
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
  if (settings.ambient) ambient.start(); else ambient.stop();
  bind();
  restoreBackground();
  loadBookmarks();
})();
