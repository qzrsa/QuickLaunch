'use strict';
/**
 * 快速启动 QuickLaunch · Electron 主进程
 * 负责：无边框窗口、托盘常驻、全局热键、开机自启、IPC 路由
 */

const { app, BrowserWindow, Tray, Menu, ipcMain, shell, globalShortcut, nativeImage, clipboard, dialog, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const store = require('./lib/store');
const actions = require('./lib/actions');
const scanner = require('./lib/scan');
const prune = require('./lib/prune');
const menus = require('./lib/menus');
const importer = require('./lib/importer');
const classify = require('./lib/classify');
const rulesets = require('./lib/rulesets');
const dedup = require('./lib/dedup');
const desktopwatch = require('./lib/desktopwatch');
const stash = require('./lib/stash');
const stashclean = require('./lib/stashclean');
const stashsync = require('./lib/stashsync');
const updater = require('./lib/updater');
const { imageFileToDataUrl, fileDefaultIconToDataUrl, urlIconFileToDataUrl, isImageIcon, bufferToIconDataUrl } = require('./lib/icon');
const urlsc = require('./lib/urlshortcut');
const { createUpdateService } = require('./lib/update-service');

const ROOT = path.join(__dirname, '..');
// ★ 打包后 build/ 不在 asar 里 —— 图标必须由 package.json 的 extraResources
//   落到 resources/icon.ico，否则托盘和窗口图标全是空白（之前就漏了这一步）。
const ICON = app.isPackaged
  ? path.join(process.resourcesPath, 'icon.ico')
  : path.join(ROOT, 'build', 'icon.ico');
// 兜底：万一图标文件缺失，用内嵌的 16×16 PNG，保证永远不会出现"空白图标"
const FALLBACK_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAACgUlEQVR42k2RvYtdVRRH12+fcz8mGQ3GMY4gDDIgsRjMDBaxsrSw8XMIQQv/hohgYcSUQtq0VkEckBAIEqsEIlgICVonRZp0kckw773ce88+2+I90GKXi71YPwFc+G6+3zftlXDflkcyJIVoNGAhonYoAioRLle1R4tFufzjte5An3///BNL+SBFsjoNJEQSzGfivb0ZSXDvz3VeWAMvUKdA0eBTrWWo+0blagqzOj13QyjAEHjh/G7Lu3sdUQpUgQdUKOPkqmYWXM2CrToNGJYMMEGZxOaGs3O2A8TmxsDhYUMCwgWV5KWg0FZWgDAIEGDAMMBbO4VfblUIOLtduft7x4lWRAEcVJe2mSoACAggEE2C2fHAnXunoML53WdkreMThAMr2AJy9SVsQIQIwWIevPZqz0fvjwAoev6YwfoaRBUWoJVx9gkqkJYrgUSZCm+8nnln9yQA9x/MCS9QG1RZhQYLYaUEPkEpS72jI7Hz5sje2z3u4A6753rO7YzMj0XW/2DAfNJqXyijEWXgi89azAyJ1YmLF1uyBqj6Dw6w8OVnBRw9Cz79oPLKhvHr7aeYgRn8dvsfXjotPvzYmR9DthUMGKsg05jYfHnBiX7gq28qN272jGNhmgq3bnZ8+3XQtQNnzszxaWmgENlWNZOCaUxc/3mdbB34wJMnhZTE7LihUceNnxIn15ykJWxANvS4sWYr6uhl6tNaC01yDp8mHj4cyQbjvOPF05XwTJ0yRnibLNVSH5tClxS1NqlNiYoiCIe+yfz9oPDX/ULfpmWnGpiCNllSUBV2SQAXvhz2+zZfwWNbUZOFZJHItiCFwHsSgUEkzFvjURn98g/X88G/wY1J7zcGVIcAAAAASUVORK5CYII=';
/** 取应用图标：优先磁盘文件，缺失则退到内嵌兜底，绝不返回空白 */
function appIcon() {
  let img = null;
  try { img = nativeImage.createFromPath(ICON); } catch { /* noop */ }
  if (img && !img.isEmpty()) return img;
  console.warn('[icon] 磁盘图标缺失，改用内嵌兜底图标 ·', ICON);
  try { return nativeImage.createFromDataURL(FALLBACK_ICON); } catch { return nativeImage.createEmpty(); }
}
/**
 * 给一个网址 / 协议链接（`steam://…`）找图标：
 * 扫桌面与开始菜单里的 `.url`，谁声明的 `URL=` 跟它一致，就取那条快捷方式
 * `IconFile=` 指的那张图。
 *
 * ★ 为什么不直接 `app.getFileIcon(url)` / 对 `.url` 本体取：本机实测对 `.url`
 *   和任意 `.ico` 都只回一张 32×32 的**通用**图标（多个不同文件哈希一模一样），
 *   跟 `.lnk` 不追目标是同一类坑。只有 nativeImage 直读 IconFile 才拿到真图。
 * ★ 索引懒建一次（本机 4 个目录 32 个 `.url` / 189ms）。只有"要给网址补图标"时
 *   才走到这里，绝不在启动路径上无条件扫盘。
 */
let urlIconIndex = null;
function urlIconPathFor(url) {
  if (urlIconIndex === null) {
    const dirs = urlsc.defaultScanDirs();
    try { dirs.unshift(app.getPath('desktop')); } catch { /* 拿不到就用默认的 */ }
    const list = urlsc.scanUrlShortcuts(dirs);
    urlIconIndex = urlsc.iconFileIndex(list);
    console.log(`[icon] .url 图标索引 ${urlIconIndex.size} 条（扫了 ${list.length} 个快捷方式）`);
  }
  return urlIconIndex.get(urlsc.urlKey(url)) || '';
}

/** 网址 → 图标 dataURL；找不到返回 ''（上层保持 emoji 回退） */
function iconForUrl(url, size = 128) {
  const f = urlIconPathFor(url);
  return f ? urlIconFileToDataUrl(f, size) : '';
}

/** 从网址里抠域名（小写、去端口）。不是 http(s) 开头返回 ''。 */
function urlHost(url) {
  const m = String(url || '').trim().match(/^[a-z]+:\/\/([^/?#]+)/i);
  return m ? m[1].toLowerCase().replace(/:\d+$/, '') : '';
}

/**
 * 抓网站真实 favicon → dataURL。抓不到返回 ''（上层保持 emoji 回退）。
 *
 * ★ 只在导入网址 / 补图标时走一次，**不常驻、不轮询**（符合"本机优先、就查一次"的调性）。
 * ★ 源按顺序试：`https://<host>/favicon.ico`（最通用）→ Google s2（64px，能统一兜底，国内可能不通）。
 * ★ 每个源设超时，失败换下一个；全失败就返回 ''。net.fetch 走 Chromium 网络栈，比裸 https 稳。
 */
async function fetchFaviconDataUrl(url, size = 64) {
  const host = urlHost(url);
  if (!host) return '';
  const sources = [
    `https://${host}/favicon.ico`,
    `https://www.google.com/s2/favicons?domain=${host}&sz=${size}`,
  ];
  for (const src of sources) {
    try {
      const res = await net.fetch(src, { timeout: 4000 });
      if (!res || !res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) continue;
      const d = bufferToIconDataUrl(buf, size);
      if (d) return d;
    } catch { /* 换下一个源 */ }
  }
  return '';
}

/** 存量网站项一次性补真实 favicon（rev 1，只跑一次）。
 *  抓得到就内嵌进 item.icon，抓不到保持 emoji；之后不再自动重试，避免每次启动联网。 */
const FAVICON_REV = 1;
async function migrateFavicons() {
  const cfg = store.load();
  if (!cfg || !Array.isArray(cfg.groups)) return;
  if (Number(cfg.settings.faviconRev || 0) >= FAVICON_REV) return;
  cfg.settings.faviconRev = FAVICON_REV;
  store.save(cfg);   // 先置 rev，避免重复跑（这次抓不到也不再重试）

  const targets = [];
  for (const g of cfg.groups) {
    for (const it of (g.items || [])) {
      if (it && it.type === 'url' && it.path && !isImageIcon(it.icon)) targets.push(it);
    }
  }
  if (!targets.length) return;

  let cursor = 0;
  let done = 0;
  const worker = async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= targets.length) return;
      const d = await fetchFaviconDataUrl(targets[idx].path, 64);
      if (d) { targets[idx].icon = d; done++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
  if (done) {
    store.save(cfg);
    try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
    console.log(`[favicon] 已补 ${done}/${targets.length} 个网站真实图标`);
  }
}

const START_HIDDEN = process.argv.includes('--hidden');
const SHOT_ARG = process.argv.find(a => a.startsWith('--shot'));
// 开发期自检：--shot[=文件名] 以 0 透明度显示窗口、截取渲染画面后自动退出
const SHOT = !app.isPackaged && SHOT_ARG ? (SHOT_ARG.split('=')[1] || 'page.png') : null;
// --shot 的伴生开关：配合 --shot 使用，让渲染层显示「最大化/还原」中的还原图标
const WIN_STATE_DEMO = !!SHOT && process.argv.includes('--winstate-max');
// 开发期自检：--menu-probe 不真正弹菜单，只校验渲染层传来的右键载荷是否完整
const MENU_PROBE = process.argv.includes('--menu-probe');
// 开发期自检：--import-probe 合成一次拖放，验证拖入导入链路（不写入配置）
const IMPORT_PROBE = process.argv.includes('--import-probe');
// 开发期自检：--drag-probe 合成一次长按拖动，验证排序与垃圾桶删除（默认不写入配置）
// --drag-probe=real 会真的写盘（只写 dev 的 .tmpdata/userData，用于端到端验证）
const DRAG_PROBE_ARG = process.argv.find(a => a.startsWith('--drag-probe'));
const DRAG_PROBE = !!DRAG_PROBE_ARG;
const DRAG_PROBE_REAL = DRAG_PROBE_ARG === '--drag-probe=real';
// 开发期自检：--group-probe 合成「新建分组 → 重名拦截 → 删除分组」，验证侧栏增删链路（会写 dev 配置）
const GROUP_PROBE = process.argv.includes('--group-probe');
// 开发期自检：--info-probe 打开「关于」窗口 + 设置面板，打印运行环境信息并各截一张图
// （验的是数据目录落在哪、四种运行形态标签对不对、状态行文案、设置里已无环境块）
const INFO_PROBE = process.argv.includes('--info-probe');
// 开发期自检：--rail-probe 灌一大堆分组，量侧栏几何（溢出/滚动条/底部栏/新建分组是否可见）
// （只在内存里改 groups，不写盘）
const RAIL_PROBE = process.argv.includes('--rail-probe');
// 开发期自检：--select-probe 验「启动分组设置」+「多选编辑模式」整条链路（会写 dev 配置）
const SELECT_PROBE = process.argv.includes('--select-probe');
// 开发期自检：--second-probe 让本实例等一个「第二个实例」，验证单实例交接时的提示
// （配合再启动一次 `electron .` 即可；本实例保持 opacity:0，不打扰用户）
const SECOND_PROBE = process.argv.includes('--second-probe');
// 开发期自检：--update-probe 用**完全离线**的假更新源把「检查 → 发现新版本 → 下载 → 已就绪」
// 整条界面链路跑一遍并逐状态截图（真去 GitHub 拉一次的话，没网/没发清单都会让探针失去意义）
const UPDATE_PROBE = !app.isPackaged && process.argv.includes('--update-probe');
// 开发期自检：--perf-probe 灌 100~2000 个启动项（只在内存，不写盘），量全量重绘 /
// 逐字输入 / 滚动的主线程耗时，并原地注入 content-visibility 做同一次运行的 A/B 对照
const PERF_PROBE = process.argv.includes('--perf-probe');
// 开发期自检：--drop-probe 用 CDP 的 Input.dispatchDragEvent 合成一次**真文件拖放**
// （带 files，走的是和资源管理器拖过来一模一样的链路）。
// 为什么不能只靠 --import-probe：那个是渲染层自己捏 DataTransfer + uri-list，
// 根本碰不到 webUtils.getPathForFile() 那一段 —— 而"拖图标进来没反应"恰恰最可能坏在那里。
const DROP_PROBE = !app.isPackaged && process.argv.includes('--drop-probe');
// 开发期自检：--stash-probe 打开设置、滚到「桌面收纳」，打印 info 并截图。
// ★ 只读：绝不点「收纳」，桌面上的真图标一个都不动。
const STASH_PROBE = !app.isPackaged && process.argv.includes('--stash-probe');
// 开发期自检：--sync-probe 对账真实桌面 + 公共桌面 + 收纳目录，打印「还有几项没识别」后退出。
// ★ 只读：一个文件都不动，也不写配置。
const SYNC_PROBE = !app.isPackaged && process.argv.includes('--sync-probe');
// 开发期自检：--dup-probe 跑一遍「清理重复项」的扫描，打印每组"留哪条 / 删哪条"后退出。
// ★ 只读：只打印，不删任何项。
const DUP_PROBE = !app.isPackaged && process.argv.includes('--dup-probe');
if (STASH_PROBE) {
  // 造一个假桌面（含一个文件夹、一个 txt、一个 .url、一个 desktop.ini 当干扰），
  // 探针全程在这个目录上跑 —— 用户真实桌面上的图标一个都不动。
  try {
    const base = path.join(ROOT, '.tmpdata', 'stash-probe');
    fs.rmSync(base, { recursive: true, force: true });
    const desk = path.join(base, 'desktop');
    fs.mkdirSync(path.join(desk, '一个文件夹'), { recursive: true });
    fs.writeFileSync(path.join(desk, '一个文件夹', 'inner.txt'), 'inner', 'utf8');
    fs.writeFileSync(path.join(desk, '我的报告.txt'), 'hello', 'utf8');
    fs.writeFileSync(path.join(desk, '示例网址.url'), '[InternetShortcut]\r\nURL=https://example.com/\r\n', 'utf8');
    fs.writeFileSync(path.join(desk, 'desktop.ini'), '', 'utf8');
    // 收纳目录里先放一个"启动器不知道"的条目 —— 用来验证「同步收纳文件夹」真的能认出来
    // （就像用户手动往文件夹里丢东西，或者更早版本搬进去的那些）
    const sdir = path.join(base, 'stash');
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, '游离的旧文件.txt'), 'orphan', 'utf8');
    // 假的公共桌面：一个"启动器不知道"的网址 —— 验证"桌面来源"那一支（导入到分类组、
    // 不塞进「桌面收纳」、也**不记 stashIds**，否则下一次「还原」会把它误删）
    const pub = path.join(base, 'public');
    fs.mkdirSync(pub, { recursive: true });
    fs.writeFileSync(path.join(pub, '公共桌面的示例.url'), '[InternetShortcut]\r\nURL=https://example.org/\r\n', 'utf8');
    process.env.QL_DESKTOP_DIR = desk;
    process.env.QL_STASH_DIR = sdir;
    process.env.QL_PUBLIC_DESKTOP_DIR = pub;
    // 一次性配置目录（见 setupDataDir 里的说明）—— 探针改的是它，不是开发/生产配置
    fs.mkdirSync(path.join(base, 'userData'), { recursive: true });
  } catch (e) {
    console.warn('[stash-probe] 造测试桌面失败：', e.message);
  }
}

// ★ 任何自检都不许联网：探针必须可重复、可离线。一次真实请求就会让它变成"看运气"。
//   所以启动时的静默检查只在**没有**任何探针时才会跑。
// ★★ 加新探针时把这个常量一起改 —— 漏了的话新探针会带上一次不确定的网络请求。
const ANY_PROBE = !!SHOT || MENU_PROBE || IMPORT_PROBE || DRAG_PROBE || GROUP_PROBE
  || INFO_PROBE || RAIL_PROBE || SELECT_PROBE || SECOND_PROBE || UPDATE_PROBE || PERF_PROBE
  || DROP_PROBE || STASH_PROBE || SYNC_PROBE || DUP_PROBE;

/** 启动后多久才去静默检查更新。★ 刻意晚一点：启动那一刻最该做的事是把窗口画出来，
 *  而不是抢带宽；而且更新是"知道了就行"的信息，晚 8 秒没有任何损失。 */
const START_CHECK_DELAY_MS = 8000;

function probeMenu(kind, payload, tpl) {
  const acts = tpl.filter(i => typeof i.click === 'function').map(i => i.click());
  console.log(`[menu-probe] ${kind} 载荷=${JSON.stringify(payload)} 动作=[${acts.join(',')}]`);
  return null;
}

/**
 * 造几条尽量真实的拖放样例：家目录、当前 exe、一个真实 .lnk、一个真实 .url、一个网址。
 * ★ `.url`（Steam / 游戏平台快捷方式）必须带上 —— 它的解析完全独立于 `.lnk`
 *   （读 URL= / IconFile=），漏了就等于这块没验过。
 */
function probeSamplePaths() {
  const paths = [];
  const urls = ['https://github.com/qzrsa'];
  try { paths.push(app.getPath('home')); } catch { /* noop */ }
  paths.push(process.execPath);

  const roots = [process.env.ProgramData, process.env.APPDATA]
    .filter(Boolean)
    .map(d => path.join(d, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));

  outer:
  for (const r of roots) {
    const stack = [[r, 1]];
    while (stack.length) {
      const [d, depth] = stack.pop();
      if (depth > 4) continue;
      let es = [];
      try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const e of es) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) stack.push([f, depth + 1]);
        else if (e.name.toLowerCase().endsWith('.lnk')) { paths.push(f); break outer; }
      }
    }
  }

  // 再捞一个桌面的 `.url`（本机 11 个游戏快捷方式都长这样）
  try {
    const desk = app.getPath('desktop');
    const hit = fs.readdirSync(desk).find(n => /\.url$/i.test(n));
    if (hit) paths.push(path.join(desk, hit));
  } catch { /* 没有桌面或没有 .url 就算了 */ }

  return { paths, urls };
}

let win = null;
let tray = null;
let quitting = false;
let hotkeyFail = '';
let lastBounds = null;

/* ------------------------------------------------------------ 拖入探针 */

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * 用 CDP 合成一次真实的「从外面拖文件进来」：
 * Input.dispatchDragEvent 带 files 时，Chromium 会造出和资源管理器拖放一样的
 * DataTransfer（types=['Files'] + 真正的 File 对象），所以 webUtils.getPathForFile()
 * 那一段才真的被走到。合成 uri-list 的 --import-probe 覆盖不到这里。
 *
 * 探针自己负责**不污染配置**：先把 config.json 原文存一份，跑完原样写回去。
 */
