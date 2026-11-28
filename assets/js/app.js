/* 书签导航页脚本：读取并解析书签文件、渲染目录树与卡片、搜索、背景设置、氛围流光 */
(function () {
  'use strict';

  // ---------- 常量 ----------
  const BOOKMARK_FILE = 'bookmarks.html';      // 浏览器导出的书签文件，更新书签时覆盖它即可
  const WALLPAPER_FILE = './img.json';          // 壁纸清单随页面部署，补充链接后无需改脚本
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
  let motionMode = 'full';
  let overlayActive = false;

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
  let resultLimit = MAX_RESULTS;
  let resultQuery = '';
  let searchTrigger = null;
  let searchOrigin = null;
  let searchAnimation = null;
  let searchComposing = false;
  const drawerMedia = window.matchMedia('(max-width: 900px)');
  let drawerReturn = null;
  let drawerOverflow = '';
  let viewTransition = null;
  let viewRun = 0;

  function motionEnabled() {
    return motionMode !== 'still' && !reduceMotion.matches;
  }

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
   * @param {() => boolean} [isCurrent] 写事务创建前确认请求仍然有效
   */
  async function idb(mode, run, isCurrent) {
    const db = await openDb();
    if (isCurrent && !isCurrent()) {
      db.close();
      throw new Error('stale');
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    });
  }
  const idbGet = (key) => idb('readonly', (s) => s.get(key));
  const idbSet = (key, value, isCurrent) => idb('readwrite', (s) => s.put(value, key), isCurrent);
  const idbDel = (key, isCurrent) => idb('readwrite', (s) => s.delete(key), isCurrent);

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

  function renderContent(reveal = true) {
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
    if (reveal) armReveal();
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
    if (!revealer || !motionEnabled()) return;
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
  async function show(animate) {
    const run = ++viewRun;
    const path = readHash();
    if (viewTransition) {
      viewTransition.skipTransition();
      await viewTransition.updateCallbackDone.catch(() => {});
      if (run !== viewRun) return;
    }
    const before = current.length;
    const useTransition = animate && document.startViewTransition && motionEnabled();
    // 进入更深的目录时内容从右侧滑入，返回上级时从左侧滑入
    document.documentElement.dataset.dir = path.length > before ? 'in' : path.length < before ? 'out' : 'same';
    let rendered = false;
    const update = () => {
      if (run !== viewRun || rendered) return;
      current = path;
      renderContent(!useTransition);
      rendered = true;
      syncTree();
      document.dispatchEvent(new CustomEvent('tab:view', { detail: { path: current.join('/'), name: getFolder(current).name } }));
      // 页面已滚过面包屑时，回到内容开头
      if (crumbs.getBoundingClientRect().top < 0) crumbs.scrollIntoView();
    };
    if (!useTransition) { update(); return; }
    const transition = document.startViewTransition(update);
    viewTransition = transition;
    transition.ready.catch(() => { if (run === viewRun) update(); });
    try { await transition.finished; } catch (e) { /* 被后续目录切换取代时不重复渲染 */ }
    finally { if (viewTransition === transition) viewTransition = null; }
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
    document.dispatchEvent(new CustomEvent('tab:ready', { detail: { root: root, links: links } }));
    return true;
  }

  /** 数字从 0 滚动到目标值 */
  function countUp(el, to) {
    if (!motionEnabled()) {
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

  /** 按查询渲染结果；追加时保留当前焦点与已显示条目。 */
  function renderResults(query, append) {
    const text = query.trim().toLowerCase();
    if (!append || text !== resultQuery) {
      resultLimit = MAX_RESULTS;
      append = false;
    }
    resultQuery = text;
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
    const previousCount = append ? results.length : 0;
    results = list.slice(0, resultLimit);
    if (!append) searchResults.textContent = '';
    results.forEach((item, i) => {
      if (i < previousCount) return;
      const li = $('tplResult').content.firstElementChild.cloneNode(true);
      li.id = 'result-' + i;
      li.dataset.index = i;
      li.style.setProperty('--i', Math.min(i, 12));
      fillIcon(li, item.link);
      markText(li.querySelector('.result__title'), item.link.title, tokens);
      li.querySelector('.result__path').textContent = (item.path ? item.path + ' · ' : '') + item.link.host;
      searchResults.appendChild(li);
    });
    $('searchEmpty').hidden = results.length > 0;
    $('searchSummary').textContent = list.length ? '共 ' + list.length + ' 个结果 · 已显示 ' + results.length + ' 个' : '没有找到匹配的书签';
    $('searchMore').hidden = results.length >= list.length;
    $('searchMore').textContent = '再显示 ' + Math.min(MAX_RESULTS, list.length - results.length) + ' 个结果';
    $('searchClear').hidden = !query;
    searchInput.setAttribute('aria-expanded', String(results.length > 0));
    if (!append) setActiveResult(results.length ? 0 : -1);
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

  /** 搜索从触发入口展开或收回；中断时只复位，不继续后续动画。 */
  async function animateSearch(closing) {
    let interrupted = null;
    if (closing && searchAnimation) {
      const style = getComputedStyle(searchDialog);
      interrupted = { transform: style.transform, clipPath: style.clipPath, opacity: style.opacity };
    }
    if (searchAnimation) searchAnimation.cancel();
    if (!motionEnabled() || !searchDialog.animate || !searchOrigin) return;
    const box = searchDialog.getBoundingClientRect();
    let origin = searchOrigin;
    if (closing && searchTrigger && searchTrigger.isConnected) {
      const currentBox = searchTrigger.getBoundingClientRect();
      if (currentBox.bottom > 0 && currentBox.top < window.innerHeight && currentBox.width) origin = currentBox;
    }
    const folded = {
      transform: 'translate(' + (origin.left - box.left) + 'px,' + (origin.top - box.top) + 'px) scale(' + (origin.width / box.width) + ',' + (origin.height / box.height) + ')',
      clipPath: 'inset(0 round 28px)', opacity: .25
    };
    const unfolded = { transform: 'translate(0,0) scale(1)', clipPath: 'inset(0 round 22px)', opacity: 1 };
    searchDialog.style.transformOrigin = 'top left';
    const animation = searchDialog.animate(closing ? [interrupted || unfolded, folded] : [folded, unfolded], {
      duration: motionMode === 'light' ? 180 : closing ? 280 : 520,
      easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both'
    });
    searchAnimation = animation;
    let timer;
    try {
      await Promise.race([
        animation.finished,
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 900); })
      ]);
    } finally {
      clearTimeout(timer);
      if (searchAnimation === animation) {
        animation.cancel();
        searchAnimation = null;
        searchDialog.style.removeProperty('transform-origin');
      }
    }
  }

  /** 等待退出动画完成后关闭面板；动画失败时直接清理面板状态。 */
  async function closeDialog(dialog) {
    if (!dialog.open || dialog.classList.contains('is-closing')) return;
    if (dialog === searchDialog) {
      dialog.classList.add('is-closing');
      try { await animateSearch(true); } catch (e) { /* 中断或超时后直接复位 */ }
      dialog.close();
      dialog.classList.remove('is-closing');
      dialog.style.removeProperty('animation');
      if (searchTrigger && searchTrigger.isConnected) searchTrigger.focus({ preventScroll: true });
      return;
    }
    if (!motionEnabled()) {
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

  /** 从指定按钮打开搜索，快捷键调用时使用当前可见的搜索入口。 */
  function openSearch(trigger) {
    if (!root || searchDialog.open || settingsDialog.open) return;
    if (sidebar.classList.contains('is-open')) setDrawer(false);
    searchTrigger = trigger instanceof HTMLElement ? trigger : $('searchOpen');
    searchOrigin = searchTrigger.getBoundingClientRect();
    searchInput.value = '';
    activeResult = -1;
    // 先打开面板再渲染，结果才有尺寸，高亮条才能定位
    searchDialog.style.animation = 'none';
    searchDialog.showModal();
    setOverlay(true);
    searchResults.classList.add('is-fresh');
    renderResults('');
    searchInput.focus({ preventScroll: true });
    animateSearch(false).catch(() => {});
  }

  // ============================================================
  // 背景设置
  // ============================================================

  const layers = [$('bgImage'), $('bgImageNext')];
  let activeLayer = 0;     // 当前显示的图片层
  let swapToken = 0;       // 换图序号，连续换图时只让最后一次收尾
  let bgRequest = 0;       // 背景请求序号，丢弃过期的加载结果
  let objectUrl = '';      // 当前上传图片的临时地址
  let wallpaperController = null;
  let activeThemeTransition = null;
  let themeTransitionRun = 0;
  let backgroundTransition = null;
  let themePreferenceRun = 0;

  const settings = Object.assign({ mode: 'random', url: '', blur: 0, dim: 40, ambient: true, fx: true }, (function () {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { return {}; }
  })());
  if (!['full', 'light', 'still'].includes(settings.motion)) settings.motion = settings.fx === false ? 'still' : 'full';
  if (!['auto', 'light', 'dark'].includes(settings.theme)) settings.theme = 'auto';
  if (!['auto', 'manual'].includes(settings.dimMode)) settings.dimMode = settings.dim === 40 ? 'auto' : 'manual';
  motionMode = settings.motion;
  const theme = new WallpaperTheme(settings, changeThemePreference);
  const wallpaperProfiles = new WallpaperProfiles();

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      return true;
    } catch (e) {
      return false;
    }
  }

  function setMsg(text, isError) {
    bgMsg.textContent = text;
    bgMsg.classList.toggle('is-error', Boolean(isError));
  }

  /** 新操作取消未完成的加载；已开始显示的换图先完成，再由最新请求接替。 */
  function beginBackgroundRequest() {
    const request = ++bgRequest;
    if (wallpaperController) wallpaperController.abort();
    wallpaperController = null;
    $('bgRandom').disabled = false;
    $('bgRandom').removeAttribute('aria-busy');
    $('bgRandomLabel').textContent = '随机换一张';
    $('bgRandomStatus').textContent = '每次打开随机更换，也可手动换一张。';
    return request;
  }

  /** 重新读取站点壁纸清单，过滤非图片链接并去重，确保后续补充的链接能够生效。 */
  async function randomBackground() {
    const request = beginBackgroundRequest();
    const controller = new AbortController();
    wallpaperController = controller;
    const button = $('bgRandom');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    $('bgRandomLabel').textContent = '正在切换…';
    $('bgRandomStatus').textContent = '正在读取壁纸库…';
    setMsg('正在读取壁纸库…');
    let timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT);
    try {
      const response = await fetch(WALLPAPER_FILE, { cache: 'no-cache', signal: controller.signal });
      if (!response.ok) throw new Error('manifest');
      const data = await response.json();
      clearTimeout(timer);
      timer = null;
      if (request !== bgRequest) return;
      if (!data || !Array.isArray(data.wallpapers)) throw new Error('format');
      const unique = new Set();
      data.wallpapers.forEach((raw) => {
        if (typeof raw !== 'string') return;
        try {
          const url = new URL(raw.trim());
          if (/^https?:$/.test(url.protocol) && /\.(?:jpe?g|png|webp|avif|gif|bmp|svg)$/i.test(url.pathname)) unique.add(url.href);
        } catch (e) { /* 无效条目不参与随机 */ }
      });
      const urls = Array.from(unique);
      if (!urls.length) throw new Error('empty');
      const candidates = urls.length > 1 ? urls.filter((url) => url !== settings.url) : urls;
      const selected = candidates[Math.floor(Math.random() * candidates.length)];
      $('bgRandomStatus').textContent = '已找到 ' + urls.length + ' 张壁纸，正在加载图片…';
      const applied = await applyUrl(selected, 'random', request);
      if (request !== bgRequest) return;
      $('bgRandomStatus').textContent = applied ? '当前使用随机壁纸 · 图库共 ' + urls.length + ' 张' : '本次切换失败，原背景已保留，可重试。';
    } catch (error) {
      if (request !== bgRequest) return;
      const message = error.message === 'empty' ? '壁纸库中没有可用图片，请补充图片链接后重试。'
        : error.message === 'format' || error instanceof SyntaxError ? '壁纸清单格式有误，请检查 wallpapers 数组。'
        : '壁纸库读取失败或超时，请稍后重试。';
      $('bgRandomStatus').textContent = message;
      setMsg(message + ' 已保留原背景。', true);
    } finally {
      clearTimeout(timer);
      if (request === bgRequest) {
        wallpaperController = null;
        button.disabled = false;
        button.removeAttribute('aria-busy');
        $('bgRandomLabel').textContent = '随机换一张';
      }
    }
  }

  /** 把模糊、暗度同步到样式变量和滑块 */
  function applyAdjust() {
    rootStyle.setProperty('--bg-blur', settings.blur + 'px');
    const dim = theme.getDim();
    rootStyle.setProperty('--bg-dim', String(dim / 100));
    $('bgBlur').value = settings.blur;
    $('bgDim').value = dim;
    $('bgBlurValue').textContent = settings.blur;
    $('bgDimValue').textContent = dim;
  }

  /** 壁纸交叉淡入，并只为视口内的玻璃表面和文字播放颜色过渡。 */
  async function transitionTheme(update, imageLayer = null, imageOpacity = 1) {
    const run = ++themeTransitionRun;
    const previousTransition = activeThemeTransition;
    const root = document.documentElement;
    if (!motionEnabled() || document.hidden) {
      if (previousTransition) previousTransition.cancel();
      activeThemeTransition = null;
      delete root.dataset.themeTransition;
      update();
      if (imageLayer) imageLayer.style.opacity = String(imageOpacity);
      return;
    }
    const duration = motionMode === 'light' ? 240 : 600;
    const selectors = '.bg__shade, .glass-surface__tint, .sidebar, .topbar--immersive, .search-trigger, .card, .digit, dialog[open], .folder-preview:not([hidden]), .marquee__item, .field__input, .switch__track, .background-random, .hero__intro, .hero__intro > span, .hero__greeting, .hero__date, .hero__eyebrow, .hero__index, .clock-heading, .clock-heading__zone, .clock-caption, .card__title, .card__host, .tree__name, .tree__count, .brand, .dock-context, .dock-clock, .replay-btn, .dock-directory, .icon-btn, .content__title, .group__title, .group__count, .library__intro, .library__intro h2, .library__intro h2 em, .btn, .field__label, .settings__title, .theme-status, .switch__label';
    const candidates = Array.from(document.querySelectorAll(selectors));
    const bounds = candidates.map((element) => element.getBoundingClientRect());
    const visible = candidates.filter((element, index) => {
      const box = bounds[index];
      return box.width && box.height && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
    });
    const snapshot = (element) => {
      const style = getComputedStyle(element);
      return { color: style.color, backgroundColor: style.backgroundColor, ...(element.id === 'bgShade' ? { opacity: style.opacity } : {}) };
    };
    const previous = visible.map(snapshot);
    const fromOpacity = imageLayer ? Number(getComputedStyle(imageLayer).opacity) : 0;
    // 先采样当前画面，新目标从中间色接续，不回到旧目标色。
    if (previousTransition) previousTransition.cancel();
    const animations = [];
    const controller = {
      cancelled: false,
      cancel() { this.cancelled = true; animations.forEach((animation) => animation.cancel()); },
      finish() { animations.forEach((animation) => { if (animation.playState === 'running') animation.finish(); }); }
    };
    activeThemeTransition = controller;
    let timer;
    try {
      root.dataset.themeTransition = 'true';
      update();
      const current = visible.map(snapshot);
      const indices = new Map(visible.map((element, index) => [element, index]));
      visible.forEach((element, index) => {
        const from = {}, to = {};
        Object.keys(previous[index]).forEach((property) => {
          if (previous[index][property] === current[index][property]) return;
          if (property === 'color') {
            let parent = element.parentElement;
            while (parent && !indices.has(parent)) parent = parent.parentElement;
            const parentIndex = indices.get(parent);
            if (parentIndex !== undefined && previous[parentIndex].color === previous[index].color && current[parentIndex].color === current[index].color) return;
          }
          from[property] = previous[index][property];
          to[property] = current[index][property];
        });
        if (Object.keys(from).length) animations.push(element.animate([from, to], { duration, easing: 'ease-in-out' }));
      });
      if (imageLayer) {
        imageLayer.style.opacity = String(imageOpacity);
        animations.push(imageLayer.animate([{ opacity: fromOpacity }, { opacity: imageOpacity }], { duration, easing: 'ease-in-out' }));
      }
      await Promise.race([
        Promise.all(animations.map((animation) => animation.finished)),
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), duration + 1500); })
      ]);
      if (controller.cancelled) throw new Error('cancelled');
    } finally {
      clearTimeout(timer);
      animations.forEach((animation) => animation.cancel());
      if (run === themeTransitionRun) {
        activeThemeTransition = null;
        delete root.dataset.themeTransition;
      }
    }
  }

  /** 用户固定主题或切换自动暗度后，完成过渡再保存偏好。 */
  async function changeThemePreference() {
    const request = ++themePreferenceRun;
    try {
      // 换图清理结束后再应用最新偏好，避免旧事务回滚新主题。
      while (backgroundTransition) await backgroundTransition;
      if (request !== themePreferenceRun) return;
      await transitionTheme(() => {
        theme.apply(theme.profile, theme.hasImage);
        applyAdjust();
        setAccent(theme.profile && theme.profile.hue);
        if (!saveSettings()) setMsg('界面已更新，但浏览器未能保存偏好。', true);
      });
    } catch (e) {
      if (request === themePreferenceRun && e.name !== 'AbortError' && e.message !== 'cancelled') setMsg('主题切换未完成，请重试。', true);
    }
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
      img.onload = async () => {
        try {
          if (img.decode) await img.decode();
          clearTimeout(timer);
          resolve(img);
        } catch (e) { clearTimeout(timer); reject(new Error('decode')); }
      };
      img.onerror = () => { clearTimeout(timer); reject(new Error('load')); };
      img.src = src;
    });
  }

  function setAccent(hue) {
    const value = hue == null ? DEFAULT_HUE : hue;
    rootStyle.setProperty('--accent-h', String(value));
    ambient.setHue(value);
    particles.setHue(value);
  }

  /** 串行显示已加载图片，commit 在可见过渡成功后同步保存，防止界面与存储分离。 */
  async function showImage(src, request, profile, commit = null) {
    while (backgroundTransition) await backgroundTransition;
    if (request !== bgRequest) return false;
    let settle;
    const pending = new Promise((resolve) => { settle = resolve; });
    backgroundTransition = pending;
    const token = ++swapToken;
    const previousIndex = activeLayer;
    const nextIndex = 1 - activeLayer;
    const next = layers[nextIndex];
    const prev = layers[activeLayer];
    const previousTheme = theme.state();
    const update = () => {
      if (request !== bgRequest) return;
      next.style.transition = 'none';
      next.style.backgroundImage = 'url(' + JSON.stringify(src) + ')';
      next.style.zIndex = '2';
      prev.style.zIndex = '1';
      next.classList.add('is-visible');
      next.style.removeProperty('opacity');
      activeLayer = nextIndex;
      theme.apply(profile, true);
      applyAdjust();
      setAccent(profile && profile.hue);
    };
    let completed = false;
    let prepareTimer;
    let prepareFrame;
    try {
      if (motionEnabled() && !document.hidden) {
        // 解码完成后提前准备图片纹理，避免首次绘制与主题更新挤在同一帧。
        next.style.transition = 'none';
        next.style.backgroundImage = 'url(' + JSON.stringify(src) + ')';
        next.style.zIndex = '2';
        prev.style.zIndex = '1';
        next.style.opacity = '.001';
        next.style.willChange = 'opacity, transform, scale';
        await new Promise((resolve, reject) => {
          prepareTimer = setTimeout(() => reject(new Error('timeout')), 1000);
          prepareFrame = requestAnimationFrame(() => { prepareFrame = requestAnimationFrame(resolve); });
        });
        clearTimeout(prepareTimer);
        if (request !== bgRequest) throw new Error('cancelled');
      }
      await transitionTheme(update, next);
      completed = true;
    } catch (e) { /* 被新请求取代或动画失败时只清理当前状态 */ }
    finally {
      clearTimeout(prepareTimer);
      cancelAnimationFrame(prepareFrame);
      if (token === swapToken) {
        next.style.removeProperty('transition');
        next.style.removeProperty('opacity');
        next.style.removeProperty('will-change');
        if (completed) {
          prev.classList.remove('is-visible');
          prev.style.backgroundImage = '';
          if (commit) commit();
        } else {
          next.classList.remove('is-visible');
          next.style.backgroundImage = '';
          activeLayer = previousIndex;
          theme.restore(previousTheme);
          applyAdjust();
          setAccent(previousTheme.profile && previousTheme.profile.hue);
        }
        prev.style.removeProperty('transition');
      }
      if (backgroundTransition === pending) backgroundTransition = null;
      settle();
    }
    return completed && token === swapToken;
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
   * @param {string} mode 保存的来源，手动链接为 url，随机壁纸为 random
   * @param {number} request 当前操作序号；随机模式复用读取清单前取得的序号
   */
  async function applyUrl(raw, mode = 'url', request = beginBackgroundRequest()) {
    if (request !== bgRequest) return false;
    let url;
    try { url = new URL(raw.trim()); } catch (e) { url = null; }
    if (!url || !/^https?:$/.test(url.protocol)) {
      setMsg('请输入完整的图片链接，以 http:// 或 https:// 开头。', true);
      return;
    }
    setMsg('正在加载图片…');
    const metadata = await wallpaperProfiles.get(url.href);
    if (request !== bgRequest) return;
    let img;
    try {
      img = await loadImage(url.href, !metadata);
    } catch (e) {
      // 对方不允许跨域读取时，退回普通方式加载（能显示，但无法取色）
      if (request !== bgRequest) return;
      try {
        img = await loadImage(url.href, false);
      } catch (e2) {
        if (request === bgRequest) setMsg('图片加载失败或超时，已保留原来的背景。请确认链接能直接打开图片，且对方允许外链。', true);
        return;
      }
    }
    if (request !== bgRequest) return;
    const profile = theme.analyze(img, metadata);
    if (request !== bgRequest) return;
    let saved = false;
    const displayed = await showImage(url.href, request, profile, () => {
      keepObjectUrl('');
      const previousKey = settings.bgKey || 'bg';
      settings.mode = mode;
      settings.url = url.href;
      delete settings.bgKey;
      saved = saveSettings();
      if (saved) idbDel(previousKey).catch(() => {});
    });
    if (request !== bgRequest) return;
    if (!displayed) {
      setMsg('背景切换未完成，请重试。', true);
      return;
    }
    setMsg(saved ? '背景已更新并保存。' : '背景已更新，但浏览器未能保存设置，重新打开后可能无法恢复。', !saved);
    return true;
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
    const request = beginBackgroundRequest();
    setMsg('正在处理图片…');
    const url = URL.createObjectURL(file);
    // 新图片单独暂存，换图成功后再更新引用，取消操作不会覆盖原上传图片。
    const key = 'bg.' + Date.now() + '.' + request + '.' + Math.random().toString(36).slice(2);
    let img;
    try {
      img = await loadImage(url, false);
      if (request !== bgRequest) {
        URL.revokeObjectURL(url);
        return;
      }
      await idbSet(key, file, () => request === bgRequest);
    } catch (e) {
      URL.revokeObjectURL(url);
      if (request === bgRequest) {
        setMsg(img ? '浏览器不允许保存图片（可能处于无痕模式），已保留原来的背景。' : '这张图片无法读取，已保留原来的背景。', true);
      }
      return;
    }
    if (request !== bgRequest) {
      URL.revokeObjectURL(url);
      idbDel(key).catch(() => {});
      return;
    }
    let saved = false;
    const displayed = await showImage(url, request, theme.analyze(img), () => {
      keepObjectUrl(url);
      const previousKey = settings.bgKey || 'bg';
      settings.mode = 'upload';
      settings.url = '';
      settings.bgKey = key;
      saved = saveSettings();
      if (saved) idbDel(previousKey).catch(() => {});
    });
    if (!displayed) {
      URL.revokeObjectURL(url);
      idbDel(key).catch(() => {});
      if (request === bgRequest) setMsg('背景切换未完成，请重试。', true);
      return;
    }
    if (request !== bgRequest) return;
    setMsg(saved ? '背景已更新并保存。' : '图片已保存，但浏览器未能保存背景设置，重新打开后可能无法恢复。', !saved);
  }

  async function resetBackground() {
    const request = beginBackgroundRequest();
    while (backgroundTransition) await backgroundTransition;
    if (request !== bgRequest) return;
    let settle;
    const pending = new Promise((resolve) => { settle = resolve; });
    backgroundTransition = pending;
    const token = ++swapToken;
    const previousTheme = theme.state();
    const previousAdjust = { blur: settings.blur, dim: settings.dim };
    const previous = layers[activeLayer];
    const hasImage = previous.classList.contains('is-visible');
    let saved = false;
    let completed = false;
    try {
      await transitionTheme(() => {
        theme.apply(null, false);
        settings.dim = 40;
        applyAdjust();
        setAccent(null);
      }, hasImage ? previous : null, 0);
      completed = true;
      if (token === swapToken) {
        layers.forEach((layer) => {
          layer.classList.remove('is-visible');
          layer.style.backgroundImage = '';
          layer.style.removeProperty('transition');
          layer.style.removeProperty('opacity');
          layer.style.removeProperty('will-change');
        });
        settings.blur = 0;
        applyAdjust();
        keepObjectUrl('');
        const previousKey = settings.bgKey || 'bg';
        settings.mode = 'default';
        settings.url = '';
        delete settings.bgKey;
        saved = saveSettings();
        if (saved) idbDel(previousKey).catch(() => {});
        bgUrl.value = '';
      }
    } catch (e) {
      if (token === swapToken) {
        previous.style.removeProperty('opacity');
        Object.assign(settings, previousAdjust);
        theme.restore(previousTheme);
        applyAdjust();
        setAccent(previousTheme.profile && previousTheme.profile.hue);
      }
      if (request === bgRequest) setMsg('恢复默认背景未完成，已保留原背景，请重试。', true);
    } finally {
      if (backgroundTransition === pending) backgroundTransition = null;
      settle();
    }
    if (request !== bgRequest || !completed) return;
    setMsg(saved ? '已恢复默认背景。' : '已恢复默认背景，但浏览器未能保存设置。', !saved);
  }

  /** 页面打开时恢复上次保存的背景 */
  async function restoreBackground() {
    if (settings.mode === 'random') {
      await randomBackground();
    } else if (settings.mode === 'url' && settings.url) {
      bgUrl.value = settings.url;
      const pending = applyUrl(settings.url);
      const request = bgRequest;
      await pending;
      // 加载失败的提示保留，打开设置面板时能看到原因
      if (request === bgRequest && !bgMsg.classList.contains('is-error')) setMsg('');
    } else if (settings.mode === 'upload') {
      const request = beginBackgroundRequest();
      const file = await idbGet(settings.bgKey || 'bg').catch(() => null);
      if (!file || request !== bgRequest) return;
      const url = URL.createObjectURL(file);
      try {
        const img = await loadImage(url, false);
        if (request !== bgRequest) throw new Error('stale');
        if (!await showImage(url, request, theme.analyze(img), () => keepObjectUrl(url))) throw new Error('stale');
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
      if (activeThemeTransition || document.documentElement.classList.contains('is-scrolling')) return;
      // 完整档约 30 帧、轻量档约 15 帧，避免持续占用高刷新率设备
      if (time - last < (motionMode === 'light' ? 66 : 33)) return;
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
      last = 0;
      if (motionEnabled() && !document.hidden && !overlayActive) raf = requestAnimationFrame(frame);
    }

    window.addEventListener('resize', () => {
      if (canvas.hidden) return;
      resize();
      draw(last);
    });

    return {
      start: start,
      stop: function () { stop(); canvas.hidden = true; },
      pause: function (paused) {
        stop();
        last = 0;
        if (!paused && !canvas.hidden && motionEnabled() && !document.hidden) raf = requestAnimationFrame(frame);
      },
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
    let lastTime = 0;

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
      const ratio = Math.min(window.devicePixelRatio || 1, 1);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      // 数量随屏幕面积变化，手机上只有十几个
      const want = Math.round(Math.min(90, (w * h) / 20000) * (motionMode === 'light' ? .45 : 1));
      while (list.length < want) list.push(spawn());
      list.length = want;
    }

    function draw(time) {
      const delta = lastTime ? Math.min(3, (time - lastTime) / (1000 / 60)) : 1;
      lastTime = time;
      ctx.clearRect(0, 0, w, h);
      const lightTheme = document.documentElement.dataset.theme === 'light';
      const ink = lightTheme ? '48, 60, 64' : '255, 255, 255';
      const accentLightness = lightTheme ? 36 : 78;
      // 冲击波：一圈向外扩散并淡出的光环
      for (let i = bursts.length - 1; i >= 0; i--) {
        const burst = bursts[i];
        burst.p = (time - burst.t) / 800;
        if (burst.p >= 1) { bursts.splice(i, 1); continue; }
        burst.radius = 16 + Math.max(0, burst.p) * 320;
        ctx.beginPath();
        ctx.arc(burst.x, burst.y, burst.radius, 0, TAU);
        ctx.strokeStyle = 'hsla(' + hue + ', 90%, ' + accentLightness + '%, ' + ((1 - burst.p) * .4).toFixed(3) + ')';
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
          p.ex += dx / dist * force * delta;
          p.ey += dy / dist * force * delta;
        }
        // 被冲击波推开
        for (const burst of bursts) {
          const bx = p.x - burst.x, by = p.y - burst.y, dist = Math.sqrt(bx * bx + by * by) || 1;
          if (Math.abs(dist - burst.radius) < 40) {
            const force = (1 - burst.p) * 1.2;
            p.ex += bx / dist * force * delta;
            p.ey += by / dist * force * delta;
          }
        }
        p.ex *= Math.pow(.92, delta);
        p.ey *= Math.pow(.92, delta);
        p.x += (p.vx + p.ex) * delta;
        p.y += (p.vy + p.ey) * delta;
        if (p.x < -10) p.x = w + 10; else if (p.x > w + 10) p.x = -10;
        if (p.y < -10) p.y = h + 10; else if (p.y > h + 10) p.y = -10;

        for (let j = i + 1; motionMode !== 'light' && j < list.length; j++) {
          const q = list[j];
          const gap = (p.x - q.x) * (p.x - q.x) + (p.y - q.y) * (p.y - q.y);
          if (gap > LINK) continue;
          ctx.strokeStyle = 'rgba(' + ink + ', ' + ((1 - gap / LINK) * .13).toFixed(3) + ')';
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          ctx.stroke();
        }
        if (near < REACH) {
          ctx.strokeStyle = 'hsla(' + hue + ', 90%, ' + accentLightness + '%, ' + ((1 - near / REACH) * .5).toFixed(3) + ')';
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(pointer.x, pointer.y);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(' + ink + ', ' + p.a.toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, TAU);
        ctx.fill();
      }
    }

    return {
      resize: resize,
      draw: draw,
      clear: function () { ctx.clearRect(0, 0, w, h); lastTime = 0; bursts = []; },
      resetTime: function () { lastTime = 0; },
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
    let raf = 0;
    let queued = false;
    let parX = 0, parY = 0;
    let lastTime = 0;
    let lastDraw = 0;
    let tilted = null;   // 当前被倾斜的卡片
    let pulled = null;   // 当前被磁吸的按钮
    let lit = null;      // 当前指针所在的追光控件

    /** 让倾斜的卡片、被吸住的按钮回到原位 */
    function release() {
      if (tilted) {
        ['--rx', '--ry', '--lx', '--ly'].forEach((name) => tilted.style.removeProperty(name));
      }
      if (pulled) { pulled.style.removeProperty('--tx'); pulled.style.removeProperty('--ty'); }
      if (lit) { lit.style.removeProperty('--lx'); lit.style.removeProperty('--ly'); }
      tilted = pulled = lit = null;
    }

    /** 光标移动或页面滚动后，在下一帧统一更新各处的光标坐标 */
    function paint() {
      queued = false;
      if (!fxOn || !pointer.inside || overlayActive || activeThemeTransition) return;
      // 先读取所有位置，再统一写入
      const glowBox = lit && lit.getBoundingClientRect();
      const tiltBox = tilted && tilted.getBoundingClientRect();
      const pullBox = pulled && pulled.getBoundingClientRect();
      if (glowBox && glowBox.bottom > 0 && glowBox.top < window.innerHeight) {
        lit.style.setProperty('--lx', (pointer.x - glowBox.left).toFixed(1) + 'px');
        lit.style.setProperty('--ly', (pointer.y - glowBox.top).toFixed(1) + 'px');
      }
      if (tiltBox && tiltBox.bottom > 0 && tiltBox.top < window.innerHeight) {
        const px = Math.max(-.5, Math.min(.5, (pointer.x - tiltBox.left) / tiltBox.width - .5));
        const py = Math.max(-.5, Math.min(.5, (pointer.y - tiltBox.top) / tiltBox.height - .5));
        tilted.style.setProperty('--lx', (pointer.x - tiltBox.left).toFixed(1) + 'px');
        tilted.style.setProperty('--ly', (pointer.y - tiltBox.top).toFixed(1) + 'px');
        tilted.style.setProperty('--rx', (py * -12).toFixed(2) + 'deg');
        tilted.style.setProperty('--ry', (px * 9).toFixed(2) + 'deg');
      }
      if (pullBox) {
        pulled.style.setProperty('--tx', ((pointer.x - pullBox.left - pullBox.width / 2) * .35).toFixed(1) + 'px');
        pulled.style.setProperty('--ty', ((pointer.y - pullBox.top - pullBox.height / 2) * .35).toFixed(1) + 'px');
      }
    }

    function queue() {
      if (queued || !fxOn || overlayActive || (!tilted && !pulled && !lit)) return;
      queued = true;
      requestAnimationFrame(paint);
    }

    /** 每帧：背景与时钟的视差缓动，以及粒子绘制 */
    function loop(time) {
      raf = requestAnimationFrame(loop);
      if (activeThemeTransition) { lastTime = time; return; }
      const interval = 1000 / 60;
      if (lastDraw && time - lastDraw < interval - .5) return;
      lastDraw = time - ((time - (lastDraw || time)) % interval);
      const delta = lastTime ? Math.min(3, (time - lastTime) / (1000 / 60)) : 1;
      const ease = 1 - Math.pow(.94, delta);
      lastTime = time;
      if (finePointer.matches) {
        const strength = motionMode === 'light' ? .3 : 1;
        const tx = pointer.inside ? (Math.max(0, Math.min(1, pointer.x / window.innerWidth)) - .5) * -28 * strength : 0;
        const ty = pointer.inside ? (Math.max(0, Math.min(1, pointer.y / window.innerHeight)) - .5) * -18 * strength : 0;
        if (Math.abs(tx - parX) > .05 || Math.abs(ty - parY) > .05) {
          parX += (tx - parX) * ease;
          parY += (ty - parY) * ease;
          bg.style.setProperty('--par-x', parX.toFixed(2) + 'px');
          bg.style.setProperty('--par-y', parY.toFixed(2) + 'px');
          // 时钟向相反方向微移，与背景拉开前后层次
          heroTime.style.setProperty('--px', (parX * -.5).toFixed(2) + 'px');
          heroTime.style.setProperty('--py', (parY * -.5).toFixed(2) + 'px');
        }
      }
      if (!document.documentElement.classList.contains('is-scrolling')) particles.draw(time);
      else particles.resetTime();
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
      pointer.inside = true;
      queue();
    }, { passive: true });

    document.addEventListener('pointerover', (e) => {
      if (!fxOn || overlayActive || !finePointer.matches || !(e.target instanceof Element)) return;
      const card = e.target.closest('.card:not([aria-disabled="true"])');
      const magnet = e.target.closest('[data-magnetic]');
      const glow = e.target.closest('[data-glow]');
      if (card !== tilted || magnet !== pulled || glow !== lit) {
        release();
        tilted = card;
        pulled = magnet;
        lit = glow;
      }
      queue();
    });

    document.documentElement.addEventListener('pointerleave', () => {
      pointer.inside = false;
      release();
    });

    document.addEventListener('pointerdown', (e) => {
      if (!motionEnabled() || !(e.target instanceof Element)) return;
      const target = e.target.closest('.card:not([aria-disabled="true"]), .btn');
      if (target) ripple(target, e);
      if (fxOn && !overlayActive) particles.burst(e.clientX, e.clientY);
    });

    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', () => {
      pointer.inside = false;
      if (fxOn) particles.resize();
    });

    return {
      /** 开启或关闭全部动态特效；系统要求减少动态效果时始终关闭 */
      set: function (on) {
        fxOn = on && motionEnabled() && !document.hidden;
        document.documentElement.dataset.fx = fxOn ? 'on' : 'off';
        cancelAnimationFrame(raf);
        lastTime = lastDraw = 0;
        particles.resetTime();
        if (fxOn) {
          particles.resize();
          if (overlayActive) particles.draw(performance.now());
          else raf = requestAnimationFrame(loop);
          return;
        }
        release();
        particles.clear();
        parX = parY = 0;
        ['--par-x', '--par-y'].forEach((name) => bg.style.removeProperty(name));
        ['--px', '--py'].forEach((name) => heroTime.style.removeProperty(name));
      },
      pause: function (paused) {
        cancelAnimationFrame(raf);
        lastTime = lastDraw = 0;
        particles.resetTime();
        if (!paused && fxOn) raf = requestAnimationFrame(loop);
      }
    };
  })();

  /** 弹窗遮罩下保留画布最后一帧，关闭后再恢复环境动态。 */
  function setOverlay(open) {
    overlayActive = open;
    if (open) document.documentElement.dataset.overlay = 'true';
    else delete document.documentElement.dataset.overlay;
    ambient.pause(open);
    fx.pause(open);
  }

  /** 同步用户档位、系统减弱动态偏好及展示层事件。 */
  function applyMotion() {
    motionMode = settings.motion;
    document.documentElement.dataset.motionMode = reduceMotion.matches ? 'still' : motionMode;
    settings.fx = motionMode !== 'still';
    $('motionMode').value = motionMode;
    $('fxToggle').checked = settings.fx;
    fx.set(settings.fx);
    if (settings.ambient) ambient.start(); else ambient.stop();
    if (!motionEnabled()) {
      if (activeThemeTransition) activeThemeTransition.finish();
      if (revealer) revealer.disconnect();
      content.querySelectorAll('.reveal').forEach((el) => el.classList.add('is-in'));
      if (searchAnimation) searchAnimation.cancel();
    }
    document.dispatchEvent(new CustomEvent('tab:motion', { detail: { mode: motionMode, reduced: reduceMotion.matches } }));
  }

  // ============================================================
  // 时钟与问候语
  // ============================================================

  /** 更新时钟：只有变化的那一位数字滚动切换；首次显示时各位依次滚入 */
  function setClock(text) {
    const clock = $('clock');
    clock.dateTime = text;
    clock.setAttribute('aria-label', '本地时间 ' + text);
    const first = !clock.querySelector('.digit');
    if (first) clock.textContent = '';
    Array.from(text).forEach((ch, i) => {
      let cell = clock.children[i];
      if (!cell) {
        cell = document.createElement('span');
        cell.className = 'digit';
        cell.setAttribute('aria-hidden', 'true');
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
      if (!motionEnabled()) {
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
    title.textContent = first && motionEnabled() ? '' : text;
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
    const offset = -now.getTimezoneOffset();
    $('clockZone').textContent = 'UTC' + (offset >= 0 ? '+' : '−') + String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0') + ':' + String(Math.abs(offset) % 60).padStart(2, '0');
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
    if (open && !drawerMedia.matches) return;
    if (sidebar.classList.contains('is-open') === open) return;
    if (open) {
      drawerReturn = document.activeElement instanceof HTMLElement ? document.activeElement : menuToggle;
      drawerOverflow = document.documentElement.style.overflow;
    }
    sidebar.classList.toggle('is-open', open);
    sidebar.inert = !open && drawerMedia.matches;
    scrim.hidden = !open;
    menuToggle.setAttribute('aria-expanded', String(open));
    $('main').inert = open;
    document.documentElement.style.overflow = open ? 'hidden' : drawerOverflow;
    if (open) {
      sidebar.setAttribute('role', 'dialog');
      sidebar.setAttribute('aria-modal', 'true');
      $('sidebarClose').focus();
    } else {
      sidebar.removeAttribute('role');
      sidebar.removeAttribute('aria-modal');
      const target = drawerReturn && drawerReturn.isConnected && drawerReturn.getClientRects().length ? drawerReturn : $('main');
      target.focus({ preventScroll: true });
      drawerReturn = null;
    }
  }

  /** 点击面板以外的遮罩区域或按 Esc 时，带动画关闭面板 */
  function closeOnBackdrop(dialog) {
    dialog.addEventListener('close', () => {
      if (!searchDialog.open && !settingsDialog.open) setOverlay(false);
    });
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) closeDialog(dialog);
    });
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      if (dialog === searchDialog && searchComposing) return;
      closeDialog(dialog);
    });
  }

  function bind() {
    document.addEventListener('tab:navigate', (e) => {
      if (root && e.detail && typeof e.detail.path === 'string') navigate(e.detail.path);
    });
    document.addEventListener('tab:search', (e) => openSearch(e.detail && e.detail.trigger));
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
    sidebar.inert = drawerMedia.matches;
    drawerMedia.addEventListener('change', () => {
      if (!drawerMedia.matches) setDrawer(false);
      sidebar.inert = drawerMedia.matches && !sidebar.classList.contains('is-open');
    });

    $('importBtn').addEventListener('click', () => $('importInput').click());
    $('importInput').addEventListener('change', (e) => {
      importFile(e.target.files[0]);
      e.target.value = '';
    });

    // 搜索
    $('searchOpen').addEventListener('click', (e) => openSearch(e.currentTarget));
    searchInput.addEventListener('compositionstart', () => { searchComposing = true; });
    searchInput.addEventListener('compositionend', () => { searchComposing = false; });
    searchInput.addEventListener('input', () => {
      // 依次浮现的入场只在刚打开时播放一次，输入过程中不重复
      searchResults.classList.remove('is-fresh');
      renderResults(searchInput.value);
    });
    $('searchClear').addEventListener('click', () => {
      searchInput.value = '';
      searchResults.classList.remove('is-fresh');
      renderResults('');
      searchInput.focus();
    });
    $('searchMore').addEventListener('click', () => {
      resultLimit += MAX_RESULTS;
      renderResults(searchInput.value, true);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (searchComposing || e.isComposing || e.keyCode === 229) return;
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
      if (e.isComposing || e.keyCode === 229 || searchComposing) return;
      if (e.key === 'Tab' && sidebar.classList.contains('is-open')) {
        const focusable = Array.from(sidebar.querySelectorAll('button:not([disabled]), a[href], input, select, [tabindex="0"]'))
          .filter((el) => !el.closest('[inert]') && el.getClientRects().length);
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (first && (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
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
      if (!settingsDialog.open && !searchDialog.open) {
        settingsDialog.showModal();
        setOverlay(true);
      }
    });
    closeOnBackdrop(settingsDialog);
    // “完成”和右上角关闭按钮会提交表单，改为带动画关闭
    settingsDialog.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      closeDialog(settingsDialog);
    });
    $('fxToggle').addEventListener('change', (e) => {
      settings.motion = e.target.checked ? 'full' : 'still';
      applyMotion();
      saveSettings();
    });
    $('motionMode').addEventListener('change', (e) => {
      settings.motion = e.target.value;
      applyMotion();
      saveSettings();
    });
    reduceMotion.addEventListener('change', applyMotion);
    document.addEventListener('visibilitychange', () => {
      fx.set(settings.fx);
      if (settings.ambient) ambient.start();
    });
    $('bgFile').addEventListener('change', (e) => {
      applyFile(e.target.files[0]);
      e.target.value = '';
    });
    $('bgUrlApply').addEventListener('click', () => applyUrl(bgUrl.value));
    $('bgRandom').addEventListener('click', randomBackground);
    bgUrl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      // 阻止回车提交表单导致面板关闭
      e.preventDefault();
      applyUrl(bgUrl.value);
    });
    ['bgBlur', 'bgDim'].forEach((id) => {
      const key = id === 'bgBlur' ? 'blur' : 'dim';
      $(id).addEventListener('input', (e) => {
        settings[key] = Number(e.target.value);
        if (key === 'dim') theme.apply(theme.profile, theme.hasImage);
        applyAdjust();
      });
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

  applyMotion();
  const liquidGlass = new LiquidGlass();
  tick();
  applyAdjust();
  $('ambientToggle').checked = settings.ambient;
  bind();
  restoreBackground();
  loadBookmarks();
})();