async function runDropProbe() {
  const samples = probeSamplePaths();
  const files = samples.paths.filter(p => /\.lnk$/i.test(p));
  if (!files.length) {
    console.log('[drop-probe] 没找到可拖的 .lnk，跳过');
    return;
  }

  // 渲染层到底有没有 webUtils（Electron 32 起 File.path 被删，只能靠它）
  const cap = await win.webContents.executeJavaScript(
    '({ canResolvePath: !!(window.ql && window.ql.canResolvePath) })');
  console.log('[drop-probe] 渲染层 canResolvePath =', cap.canResolvePath);

  const cfgFile = store.configFile();
  const countItems = raw => JSON.parse(raw).groups.reduce((n, g) => n + (g.items || []).length, 0);

  const dbg = win.webContents.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  const b = win.getContentBounds();

  // ★ 三个落点分别验：网格中间、顶栏（-webkit-app-region: drag 那块）、左侧分组栏。
  //   顶栏被系统当成"标题栏"时，drop 会被吃在非客户区 —— 用户很自然会往那儿拖。
  const points = [
    { name: '网格中间', x: Math.round(b.width / 2), y: Math.round(b.height / 2) },
    { name: '顶栏', x: Math.round(b.width / 2), y: 18 },
    { name: '侧栏分组', x: 70, y: Math.round(b.height / 2) },
  ];

  for (const pt of points) {
    const before = fs.readFileSync(cfgFile, 'utf8');
    const n0 = countItems(before);
    const data = { items: [], files, dragOperationsMask: 1 };
    const step = type => dbg.sendCommand('Input.dispatchDragEvent', { type, x: pt.x, y: pt.y, data });
    await step('dragEnter');
    await sleep(350);
    const veil = await win.webContents.executeJavaScript(
      `(() => { const v = document.getElementById('dropVeil'); return v ? !v.hidden : 'no-el'; })()`);
    await step('dragOver');
    await sleep(250);
    await step('drop');
    await sleep(2200);
    const n1 = countItems(fs.readFileSync(cfgFile, 'utf8'));
    console.log(`[drop-probe] ${pt.name}(${pt.x},${pt.y}) 遮罩=${veil} 新增=${n1 - n0}`
      + (n1 > n0 ? ' ✅' : ' ❌'));
    fs.writeFileSync(cfgFile, before, 'utf8');    // 探针不改用户配置
    try { win.webContents.send('ql:config-changed'); } catch { /* noop */ }
    await sleep(400);
  }

  try { dbg.detach(); } catch { /* noop */ }
}


/* ------------------------------------------------------------ 数据目录
 * 打包后把 Electron 的 userData 放到**程序自己所在目录**：
 *   安装版 → 安装目录、绿色版 → 运行目录、便携版 → 便携版 exe 所在目录。
 * 决策与回落逻辑都在 src/lib/datadir.js（可离线单测），这里只负责把
 * Electron 的实际路径喂进去、把结果落到 app.setPath。
 * 开发态仍旧放项目内 .tmpdata/userData：一是别污染真实配置，二是 %APPDATA% 在受限
 * 环境下不可写会导致单实例锁创建失败而直接退出（见铁律二）。 */
const datadir = require('./lib/datadir');

/** 程序所在目录。便携版必须优先用 PORTABLE_EXECUTABLE_DIR，
 *  否则拿到的是临时解包目录 —— 数据会跟着临时目录一起被删。 */
function programDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) return process.env.PORTABLE_EXECUTABLE_DIR;
  try { return path.dirname(app.getPath('exe')); } catch { return path.dirname(process.execPath); }
}

/** 数据目录的落点与原因，ql:info 会原样吐给设置面板 */
let dataLocation = { dir: '', inProgramDir: false, note: '' };

function setupDataDir() {
  let legacy = '';
  try { legacy = app.getPath('userData'); } catch { /* noop */ }   // 必须在 setPath 之前取

  dataLocation = datadir.resolveDataDir({
    isPackaged: app.isPackaged,
    // ★★ --stash-probe 要跑一次真实的「收纳 → 还原」，而还原会按 `settings.stashIds`
    //   把**所有**那次收纳收进来的启动项全撤掉。拿开发配置（.tmpdata/userData）去跑，
    //   就等于把用户真实的「桌面收纳」分组清空 —— 探针必须自带一份一次性配置。
    devDataDir: path.join(ROOT, '.tmpdata', STASH_PROBE ? 'stash-probe/userData' : 'userData'),
    legacyDir: legacy,
    programDir: programDir(),
  });

  if (dataLocation.inProgramDir) {
    try { fs.mkdirSync(dataLocation.dir, { recursive: true }); } catch { /* noop */ }
    if (datadir.migrateLegacyConfig(dataLocation.dir, legacy)) {
      console.log('[data] 已把旧配置迁到程序目录:', path.join(legacy, 'config.json'), '->', dataLocation.dir);
    }
  } else if (app.isPackaged) {
    console.warn('[data] 数据未落在程序目录 ·', dataLocation.note, '· 实际 =', dataLocation.dir);
  }

  try { app.setPath('userData', dataLocation.dir); } catch (e) {
    console.error('[data] setPath 失败，改用系统默认目录:', e.message);
    dataLocation = { dir: legacy, inProgramDir: false, note: 'setPath 失败，已回落到系统目录' };
  }
}

setupDataDir();

/** 运行形态：给设置面板显示用。安装版靠程序目录里有没有卸载器来认。 */
function appForm() {
  if (!app.isPackaged) return 'dev';
  if (process.env.PORTABLE_EXECUTABLE_DIR) return 'portable';
  try {
    const hasUninstaller = fs.readdirSync(programDir())
      .some(n => /^Uninstall.*\.exe$/i.test(n));
    return hasUninstaller ? 'installed' : 'green';
  } catch { return 'green'; }
}

/* ---------------------------------------------------- 路径与自启 */

function launcherExePath() {
  // 便携版：PORTABLE_EXECUTABLE_FILE 指向原始 exe，而非临时解包目录
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

function applyAutostart(enabled) {
  // ★★ dev 模式绝不能注册开机自启：`process.execPath` 是
  //   `node_modules\electron\dist\electron.exe`，注册出去等于「每次开机弹一个测试实例」。
  //   这条真踩过一次 —— 注册表 HKCU\...\Run 里多出
  //   `electron.app.Electron = "…\node_modules\electron\dist\electron.exe" --hidden`，
  //   而正常安装版那条叫 `electron.app.QuickLaunch`，两条并存不看路径根本分不出来。
  if (!app.isPackaged) return { ok: false, msg: '开发模式不改开机自启（会注册到 electron.exe）', dev: true };
  try {
    const target = launcherExePath();
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: target,
      args: ['--hidden'],
    });
    return { ok: true, path: target };
  } catch (e) {
    return { ok: false, msg: e.message };
  }
}

function autostartState() {
  try {
    const s = app.getLoginItemSettings({ path: launcherExePath(), args: ['--hidden'] });
    return !!s.openAtLogin;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------- 右键「发送到」 */

/** 发送到菜单里那条快捷方式的名字（不含 .lnk）。用户原话「发送到快捷启动」。 */
const SENDTO_NAME = '快捷启动';

function sendToLinkPath() {
  // 用户级 SendTo，不需要管理员权限；系统级在 ProgramData 下要提权，不用。
  return path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'SendTo', SENDTO_NAME + '.lnk');
}

/**
 * 创建「发送到」快捷方式。走 PowerShell WScript.Shell COM，参数 base64 内联，
 * 避免目标路径里的中文 / 空格 / 引号被代码页或转义搞坏（与 importer 读 .lnk 同思路）。
 * @returns {Promise<{ok:boolean, msg?:string, path:string, target?:string}>}
 */
function createSendToLink(lnkPath, target) {
  return new Promise(resolve => {
    const payload = JSON.stringify({ lnk: lnkPath, target });
    const b64 = Buffer.from(payload, 'utf8').toString('base64');
    const script = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$ErrorActionPreference = 'Stop'",
      "$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('" + b64 + "'))",
      "$o = $p | ConvertFrom-Json",
      "$sh = New-Object -ComObject WScript.Shell",
      "$s = $sh.CreateShortcut($o.lnk)",
      "$s.TargetPath = $o.target",
      "$s.WorkingDirectory = Split-Path -Parent $o.target",
      "$s.IconLocation = ($o.target + ',0')",
      "$s.Description = '发送到快捷启动'",
      "$s.Save()",
    ].join('\n');
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    let child;
    try {
      child = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
        { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, msg: e.message, path: lnkPath, target });
    }
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* noop */ } }, 10000);
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('error', e => { clearTimeout(timer); resolve({ ok: false, msg: e.message, path: lnkPath, target }); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve(code === 0
        ? { ok: true, path: lnkPath, target }
        : { ok: false, msg: (err || `PowerShell 退出码 ${code}`).trim(), path: lnkPath, target });
    });
  });
}

/**
 * 开 / 关「右键发送到快捷启动」。开 = 在 SendTo 目录里写一条指向当前 exe 的快捷方式，
 * 关 = 删掉。★ 绿色版搬目录后 exe 路径会变，所以开启状态下每次启动都会重写指向（见 whenReady）。
 */
async function applySendTo(enabled) {
  const lnkPath = sendToLinkPath();
  // ★ dev 模式同理：会把用户 `SendTo\快捷启动.lnk` 覆盖成指向 electron.exe，
  //   实测覆盖了安装版那条（目标原本是 `D:\Program Files\QuickLaunch\QuickLaunch.exe`）。
  if (enabled && !app.isPackaged) {
    return { ok: false, msg: '开发模式不改「发送到」快捷方式（会指向 electron.exe）', dev: true, path: lnkPath };
  }
  try {
    if (!enabled) {
      try { fs.unlinkSync(lnkPath); } catch { /* 本来就没有 */ }
      return { ok: true, path: lnkPath, installed: false };
    }
    try { fs.mkdirSync(path.dirname(lnkPath), { recursive: true }); } catch { /* 目录一般都在 */ }
    const r = await createSendToLink(lnkPath, launcherExePath());
    if (!r.ok) return r;
    return { ok: true, path: lnkPath, installed: true, target: r.target };
  } catch (e) {
    return { ok: false, msg: e.message, path: lnkPath };
  }
}

/** 发送到触发的命令行参数里，哪些是文件路径、哪些是我们自己的开关。 */
function sendToPathsFromArgs(argv) {
  return (argv || []).slice(1).filter(a => !!a && !a.startsWith('--'));
}

/* ---------------------------------------------------- 智能分类 */

/** 官方分类表：放仓库 main 分支的 classify.json，改表 push 即生效，不用发版。
 *  ★ 走 raw.githubusercontent.com（不是 release 资产），因为分类规则更新频繁、不该绑版本。
 *  ★ v2.0.34：规则表改成**多表** —— 这一条只是「官方默认表」的地址；
 *    用户还能在「分类规则表」窗口里加第三方网络表 / 本地 JSON 文件，逐张启用或关闭。
 *  ★ v2.0.35：除关键词表外，还支持 **Steam 游戏库表**（{ games: { appid: 名称 } }）：
 *    体积大（全量 6 MB），单独给 16 MB 上限；启动自动刷新按 24 小时 TTL，避免每次启动都拉 6 MB。 */
const CLASSIFY_URL = 'https://raw.githubusercontent.com/qzrsa/QuickLaunch/main/classify.json';
/* ★ v2.0.36：两张预置的 Steam 表（同仓库 main 分支；规则表窗口里默认列出、默认关闭，手动启用）。
   steam-games = 游戏（appid/名字命中归「游戏」）；steam-apps = 非游戏条目（命中归「软件」）。 */
const STEAM_GAMES_URL = 'https://raw.githubusercontent.com/qzrsa/QuickLaunch/main/steam-games.json';
const STEAM_APPS_URL = 'https://raw.githubusercontent.com/qzrsa/QuickLaunch/main/steam-apps.json';
const CLASSIFY_MAX_BYTES = 256 * 1024;
const STEAM_MAX_BYTES = 16 * 1024 * 1024;
const STEAM_REFRESH_TTL = 24 * 60 * 60 * 1000;

/** 是不是 Steam 索引类表（游戏库 / 应用库）：体积大、TTL 刷新、按格式落条目。 */
function isSteamFormat(f) {
  return f === 'steam' || f === 'steam-apps';
}

// 内存里的规则（= 已启用各表按顺序合并后的结果）：先内置兜底，读到缓存/云端再替换。
let classifyRules = classify.builtinRules();

// 每张表的加载状态（只在内存里，不落配置）：{ format, version, ..., fetchedAt, error, fetchError }
const ruleTableStatus = new Map();

// 解析结果缓存（按 文件|mtime|size 命中）：Steam 6 MB 表不会每次重建都重读重解析
const tableContentCache = new Map();

function rulesDir() {
  return path.join(dataLocation.dir, 'rules');
}

/** 官方表缓存（兼容旧版 data/classify.json：新位置没有时读旧的）。 */
function classifyCachePath() {
  return path.join(rulesDir(), 'official.json');
}

function legacyClassifyCachePath() {
  return path.join(dataLocation.dir, 'classify.json');
}

function tableCachePath(id) {
  return path.join(rulesDir(), `${id}.json`);
}

/** 当前配置里的规则表列表（保证官方表在第一位、字段合法）。 */
function currentRuleTables(cfg) {
  const c = cfg || store.load();
  return rulesets.normalizeTables((c.settings || {}).ruleTables, CLASSIFY_URL);
}

/** 解析一张表文本：识别关键词表 / Steam 游戏库 / Steam 应用库，并按格式校验大小上限。 */
function parseTableText(text) {
  const bytes = Buffer.byteLength(String(text || ''), 'utf8');
  const parsed = rulesets.parseTable(text);
  if (!parsed) return { ok: false, error: '内容不是合法的规则表、Steam 游戏库或 Steam 应用库 JSON' };
  if (parsed.format === 'rules' && bytes > CLASSIFY_MAX_BYTES) {
    return { ok: false, error: '规则表超过 256 KB（可拆成多张表；Steam 游戏库/应用库上限 16 MB）' };
  }
  return { ok: true, parsed };
}

/** 读一个文件并解析成表（带 mtime+size 缓存：Steam 表不会每次重建都重读重解析）。 */
function readParsedFile(id, file, opts = {}) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { parsed: null, error: opts.notFile || '' };
    if (st.size > STEAM_MAX_BYTES) return { parsed: null, error: '文件超过 16 MB' };
    const stamp = `${file}|${st.mtimeMs}|${st.size}`;
    const hit = tableContentCache.get(id);
    if (hit && hit.stamp === stamp && hit.parsed) {
      return { parsed: hit.parsed, from: file, fetchedAt: st.mtimeMs };
    }
    const text = fs.readFileSync(file, 'utf8');
    const r = parseTableText(text);
    if (!r.ok) return { parsed: null, error: r.error };
    tableContentCache.set(id, { stamp, parsed: r.parsed });
    return { parsed: r.parsed, from: file, fetchedAt: st.mtimeMs };
  } catch {
    return { parsed: null, error: opts.missing || '' };
  }
}

/**
 * 读一张表的「可用内容」（不联网）：
 *   本地表 → 直接读原文件（读不到/不合法时退上次缓存）
 *   网络/官方表 → 读 data/rules/<id>.json 缓存；官方表还没有缓存时退回内置表
 */
function readTableContent(t) {
  if (t.kind === 'file') {
    const live = readParsedFile(t.id, t.source, { notFile: '本地路径不是文件', missing: '本地文件读取失败' });
    if (live.parsed) return live;
    const cached = readParsedFile(t.id, tableCachePath(t.id));
    if (cached.parsed) return Object.assign(cached, { error: live.error || cached.error || '' });
    return { parsed: null, error: live.error || cached.error || '本地文件还没读到过' };
  }
  const cached = readParsedFile(t.id, tableCachePath(t.id));
  if (cached.parsed) return cached;
  if (t.id === rulesets.OFFICIAL_ID) {
    const legacy = readParsedFile(t.id, legacyClassifyCachePath());
    if (legacy.parsed) return legacy;
    return { parsed: classify.builtinRules(), from: 'builtin', fetchedAt: 0 };
  }
  return { parsed: null, error: cached.error || '尚未拉取' };
}

/** 把校验通过的原文本写进缓存（Steam 游戏库原样保存，读时按格式自动识别）。 */
function writeTableCache(id, text) {
  try {
    fs.mkdirSync(rulesDir(), { recursive: true });
    fs.writeFileSync(tableCachePath(id), String(text), 'utf8');
    tableContentCache.delete(id);
    return true;
  } catch { return false; }
}

/**
 * 按当前「已启用」的规则表重建内存规则（官方表读不到缓存时用内置表兜底）。
 * ★ 禁用某张表 = 整张不读盘不解析（Steam 6 MB 表关闭后不占内存）也不参与匹配；
 *   全部关掉时只剩确定性规则（类型 / 扩展名 / 路径）。
 */
function rebuildClassifyRules(cfg) {
  const c = cfg || store.load();
  const tables = currentRuleTables(c);
  const parts = [];
  const seen = new Set();
  for (const t of tables) {
    seen.add(t.id);
    const prev = ruleTableStatus.get(t.id);
    if (!t.enabled) {
      ruleTableStatus.set(t.id, prev ? Object.assign({}, prev) : {
        format: t.format || 'rules', version: 0, groupCount: 0, termCount: 0, steamCount: 0, appCount: 0,
        dataUpdated: '', fetchedAt: 0, error: '', fetchError: '',
      });
      continue;
    }
    const r = readTableContent(t);
    const st = rulesets.statsOf(r.parsed);
    ruleTableStatus.set(t.id, {
      format: (r.parsed && r.parsed.format) || t.format || 'rules',
      version: (r.parsed && r.parsed.version) || 0,
      groupCount: st.groupCount,
      termCount: st.termCount,
      steamCount: st.steamCount || 0,
      appCount: st.appCount || 0,
      dataUpdated: (r.parsed && r.parsed.updated) || '',
      fetchedAt: r.fetchedAt || 0,
      error: r.error || '',
      fetchError: (prev && prev.fetchError) || '',
    });
    if (r.parsed) parts.push(r.parsed);
  }
  for (const id of [...ruleTableStatus.keys()]) {
    if (!seen.has(id)) ruleTableStatus.delete(id);
  }
  classifyRules = rulesets.mergeRules(parts);
  return classifyRules;
}

/** 读缓存规则表（同步，启动时用），按启用的表合并；都读不到就用内置兜底。 */
function loadClassifyRules() {
  return rebuildClassifyRules();
}

/** 拉一张网络表并写缓存。失败不覆盖旧缓存。 */
function fetchTable(t) {
  return new Promise(resolve => {
    try {
      updater.httpGetBuffer(t.source, {
        maxBytes: STEAM_MAX_BYTES, timeout: 30000, ua: 'QuickLaunch-Classify',
      }).then(buf => {
        const text = buf.toString('utf8');
        const r = parseTableText(text);
        if (!r.ok) return resolve({ ok: false, error: '拉到的' + r.error });
        writeTableCache(t.id, text);
        resolve({ ok: true, parsed: r.parsed });
      }).catch(e => resolve({ ok: false, error: (e && e.message) || '网络错误' }));
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

/**
 * 刷新规则表：传 id 只刷那一张；不传则刷所有「已启用」的表（本地表重读文件、网络表重新拉）。
 * ★ 不传 id 且非强制（启动后自动刷新）：Steam 大表按 24 小时 TTL + 本地文件跳过，
 *   避免每次启动都下载 / 复制 6 MB；手动「全部刷新 / 刷新」强制。
 * 刷新后立刻重建合并规则并返回每张表的结果（失败保留旧缓存，只记错误）。
 */
async function refreshClassifyRules(onlyId, opts = {}) {
  const cfg = store.load();
  const tables = currentRuleTables(cfg);
  let targets;
  if (onlyId) {
    targets = tables.filter(t => t.id === onlyId);
    if (!targets.length) return { ok: false, msg: '找不到这张规则表', results: [] };
  } else {
    targets = tables.filter(t => t.enabled);
    if (!opts.force) {
      const now = Date.now();
      targets = targets.filter(t => {
        if (isSteamFormat(t.format) && t.kind === 'file') return false;  // 启动时 rebuild 已直接读源文件
        if (isSteamFormat(t.format)) {
          try {
            const st = fs.statSync(tableCachePath(t.id));
            return now - st.mtimeMs >= STEAM_REFRESH_TTL;
          } catch { return true; }   // 没缓存（刚启用 / 还没拉过）→ 启动后 4 秒去拉
        }
        return true;   // 普通关键词表照旧每次启动都后台刷新
      });
    }
  }
  const results = await Promise.all(targets.map(async t => {
    if (t.kind === 'file') {
      let err = '';
      try {
        const st = fs.statSync(t.source);
        if (!st.isFile()) err = '本地路径不是文件';
        else if (st.size > STEAM_MAX_BYTES) err = '文件超过 16 MB';
        else {
          const text = fs.readFileSync(t.source, 'utf8');
          const r = parseTableText(text);
          if (!r.ok) err = r.error;
          else writeTableCache(t.id, text);
        }
      } catch (e) { err = '本地文件读取失败：' + e.message; }
      return { id: t.id, name: t.name, ok: !err, error: err };
    }
    const r = await fetchTable(t);
    return { id: t.id, name: t.name, ok: r.ok, error: r.error || '' };
  }));
  rebuildClassifyRules(cfg);
  for (const r of results) {
    const st = ruleTableStatus.get(r.id);
    if (r.ok) { if (st) st.fetchError = ''; }
    else if (st) st.fetchError = r.error;
    else ruleTableStatus.set(r.id, {
      format: '', version: 0, groupCount: 0, termCount: 0, steamCount: 0, appCount: 0, dataUpdated: '',
      fetchedAt: 0, error: '', fetchError: r.error,
    });
  }
  return { ok: true, results };
}

/** 「分类规则表」窗口用的列表数据（不联网；状态来自 rebuildClassifyRules）。 */
function rulesListPayload() {
  const cfg = store.load();
  const tables = currentRuleTables(cfg);
  let active = 0;
  let terms = 0;
  let steamGames = 0;
  let steamApps = 0;
  const list = tables.map(t => {
    const st = ruleTableStatus.get(t.id) || {};
    if (t.enabled) {
      active++;
      terms += st.termCount || 0;
      steamGames += st.steamCount || 0;
      steamApps += st.appCount || 0;
    }
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      format: t.format || 'rules',
      kindLabel: rulesets.KIND_LABEL[t.kind] || t.kind,
      source: t.source || '',
      enabled: t.enabled,
      official: t.id === rulesets.OFFICIAL_ID,
      version: st.version || 0,
      groupCount: st.groupCount || 0,
      termCount: st.termCount || 0,
      steamCount: st.steamCount || 0,
      appCount: st.appCount || 0,
      dataUpdated: st.dataUpdated || '',
      fetchedAt: st.fetchedAt || 0,
      error: t.enabled ? (st.fetchError || st.error || '') : '',
    };
  });
  const merged = classifyRules && Array.isArray(classifyRules.rules) ? classifyRules.rules : [];
  const groups = new Set(merged.map(r => r && r.group).filter(Boolean));
  return {
    ok: true,
    tables: list,
    summary: { total: list.length, active, groups: groups.size, terms, steamCount: steamGames, appCount: steamApps },
  };
}

/** 一键整理 / 桌面收纳前落一份**完整配置**备份，撤销就是把它写回去。写不出调用方整批放弃。 */
function writeConfigBackup(cfg, tag = 'classify') {
  const d = new Date();
  const p2 = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
    + `-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const dir = path.join(dataLocation.dir, 'backup');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${tag}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
  pruneConfigSnaps(tag);
  return file;
}

/** 一键整理的备份（老名字，调用方还在用）。 */
function writeClassifyBackup(cfg) {
  return writeConfigBackup(cfg, 'classify');
}

/** 同一类快照最多保留 N 份，超出按 mtime 从旧到新删（v2.0.5）。 */
const MAX_CONFIG_SNAPS = 10;
function pruneConfigSnaps(tag = 'classify') {
  const dir = path.join(dataLocation.dir, 'backup');
  const prefix = tag + '-';
  try {
    const files = fs.readdirSync(dir)
      .filter(f => f.startsWith(prefix) && f.endsWith('.json'))
      .map(f => {
        const file = path.join(dir, f);
        let mtime = 0;
        try { mtime = fs.statSync(file).mtimeMs; } catch { /* noop */ }
        return { file, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const f of files.slice(MAX_CONFIG_SNAPS)) {
      try { fs.unlinkSync(f.file); } catch { /* noop */ }
    }
  } catch { /* 目录还不存在 = 没有快照可删 */ }
}

/** 把 moves 汇总成 [{groupName,count}]（按目标组名聚合，供提示与预览用）。 */
function groupCounts(moves) {
  const m = new Map();
  for (const mv of moves) m.set(mv.toName, (m.get(mv.toName) || 0) + 1);
  return [...m.entries()].map(([groupName, count]) => ({ groupName, count }));
}

/* ---------------------------------------------------- 窗口 */

function createWindow() {
  const cfg = store.load();
  const b = cfg.settings.windowBounds || {};

  win = new BrowserWindow({
    width: b.width || 1180,
    height: b.height || 764,
    x: b.x, y: b.y,
    minWidth: 860,
    minHeight: 560,
    frame: false,
    show: false,
    backgroundColor: cfg.settings.theme === 'dark' ? '#0a0d13' : '#eef1f8',
    icon: appIcon(),
    title: '快速启动',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });

  win.loadFile(path.join(ROOT, 'renderer', 'index.html'));

  // 开发期把渲染进程日志转到终端，便于排错
  win.webContents.on('console-message', (...args) => {
    if (app.isPackaged) return;
    const d = args[0];
    const msg = (d && typeof d === 'object' && 'message' in d) ? d.message : args[2];
    const lvl = (d && typeof d === 'object' && 'level' in d) ? d.level : args[1];
    console.log(`[renderer:${lvl}] ${msg}`);
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[window] 加载失败 ${code} ${desc} ${url}`);
  });

  // 把文件拖进窗口时 Chromium 默认会导航到 file:// ，直接掐掉
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });

  // --menu-probe：加载完成后让渲染层在真实 DOM 上派发右键事件，跑完自动退出
  if (MENU_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => win.webContents.send('ql:menu-probe'), 1500);
      setTimeout(() => quitApp(), 6000);
    });
  }

  // --import-probe：合成一次拖入，验证「拖放 → 路径提取 → IPC → 分类」整条链路
  if (IMPORT_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }   // 提前隐藏，顺便给合成留时间
        win.webContents.send('ql:import-probe', probeSamplePaths());
      }, 1500);
      // 渲染层会在 dragenter 后停留 1.5s 再 drop，趁遮罩显示时截一张图
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          const out = path.join(ROOT, '.tmpdata', 'shot-drop.png');
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, img.toPNG());
          console.log('[import-probe] 遮罩截图 ->', out);
        } catch (e) { console.error('[import-probe] 截图失败:', e.message); }
        try { win.setOpacity(1); } catch { /* noop */ }
      }, 2600);
      // 渲染层要跑四个阶段（空白 / 侧栏分组 / 当前分组 / 虚拟视图），每个阶段之间留了
      // 700ms 给上一次 dryRun 的 handleDrop 收尾，9 秒不够 —— 给到 14 秒。
      setTimeout(() => quitApp(), 14000);
    });
  }

  // --drop-probe：合成一次真文件拖放，验证「拖图标进来新建」整条链路
  if (DROP_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try { win.setOpacity(0); } catch { /* noop */ }
        try { await runDropProbe(); }
        catch (e) { console.error('[drop-probe] 失败:', e && e.message); }
        setTimeout(() => quitApp(), 400);
      }, 1800);
    });
  }

  // 各探针共用的截图通道：
  // 由渲染层在准确时刻主动触发（主进程自己掐 setTimeout 会被节流/漂移）。
  // ★ 加新探针时**必须把它的名字加进这个条件**，否则 ql:probe-shot 根本没注册，
  //   渲染层会报 "No handler registered for 'ql:probe-shot'"，探针等于白跑。
  if (DRAG_PROBE || GROUP_PROBE || INFO_PROBE || RAIL_PROBE || SELECT_PROBE || SECOND_PROBE || UPDATE_PROBE || PERF_PROBE || IMPORT_PROBE || STASH_PROBE) {
    // 打包态下 ROOT 在 asar 内部，写不进去 —— 逐级找一个能写的目录，
    // 免得探针"静默失败"让人以为没问题。
    const shotBase = (() => {
      const cands = [path.join(ROOT, '.tmpdata')];
      try { cands.push(path.join(path.dirname(process.execPath), '.probe-shot')); } catch { /* noop */ }
      try { cands.push(path.join(app.getPath('temp'), 'quicklaunch-probe')); } catch { /* noop */ }
      for (const d of cands) if (datadir.ensureWritable(d)) return d;
      return app.getPath('temp');
    })();
    ipcMain.handle('ql:probe-shot', async (_e, name) => {
      try {
        /* ★★ 探针窗口平时是 opacity=0 隐身的，而**隐身窗口的 capturePage() 只会返回上一帧缓存**：
           新打开的弹窗（设置 / 关于）根本不会出现在图里 —— 照样返回 ok，看着像"界面没渲染"。
           所以拍之前必须先真亮出来，等入场动画（.26s rise）走完，拍完立刻藏回去。
           这个坑让「设置面板截图"看起来没打开"」查了半天，别删。 */
        let wasHidden = false;
        try {
          wasHidden = win.getOpacity() === 0;
          if (wasHidden) win.setOpacity(1);
        } catch { /* noop */ }
        /* ★ 不管窗口原本是隐身还是可见，都要先 invalidate() 再等一拍：
           capturePage() 取的是"已提交的帧"，DOM 刚改完（弹窗刚打开）时直接拍会拿到**上一帧**，
           第一张图里就看不见弹窗，第二张（几百毫秒后拍的）又正常 —— 极易误判成"没渲染"。 */
        try { win.webContents.invalidate(); } catch { /* noop */ }
        await new Promise(r => setTimeout(r, wasHidden ? 450 : 260));

        /* ★★ 隐身窗口的合成是懒的：刚改完 DOM 就拍，常常拿到"改之前"那一帧
           （刚打开的分区、刚切走的弹窗都可能在图里慢一拍）。这里连拍三张、隔 200ms，
           用最后一张 —— 前两张等于在逼它把积攒的帧吐出来。别嫌浪费，稳定比省 400ms 重要。 */
        let img = null;
        for (let k = 0; k < 3; k++) {
          img = await win.webContents.capturePage();
          if (k < 2) await new Promise(r => setTimeout(r, 200));
        }
        const out = path.join(shotBase, name);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, img.toPNG());
        console.log(`[probe] 截图 -> ${out}`);

        if (wasHidden) { try { win.setOpacity(0); } catch { /* noop */ } }
        return { ok: true, out };
      } catch (e) {
        console.error('[probe] 截图失败:', e.message);
        return { ok: false, msg: e.message };
      }
    });
  }

  // --info-probe：打开「关于」→ 打印运行环境 → 截图 → 关掉再开设置面板 → 截图
  if (INFO_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }
        win.webContents.send('ql:info-probe');
      }, 1200);
      setTimeout(() => quitApp(), 20000);
    });
  }

  // --second-probe：本实例隐形待命，等「第二个实例」被交接过来 → 提示 → 渲染层截图。
  // 用法：先 `electron . --second-probe`（放后台），几秒后再 `electron .` 一次。
  // showWindow() 只 show/focus，不动 opacity，所以探针窗口自始至终不可见。
  if (SECOND_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }
        console.log('[second-probe] 已就绪，等待第二个实例被启动…');
      }, 1200);
      setTimeout(() => quitApp(), 90000);
    });
  }

  // --rail-probe：灌一堆分组 → 量侧栏几何（溢出 / 滚动条 / 底部栏 / 新建分组可见性）→ 截图
  if (RAIL_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }
        win.webContents.send('ql:rail-probe');
      }, 1200);
      setTimeout(() => quitApp(), 25000);
    });
  }

  // --select-probe：验「启动分组设置」+「多选编辑模式」整条链路 → 截图
  if (SELECT_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }
        // ★ 探针期间把窗口设成不可聚焦：opacity:0 只是"看不见"，窗口仍然是
        //   可聚焦的 —— 用户在外面打字时按键会落到这个隐形窗口里（实测会打进
        //   搜索框，把列表过滤成 0 张卡，探针就"莫名其妙"全绿/全红）。
        try { win.setFocusable(false); } catch { /* noop */ }
        win.webContents.send('ql:select-probe');
      }, 1200);
      // ★ 看门狗必须比探针最坏耗时宽裕得多：这条探针有 4 次截图，每次都要
      //   等 toast 散掉 + 卡片入场动画播完（最多 ~4s），跑满约 25~30s。
      //   之前给 40s，结果两次被掐在"还原配置"之前 —— 探针结果不可信不说，
      //   dev 配置还留了污染（18 项变 14 项）。掐死前一定要吼一声。
      setTimeout(() => {
        console.error('[probe] ★ select-probe 超时 90s 仍未跑完，强制退出：'
          + '本次结果不可信，且 dev 配置可能没还原（先用 .tmpdata/cfg.snap.bak 恢复）');
        quitApp();
      }, 90000);
    });
  }

  // --group-probe：合成「新建分组 → 重名拦截 → 删除分组」
  if (GROUP_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }
        win.webContents.send('ql:group-probe');
      }, 1200);
      setTimeout(() => quitApp(), 22000);
    });
  }

  // --drag-probe：合成长按拖动，验证「长按 1.5s → 拖动 → 让位 → 排序/删除」
  if (DRAG_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }
        win.webContents.send('ql:drag-probe', { real: DRAG_PROBE_REAL });
      }, 1500);
      setTimeout(() => quitApp(), 30000);   // 兜底：探针异常时别把窗口挂死
    });
  }
  // --update-probe：用离线夹具把「检查 → 发现新版本 → 下载 → 已就绪」跑一遍并逐状态截图。
  // ★ 刻意**不**调 applyAndRestart：那会真的交接助手并退出本进程。换文件的正确性
  //   由 scripts/verify-apply.mjs 去真跑一遍，界面探针只管界面。
  if (UPDATE_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try { win.setOpacity(0); } catch { /* noop */ }
        try { win.setFocusable(false); } catch { /* noop */ }
        win.webContents.send('ql:update-probe');
      }, 1200);
      setTimeout(() => quitApp(), 60000);
    });
  }

  // --perf-probe：灌 100~2000 项量主线程耗时，并注入候选样式做 A/B。
  // 窗口保持 opacity:0 且不可聚焦：探针窗口一旦可聚焦，用户在外面打字会打进搜索框，
  // 把列表过滤掉，量出来的就不是我们要的那个场景了（select-probe 踩过）。
  if (PERF_PROBE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try { win.setOpacity(0); } catch { /* noop */ }
        try { win.setFocusable(false); } catch { /* noop */ }
        win.webContents.send('ql:perf-probe');
      }, 1200);
      // 看门狗只是兜底：渲染层探针跑完会主动 API.quit()。给 90s 是留足
      // 背景节流把 setTimeout 拖慢的余量，同时别让跑完的实例久占单实例锁。
      setTimeout(() => {
        console.error('[probe] ★ perf-probe 超时 90s 仍未跑完，强制退出：本次结果不可信');
        quitApp();
      }, 90000);
    });
  }

  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[window] 渲染进程退出:', details && details.reason);
  });

  win.once('ready-to-show', () => {
    if (!START_HIDDEN) showWindow();
  });

  if (SHOT) {
    win.once('ready-to-show', async () => {
      win.setOpacity(0);          // 对用户不可见，但 Chromium 仍在渲染
      win.show();
      await new Promise(r => setTimeout(r, 1600));
      // --shot 的伴生开关：--winstate-max 让渲染层以为窗口已最大化。
      // 直接推 ql:win-state 而不是真的 win.maximize()，这样窗口尺寸不变、
      // 截图裁剪坐标可复用，同时仍然完整走「IPC → setWinMaxIcon → CSS 类」这条真实链路。
      if (WIN_STATE_DEMO) {
        win.webContents.send('ql:win-state', { maximized: true });
        await new Promise(r => setTimeout(r, 260));
      }
      try {
        const img = await win.webContents.capturePage();
        const out = path.join(ROOT, '.tmpdata', SHOT);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, img.toPNG());
        console.log('[shot] ->', out);
      } catch (e) {
        console.error('[shot] 失败:', e.message);
      }
      setTimeout(() => quitApp(), 200);
    });
  }

  win.on('maximize', () => win.webContents.send('ql:win-state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('ql:win-state', { maximized: false }));

  const persistBounds = () => {
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    const cfg2 = store.load();
    cfg2.settings.windowBounds = win.getNormalBounds();
    try { store.save(cfg2); } catch { /* noop */ }
  };
  win.on('resize', () => { clearTimeout(lastBounds); lastBounds = setTimeout(persistBounds, 500); });
  win.on('move', () => { clearTimeout(lastBounds); lastBounds = setTimeout(persistBounds, 500); });

  win.on('close', e => {
    if (quitting) return;
    const closeAction = store.load().settings.closeAction || 'tray';
    if (closeAction === 'tray') {
      e.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => { win = null; });
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  // 留一条启动日志：窗口到底有没有真的显示出来，是"启动就静默退出 / 只进托盘"
  // 这类问题唯一能一眼看出来的信号（外面用 Win32 查 MainWindowHandle 对
  // 无边框窗口并不可靠，实测正常显示时也常常读到 0）。
  console.log('[win] 已显示窗口 isVisible=' + win.isVisible() + ' title=' + JSON.stringify(win.getTitle()));
  if (!win.webContents.isLoading()) win.webContents.send('ql:focus-search');
}

function toggleWindow() {
  if (!win) return createWindow();
  if (win.isVisible() && win.isFocused() && !win.isMinimized()) win.hide();
  else showWindow();
}

/* ---------------------------------------------------- 自更新 */

/**
 * 自更新的编排实例。**依赖全部是函数**（而不是值），这样：
 *   ① 设置改了、窗口重建了，它读到的永远是最新的；
 *   ② `--update-probe` 能整体换成一套离线夹具，其余代码一行不用改。
 * ★ 形态判断（form）走 appForm()：便携版会被 canSelfUpdate 直接判"不支持"。
 */
let svc = null;
let probeFx = null;

function probeFixture() {
  if (!probeFx) {
    const probe = require('./lib/update-probe');
    probeFx = probe.makeFixture(path.join(ROOT, '.tmpdata', 'update-probe'), probe.bumpMinor(app.getVersion()));
    console.log('[update-probe] 离线夹具已就绪 · 目标版本 v' + probeFx.manifest.version
      + ' · 程序目录 ' + probeFx.progDir);
  }
  return probeFx;
}

function createUpdateSvc() {
  const probe = UPDATE_PROBE ? require('./lib/update-probe') : null;
  svc = createUpdateService({
    version: () => app.getVersion(),
    // 探针里假装自己是绿色版，否则 canSelfUpdate('dev') 会直接判"不支持"，界面就没得看了
    form: () => (UPDATE_PROBE ? 'green' : appForm()),
    programDir: () => (UPDATE_PROBE ? probeFixture().progDir : programDir()),
    exePath: () => (UPDATE_PROBE ? path.join(probeFixture().progDir, 'QuickLaunch.exe') : launcherExePath()),
    getSettings: () => store.load().settings,
    setSettings: patch => {
      try {
        const c = store.load();
        Object.assign(c.settings, patch);
        store.save(c);
      } catch { /* 记不住不影响更新本身 */ }
    },
    send: (channel, payload) => {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    },
    quit: () => quitApp(),
    getBuffer: UPDATE_PROBE ? probe.transport(probeFixture(), { slow: true }) : undefined,
  });
  return svc;
}

/* ---------------------------------------------------- 托盘 */

function topItems(cfg, n = 10) {
  const mode = cfg.settings.trayQuick || 'top';
  if (mode === 'none') return [];
  const all = [];
  cfg.groups.forEach(g => g.items.forEach(i => all.push(i)));
  if (mode === 'favorites') return all.filter(i => i.favorite).slice(0, n);
  return all.slice().sort((a, b) => (b.useCount || 0) - (a.useCount || 0)).slice(0, n);
}

function trayImage() {
  const img = appIcon();
  return img.isEmpty() ? nativeImage.createEmpty() : img;
}

function buildTray() {
  if (!tray) return;
  const cfg = store.load();
  const quick = topItems(cfg);
  const running = !!(win && win.isVisible());

  const template = [
    {
      label: running ? '隐藏快速启动' : '显示快速启动',
      click: () => toggleWindow(),
    },
    { type: 'separator' },
  ];

  if (quick.length) {
    template.push({
      label: '快速启动',
      submenu: quick.map(i => ({
        label: `${isImageIcon(i.icon) ? '🚀' : (i.icon || '🚀')}  ${i.name}`,
        toolTip: i.path,
        click: () => runAndBump(i),
      })),
    });
    template.push({ type: 'separator' });
  }

  template.push(
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: autostartState(),
      click: mi => {
        applyAutostart(mi.checked);
        const c = store.load();
        c.settings.autostart = mi.checked;
        store.save(c);
        if (win) win.webContents.send('ql:settings-changed', c.settings);
      },
    },
    {
      label: '打开配置目录',
      click: () => shell.openPath(store.configDir()),
    },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  );

  tray.setContextMenu(Menu.buildFromTemplate(template));
  tray.setToolTip(`快速启动 · QuickLaunch${running ? '' : '（已隐藏）'}`);
}

function createTray() {
  try {
    tray = new Tray(trayImage());
  } catch (e) {
    console.error('[tray] 创建失败:', e.message);
    return;
  }
  tray.on('click', () => toggleWindow());
  tray.on('double-click', () => showWindow());
  buildTray();
}

/* ---------------------------------------------------- 热键 */

function applyHotkey(accel, enabled) {
  globalShortcut.unregisterAll();
  hotkeyFail = '';
  if (!enabled || !accel) return { ok: true, msg: '已关闭' };
  let ok = false;
  try {
    ok = globalShortcut.register(accel, () => toggleWindow());
  } catch (e) {
    hotkeyFail = e.message;
    return { ok: false, msg: '热键格式无效：' + e.message };
  }
  if (!ok) {
    hotkeyFail = '可能已被其他程序占用';
    return { ok: false, msg: `注册失败，${hotkeyFail}` };
  }
  return { ok: true, msg: `已绑定 ${accel}` };
}

/* ---------------------------------------------------- 启动并计数 */

async function runAndBump(item) {
  const res = await actions.launch(item);
  if (res.ok && item.id) {
    try {
      const cfg = store.load();
      for (const g of cfg.groups) {
        for (const i of g.items) {
          if (i.id === item.id) {
            i.useCount = (i.useCount || 0) + 1;
            i.lastUsed = Math.floor(Date.now() / 1000);
          }
        }
      }
      store.save(cfg);
      if (win && !win.isDestroyed()) win.webContents.send('ql:config-changed');
      buildTray();
    } catch { /* noop */ }
  }
  return res;
}

/* ---------------------------------------------------- 原生右键菜单 */

/**
 * 弹出原生菜单并把用户选择回传给渲染层。
 * 用 Promise 包装：菜单项点击 resolve(动作名)，菜单关闭（未选中）resolve(null)。
 */
function popupMenu(evt, template) {
  return new Promise(resolve => {
    let done = false;
    const pick = a => { if (!done) { done = true; resolve(a); } };

    // 递归包装：子菜单里的 click 也必须回传动作（否则点了没反应）
    const wrap = items => items.map(it => {
      const o = Object.assign({}, it);
      if (Array.isArray(it.submenu)) o.submenu = wrap(it.submenu);
      if (typeof it.click === 'function') {
        const fn = it.click;
        o.click = () => pick(fn());
      }
      return o;
    });

    const menu = Menu.buildFromTemplate(wrap(template));
    menu.popup({
      window: BrowserWindow.fromWebContents(evt.sender) || undefined,
      callback: () => pick(null),
    });
  });
}

/* ---------------------------------------------------- 导入落库（拖入 / 桌面同步共用）
 * 把 buildItems 的产出提图标 + 落组 + 写盘。ql:import 与桌面自动同步都走这里，
 * 避免「提图标 / 落组」这套逻辑写两份、日后漂移。 */

/** 提图标 + 落组 + 写盘。groupId=null 且智能分类开启 → 分散归类；否则整批进指定/兜底组。 */
async function finalizeImport(cfg, r, { groupId = null, emit = null, smart: forceSmart = null } = {}) {
  // 落点：groupId 失效（拖到虚拟视图 / 分组刚被删）→ 视为未指定
  if (groupId && !cfg.groups.some(x => x.id === groupId)) groupId = null;
  // ★ v2.0.33：收纳进来的项也要分类（用户要求：桌面收进来的游戏同时出现在「游戏」组），
  //   所以 importStashed 传 smart:true 强制走分类，不受「智能分类」总开关影响。
  const smart = forceSmart === null ? (cfg.settings.smartClassify !== false && !groupId) : !!forceSmart;

  const total = r.items.length;
  const progress = (phase, done) => { if (emit) emit({ phase, done, total }); };
  progress('icons', 0);
  const slots = new Array(total);
  let cursor = 0;
  let doneCount = 0;

  // 6 路并发提图标（与扫描导入同一套思路）：串行时上百项要等很久。
  // 先占好槽位再回填，顺序与候选列表严格一致。
  const worker = async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= total) return;
      const it = r.items[idx];
      const created = store.newItem(it.name, it.icon, it.type, it.path, {
        args: it.args || '', cwd: it.cwd || '', desc: it.desc || '',
      });
      // 图标：`.url` 用 IconFile 指的图片 → 网址按 URL 去桌面/开始菜单找 → 应用类提程序自带 ICO。
      // 全都失败才保持 emoji 回退（🌐 就是"没找到真图标"的兜底，不是错误）。
      if (!isImageIcon(created.icon)) {
        let d = it._iconFile ? urlIconFileToDataUrl(it._iconFile, 128) : '';
        if (!d && created.type === 'url') {
          d = iconForUrl(created.path, 128);
          if (!d) d = await fetchFaviconDataUrl(created.path, 64);
        }
        if (!d && created.type === 'app' && created.path) d = await fileDefaultIconToDataUrl(created.path, 128);
        if (d) created.icon = d;
      }
      slots[idx] = created;
      doneCount++;
      progress('icons', doneCount);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, total) }, worker));

  const ids = [];
  const classified = [];
  if (smart) {
    const bucket = store.ensureGroup(cfg, 'dropped', '拖入的快捷方式', '📥');
    const byGroup = new Map();   // groupId -> { g, items[] }
    for (const created of slots) {
      const c = classify.classifyItem(created, classifyRules);
      const g = c ? store.ensureGroupByName(cfg, c.name, c.icon) : bucket;
      let entry = byGroup.get(g.id);
      if (!entry) { entry = { g, items: [] }; byGroup.set(g.id, entry); }
      entry.items.push(created);
    }
    for (const { g, items } of byGroup.values()) {
      g.items.unshift(...items);   // 每组内部仍按原顺序插到最前，导入完立刻能看见
      for (const it of items) ids.push({ id: it.id, groupId: g.id });
      classified.push({ groupId: g.id, groupName: g.name, count: items.length });
    }
    store.save(cfg);
    progress('done', total);
    return {
      added: ids.length, ids, classified,
      groupId: classified.length === 1 ? classified[0].groupId : null,
      groupName: classified.length === 1 ? classified[0].groupName : '',
    };
  }

  // 单组：整批进指定组或兜底组
  const g = groupId ? cfg.groups.find(x => x.id === groupId) : null
    || store.ensureGroup(cfg, 'dropped', '拖入的快捷方式', '📥');
  g.items.unshift(...slots);
  const singleIds = slots.map(created => ({ id: created.id, groupId: g.id }));
  store.save(cfg);
  progress('done', total);
  return { added: singleIds.length, ids: singleIds, groupId: g.id, groupName: g.name };
}

/* ---------------------------------------------------- 桌面收纳（手动 / 桌面新增自动收）
 * 两个入口共用这一段：设置里的「收纳…」，和「桌面新增图标自动收进收纳」。
 * ★ 只搬不删、重名不覆盖、跨盘退回复制，具体规则在 lib/stash.js。 */

/** 收纳目录：设置里指定的，否则用户主目录下的「桌面收纳」。 */
function stashDirOf(cfg) {
  // 探针用：临时桌面/收纳目录，绝不碰用户真实桌面（仅非打包态认这个环境变量）
  if (!app.isPackaged && process.env.QL_STASH_DIR) return process.env.QL_STASH_DIR;
  const custom = String((cfg && cfg.settings && cfg.settings.stashDir) || '').trim();
  return custom || stash.defaultDir(app.getPath('home'));
}

function desktopDirOf() {
  if (!app.isPackaged && process.env.QL_DESKTOP_DIR) return process.env.QL_DESKTOP_DIR;
  return app.getPath('desktop');
}

/**
 * 用户桌面（可写）。收纳搬文件只能动这个 —— 公共桌面 Users 组不可写。
 * ★ dev 下 QL_DESKTOP_DIR 覆盖的目录也算"用户桌面"（探针要能搬）。
 */
function userDesktopDir() {
  return desktopDirOf();
}

/**
 * 公共桌面 `%PUBLIC%\Desktop`。
 *
 * ★★ 为什么必须单独算（v2.0.23 修的真事故）：
 *   Windows 的桌面是**两个目录合并显示**的 —— 用户桌面 + 公共桌面。
 *   用户往桌面拖了个快捷方式（实测 `C:\Users\Public\Desktop\PiuLink.lnk`），
 *   资源管理器里看得见、`C:\Users\<user>\Desktop` 里却没有，
 *   而 `app.getPath('desktop')` 只返回用户桌面 → 监控和收纳全都瞎了。
 *
 * ★ 这个目录默认只读（Users: Read & Execute），所以**能导入启动项、不能搬文件**。
 */
function sharedDesktopDir() {
  // 探针用：假的公共桌面，绝不读真实那一个（仅非打包态认这个环境变量）
  if (!app.isPackaged && process.env.QL_PUBLIC_DESKTOP_DIR) return process.env.QL_PUBLIC_DESKTOP_DIR;
  const pub = process.env.PUBLIC;
  if (!pub) return '';
  const d = path.join(pub, 'Desktop');
  try { return fs.existsSync(d) ? d : ''; } catch { return ''; }
}

/** 桌面要监控的所有目录（用户桌面 + 公共桌面，去重、只留存在的）。 */
function desktopWatchDirs() {
  const out = [];
  const add = d => { if (d && !out.includes(d)) out.push(d); };
  try { add(app.getPath('desktop')); } catch { /* 拿不到就算了 */ }
  add(sharedDesktopDir());
  if (!app.isPackaged && process.env.QL_DESKTOP_DIR) { out.length = 0; add(process.env.QL_DESKTOP_DIR); }
  return out;
}

/** 收纳进度（渲染层画进度条用）。窗口没了就什么都不做。 */
function stashProgress(p) {
  try { win?.webContents.send('ql:stash-progress', p); } catch { /* 窗口没了就算了 */ }
}

/**
 * 把一批路径收进「桌面收纳」分组（提图标 + 落组 + 记 id）。
 *
 * @param {object} opt.recordIds 是否把新项 id 记进 `settings.stashIds`。
 *   ★★ 只有**真的从收纳目录搬进来**的那些才该记（还原时按 stashIds 撤项）。
 *   「补全未识别的项」里来自桌面/公共桌面的条目不搬文件，记进去就会被下一次
 *   「还原」顺手删掉 —— 那不是它的文件。
 */
async function importStashed(cfg, paths, emit, { recordIds = true } = {}) {
  store.ensureGroup(cfg, 'stash', '桌面收纳', '🗃️', 5);
  let added = 0;
  try {
    const built = await importer.buildItems({ paths, existing: cfg.groups.flatMap(g => g.items || []) });
    if (built.items.length) {
      // 只转提图标那半边进度：finalizeImport 自己也会发一个 done，
      // 外层（收纳 / 还原）还要再发一次收尾，别让进度条收到两个 done。
      // ★★ v2.0.33：不再强制 `groupId:'stash'` —— 收纳来的东西按分类落到各自的分组
      //   （游戏→「游戏」、网址→「网站」…）；「桌面收纳」由 stashIds 渲染成镜像视图，
      //   同一份数据两个入口，与「最近使用」「收藏」同一套机制。
      const fin = await finalizeImport(cfg, built, {
        smart: true,
        emit: p => { if (emit && p.phase !== 'done') emit(p); },
      });
      added = fin.added || 0;
      // 记下这次收进来的 item id，还原桌面时据此撤掉对应的启动项
      if (recordIds) cfg.settings.stashIds = (cfg.settings.stashIds || []).concat(fin.ids.map(x => x.id));
      store.save(cfg);
    }
  } catch (e) {
    // 搬成功了但落库失败：桌面已经干净了，别把这次操作说成"失败"
    console.warn('[stash] 搬完了但导入启动项失败：', e.message);
  }
  return added;
}

/**
 * 「清理重复项」的唯一实现（IPC 与 `--dup-probe` 共用）。
 * 判据全在 lib/dedup.js；这里只负责把 `.lnk` 的目标交给它（要起子进程批量解析）。
 */
async function scanDuplicates() {
  try {
    const cfg = store.load();
    const items = dedup.collectItems(cfg.groups);
    const lnks = dedup.shortcutsToResolve(items);
    const map = lnks.length ? await importer.resolveShortcuts(lnks) : new Map();
    const r = dedup.findDuplicates(items, map);
    return {
      ok: true,
      total: r.total,
      groups: r.groups.map(g => ({
        keep: {
          id: g.keep.id, name: g.keep.name, groupName: g.keep.groupName, path: g.keep.path,
          // 名字结尾带 (2)/(3) 这类副本后缀 → 界面上标出来，用户一眼知道谁是被淘汰的副本
          copy: dedup.copySuffix(g.keep.name),
        },
        dups: g.dups.map(d => ({
          id: d.id, name: d.name, groupName: d.groupName, path: d.path, type: d.type,
          copy: dedup.copySuffix(d.name),
        })),
      })),
    };
  } catch (e) {
    return { ok: false, msg: e.message, groups: [], total: 0 };
  }
}

/**
 * 桌面（用户桌面 + 公共桌面）上**该被收走**的项。
 *
 * ★★ v2.0.25 纠正一个错误结论：以前写着"公共桌面 Users 组不可写、搬不动"，
 *   那只证明了**不能创建文件**（`Set-Content` 报 Access Denied）。实际 ACL 是：
 *   `QZRS` 对 `C:\Users\Public\Desktop` 与里面的文件都有
 *   `Delete` + `DeleteSubdirectoriesAndFiles` —— **删除是允许的，只是不能新建**。
 *   而"搬走"= 复制到收纳目录（自己的目录，可写）+ **删除源**，两条都不需要公共桌面的写权限。
 *   所以公共桌面上的图标现在**也能收进收纳**，桌面能真的清空。
 *   ★ 搬不动的那几项（个别文件 ACL 更严）会进 `failed`，由调用方退回"只导入启动项"。
 */
function stashTargets() {
  const out = [];
  for (const d of [userDesktopDir(), sharedDesktopDir()]) {
    if (!d) continue;
    for (const n of stash.plan(d, fs).names) out.push({ dir: d, name: n });
  }
  return out;
}

/**
 * 把「已经在启动器里、但不在收纳组」的项按身份认回来，挪进「桌面收纳」并补记 `stashIds`。
 *
 * ★★ 为什么需要它（v2.0.26）：用户先点过「补全未识别的项」，桌面那条**已经在某个分组里**了
 *   （比如 PiuLink 被归到「软件」）。之后点「收纳…」，文件确实搬走了，但 `importStashed`
 *   会把这条当**重复**跳过 —— 结果是桌面空了、启动器里也有它，可它**不在「桌面收纳」组**，
 *   用户去收纳组里找就找不到，观感上就是"没被收纳"。
 * ★ 身份用 `importer.keyOf`（`type|小写归一路径`，不带参数），与导入/补全侧逐字一致：
 *   先 `buildItems` 把搬走的文件解析成同一形状，再拿它的 key 去比对现有项。
 * ★ 已在收纳组的只补记 id（不重复搬）；`stashIds` 已有的不重复记。
 */
async function rehomeToStash(cfg, fromPaths) {
  const list = (fromPaths || []).filter(Boolean);
  if (!list.length) return 0;
  let built;
  try { built = await importer.buildItems({ paths: list, existing: [] }); }
  catch { return 0; }
  const want = new Set((built.items || []).map(importer.keyOf));
  if (!want.size) return 0;

  const g = store.ensureGroup(cfg, 'stash', '桌面收纳', '🗃️', 5);
  if (!Array.isArray(cfg.settings.stashIds)) cfg.settings.stashIds = [];
  const known = new Set(cfg.settings.stashIds);
  let n = 0;
  let marked = 0;   // ★ 只打标记、没挪项的那种也要落盘（见下面的 save 条件）
  for (const grp of cfg.groups) {
    if (!grp.items || !grp.items.length) continue;
    for (let i = grp.items.length - 1; i >= 0; i--) {
      const it = grp.items[i];
      if (!want.has(importer.keyOf(it))) continue;
      // ★ v2.0.33：这里的职责只剩"打来源标记"。项本身按分类留在原组（或从 stash 组挪去分类组），
      //   「桌面收纳」已改成镜像视图，不再往那个组里塞东西。
      if (grp.id === 'stash') {
        grp.items.splice(i, 1);
        const c = classify.classifyItem(it, classifyRules);
        const dst = c ? store.ensureGroupByName(cfg, c.name, c.icon)
          : store.ensureGroup(cfg, 'dropped', '拖入的快捷方式', '📥');
        if (!dst.items) dst.items = [];
        dst.items.unshift(it);
        n++;
      }
      if (!known.has(it.id)) { known.add(it.id); cfg.settings.stashIds.push(it.id); marked++; }
    }
  }
  /* ★★ 落盘条件不能只看 `n`（挪了几项）。v2.0.33 之后**绝大多数情况 `n` 都是 0** ——
     项本来就在分类组里，这次只是补个来源标记；只判 `n` 就等于把标记丢了：
     刚收纳完「桌面收纳」一栏里看不到那些"早就在启动器里"的项，要等下次启动对账才补回来。 */
  if (n || marked) store.save(cfg);
  return n;
}

/**
 * 收纳撞名判据（v2.0.30）。
 *
 * 由来：收纳是「搬家」，搬走之后卸载器就找不到那份快捷方式了（它只删桌面和开始菜单），
 * 于是卸载了软件、收纳目录里的 `.lnk` 还留着；重装后再收纳就撞名，
 * 以前一律让路成 `名字 (2).lnk`，再一轮就 `(3)`，越攒越多。
 * 实测本机 30 个带编号的副本里 0 个属于「两个真正不同的程序碰巧同名」，
 * 全部是同一程序的重复（或目标已删的死链）—— 所以撞名时该先问一句「这俩是同一个吗」。
 *
 * 判据（只对 `.lnk` / `.url` 生效，其余文件类型一律不覆盖）：
 *   ① 新旧的「目标 + 参数」完全相同 → 同一个快捷方式，顶掉旧的；
 *   ② 旧的目标**明确已删**（绝对路径 + statSync 回 ENOENT/ENOTDIR + 盘符在线）→ 卸载残留，顶掉；
 *   ③ 其余（目标不同 / 解析不出 / UWP 的 AppUserModelID）→ 让路加编号。
 * ★ 被顶掉的旧文件不删，搬到 `收纳目录\.已替换\`（名字以点开头，`shouldStash` 会跳过它）。
 *   一来守住「只搬不删」，二来事后还能翻回去看。
 */
const STASH_PARKED = '.已替换';

function stashLinkTarget(full, resolved) {
  const low = String(full || '').toLowerCase();
  if (low.endsWith('.url')) {
    const sc = urlsc.readUrlShortcut(full);
    return sc ? { target: urlsc.normalizeUrl(sc.url), args: '' } : null;
  }
  const r = resolved && resolved.get(full);
  return r && r.target ? { target: r.target, args: r.args || '' } : null;
}

/** 目标是不是「明确已经不存在了」。绝对路径 + ENOENT/ENOTDIR + 盘符在线，三条都要。 */
function targetGone(target) {
  const p = String(target || '').trim().replace(/^"|"$/g, '');
  if (!p) return false;
  if (!(path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p))) return false;   // UWP / shell 命名空间
  if (/^\\\\/.test(p)) return false;                                      // 网络位置，连不上不算没了
  const root = (p.match(/^([A-Za-z]):[\\/]/) || [])[1];
  if (root) {
    try { fs.statSync(root.toUpperCase() + ':\\'); } catch { return false; }   // 盘没接入
  }
  try { fs.statSync(p); return false; } catch (e) {
    const code = (e && e.code) || '';
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function sameLink(a, b) {
  if (!a || !b) return false;
  const na = (x) => String(x || '').replace(/\//g, '\\').replace(/\\+/g, '\\').toLowerCase().trim();
  return na(a.target) === na(b.target) && na(a.args) === na(b.args);
}

function stashParkTo(sdir, oldName, oldPath) {
  const park = path.join(sdir, STASH_PARKED);
  try {
    fs.mkdirSync(park, { recursive: true });
    const ext = path.extname(oldName);
    const base = oldName.slice(0, oldName.length - ext.length);
    let dst = path.join(park, oldName);
    if (fs.existsSync(dst)) dst = path.join(park, `${base}.${Date.now()}${ext}`);
    fs.renameSync(oldPath, dst);
    return !fs.existsSync(oldPath);
  } catch { return false; }
}

/**
 * 为一批待搬的项造好撞名判据。只有 `.lnk` 需要批量问 PowerShell，`.url` 本地同步读。
 * @returns {{canReplace:Function, onReplace:Function, names:Set<string>}}
 */
async function buildStashJudge(sdir, list) {
  const linkNames = new Set();
  const want = [];
  for (const t of list) {
    if (!/\.(lnk|url)$/i.test(t.name)) continue;      // 文本 / 图片 / exe 等，绝不覆盖
    linkNames.add(t.name);
    want.push(path.join(t.dir, t.name));
    const old = path.join(sdir, t.name);
    if (fs.existsSync(old)) want.push(old);
  }

  const lnks = want.filter(p => /\.lnk$/i.test(p) && fs.existsSync(p));
  let resolved = null;
  if (lnks.length) {
    try { resolved = await importer.resolveShortcuts(lnks); } catch { resolved = null; }
  }

  const newTarget = new Map();    // 文件名 → 新文件的 { target, args }
  for (const t of list) {
    if (!linkNames.has(t.name)) continue;
    newTarget.set(t.name, stashLinkTarget(path.join(t.dir, t.name), resolved));
  }

  const canReplace = (oldName) => {
    if (!linkNames.has(oldName)) return false;
    const fresh = newTarget.get(oldName);
    if (!fresh) return false;
    const old = stashLinkTarget(path.join(sdir, oldName), resolved);
    if (!old) return false;                 // 旧文件解析不出目标 → 让路（保守）
    if (sameLink(fresh, old)) return true;  // ① 同一个快捷方式
    return targetGone(old.target);          // ② 旧目标已删 = 卸载残留
  };

  const onReplace = (oldName, oldPath) => stashParkTo(sdir, oldName, oldPath);

  return { canReplace, onReplace, names: linkNames };
}

/**
 * 搬一批桌面项进收纳目录，并收进「桌面收纳」分组。
 * @param {{dir:string,name:string}[]} tasks 要搬的项（可跨多个桌面目录）
 */
async function stashTasks(cfg, tasks, emit) {
  const sdir = stashDirOf(cfg);
  const list = (tasks || []).filter(t => t && t.dir && t.name);
  if (!list.length) return { moved: 0, added: 0, failed: [], dir: sdir };

  const byDir = new Map();
  for (const t of list) {
    if (!byDir.has(t.dir)) byDir.set(t.dir, []);
    byDir.get(t.dir).push(t.name);
  }

  const failed = [];
  const movedTo = [];
  const judge = await buildStashJudge(sdir, list);
  let done = 0;
  for (const [dir, names] of byDir) {
    const r = stash.moveEntries(dir, sdir, names, {
      fs,
      canReplace: judge.canReplace,
      onReplace: judge.onReplace,
      onEach: (k, name) => { if (emit) emit({ phase: 'move', done: done + k, total: list.length, name }); },
    });
    done += names.length;   // 进度按"尝试过的条数"走：失败项也算走过，别让条卡在 99%
    failed.push(...(r.failed || []).map(f => Object.assign({ dir }, f)));
    movedTo.push(...r.moved.map(m => m.to));
  }

  const added = movedTo.length ? await importStashed(cfg, movedTo, emit) : 0;
  // 已经存在的老项（被 importStashed 当重复跳过的）→ 挪进「桌面收纳」，见 rehomeToStash 的说明。
  // ★ 一定用**搬完后的新路径**：原位置此刻已经空了，`.url` 读不到 `URL=`、`.lnk` 也解析不出目标，
  //   算出来的身份会退化成 `file|<旧路径>`，跟配置里那条永远对不上（踩过：rehomed 恒为 0）。
  const rehomed = movedTo.length ? await rehomeToStash(cfg, movedTo) : 0;
  return { moved: movedTo.length, added, rehomed, failed, dir: sdir };
}

/**
 * 「补全未识别的项」的唯一实现（IPC、启动自动对账与 `--sync-probe` 共用）。
 *
 * 三个来源：用户桌面 → 公共桌面 → 收纳目录。拿磁盘现状跟配置对账，谁缺列谁。
 * ★★ 这一步**不依赖轮询基线**，所以程序关着时放到桌面上的东西也能被抓到 ——
 *   那正是"桌面上明明有、启动器里就是没有"最常见的原因。
 * ★ 桌面那两处用 `desktopwatch.isJunk` 过滤（否则 desktop.ini 会被列成"未识别"），
 *   收纳目录用 `stash.shouldStash`（与收纳本身同一套跳过规则）。
 *
 * @param {object} opt.full  `true` → 返回**全部**未识别项（界面只列前 500，自动对账要一个不漏）。
 */
async function scanUnrecognized({ full = false } = {}) {
  try {
    const cfg = store.load();
    const sdir = stashDirOf(cfg);
    const roots = [];
    const addRoot = (dir, where) => {
      if (!dir) return;
      let abs;
      try { abs = path.resolve(dir); } catch { return; }
      if (roots.some(r => r.dir.toLowerCase() === abs.toLowerCase())) return;
      try { if (!fs.statSync(abs).isDirectory()) return; } catch { return; }
      roots.push({ dir: abs, where });
    };
    addRoot(userDesktopDir(), 'desktop');
    addRoot(sharedDesktopDir(), 'shared');
    addRoot(sdir, 'stash');

    const entries = [];   // {full, where}
    const counts = { desktop: 0, shared: 0, stash: 0 };
    for (const r of roots) {
      let list;
      try { list = fs.readdirSync(r.dir, { withFileTypes: true }); } catch { continue; }
      for (const e of list) {
        let isDir = false;
        try { isDir = e.isDirectory(); } catch { isDir = false; }
        if (r.where !== 'stash' && desktopwatch.isJunk(e.name, isDir)) continue;
        if (r.where === 'stash' && !stash.shouldStash(e.name)) continue;
        counts[r.where]++;
        entries.push({ full: path.join(r.dir, e.name), where: r.where });
      }
    }

    // `.lnk` 批量解析：复用 importer 那套（40 条分块 + 3 路并行），别在这儿另写一份
    const lnks = entries.filter(x => /\.lnk$/i.test(x.full)).map(x => x.full);
    let map = new Map();
    if (lnks.length) { try { map = await importer.resolveShortcuts(lnks); } catch { /* 全解析不到就都按快捷方式本身算 */ } }

    const deps = {
      resolveLnk: src => map.get(src) || null,
      readUrl: f => { const s = urlsc.readUrlShortcut(f, { fs }); return s ? s.url : ''; },
      isDir: f => { try { return fs.statSync(f).isDirectory(); } catch { return false; } },
    };
    const r = stashsync.findMissing(entries.map(x => x.full), cfg.groups, deps);

    // 补回来源标记（findMissing 只认路径，来源由这里贴）
    const whereOf = new Map(entries.map(x => [x.full, x.where]));
    const missing = r.missing.map(m => Object.assign({}, m, { where: whereOf.get(m.src) || 'stash' }));
    const byWhere = { desktop: 0, shared: 0, stash: 0 };
    for (const m of missing) byWhere[m.where] = (byWhere[m.where] || 0) + 1;

    /* ★★ v2.0.33：还有一类"差"不叫未识别 —— 配置里**认得**、但 `stashIds` 没记。
       「桌面收纳」是镜像视图，成员就靠 stashIds 算，漏记 = 文件夹里有、收纳组里没有
       （真机 210 vs 104）。这里一并算出来，由启动对账补记（只补 id，不动文件）。 */
    const unlinked = stashsync.findUnlinked(
      entries.filter(x => x.where === 'stash').map(x => x.full), cfg.groups, cfg.settings.stashIds, deps);

    const CAP = 500;   // 界面上一屏列不了那么多，超出的报个数字
    return {
      ok: true, dir: sdir, roots: roots.map(x => x.dir),
      total: r.total, inApp: r.inApp, count: missing.length,
      counts, byWhere,
      // ★ 自动对账要一个不漏（截 500 就意味着第 501 个以后永远补不上，而且下次启动还会算"缺"）
      missing: full ? missing : missing.slice(0, CAP),
      more: full ? 0 : Math.max(0, missing.length - CAP),
      unlinkedCount: unlinked.length,
      unlinked: full ? unlinked : unlinked.slice(0, CAP),
    };
  } catch (e) {
    return { ok: false, msg: e.message };
  }
}

/* ---------------------------------------------------- 启动自动对账
 * 为什么非有不可（用户报的真事故）：
 *   轮询只看得见**变化**。程序关着时放进收纳目录的、以及更早版本"搬了文件却没写进配置"
 *   （搬文件与落库是两步，第二步失败只 `console.warn`）的那些，基线里本来就有 →
 *   永远算不出"新增" → 界面上就是"文件夹里有 211 个，收纳里只有 102 个"。
 *   所以每次启动先拿磁盘现状跟配置对一次账，把缺的索引补上。
 *
 * ★★ 边界（三条都不能越）：
 *   ① **只补索引，不动文件** —— 不搬、不删、不改任何东西（搬东西只有「收纳」能干）。
 *   ② 收纳目录来的记 `settings.stashIds`（还原时按它撤项）；桌面/公共桌面来的**不记**
 *      （文件没搬过，记了会被下一次「还原」误删 —— 那不是它的文件）。
 *   ③ 写盘前先备份；备份写不出来就整批放弃（与「清理无效项」「一键整理」同一套规矩）。
 */
async function autoReconcile() {
  const r = await scanUnrecognized({ full: true });
  if (!r.ok) {
    console.warn('[sync] 启动对账失败：' + r.msg);
    return { ok: false, added: 0, linked: 0, msg: r.msg };
  }
  if (!r.count && !r.unlinkedCount) return { ok: true, added: 0, linked: 0, count: 0 };

  const cfg = store.load();
  const fromStash = [];
  const fromDesk = [];
  for (const m of r.missing) (m.where === 'stash' ? fromStash : fromDesk).push(m.src);

  let backup = '';
  try { backup = writeConfigBackup(cfg, 'autosync'); }
  catch (e) {
    console.warn('[sync] 备份没写成，已放弃启动对账：' + e.message);
    return { ok: false, added: 0, linked: 0, msg: e.message };
  }

  let added = 0;
  try {
    if (fromStash.length) added += await importStashed(cfg, fromStash, null, { recordIds: true });
    // 桌面上还没收走的：跟"拖入"一样走智能分类，不记 stashIds
    if (fromDesk.length) added += await importStashed(cfg, fromDesk, null, { recordIds: false });
  } catch (e) {
    console.warn('[sync] 启动对账导入失败：' + e.message);
  }

  /* ② 补记 stashIds：配置认得、但没收进镜像视图的那些（只写 id，不动文件）。
     ★ 必须重新 load 一遍：`importStashed` 刚刚可能新增了一批项、也存过盘。 */
  let linked = 0;
  try {
    const cur = store.load();
    const want = (r.unlinked || []).map(x => x.id);
    if (want.length) {
      const ids = Array.isArray(cur.settings.stashIds) ? cur.settings.stashIds : [];
      const set = new Set(ids.map(String));
      for (const id of want) if (!set.has(String(id))) { set.add(String(id)); ids.push(id); linked++; }
      if (linked) {
        cur.settings.stashIds = ids;
        store.save(cur);
      }
    }
  } catch (e) {
    console.warn('[sync] 补记 stashIds 失败：' + e.message);
  }

  if (added || linked) {
    buildTray();
    try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
    try {
      win?.webContents.send('ql:autosync', {
        added,
        linked,
        missing: r.count,
        byWhere: r.byWhere,
      });
    } catch { /* 窗口没了就算了 */ }
  }
  console.log('[sync] 启动对账：未识别 ' + r.count + ' 项（收纳 ' + fromStash.length
    + ' + 桌面 ' + fromDesk.length + '）→ 已补入 ' + added + ' 项'
    + (linked ? '；收纳夹里认回 ' + linked + ' 项（补记 stashIds）' : ''));
  return { ok: true, added, linked, count: r.count, unlinkedCount: r.unlinkedCount, byWhere: r.byWhere, backup };
}

/* ---------------------------------------------------- 桌面/收纳新增图标自动同步
 * 低频轮询（2.5s）读目录、跟上次快照 diff，发现新增 → 过滤 → 落库。
 * 只加新、不删（删除走「清理无效项」）；程序运行时才监控；首次开启把当前目录记为基线（不导既有文件）。
 * ★★ v2.0.23：**两个桌面都要看** —— 用户桌面 + 公共桌面（`%PUBLIC%\Desktop`）。
 *   Windows 把这两个目录合并显示成"桌面"，但 `app.getPath('desktop')` 只给用户桌面；
 *   用户往桌面放东西时，安装程序 / 某些软件写的是公共桌面，旧代码完全看不见。
 * ★★ v2.0.33：**收纳目录也看** —— 手动往里拖东西时运行期也能被发现（只补索引，不搬文件）。 */

let deskWatchTimer = null;
let deskWatchBase = null;      // Map<dir, Set<name>> —— 每个监控目录一份基线
let deskWatchKind = null;      // Map<dir, 'desktop'|'shared'|'stash'> —— 这个目录走哪套规则

/**
 * 轮询要看的全部目录 + 各自走哪套规则。
 *
 * ★★ v2.0.33：收纳目录也算一个"入口"。用户手动把东西拖进 `桌面收纳\` 文件夹时，
 *   程序这边**看不到任何事件** —— 以前只在启动时对账一次，运行期间拖进去的永远不出现。
 *   轮询按目录分规则：桌面两处走 `desktopwatch.shouldSync`（可关、可只认快捷方式），
 *   收纳目录走 `stash.shouldStash`（全格式含文件夹，与收纳本身同一套跳过规则）。
 */
function watchDirsOf(cfg) {
  const out = [];
  const add = (dir, where) => {
    if (!dir) return;
    let abs;
    try { abs = path.resolve(dir); } catch { return; }
    if (out.some(x => x.dir.toLowerCase() === abs.toLowerCase())) return;
    out.push({ dir: abs, where });
  };
  // 桌面两处仍由 desktopWatchDirs() 唯一算（QL_DESKTOP_DIR 的探针覆盖也只在那一处）
  const pub = sharedDesktopDir();
  let pubAbs = '';
  try { pubAbs = pub ? path.resolve(pub).toLowerCase() : ''; } catch { pubAbs = ''; }
  for (const d of desktopWatchDirs()) {
    let abs = '';
    try { abs = path.resolve(d).toLowerCase(); } catch { abs = ''; }
    add(d, (pubAbs && abs === pubAbs) ? 'shared' : 'desktop');
  }
  let sdir = '';
  try { sdir = stashDirOf(cfg || store.load()); } catch { sdir = ''; }
  add(sdir, 'stash');
  return out;
}

function startDesktopWatch() {
  stopDesktopWatch();
  let cfg = null;
  try { cfg = store.load(); } catch { cfg = null; }
  const list = watchDirsOf(cfg);
  const dirs = list.map(x => x.dir);
  if (!dirs.length) return;
  deskWatchBase = new Map(dirs.map(d => [d, desktopwatch.snapshot(d, fs)]));
  deskWatchKind = new Map(list.map(x => [x.dir, x.where]));
  deskWatchTimer = setInterval(desktopWatchTick, 2500);
  console.log('[desk] 桌面/收纳同步开启 ' + list.map(x =>
    x.dir + '(' + (deskWatchBase.get(x.dir).size) + ',' + x.where + ')').join(' + '));
}

function stopDesktopWatch() {
  if (deskWatchTimer) { clearInterval(deskWatchTimer); deskWatchTimer = null; }
  deskWatchBase = null;
  deskWatchKind = null;
}

async function desktopWatchTick() {
  if (!deskWatchBase) return;

  // 逐目录 diff：公共桌面的条目也要带上它自己的目录，才知道待会儿能不能搬
  const found = [];   // {dir, name, isDir, where}
  for (const [dir, base] of deskWatchBase) {
    const cur = desktopwatch.snapshot(dir, fs);
    const where = (deskWatchKind && deskWatchKind.get(dir)) || 'desktop';
    for (const name of desktopwatch.diffNew(base, cur)) found.push({ dir, name, isDir: cur.get(name), where });
    deskWatchBase.set(dir, cur);   // 无论成败都更新基线，避免同一个文件反复试
  }
  if (!found.length) return;

  const cfg = store.load();
  const deskOn = !!cfg.settings.desktopWatch;    // 桌面两处受它管；收纳目录不受
  const all = !!cfg.settings.desktopWatchAll;
  const stashNew = !!cfg.settings.desktopStashNew;

  // ★ 分规则过滤。收纳目录里新出现的东西**只补索引**（文件本来就在收纳目录，
  //   不需要搬），所以不受「接管桌面」开关影响 —— 那开关管的是"桌面上的要不要搬走"。
  // ★★ 也**不受「桌面新增图标自动同步」开关影响**：那个开关管的是"桌面上的新图标收不收"，
  //   而收纳目录的轮询属于「启动自动对账」这条线（关掉桌面同步的人照样希望拖进收纳夹能被发现）。
  const pass = found.filter(x => (x.where === 'stash'
    ? stash.shouldStash(x.name)
    : (deskOn && desktopwatch.shouldSync(x.name, { all, stash: stashNew, isDir: x.isDir }))));
  if (!pass.length) return;

  // ① 收纳目录里新出现的（手动拖进去的、别处复制进来的）→ 只补索引，记 stashIds
  const fromStash = pass.filter(x => x.where === 'stash');
  if (fromStash.length) {
    try {
      const paths = fromStash.map(x => path.join(x.dir, x.name));
      const added = await importStashed(cfg, paths, null, { recordIds: true });
      if (added) {
        console.log('[desk] 收纳目录新增 ' + fromStash.length + ' 项，已补进启动器 ' + added + ' 项');
        buildTray();
        try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      }
    } catch (e) {
      console.warn('[desk] 收纳目录补索引失败：', e.message);
    }
  }
  // 桌面两处的条目走原来的两条路（接管搬走 / 只导入启动项），别跟收纳目录混在一起
  const passDesk = pass.filter(x => x.where !== 'stash');
  if (!passDesk.length) return;

  console.log('[desk] 发现新增 ' + passDesk.length + ' 项：' + passDesk.map(x => x.name).join('、'));

  // ① 接管桌面：新图标直接搬进收纳目录并收进「桌面收纳」分组（默认关）
  //    ★ v2.0.25：**两个桌面都搬**。以前以为公共桌面"不可写"，实测 ACL 里
  //      QZRS 有 Delete 权限 —— 只是不能新建文件；而搬走 = 复制 + 删源，不需要新建。
  //      搬不动的那几项（个别 ACL 更严的）退回 ② 只导入启动项。
  let rest = passDesk;
  if (stashNew && passDesk.length) {
    try {
      const r = await stashTasks(cfg, passDesk.map(x => ({ dir: x.dir, name: x.name })), null);
      if (r.moved) {
        console.log('[desk] 已收进收纳 ' + r.moved + ' 项 → ' + r.dir
          + (r.failed.length ? '，' + r.failed.length + ' 项没搬动' : ''));
      }
      const badKeys = new Set((r.failed || []).map(f => f.dir + '|' + f.name));
      rest = passDesk.filter(x => badKeys.has(x.dir + '|' + x.name));
    } catch (e) {
      console.warn('[desk] 收进收纳失败：', e.message);
    }
    try { win?.webContents.send('ql:config-changed'); } catch { /* noop */ }
  }

  // ② 导入启动项：接管关闭时是全部；接管打开时只剩「搬不动的」那些
  if (!rest.length) return;
  try {
    const paths = rest.map(x => path.join(x.dir, x.name));
    const existing = cfg.groups.flatMap(g => g.items || []);
    const r = await importer.buildItems({ paths, existing });
    if (r.items.length) {
      await finalizeImport(cfg, r, { groupId: null });
      console.log('[desk] 已导入 ' + r.items.length + ' 项'
        + (r.skipped.length ? '，跳过重复 ' + r.skipped.length : '')
        + (stashNew ? '（搬不动、只导入 ' + rest.length + ' 项）' : ''));
    }
    try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
  } catch (e) {
    console.warn('[desk] 导入失败：', e.message);
  }
}

/* ---------------------------------------------------- IPC */

function registerIpc() {
  ipcMain.handle('ql:config:get', () => store.annotate(store.load()));

  ipcMain.handle('ql:config:save', (_e, cfg) => {
    try {
      if (!cfg || !Array.isArray(cfg.groups)) return { ok: false, msg: '配置结构不正确' };
      store.save(cfg);
      buildTray();
      return { ok: true };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  });

  /**
   * 恢复默认分组 / 默认启动项（「全选误删」的后悔药）。
   * ★ 只补不删：store.restoreDefaults 只追加缺失的分组与默认项，
   *   用户自建分组、改过的名字、收藏与使用次数都不动。
   */
  ipcMain.handle('ql:config:restore-defaults', () => {
    try {
      const cfg = store.load();
      const r = store.restoreDefaults(cfg);
      if (r.groupsAdded || r.itemsAdded) {
        store.save(cfg);
        buildTray();
        try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      }
      return Object.assign({ ok: true }, r);
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  });

  ipcMain.handle('ql:run', (_e, item) => runAndBump(item));
  ipcMain.handle('ql:folder', (_e, p) => actions.openContaining(p));

  /* ---------------- 清理无效项：路径确实不在了的启动项 ----------------
   * 三条不许省（用户原话：「千万不要清理错了」）：
   *   ① 只删 classify() 判为 **certain** 的；存疑（U 盘没插、网络盘、裸命令…）一律不碰。
   *   ② 执行前逐个**重判**：渲染层拿的是几十秒前的扫描结果，甚至可能被伪造。
   *   ③ **先备份再删**，备份写不出来就整批放弃（不写盘、不弹"已清理"）。
   */
  ipcMain.handle('ql:invalid:scan', () => {
    try {
      return Object.assign({ ok: true }, prune.scan(store.load()));
    } catch (e) {
      return { ok: false, msg: e.message, certain: [], unsure: [] };
    }
  });

  ipcMain.handle('ql:invalid:prune', (_e, ids) => {
    try {
      const cfg = store.load();
      const r = prune.prune(cfg, ids);
      if (!r.removed.length) {
        return { ok: true, removed: [], skipped: r.skipped, backup: '' };
      }
      let backup = '';
      try {
        backup = prune.writeBackup(r.removed, path.join(app.getPath('userData'), 'backup'));
      } catch (e) {
        // ★ 备份失败 → 一个都不删（此时 cfg 只在内存里被改过，没有 save）
        return { ok: false, msg: '备份没写成，已放弃这次清理：' + e.message, removed: [], skipped: r.skipped };
      }
      store.save(cfg);
      buildTray();
      try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      return { ok: true, removed: r.removed, skipped: r.skipped, backup };
    } catch (e) {
      return { ok: false, msg: e.message, removed: [], skipped: [] };
    }
  });

  /* ---------------- 整理收纳目录：清掉失效与重复的快捷方式，顺带去掉编号（v2.0.30/32） ----------------
   * 由来见 lib/stash.js 的 pickName 与 lib/stashclean.js 头部说明。
   * 三条不许省：
   *   ① 只碰 `.lnk` / `.url`，判据只认「目标明确已删」与「同目标多份」；
   *      解析不出目标（UWP 的 AppUserModelID、shell 命名空间）一律不动。
   *   ② 执行前**重新扫一遍**再重判：渲染层拿的是几十秒前的清单，也可能被伪造。
   *   ③ 先备份配置；删文件走**回收站**（shell.trashItem）而不是 unlink —— 误删能捞回来。
   * 另有一档「只改名不删」（v2.0.32）：见下面 rens 那段。
   */
  async function collectStashEntries(sdir) {
    let names = [];
    try { names = fs.readdirSync(sdir).filter(n => stashclean.isCleanable(n)); } catch { return []; }
    if (!names.length) return [];
    const lnks = names.filter(n => /\.lnk$/i.test(n)).map(n => path.join(sdir, n));
    let map = null;
    if (lnks.length) { try { map = await importer.resolveShortcuts(lnks); } catch { map = null; } }
    return names.map(n => {
      const full = path.join(sdir, n);
      if (/\.url$/i.test(n)) {
        const s = urlsc.readUrlShortcut(full);
        return { name: n, target: s ? urlsc.normalizeUrl(s.url) : '', args: '', full };
      }
      const r = map && map.get(full);
      return { name: n, target: r ? r.target : '', args: (r && r.args) || '', full };
    });
  }

  ipcMain.handle('ql:stash:clean-scan', async () => {
    try {
      const sdir = stashDirOf(store.load());
      const entries = await collectStashEntries(sdir);
      const r = stashclean.scan(entries);
      return { ok: true, dir: sdir, total: entries.length, rows: stashclean.toRows(r) };
    } catch (e) {
      return { ok: false, msg: e.message, dir: '', total: 0, rows: [] };
    }
  });

  ipcMain.handle('ql:stash:clean-apply', async (_e, names) => {
    try {
      const cfg = store.load();
      const sdir = stashDirOf(cfg);
      const want = new Set((Array.isArray(names) ? names : []).filter(x => typeof x === 'string'));
      const entries = await collectStashEntries(sdir);
      const rows = stashclean.toRows(stashclean.scan(entries)).filter(x => want.has(x.name));
      const dels = rows.filter(x => x.kind === 'dead' || x.kind === 'dup');
      const rens = rows.filter(x => x.kind === 'rename');
      if (!rows.length) return { ok: true, removed: [], renamed: [], failed: [], backup: '', dropped: 0 };

      let backup = '';
      try { backup = writeConfigBackup(cfg, 'stash'); }
      catch (e) { return { ok: false, msg: '备份没写成，已放弃这次整理：' + e.message, removed: [], renamed: [], failed: [], dropped: 0 }; }

      const removed = [];
      const failed = [];
      for (const row of dels) {
        const full = path.join(sdir, row.name);
        if (!fs.existsSync(full)) { failed.push({ name: row.name, reason: '文件已经不在了' }); continue; }
        try {
          await shell.trashItem(full);        // ★ 回收站，不是 unlink
          removed.push(row.name);
        } catch (e) {
          failed.push({ name: row.name, reason: (e && e.message) || String(e) });
        }
      }

      // ★★ 改名必须排在删除之后：`星布谷地.lnk` 那份失效被删掉之后，
      //    `星布谷地 (3).lnk` 才腾得出干净名字。反过来先改就一定撞名。
      // 只改名、不删任何东西：改名失败也只是留着编号，不会少一个入口。
      const renamed = [];
      for (const row of rens) {
        const from = path.join(sdir, row.name);
        const to = path.join(sdir, row.to);
        if (!fs.existsSync(from)) { failed.push({ name: row.name, reason: '文件已经不在了' }); continue; }
        if (fs.existsSync(to)) { failed.push({ name: row.name, reason: `「${row.to}」已被占用` }); continue; }
        try {
          fs.renameSync(from, to);
          renamed.push({ from: row.name, to: row.to });
        } catch (e) {
          failed.push({ name: row.name, reason: (e && e.message) || String(e) });
        }
      }

      // ★★ v2.0.33：改名要**同步改启动器里的项名**。之前只改文件、不动配置，
      //   结果磁盘上已经是「星布谷地.lnk」，界面上还写着「星布谷地 (3)」——
      //   用户看到的就是"根本没改"。
      //   匹配口径：项名等于旧文件名去扩展名（收纳导入时就是这么取名的），
      //   且**只改来源=收纳的项**（stashIds 里记着的），避免误伤别的分组里碰巧同名的项。
      let renamedItems = 0;
      if (renamed.length) {
        const stemOf = n => String(n || '').replace(/\.[^.]+$/, '');
        const owned = new Set(Array.isArray(cfg.settings.stashIds) ? cfg.settings.stashIds : []);
        for (const r of renamed) {
          const oldStem = stemOf(r.from);
          const newStem = stemOf(r.to);
          if (!oldStem || !newStem || oldStem === newStem) continue;
          for (const g of (cfg.groups || [])) {
            for (const it of (g.items || [])) {
              if (!it || !owned.has(it.id)) continue;
              if (String(it.name) !== oldStem) continue;
              it.name = newStem;
              renamedItems++;
            }
          }
        }
      }

      // 配置里 path 正好指向被删文件的项跟着移除（不然留一堆打不开的死项）。
      // ★ 收纳时会 .lnk 解析成 exe 路径，所以大多数项并不指向文件本身 —— 这里命中的只是兜底。
      let dropped = 0;
      if (removed.length) {
        const gone = new Set(removed.map(n => path.join(sdir, n).toLowerCase()));
        for (const g of (cfg.groups || [])) {
          const keep = (g.items || []).filter(it => !gone.has(String((it && it.path) || '').toLowerCase()));
          dropped += (g.items || []).length - keep.length;
          g.items = keep;
        }
      }
      if (dropped || renamedItems) {
        store.save(cfg);
        buildTray();
        try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      }
      return { ok: true, removed, renamed, renamedItems, failed, backup, dropped };
    } catch (e) {
      return { ok: false, msg: e.message, removed: [], renamed: [], renamedItems: 0, failed: [], dropped: 0 };
    }
  });

  /** 撤销一次清理：把备份里的 item 原样塞回原分组（已在别处的不重复插） */
  ipcMain.handle('ql:items:restore', (_e, pairs) => {    try {
      const cfg = store.load();
      let restored = 0;
      (Array.isArray(pairs) ? pairs : []).forEach(p => {
        const g = cfg.groups.find(x => x.id === (p && p.gid));
        const it = p && p.item;
        if (!g || !it || !it.id) return;
        if (cfg.groups.some(x => (x.items || []).some(i => i.id === it.id))) return;
        g.items.push(it);
        restored++;
      });
      if (restored) {
        store.save(cfg);
        buildTray();
        try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      }
      return { ok: true, restored };
    } catch (e) {
      return { ok: false, msg: e.message, restored: 0 };
    }
  });

  ipcMain.handle('ql:pick', (e, kind) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    return actions.pick(kind, w);
  });
  ipcMain.handle('ql:scan', (_e, force) => scanner.scan(!!force));

  /* 图标：提取默认 ICO / 选自定义图片 → dataURL（供编辑弹窗与导入用） */
  ipcMain.handle('ql:icon:default', (_e, p) =>
    fileDefaultIconToDataUrl(p).then(dataUrl => ({ ok: !!dataUrl, dataUrl })));

  /**
   * 网址 / 协议链接的图标。渲染层做「`.url` 图标自愈」时按 URL 来问一次：
   * 主进程去桌面与开始菜单的 `.url` 里找同 URL 的那条，取它的 IconFile。
   */
  ipcMain.handle('ql:icon:url', (_e, p) => {
    const dataUrl = iconForUrl(p);
    return { ok: !!dataUrl, dataUrl };
  });

  /**
   * `.url` 网址项自愈（一次性，v1.4.4）：
   *  - `http://steam://rungameid/1` → `steam://rungameid/1`（旧版本把协议又套了一层，点不开）
   *  - 图标还是 emoji 的 → 按 URL 去桌面/开始菜单找那张 `.url` 的 IconFile
   * ★ 放在主进程而不是渲染层：要读盘、要 nativeImage，而且"修协议"的正则只该有一份
   *   （lib/urlshortcut.js）。渲染层只负责在启动后叫一声。
   * ★ 幂等：没有可修的项就什么都不写盘。
   */
  ipcMain.handle('ql:heal:urls', () => {
    const cfg = store.load();
    let fixedPath = 0;
    let fixedIcon = 0;
    for (const g of cfg.groups || []) {
      for (const i of g.items || []) {
        if ((i.type || '') !== 'url') continue;
        const p = String(i.path || '').trim();
        if (!p) continue;
        const good = urlsc.stripBogusScheme(p);
        if (good) {
          i.path = good;
          // 旧的说明是 hostOf('http://steam://…') = "steam"，重算一次才对
          i.desc = urlsc.descForUrl(good);
          fixedPath++;
        }
        if (!isImageIcon(i.icon)) {
          const d = iconForUrl(i.path, 128);
          if (d) { i.icon = d; fixedIcon++; }
        }
      }
    }
    if (fixedPath || fixedIcon) store.save(cfg);
    if (fixedPath || fixedIcon) {
      console.log(`[heal] .url：修协议 ${fixedPath} 项 / 补图标 ${fixedIcon} 项`);
    }
    return { ok: true, fixedPath, fixedIcon };
  });
  ipcMain.handle('ql:icon:pick', async (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(w, {
      title: '选择图标图片',
      properties: ['openFile'],
      filters: [
        ['图片与图标', ['png', 'ico', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'svg']],
        ['所有文件', ['*']],
      ],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    const dataUrl = imageFileToDataUrl(r.filePaths[0]);
    return dataUrl ? { ok: true, dataUrl } : { ok: false, msg: '无法读取该图片文件' };
  });

  /* 个性化：选背景图。缩放 + 转 JPEG 在主进程做（渲染层拿不到 nativeImage，也没必要为一张
     背景图把 10MB 的原图原样塞进配置）。2560px 内、质量 85 的 JPEG 通常只有几百 KB。 */
  ipcMain.handle('ql:bg:pick', async (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(w, {
      title: '选择背景图',
      properties: ['openFile'],
      filters: [['图片', ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']]],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    try {
      const img = nativeImage.createFromPath(r.filePaths[0]);
      if (img.isEmpty()) return { ok: false, msg: '无法读取该图片，请换一张试试' };
      const s = img.getSize();
      const out = s.width > 2560 ? img.resize({ width: 2560, quality: 'good' }) : img;
      const buf = out.toJPEG(85);
      if (!buf || !buf.length) return { ok: false, msg: '图片处理失败' };
      return { ok: true, dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64') };
    } catch (err) {
      return { ok: false, msg: err.message };
    }
  });

  /* 拖入导入 */
  ipcMain.handle('ql:import', async (event, payload) => {
    const { paths = [], urls = [], groupId = null, dryRun = false } = payload || {};
    if (!paths.length && !urls.length) return { ok: true, added: 0, skipped: [], failed: [] };

    // 进度：解析（.lnk 要起一次 PowerShell 批量读目标，这一步最慢）→ 提图标 → 写盘。
    // 拖入上百项时没有进度，用户会以为程序卡死。
    const emit = p => { try { event.sender.send('ql:import-progress', p); } catch { /* 窗口没了 */ } };
    const inputTotal = paths.length + urls.length;

    const cfg = store.load();
    const existing = cfg.groups.flatMap(g => g.items || []);
    emit({ phase: 'resolve', done: 0, total: inputTotal });
    const r = await importer.buildItems({ paths, urls, existing });
    emit({ phase: 'resolve', done: inputTotal, total: inputTotal });

    if (dryRun) {
      console.log('[import-probe] 目标分组 =', groupId || '(未指定 → 拖入的快捷方式)');
      console.log('[import-probe] 待导入 =', JSON.stringify(r.items.map(i => ({
        name: i.name, type: i.type, icon: i.icon, path: i.path, args: i.args || '', cwd: i.cwd || '',
        desc: i.desc || '', iconFile: i._iconFile ? 'Y' : '',
      }))));
      console.log('[import-probe] 重复跳过 =', JSON.stringify(r.skipped),
        ' 无法识别 =', JSON.stringify(r.failed));
      return { ok: true, dryRun: true, added: r.items.length, skipped: r.skipped, failed: r.failed, truncated: r.truncated || 0 };
    }

    if (!r.items.length) {
      emit({ phase: 'done', done: 0, total: 0 });
      return { ok: true, added: 0, skipped: r.skipped, failed: r.failed, truncated: r.truncated || 0 };
    }

    // 提图标 + 落组 + 写盘都收在 finalizeImport（拖入 / 桌面同步共用同一份逻辑）
    const res = await finalizeImport(cfg, r, { groupId, emit });
    return { ok: true, ...res, skipped: r.skipped, failed: r.failed, truncated: r.truncated || 0 };
  });

  /* ---------------- 桌面收纳 ----------------
   * 把桌面上的图标整批挪进一个文件夹（默认 `<主目录>\桌面收纳`），桌面就干净了；
   * 搬走的东西同时作为启动项收进「桌面收纳」分组，照样能从这儿启动。
   * 三条不许省：
   *   ① 只搬不删 —— 任何一项失败只跳过它，不半途删东西；
   *   ② 目标重名自动 `名字 (2).ext`，绝不覆盖；
   *   ③ 先备份整份配置；还原时按这次记下的 item id 把启动项一并撤掉。
   * ★ 收纳目录不能放程序目录：卸载安装版会连 data\ 一起删，桌面图标就真丢了。
   */
  ipcMain.handle('ql:stash:info', () => {
    try {
      const cfg = store.load();
      const dir = stashDirOf(cfg);
      const desktop = userDesktopDir();
      const shared = sharedDesktopDir();
      // ★ v2.0.25：两个桌面的项**都算进 count**，因为它们都能被收走。
      //   以前 count 只数用户桌面、公共桌面单独报 sharedCount 且注明"搬不动" ——
      //   那个结论是错的：公共桌面不能**新建**文件，但 ACL 给了 Delete，"删源"完全可以。
      const all = stashTargets();
      const pub = all.filter(t => t.dir === shared);
      return {
        ok: true, dir, desktop, shared,
        count: all.length,
        names: all.slice(0, 60).map(t => t.name),
        more: Math.max(0, all.length - 60),
        sharedCount: pub.length,
        sharedNames: pub.slice(0, 20).map(t => t.name),
        ownCount: all.length - pub.length,
        inStash: stash.listEntries(dir, fs).length,
      };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  });

  ipcMain.handle('ql:stash:pick', async () => {
    const cfg = store.load();
    const r = await dialog.showOpenDialog(win, {
      title: '选择收纳目录',
      defaultPath: stashDirOf(cfg),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    cfg.settings.stashDir = r.filePaths[0];
    store.save(cfg);
    return { ok: true, dir: r.filePaths[0] };
  });

  ipcMain.handle('ql:stash:run', async () => {
    try {
      const cfg = store.load();
      const dir = stashDirOf(cfg);
      // ★ v2.0.25：两个桌面一起收（公共桌面有 Delete 权限，搬得动）。
      const targets = stashTargets();
      if (!targets.length) return { ok: true, moved: 0, added: 0, dir, msg: '桌面已经是干净的了' };

      let backup = '';
      try { backup = writeConfigBackup(cfg, 'stash'); }
      catch (e) { return { ok: false, msg: '备份没写成，已放弃这次收纳：' + e.message }; }

      stashProgress({ phase: 'move', done: 0, total: targets.length });
      const r = await stashTasks(cfg, targets, stashProgress);

      // 个别搬不动的（权限更严 / 被占用）：文件留在桌面，但**至少让它能在启动器里找到**
      if (r.failed.length) {
        try {
          const paths = r.failed.map(f => path.join(f.dir, f.name));
          const existing = cfg.groups.flatMap(g => g.items || []);
          const im = await importer.buildItems({ paths, existing });
          if (im.items.length) await finalizeImport(cfg, im, { groupId: null });
          console.log('[stash] ' + r.failed.length + ' 项没搬动，已改为只导入启动项');
        } catch (e) {
          console.warn('[stash] 搬不动的项导入失败：', e.message);
        }
      }

      if (!r.moved) {
        stashProgress({ phase: 'done', done: 0, total: 0 });
        return {
          ok: false, dir, failed: r.failed,
          msg: '一个都没搬成功：' + ((r.failed[0] && r.failed[0].reason) || '未知原因'),
        };
      }

      stashProgress({ phase: 'done', done: r.moved, total: r.moved });
      buildTray();
      try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      return {
        ok: true, moved: r.moved, added: r.added, rehomed: r.rehomed || 0,
        failed: r.failed, dir, backup, stayed: r.failed.length,
      };
    } catch (e) {
      stashProgress({ phase: 'done', done: 0, total: 0 });
      return { ok: false, msg: e.message };
    }
  });

  ipcMain.handle('ql:stash:restore', () => {
    try {
      const cfg = store.load();
      const dir = stashDirOf(cfg);
      // 还原一律搬回**用户桌面**（不改回公共桌面：那是全机器共享的位置，
      // 往里放东西需要管理员权限，而用户的桌面本人才看得见）
      const desktop = userDesktopDir();
      const names = stash.listEntries(dir, fs);
      stashProgress({ phase: 'restore', done: 0, total: names.length });
      const r = stash.moveEntries(dir, desktop, names, {
        fs,
        onEach: (done, name, total) => stashProgress({ phase: 'restore', done, total, name }),
      });
      stashProgress({ phase: 'done', done: r.moved.length, total: r.moved.length });

      // 撤掉这次收纳收进来的启动项（按 id，精确；用户后来自己整理过也不会误删别的）
      const ids = new Set(Array.isArray(cfg.settings.stashIds) ? cfg.settings.stashIds : []);
      let removed = 0;
      if (ids.size) {
        for (const g of cfg.groups) {
          if (!Array.isArray(g.items)) continue;
          const keep = g.items.filter(it => {
            if (it && ids.has(it.id)) { removed++; return false; }
            return true;
          });
          g.items = keep;
        }
        cfg.settings.stashIds = [];
      }
      // 空了的「桌面收纳」分组一并撤掉（用户自己往里加过东西就留着）
      const sg = cfg.groups.find(g => g && g.id === 'stash');
      if (sg && Array.isArray(sg.items) && sg.items.length === 0) {
        const i = cfg.groups.indexOf(sg);
        if (i >= 0) cfg.groups.splice(i, 1);
      }
      store.save(cfg);

      buildTray();
      try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      return { ok: true, moved: r.moved.length, removed, failed: r.failed };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  });


  /* ---------------- 补全未识别的项（v2.0.23 / v2.0.24 扩到桌面） ----------------
   * 三种地方会长出「启动器不知道」的东西，全都只存在于磁盘上、不在任何分组里：
   *   ① 用户桌面   ② 公共桌面（%PUBLIC%\Desktop）   ③ 收纳目录
   *
   * ★★ 为什么必须有这个入口（而不是靠 2.5s 轮询就够）：
   *   轮询只能看见"**运行期间新出现**"的东西。程序关着时放上去的图标，
   *   下次启动时直接被记进基线，从此永远不会被导入 —— 用户看到的就是
   *   「桌面上明明有，启动器里就是没有」。所以除了轮询，必须有一个**不依赖基线**的
   *   对账入口：拿磁盘现状比配置，谁缺就列出来。轮询漏掉的、格式没认的、
   *   目录放偏的，全都能在这里补上。
   * ★ 只读磁盘、只加启动项，绝不搬/删/改任何文件（"同步"是补索引，不是搬东西）。
   * ★ 比对口径在 lib/stashsync.js，直接复用 importer 的实现，否则会出现
   *   "说缺 12 个 → 勾了 → 导入却全被当重复跳过 → 已添加 0 项"这种鬼故事。
   */
  ipcMain.handle('ql:stash:sync-scan', () => scanUnrecognized());

  ipcMain.handle('ql:stash:sync-apply', async (_e, srcs) => {
    try {
      const cfg = store.load();
      const sdir = path.resolve(stashDirOf(cfg)).toLowerCase();
      const want = (Array.isArray(srcs) ? srcs : []).filter(s => typeof s === 'string' && s);
      if (!want.length) return { ok: false, msg: '没有选中任何项' };

      // 只认这三个来源目录**下面一层**的东西：渲染层传上来的路径不当信任凭据
      const bases = [userDesktopDir(), sharedDesktopDir(), stashDirOf(cfg)]
        .filter(Boolean).map(d => path.resolve(d).toLowerCase());
      const underBase = s => {
        try {
          const d = path.dirname(path.resolve(s)).toLowerCase();
          return bases.includes(d) ? d : '';
        } catch { return ''; }
      };
      const inside = want.filter(s => !!underBase(s));
      if (!inside.length) return { ok: false, msg: '选中的项都不在桌面或收纳目录里' };

      let backup = '';
      try { backup = writeConfigBackup(cfg, 'stashsync'); }
      catch (e) { return { ok: false, msg: '备份没写成，已放弃这次同步：' + e.message }; }

      // ★ 分两路：
      //   收纳目录里的 → 「桌面收纳」组（并记 stashIds，还原时一起撤）
      //   桌面/公共桌面里的 → 走智能分类（跟拖入一样），**不记 stashIds**
      //     （文件没搬过，记了就会被下一次「还原」误删）
      const fromStash = inside.filter(s => underBase(s) === sdir);
      const fromDesk = inside.filter(s => underBase(s) !== sdir);

      let added = 0;
      stashProgress({ phase: 'icons', done: 0, total: inside.length });
      if (fromStash.length) added += await importStashed(cfg, fromStash, stashProgress);
      if (fromDesk.length) {
        const built = await importer.buildItems({ paths: fromDesk, existing: cfg.groups.flatMap(g => g.items || []) });
        if (built.items.length) {
          const fin = await finalizeImport(cfg, built, {
            groupId: null,
            emit: p => { if (p.phase !== 'done') stashProgress(p); },
          });
          added += fin.added || 0;
        }
      }
      stashProgress({ phase: 'done', done: added, total: added });

      buildTray();
      try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      return { ok: true, added, selected: inside.length, fromStash: fromStash.length, fromDesk: fromDesk.length, backup, dir: sdir };
    } catch (e) {
      stashProgress({ phase: 'done', done: 0, total: 0 });
      return { ok: false, msg: e.message };
    }
  });


  /* ---------------- 清理重复项 ----------------
   * 同一个程序被导入了两次（开始菜单的 `.lnk` 与注册表的 `.exe` 各一条）时，这里能认出来。
   * 判据在 lib/dedup.js：类型 + 解析后的目标 + 参数 —— 参数不同一律不算重复
   * （`Command Prompt` 与 `Developer Command Prompt` 都指向 cmd.exe，后者带一堆 /k 参数）。
   */
  ipcMain.handle('ql:dup:scan', () => scanDuplicates());

  ipcMain.handle('ql:dup:apply', (_e, ids) => {
    try {
      const cfg = store.load();
      const want = new Set((Array.isArray(ids) ? ids : []).map(String));
      if (!want.size) return { ok: true, removed: 0 };
      let backup = '';
      try { backup = writeConfigBackup(cfg, 'dedup'); }
      catch (e) { return { ok: false, msg: '备份没写成，已放弃这次清理：' + e.message, removed: 0 }; }
      let removed = 0;
      for (const g of cfg.groups) {
        if (!Array.isArray(g.items)) continue;
        g.items = g.items.filter(it => {
          if (it && want.has(String(it.id))) { removed++; return false; }
          return true;
        });
      }
      store.save(cfg);
      buildTray();
      try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }
      return { ok: true, removed, backup };
    } catch (e) {
      return { ok: false, msg: e.message, removed: 0 };
    }
  });

  /* 一键智能分类整理（设置 → 启动项维护）。
     ★ dryRun 只算不写盘，给「预览」用；真执行先备份整份配置，可撤销。 */
  ipcMain.handle('ql:classify:all', (_e, opts) => {
    const { dryRun = false, itemIds = null } = opts || {};
    const cfg = store.load();
    let moves = classify.computeMoves(cfg.groups, classifyRules);

    // 指定了要整理的项（渲染层逐项勾选后回传），只动这些
    if (Array.isArray(itemIds)) {
      const keep = new Set(itemIds);
      moves = moves.filter(mv => keep.has(mv.itemId));
    }

    if (dryRun) {
      return {
        ok: true, dryRun: true, moved: moves.length, byGroup: groupCounts(moves),
        moves: moves.map(m => ({ itemId: m.itemId, name: m.name, fromGid: m.fromGid, fromGname: m.fromGname, toName: m.toName })),
      };
    }
    if (!moves.length) return { ok: true, moved: 0, byGroup: [] };

    // 先备份，写不出就整批放弃（绝不"整理到一半丢了原位置"）
    let backupFile;
    try {
      backupFile = writeClassifyBackup(cfg);
    } catch (e) {
      return { ok: false, msg: '备份失败，已放弃整理：' + e.message };
    }

    // 落地：目标组按名字找/建
    for (const mv of moves) {
      const from = cfg.groups.find(g => g.id === mv.fromGid);
      if (!from) continue;
      const to = store.ensureGroupByName(cfg, mv.toName, mv.toIcon);
      const idx = (from.items || []).findIndex(i => i.id === mv.itemId);
      if (idx < 0) continue;
      const [it] = from.items.splice(idx, 1);
      to.items.push(it);
    }
    store.save(cfg);
    buildTray();
    try { win?.webContents.send('ql:config-changed'); } catch { /* 窗口没了就算了 */ }

    return { ok: true, moved: moves.length, byGroup: groupCounts(moves), backupFile };
  });

  /* 撤销/恢复快照：把备份的整份配置写回去。
     只认 data/backup 下的 classify-*（智能整理）与 stash-*（桌面收纳）两类文件。 */
  ipcMain.handle('ql:classify:undo', (_e, backupFile) => {
    const dir = path.join(dataLocation.dir, 'backup');
    const p = String(backupFile || '');
    if (!p.startsWith(dir) || !/^(classify|stash|dedup)-/.test(path.basename(p))) {
      return { ok: false, msg: '备份文件不合法' };
    }
    try {
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!cfg || !Array.isArray(cfg.groups)) return { ok: false, msg: '备份内容不完整' };
      store.save(cfg);
      buildTray();
      try { win?.webContents.send('ql:config-changed'); } catch { /* noop */ }
      return { ok: true };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  });

  /* 列出配置快照（data/backup/classify-*.json 与 stash-*.json），供设置面板「快照」恢复用。
     kind 只是给界面打个标签（整理 / 收纳），恢复走同一条路。 */
  ipcMain.handle('ql:classify:list', () => {
    const dir = path.join(dataLocation.dir, 'backup');
    let list = [];
    try {
      list = fs.readdirSync(dir)
        .filter(f => /^(classify|stash|dedup)-/.test(f) && f.endsWith('.json'))
        .map(f => {
          const file = path.join(dir, f);
          let mtime = 0, size = 0;
          try { const st = fs.statSync(file); mtime = st.mtimeMs; size = st.size; } catch { /* noop */ }
          const kind = f.startsWith('stash-') ? 'stash' : (f.startsWith('dedup-') ? 'dedup' : 'classify');
          return { file, name: f, mtime, size, kind };
        })
        .sort((a, b) => b.mtime - a.mtime);
    } catch { /* 目录还不存在 = 没快照 */ }
    return { ok: true, list };
  });

  /* ---------------------------------------------------- 分类规则表（多表，v2.0.34）
     官方 GitHub 表默认启用；可加第三方网络表 / 本地 JSON 文件，逐张启用或关闭。
     内容支持两种格式：关键词规则表（rules）与 Steam 游戏库（games: appid → 名称，v2.0.35）。
     关键词表按列表顺序合并（官方表永远在最前），命中第一个即停；Steam 库按 appid / 名字精确匹配。
     每次改动立刻重建内存规则 → 下一次导入/整理就用新规则；已有项不会自动挪动。 */
  ipcMain.handle('ql:rules:list', () => {
    rebuildClassifyRules();
    return rulesListPayload();
  });

  ipcMain.handle('ql:rules:pick', async e => {
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(w, {
      title: '选择分类规则表 / Steam 游戏库（JSON）',
      properties: ['openFile'],
      filters: [['JSON 规则表 / Steam 游戏库', ['json']], ['所有文件', ['*']]],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, path: r.filePaths[0] };
  });

  ipcMain.handle('ql:rules:add', async (_e, input) => {
    const o = input || {};
    const kind = o.kind === 'file' ? 'file' : (o.kind === 'url' ? 'url' : '');
    if (!kind) return { ok: false, msg: '规则表类型只能是网络地址或本地文件' };
    const source = String(o.source || '').trim();
    const check = rulesets.validateSource(kind, source);
    if (!check.ok) return { ok: false, msg: check.msg };
    const cfg = store.load();
    const tables = currentRuleTables(cfg);
    if (tables.length >= rulesets.MAX_TABLES) {
      return { ok: false, msg: `最多添加 ${rulesets.MAX_TABLES} 张规则表` };
    }
    const norm = s => String(s || '').trim().replace(/\\/g, '/').toLowerCase();
    if (tables.some(t => t.kind === kind && norm(t.source) === norm(source))) {
      return { ok: false, msg: '这张规则表已经在列表里了' };
    }
    const id = rulesets.makeTableId(tables, Date.now());

    let parsed;
    if (kind === 'file') {
      let text = '';
      try {
        const st = fs.statSync(source);
        if (!st.isFile()) return { ok: false, msg: '这个路径不是文件' };
        if (st.size > STEAM_MAX_BYTES) return { ok: false, msg: '文件超过 16 MB，不像规则表、Steam 游戏库或 Steam 应用库' };
        text = fs.readFileSync(source, 'utf8');
      } catch (e) {
        return { ok: false, msg: '读取本地文件失败：' + e.message };
      }
      const pr = parseTableText(text);
      if (!pr.ok) {
        return {
          ok: false,
          msg: pr.error.includes('规则表超过')
            ? pr.error
            : '文件内容不是合法的规则表 JSON（支持 { rules: [{ group, match: [...] }] }、Steam 游戏库 { games: { appid: 名称 } } 或 Steam 应用库 { apps: { appid: { name, type } } }）',
        };
      }
      parsed = pr.parsed;
      writeTableCache(id, text);
    } else {
      const r = await fetchTable({ id, kind, source });
      if (!r.ok) return { ok: false, msg: '拉取失败：' + r.error };
      parsed = r.parsed;
    }

    let autoName = rulesets.tableNameFromSource(kind, source);
    if (parsed.format === 'steam' && /^steam[-_ ]?games?$/i.test(autoName)) autoName = 'Steam 游戏库';
    if (parsed.format === 'steam-apps' && /^steam[-_ ]?apps?$/i.test(autoName)) autoName = 'Steam 应用库';
    const name = rulesets.cleanName(o.name) || autoName;
    cfg.settings.ruleTables = tables.concat([{
      id, name, kind, source, enabled: true,
      format: isSteamFormat(parsed.format) ? parsed.format : 'rules',
    }]);
    store.save(cfg);
    rebuildClassifyRules(cfg);
    return rulesListPayload();
  });

  ipcMain.handle('ql:rules:set', async (_e, patch) => {
    const o = patch || {};
    const id = String(o.id || '');
    const cfg = store.load();
    const tables = currentRuleTables(cfg);
    const t = tables.find(x => x.id === id);
    if (!t) return { ok: false, msg: '找不到这张规则表' };
    let justEnabled = false;
    if ('enabled' in o) {
      const want = o.enabled !== false;
      justEnabled = want && !t.enabled;
      t.enabled = want;
    }
    if ('name' in o) {
      const nm = rulesets.cleanName(o.name);
      if (!nm) return { ok: false, msg: '规则表名称不能为空' };
      t.name = nm;
    }
    cfg.settings.ruleTables = tables;
    store.save(cfg);
    rebuildClassifyRules(cfg);
    // ★ v2.0.36：手动启用一张 Steam 网络表（预置的 GitHub 表默认关闭）时，若还没缓存或缓存已过期，
    //   立刻从来源拉最新并覆盖缓存（就是用户点启用就拿到最新，不必再去点「刷新」）
    if (justEnabled && t.kind === 'url' && isSteamFormat(t.format)) {
      let need = true;
      try {
        const st = fs.statSync(tableCachePath(t.id));
        need = Date.now() - st.mtimeMs >= STEAM_REFRESH_TTL;
      } catch { need = true; }
      if (need) await refreshClassifyRules(t.id, { force: true });
    }
    return rulesListPayload();
  });

  ipcMain.handle('ql:rules:remove', (_e, id) => {
    const rid = String(id || '');
    if (rid === rulesets.OFFICIAL_ID) return { ok: false, msg: '官方规则表不能移除，只能关闭' };
    const cfg = store.load();
    const tables = currentRuleTables(cfg);
    if (!tables.some(t => t.id === rid)) return { ok: false, msg: '找不到这张规则表' };
    cfg.settings.ruleTables = tables.filter(t => t.id !== rid);
    store.save(cfg);
    ruleTableStatus.delete(rid);
    tableContentCache.delete(rid);
    try { fs.unlinkSync(tableCachePath(rid)); } catch { /* 没缓存就算了 */ }
    rebuildClassifyRules(cfg);
    return rulesListPayload();
  });

  ipcMain.handle('ql:rules:refresh', async (_e, id) => {
    const r = await refreshClassifyRules(id ? String(id) : '', { force: true });
    const payload = rulesListPayload();
    if (r.ok === false) return Object.assign(payload, { ok: false, msg: r.msg || '', refreshed: [] });
    const refreshed = r.results || [];
    const failed = refreshed.filter(x => !x.ok);
    if (failed.length) {
      payload.ok = false;
      payload.msg = `${failed[0].name}：${failed[0].error || '刷新失败'}`
        + (failed.length > 1 ? `（另有 ${failed.length - 1} 张失败）` : '');
    }
    payload.refreshed = refreshed;
    return payload;
  });

  ipcMain.handle('ql:settings:set', async (_e, patch) => {
    const cfg = store.load();
    Object.assign(cfg.settings, patch || {});
    store.save(cfg);

    const out = { ok: true, settings: cfg.settings };
    if ('hotkey' in patch || 'hotkeyEnabled' in patch) {
      const r = applyHotkey(cfg.settings.hotkey, cfg.settings.hotkeyEnabled);
      out.hotkey = r;
    }
    if ('autostart' in patch) {
      const r = applyAutostart(cfg.settings.autostart);
      if (!r.ok) out.ok = false, out.msg = r.msg;
    }
    if ('sendTo' in patch) {
      const r = await applySendTo(cfg.settings.sendTo);
      out.sendTo = r;
      if (!r.ok) out.ok = false, out.msg = r.msg;
    }
    // 桌面自动同步开关改了 → 立刻启停监控（desktopWatchAll 只是过滤档位，tick 里实时读，不用动）
    if ('desktopWatch' in patch || 'stashAutoSync' in patch) {
      // ★★ v2.0.33：轮询同时服务两件事 —— 「桌面新图标自动同步」与「收纳目录新条目」。
      //   所以只要**任一**开着就得跑；关掉桌面同步不该顺手把收纳目录的发现能力也关掉。
      if (cfg.settings.desktopWatch || cfg.settings.stashAutoSync !== false) startDesktopWatch();
      else stopDesktopWatch();
    }
    // 更新源/自动检查改了 → 立刻推一份新快照，免得界面上还留着按旧设置算出来的状态
    if (svc && ('updateBase' in patch || 'autoUpdate' in patch)) {
      out.update = svc.snapshot();
      try { win?.webContents.send('ql:update-state', out.update); } catch { /* 窗口没了就算了 */ }
    }
    buildTray();
    return out;
  });

  ipcMain.handle('ql:win', (_e, cmd) => {
    if (!win) return { ok: false };
    if (cmd === 'minimize') win.minimize();
    else if (cmd === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (cmd === 'close') win.close();
    else if (cmd === 'toggle') toggleWindow();
    return { ok: true, maximized: win.isMaximized() };
  });

  /* 自更新。★ 四个通道的分工刻意写清：state 只读，check 只查，download 只下不下手，
     apply 是唯一"会动手"的（它会交接助手并让本进程退出）。 */
  ipcMain.handle('ql:update:state', () => (svc ? svc.snapshot() : null));
  ipcMain.handle('ql:update:check', () => (svc ? svc.check({ silent: false }) : { ok: false, reason: '更新服务未就绪' }));
  ipcMain.handle('ql:update:download', () => (svc ? svc.download() : { ok: false, reason: '更新服务未就绪' }));
  ipcMain.handle('ql:update:apply', async () => {
    if (!svc) return { ok: false, reason: '更新服务未就绪' };
    // ★ 这一步会等助手"报活"再退出（最多 4 秒），所以是 async —— 助手没起来就
    //   返回 ok:false 让界面把原因说出来，而不是静默关掉程序。
    const r = await svc.applyAndRestart();
    console.log('[update] 交接结果 =', JSON.stringify(r));
    return r;
  });

  ipcMain.handle('ql:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    packaged: app.isPackaged,
    form: appForm(),                      // dev / portable / installed / green
    exePath: launcherExePath(),
    configFile: store.configFile(),
    configDir: store.configDir(),
    dataDir: dataLocation.dir,             // 数据实际落点
    dataInProgramDir: dataLocation.inProgramDir,
    dataNote: dataLocation.note,
    autostart: autostartState(),
    hotkeyFail,
    hotkeys: globalShortcut.isRegistered(store.load().settings.hotkey || ''),
    // 自更新状态随「关于」一起给 —— 但**不联网**：给的是缓存快照，
    // 真正的网络请求只发生在启动后那一次静默检查、或用户点「检查更新」时。
    update: svc ? svc.snapshot() : null,
  }));

  ipcMain.handle('ql:open-config-dir', () => shell.openPath(store.configDir()));
  ipcMain.handle('ql:open-external', (_e, url) => shell.openExternal(url));
  ipcMain.handle('ql:quit', () => { quitApp(); return { ok: true }; });
  ipcMain.handle('ql:hide', () => { if (win) win.hide(); return { ok: true }; });

  /* 右键菜单 */
  ipcMain.handle('ql:card-menu', (evt, item) => {
    if (MENU_PROBE) return probeMenu('card', item, menus.cardMenuTemplate(item || {}));
    return popupMenu(evt, menus.cardMenuTemplate(item || {}));
  });
  ipcMain.handle('ql:group-menu', (evt, info) => {
    if (MENU_PROBE) return probeMenu('group', info, menus.groupMenuTemplate(info || {}));
    return popupMenu(evt, menus.groupMenuTemplate(info || {}));
  });
  ipcMain.handle('ql:blank-menu', evt => {
    if (MENU_PROBE) return probeMenu('blank', null, menus.blankMenuTemplate());
    return popupMenu(evt, menus.blankMenuTemplate());
  });

  ipcMain.handle('ql:edit-menu', evt => {
    const wc = evt.sender;
    Menu.buildFromTemplate([
      { label: '剪切', role: 'cut' },
      { label: '复制', role: 'copy' },
      { label: '粘贴', role: 'paste' },
      { type: 'separator' },
      { label: '全选', role: 'selectAll' },
    ]).popup({ window: BrowserWindow.fromWebContents(wc) || undefined });
    return { ok: true };
  });

  ipcMain.handle('ql:clipboard', (_e, text) => {
    clipboard.writeText(String(text == null ? '' : text));
    return { ok: true };
  });
}

function quitApp() {
  quitting = true;
  globalShortcut.unregisterAll();
  stopDesktopWatch();
  try { if (tray) tray.destroy(); } catch { /* noop */ }
  app.quit();
}

/* ---------------------------------------------------- 生命周期 */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  /* ★★ 第二个实例只 showWindow() 是不够的。
     单实例锁是按 **userData 目录**上的，而打包形态的 userData 就是程序目录下的 `data\`
     （见上面的 setPath）—— 所以**同一个文件夹里的不同版本共用一把锁**。
     用户双击新版 exe 时，新进程拿不到锁直接退出，前台浮起来的是**旧版窗口**，
     看起来就像"新功能没做"（真踩过：用户报「关于加了吗？」）。
     这里把「你看到的是已在运行的那个版本」明确说出来，并告诉他怎么跑新的。 */
  app.on('second-instance', (_e, argv) => {
    showWindow();
    // ★ 右键「发送到」→ 快捷启动：系统会把被选中的文件路径当参数再起一个实例，
    //   这个实例拿不到锁、在这里交接。把文件路径挑出来交给渲染层走导入链路，
    //   和拖进来是同一套（落「拖入的快捷方式」+ 一键分配）。
    const paths = sendToPathsFromArgs(argv);
    try {
      win?.webContents.send('ql:second-instance', {
        version: app.getVersion(), form: appForm(), paths: paths.length ? paths : [],
      });
    } catch { /* 窗口还没建好就算了，showWindow 已经起到作用 */ }
    if (SECOND_PROBE) {
      setTimeout(() => { try { win?.webContents.send('ql:second-probe'); } catch { /* noop */ } }, 800);
    }
  });

  app.whenReady().then(() => {
    store.init();
    loadClassifyRules();   // 读缓存分类表（同步），读不到就用内置兜底
    // 一次性修正，都排在 createWindow / createTray 之前（否则首屏先按旧名字/旧顺序铺出来闪一下）：
    //   ①「网站」前两项（Google / 百度） ②分组改名迁移（常用网站→网站、易语言→开发）
    //   ③「文件与目录」补系统位置（图片 / 视频） ④默认分组顺序（系统工具 / 桌面收纳 / 文件与目录）
    //   ⑤ Windows 自带工具的中文名（Calculator → 计算器）
    //   ⑥ `.url` 项的 type（app→url，读文件拿真实地址）+ 游戏链接归「游戏」
    try {
      const c = store.load();
      const r = store.ensureWebOrder(c);
      const m = store.migrateGroups(c);
      const f = store.migrateFilesGroup(c);
      const o = store.ensureGroupOrder(c);
      const n = store.localizeToolNames(c);
      const u = store.normalizeUrlItems(c);
      // ⑦「桌面收纳」从"装项的组"改成"镜像视图"：历史项按分类归位（v2.0.33）
      const sv = store.migrateStashGroup(c, classifyRules);
      // ⑧ 分类规则表：补上官方 GitHub 表条目（v2.0.34）+ 预置 Steam 游戏库 / 应用库网络表（v2.0.36，默认关闭）
      const rt = store.ensureRuleTables(c, CLASSIFY_URL, { games: STEAM_GAMES_URL, apps: STEAM_APPS_URL });
      if (r.changed || m.changed || f.changed || o.changed || n.changed || u.changed || sv.changed || rt.changed) {
        store.save(c);
        if (r.added || r.moved) console.log('[migrate] 网站顺序已修正：' + r.note);
        else if (r.note) console.log('[migrate] ' + r.note);
        if (m.note) console.log('[migrate] 分组迁移：' + m.note);
        if (f.added) console.log('[migrate] 文件与目录：' + f.note);
        if (o.note) console.log('[migrate] 分组顺序：' + o.note);
        if (n.note) console.log('[migrate] 工具改名：' + n.note);
        if (u.note) console.log('[migrate] 网址项修正：' + u.note);
        if (sv.note) console.log('[migrate] 收纳视图：' + sv.note);
        if (rt.note) console.log('[migrate] 规则表：' + rt.note);
      }
    } catch (e) {
      console.warn('[migrate] 迁移失败：', e.message);
    }
    createUpdateSvc();
    registerIpc();
    createWindow();
    createTray();
    if (DUP_PROBE) {
      // 只读自检：打印每组"留哪条 / 删哪条"，重点看**带 (n) 副本后缀的有没有被留下**。
      setTimeout(async () => {
        const r = await scanDuplicates();
        if (!r.ok) {
          console.log('[dup-probe] 失败：' + r.msg);
        } else {
          console.log('[dup-probe] 重复组 =', r.groups.length, '| 待删 =', r.total);
          for (const g of r.groups) {
            const k = dedup.copySuffix(g.keep.name) ? '★副本' : ' 正常';
            console.log(`[dup-probe] ${k} 留：${g.keep.name} [${g.keep.groupName}] ${g.keep.path}`);
            for (const d of g.dups) {
              const dn = dedup.copySuffix(d.name) ? '副本' : '正常';
              console.log(`[dup-probe]      删(${dn})：${d.name} [${d.groupName}] ${d.path}`);
            }
          }
          const bad = r.groups.filter(g => dedup.copySuffix(g.keep.name));
          console.log('[dup-probe] 留下了副本项的组 =', bad.length, bad.length ? '★ 有问题' : '（正常）');
        }
        try { app.quit(); } catch { /* noop */ }
      }, 300);
    }
    if (SYNC_PROBE) {
      // 只读自检：**不建窗口的活**——直接对账真实桌面 + 公共桌面 + 收纳目录，
      // 打印"还有几项没识别"，然后退出。改的是真实目录（只读），不改配置。
      setTimeout(async () => {
        const r = await scanUnrecognized();
        if (!r.ok) {
          console.log('[sync-probe] 失败：' + r.msg);
        } else {
          console.log('[sync-probe] 扫描目录 =', r.roots.join(' | '));
          console.log('[sync-probe] 各来源条目数 =', JSON.stringify(r.counts));
          console.log('[sync-probe] 合计 =', r.total, '| 已在启动器里 =', r.inApp, '| 未识别 =', r.count);
          console.log('[sync-probe] 按来源 =', JSON.stringify(r.byWhere));
          const show = (r.missing || []).slice(0, 20).map(m => `${m.where}/${m.name}(${m.type})`);
          console.log('[sync-probe] 前 20 项 =', show.join('、') || '(无)');
        }
        try { app.quit(); } catch { /* noop */ }
      }, 400);
    }
    if (STASH_PROBE) {
      // 只读自检：设置面板滚到「桌面收纳」、打印 info、截一张图，然后正常退出
      win.webContents.once('did-finish-load', () => {
        setTimeout(() => { try { win.webContents.send('ql:stash-probe'); } catch { /* noop */ } }, 700);
      });
    }

    const cfg = store.load();
    if (cfg.settings.hotkeyEnabled) {
      const r = applyHotkey(cfg.settings.hotkey, true);
      if (!r.ok) console.warn('[hotkey]', r.msg);
    }
    // 便携版首次运行：如配置里标记了自启，确保注册项指向当前 exe
    if (cfg.settings.autostart) applyAutostart(true);

    // 「右键发送到」开着就重写一次快捷方式指向当前 exe：
    // 绿色版解压到新目录后旧快捷方式会失效，每次启动刷新一次保证点得动。
    if (cfg.settings.sendTo) {
      applySendTo(true).then(r => {
        if (!r.ok) console.warn('[sendto] 刷新快捷方式失败：', r.msg);
      });
    }

    // 桌面新增图标自动同步：按设置启动监控（默认关）。探针必须离线可重复，跳过。
    // ★★ v2.0.33：同一个 tick 还负责「收纳目录里新出现的条目」，所以「启动自动对账」开着时
    //   也要跑（关掉桌面同步的人照样希望往收纳夹里拖东西能被发现）。桌面那半由 tick 里的
    //   `deskOn` 决定要不要处理，不会因为这里启动了监控就偷偷导入桌面新图标。
    if ((cfg.settings.desktopWatch || cfg.settings.stashAutoSync !== false) && !ANY_PROBE) startDesktopWatch();

    /* 启动自动对账（v2.0.33，默认开）：把「磁盘上有、启动器不认识」的补进去。
       ★ 不跟 desktopWatch 绑：轮询只看得见"变化"，而"程序关着时放进收纳文件夹的"
         「旧版本搬了文件却没写进配置的」恰恰没有变化可看，只有对账能发现。
       ★ 延后 2.5s 跑：不跟首屏抢 IO（一百多个 .lnk 要批量解析）。
       ★ 探针一律跳过（探针必须离线、可重复、不改真实配置）。 */
    if (cfg.settings.stashAutoSync !== false && !ANY_PROBE) {
      setTimeout(() => {
        autoReconcile().catch(e => console.warn('[sync] 启动对账异常：', e.message));
      }, 2500);
    }

    // 上次更新的收尾（更新成功/失败/已下好没重启）—— 纯本地读盘，不发请求
    svc.boot();

    // 后台拉云端分类表（延后跑，不抢启动）。失败静默，智能分类永远有内置/缓存兜底。
    // ★ 不跟 autoUpdate 开关绑：分类表是纯只读数据、不上传任何东西，且离线完全可用。
    if (!ANY_PROBE) setTimeout(() => refreshClassifyRules(), 4000);

    // 后台给存量网站项补真实 favicon（延后跑、只跑一次、失败静默，抓不到就保持 emoji）。
    if (!ANY_PROBE) setTimeout(() => { migrateFavicons().catch(() => {}); }, 10000);

    /* 启动时静默检查一次更新：**默认开**，但只在启动时查这一次 —— 不轮询、不常驻。
       ★ 三处必须同时成立才会跑：设置里开着、不是探针、形态支持自更新。
         探针必须离线可重复，所以 ANY_PROBE 时一律跳过。
       ★ 查到也不自动下载：动手永远等用户点（见 update-service 顶部的约束）。 */
    if (cfg.settings.autoUpdate !== false && !ANY_PROBE && svc.canSelfUpdate().ok) {
      setTimeout(async () => {
        try {
          const r = await svc.check({ silent: true });
          if (r && r.available) {
            console.log('[update] 启动检查发现新版本 v' + r.version + '（计划：' + (r.plan && r.plan.mode) + '）');
            try { win?.webContents.send('ql:update-available', { version: r.version, plan: r.plan }); } catch { /* noop */ }
          } else {
            console.log('[update] 启动检查：' + ((r && r.reason) || ''));
          }
        } catch (e) {
          console.log('[update] 启动检查异常：' + e.message);
        }
      }, START_CHECK_DELAY_MS);
    }

    app.on('activate', () => showWindow());
  });

  app.on('window-all-closed', () => {
    // 托盘常驻，不随窗口关闭退出
    if (quitting) app.quit();
  });

  app.on('before-quit', () => { quitting = true; });
}

process.on('uncaughtException', e => console.error('[main] 未捕获异常:', e));
