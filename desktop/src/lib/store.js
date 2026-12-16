'use strict';
/**
 * 配置存储：读写 userData/config.json
 * 首次运行会尝试从 exe 同级目录或开发目录导入已有 config.json。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const resolveLib = require('./resolve');
const winname = require('./winname');
const urlsc = require('./urlshortcut');
const classify = require('./classify');

const PALETTE = ['#3b6cf6', '#7c5cff', '#12b886', '#ff8a3d',
  '#f2506e', '#14b8c4', '#f0b429', '#8b8f9a'];

let configPath = null;

function expandEnv(p) {
  if (!p) return '';
  let s = String(p);
  if (s.startsWith('~')) s = path.join(app.getPath('home'), s.slice(1));
  s = s.replace(/%([^%]+)%/g, (m, name) => {
    const v = process.env[name] || process.env[name.toUpperCase()];
    return v === undefined ? m : v;
  });
  return s;
}

function pathExists(p) {
  if (!p) return false;
  const s = expandEnv(p);
  if (/^https?:\/\//i.test(s)) return true;
  // 裸命令名（powershell.exe / python.exe / wt.exe）只存在于 PATH 里，
  // 以前只查 System32 与 SystemRoot，于是卡片把一堆装好的程序标成「路径不存在」。
  return resolveLib.exists(s);
}

const SHELL_EXT = ['.msc', '.cpl', '.appref-ms', '.url', '.lnk'];

function itemOk(item) {
  const type = item.type || 'app';
  // 网址没有本地文件；命令是**一整行 shell 语句**，本来就没有"路径"可查。
  // 这里必须与 keep() 的保留条件保持一致，否则「本机磁盘」这种
  // `explorer.exe "shell:MyComputerFolder"` 会被标成「路径不存在」。
  if (type === 'url' || type === 'cmd') return true;
  const p = expandEnv((item.path || '').trim());
  if (!p) return false;
  if (pathExists(p)) return true;
  const low = p.toLowerCase();
  if (SHELL_EXT.some(e => low.endsWith(e))) return true;
  return false;
}

function uid() { return crypto.randomBytes(4).toString('hex'); }

function newItem(name, icon, type, p, extra = {}) {
  return Object.assign({
    id: uid(), name, icon, type, path: p,
    args: '', cwd: '', desc: '', elevate: false, console: false,
    favorite: false, useCount: 0, lastUsed: 0, createdAt: Math.floor(Date.now() / 1000),
  }, extra);
}

function keep(list) {
  return list.filter(i => pathExists(i.path) || (i.type === 'url' || i.type === 'cmd'));
}

function dedupeName(list) {
  const seen = new Set();
  return list.filter(i => {
    const k = i.name + '|' + i.type;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function buildGroups() {
  const home = app.getPath('home');
  const VSC = [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe')];

  let groups = [
    {
      // ★ 顺序有讲究（用户明确要求）：系统工具 → 文件与目录 在最前面，其余分组跟在后面。
      //   存量配置不会因为改了这里就自动重排 —— 见 ensureGroupOrder()。
      //   「桌面收纳」不在这里定义：它是**按需创建**的组（第一次收纳时由 ensureGroup 建），
      //   没开启收纳的人侧栏里看不到它 —— 用户要求「开启才显示、关闭不显示」。
      //   建它时 topSlotIndex 会把它放到最上面，所以 TOP_ORDER 里仍然有 'stash'。
      id: 'tools', name: '系统工具', icon: '🛠️', color: PALETTE[2],
      items: keep([
        newItem('任务管理器', '📊', 'app', 'taskmgr.exe'),
        newItem('服务', '🔧', 'app', 'services.msc'),
        newItem('设备管理器', '🖨️', 'app', 'devmgmt.msc'),
        newItem('注册表编辑器', '🗝️', 'app', 'regedit.exe'),
        newItem('计算器', '🧮', 'app', 'calc.exe'),
        newItem('记事本', '📝', 'app', 'notepad.exe'),
        newItem('终端', '🖥️', 'app', 'wt.exe'),
        newItem('控制面板', '🎛️', 'cmd', 'control.exe', { desc: 'Control Panel' }),
      ]),
    },
    {
      id: 'files', name: '文件与目录', icon: '📁', color: PALETTE[0],
      items: keep([
        newItem('下载', '📥', 'folder', path.join(home, 'Downloads'), { desc: 'Downloads' }),
        newItem('桌面', '🗂️', 'folder', path.join(home, 'Desktop'), { desc: 'Desktop' }),
        newItem('文档', '📄', 'folder', path.join(home, 'Documents'), { desc: 'Documents' }),
        newItem('图片', '🖼️', 'folder', path.join(home, 'Pictures'), { desc: 'Pictures' }),
        newItem('视频', '🎬', 'folder', path.join(home, 'Videos'), { desc: 'Videos' }),
        newItem('工作区', '🧰', 'folder', 'D:\\WorkBuddy', { desc: 'D:\\WorkBuddy' }),
        newItem('本机磁盘', '💽', 'cmd', 'explorer.exe "shell:MyComputerFolder"', { desc: '资源管理器 · 此电脑' }),
        newItem('回收站', '🗑️', 'cmd', 'explorer.exe "shell:RecycleBinFolder"', { desc: '资源管理器 · 回收站' }),
      ]),
    },
    {
      id: 'dev', name: '开发', icon: '💻', color: PALETTE[1],
      items: keep([
        newItem('VS Code', '💻', 'app', VSC[0]),
        newItem('PowerShell', '⚡', 'app', 'powershell.exe'),
        newItem('命令提示符', '▪️', 'app', 'cmd.exe'),
        newItem('Python', '🐍', 'app', 'python.exe'),
        newItem('Git Bash', '🐙', 'app', 'C:\\Program Files\\Git\\git-bash.exe'),
      ]),
    },
    {
      // 顺序有讲究：Google 第一、百度第二（用户明确要求）。
      // 已有配置不会因为改了这里就自动重排 —— 见下面的 WEB_TOP / ensureWebOrder()。
      id: 'web', name: '网站', icon: '🌐', color: PALETTE[5],
      items: [
        newItem('Google', '🔍', 'url', 'https://www.google.com/', { desc: 'google.com' }),
        newItem('百度', '🐾', 'url', 'https://www.baidu.com/', { desc: 'baidu.com' }),
        newItem('GitHub', '🐙', 'url', 'https://github.com/qzrsa', { desc: 'github.com' }),
        newItem('阿里云控制台', '☁️', 'url', 'https://ecs.console.aliyun.com/', { desc: 'ecs.console.aliyun.com' }),
        newItem('腾讯云 EdgeOne', '🌀', 'url', 'https://console.cloud.tencent.com/edgeone', { desc: 'console.cloud.tencent.com' }),
        newItem('WorkBuddy 文档', '📘', 'url', 'https://www.workbuddy.cn/docs/workbuddy/Overview', { desc: 'workbuddy.cn/docs' }),
      ],
    },
    {
      // 普通软件的兜底落点：智能分类拿不准的 .exe 都归这里（classifyItem 的 SOFTWARE_GROUP）。
      // 初始为空 —— 靠导入时按名字复用；空组也要保留（filter 单独放行 apps）。
      id: 'apps', name: '软件', icon: '🚀', color: PALETTE[6],
      items: [],
    },
  ];

  // ★ v2.0.22：空的「桌面收纳」不再保留 —— 没用收纳的人不该在侧栏看到一格空目录
  //   （用户要求「开启桌面收纳才显示这个分组，关闭时不显示」）。收纳进东西就有了、
  //   「还原」搬空之后自动消失，不需要额外的开关。
  groups = groups.map(g => Object.assign({}, g, { items: dedupeName(g.items) }))
    .filter(g => g.items.length || g.id === 'apps');
  return groups;
}

function defaultConfig() {
  return {
    version: 2,
    settings: {
      theme: 'light',
      sort: 'custom',
      // Alt+Space 常被系统/输入法/其他工具占用（本机实测被占），
      // 默认改用 Ctrl+Alt+Space：冲突概率低，且单手可及。
      hotkey: 'Ctrl+Alt+Space',
      hotkeyEnabled: true,
      autostart: false,
      // 右键「发送到」→ 快捷启动。默认关：要主动开，程序才会往 SendTo 目录写快捷方式。
      sendTo: false,
      // 智能分类：没指定落点时，导入的快捷方式按确定性信号自动归类。
      // 默认开；关掉后导入一律落「拖入的快捷方式」。一键整理所有项仍是手动动作。
      smartClassify: true,
      // 分类规则表（v2.0.34）：多张关键词表，启用的按列表顺序合并（官方表在首位）。
      // 这里留空，首次启动由 ensureRuleTables 把官方 GitHub 表补进来；
      // 之后用户在「分类规则表」窗口里加/删/开关都只改这份数组。
      ruleTables: [],
      closeAction: 'tray',
      trayQuick: 'top',
      hoverActions: false,
      // 界面动画开关：卡片入场 pop、toast 滑入滑出、分组 rise 等装饰性动画。
      // 关闭后这些效果都不播（transition 即时反馈保留），界面更"实"、拖动完不再闪。
      animations: true,
      // 启动时停在哪个分组：
      //   'last' = 记住上次打开的那个（默认，避免每次都被踢回「全部」）
      //   'all' / 'recent' / 'fav' = 固定虚拟视图
      //   'g:<分组id>' = 固定到某个真实分组
      // lastGroup 只在 startGroup==='last' 时有意义，但一直跟着写，
      // 这样用户切回「记住上次」时立刻就是上次的位置。
      startGroup: 'last',
      lastGroup: 'all',
      // 启动时静默检查一次更新。**默认开**，且只在启动时查这一次 ——
      // 不轮询、不常驻、不后台盯着；查到也不自动下载，动手永远等用户点。
      autoUpdate: true,
      // 更新源。留空 = GitHub Release 的 latest/download。
      // 允许改成镜像/代理：本机实测国内直连 GitHub 资产常断流，
      // 而"更新器只能用某个镜像"是最容易被忽略的失败原因，所以做成显式配置项。
      updateBase: '',
      // 上一次已经弹过提示的更新结果（形如 `applied|1.2.0|<时间>`）。
      // 靠它让"更新成功/失败"的提示**只出现一次**，跨重启也不会重复。
      lastUpdateNotice: '',
      // 个性化：自定义背景图（data:image/... 的 JPEG dataURL，空 = 用默认光斑背景），
      // 以及背景模糊度（px，0 = 不模糊）。图片由主进程选图时压缩到 2560px 内、质量 85，
      // 存在设置里随配置走（和图标一样是 dataURL，不落盘成文件）。
      bg: '',
      bgBlur: 0,
      // 图标提取逻辑的版本号（和 renderer 的 ICON_REV 对齐）。升级后老数据会自动补一次：
      //  rev 2：`<=1.3.1` 给 `.lnk` 提的是通用占位图（不追目标）
      //  rev 3：`<=1.4.3` 给 `.url` 一律写 🌐
      //  rev 4：`<=1.4.4` 的 `.exe` 走 app.getFileIcon，成片是同一张"窗口+蓝块"
      iconRev: 1,
      // 桌面新增图标自动同步：往桌面放新图标/快捷方式时自动收进启动项。
      // 默认关；只加新、不删（删除走「清理无效项」）；程序运行时才监控。
      desktopWatch: false,
      // 桌面同步的过滤：false（默认）= 只认 .lnk/.url/.exe 等快捷方式与程序、
      //   跳过隐藏/临时文件；true = 不过滤，桌面任何新增文件（含 desktop.ini/Thumbs.db/临时）都收。
      desktopWatchAll: false,
      // 接管桌面：桌面新增的图标不留在桌面上，直接搬进收纳目录并收进「桌面收纳」分组。
      // 默认关 —— 文件从桌面"消失"这件事必须用户主动要，不能默认干。
      desktopStashNew: false,
      // 桌面收纳目录：把桌面图标整批挪到哪儿。空 = 主目录下的「桌面收纳」（首次收纳时算出来存进来）。
      // ★ 不放程序目录：卸载安装版会连 data\ 一起删，桌面图标就真丢了。
      stashDir: '',
      // 启动时自动对账（v2.0.33，默认开）：拿桌面两处 + 收纳目录的**磁盘现状**跟配置比一遍，
      //   把「文件在、启动器不认识」的补进去 —— **只补索引，不动文件**。
      //   为什么需要：轮询只看得见"变化"，程序关着时放进收纳目录的、
      //   或旧版本"搬了文件却没写进配置"的那些，基线里本来就有，永远算不出新增。
      stashAutoSync: true,
    },
    groups: buildGroups(),
  };
}

function candidateConfigFiles() {
  const out = [];
  const dirs = [];
  if (process.env.PORTABLE_EXECUTABLE_DIR) dirs.push(process.env.PORTABLE_EXECUTABLE_DIR);
  try { dirs.push(path.dirname(app.getPath('exe'))); } catch { /* noop */ }
  dirs.push(path.resolve(__dirname, '..', '..', '..'));  // desktop/src/lib -> 项目根
  for (const d of dirs) out.push(path.join(d, 'config.json'));
  return out;
}

function init() {
  configPath = path.join(app.getPath('userData'), 'config.json');

  if (!fs.existsSync(configPath)) {
    // 尝试导入既有的 config.json（旧 Web 版 / 便携版同级目录）
    for (const c of candidateConfigFiles()) {
      try {
        if (!fs.existsSync(c) || path.resolve(c) === path.resolve(configPath)) continue;
        const raw = JSON.parse(fs.readFileSync(c, 'utf8'));
        if (raw && Array.isArray(raw.groups)) {
          const merged = Object.assign(defaultConfig(), raw);
          merged.settings = Object.assign(defaultConfig().settings, raw.settings || {});
          fs.mkdirSync(path.dirname(configPath), { recursive: true });
          fs.writeFileSync(configPath, JSON.stringify(merged, null, 2), 'utf8');
          console.log('[store] 已导入既有配置:', c);
          break;
        }
      } catch { /* 忽略，继续下一个候选 */ }
    }
  }
  if (!fs.existsSync(configPath)) save(defaultConfig());
  return configPath;
}

function load() {
  if (!configPath) init();
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!cfg || !Array.isArray(cfg.groups)) throw new Error('结构不正确');
    cfg.settings = Object.assign(defaultConfig().settings, cfg.settings || {});
    // 补齐旧版本缺失字段
    cfg.groups.forEach(g => (g.items || []).forEach(i => {
      if (typeof i.favorite !== 'boolean') i.favorite = false;
      if (typeof i.useCount !== 'number') i.useCount = 0;
      if (typeof i.lastUsed !== 'number') i.lastUsed = 0;
    }));
    return cfg;
  } catch (e) {
    try {
      const bak = configPath.replace(/\.json$/, `.broken.${Date.now()}.json`);
      fs.copyFileSync(configPath, bak);
      console.error('[store] 配置损坏，已备份到', bak, e.message);
    } catch { /* noop */ }
    const cfg = defaultConfig();
    save(cfg);
    return cfg;
  }
}

function save(cfg) {
  if (!configPath) init();
  const tmp = configPath + '.tmp';
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, configPath);
  return true;
}

function annotate(cfg) {
  cfg.groups.forEach(g => (g.items || []).forEach(i => {
    try { i._exists = itemOk(i); } catch { i._exists = true; }
  }));
  return cfg;
}

/** v2.0.22：用户明确要求的置顶分组顺序（桌面收纳在最上，其次系统工具、文件与目录）。 */
const TOP_ORDER = ['stash', 'tools', 'files'];

/** 新组该插在第几位：固定名单里的按 TOP_ORDER 落位，其余照旧放最后。 */
function topSlotIndex(groups, id) {
  const list = groups || [];
  const at = TOP_ORDER.indexOf(id);
  if (at < 0) return list.length;
  for (let i = at + 1; i < TOP_ORDER.length; i++) {
    const j = list.findIndex(x => x && x.id === TOP_ORDER[i]);
    if (j >= 0) return j;
  }
  for (let i = at - 1; i >= 0; i--) {
    const j = list.findIndex(x => x && x.id === TOP_ORDER[i]);
    if (j >= 0) return j + 1;
  }
  return list.length;
}

/** 按 id 找分组，没有就以给定外观创建（用于「拖入的快捷方式」这类按需分组） */
function ensureGroup(cfg, id, name, icon, colorIdx = 4) {
  let g = (cfg.groups || []).find(x => x.id === id);
  if (!g) {
    g = { id, name, icon, color: PALETTE[colorIdx % PALETTE.length], items: [] };
    // ★ 「桌面收纳」是第一次收纳时才建的，也要落在「系统工具」之后、「文件与目录」之前，
    //   不然新装看到的位置和用起来之后的位置对不上。
    (cfg.groups || (cfg.groups = [])).splice(topSlotIndex(cfg.groups, id), 0, g);
  }
  if (!Array.isArray(g.items)) g.items = [];
  return g;
}

/* 默认组「名字 → 固定 id」。智能分类命中默认组名时，必须落到默认组（复用/补建），
   绝不能另起一个同名的 auto 组 —— 否则「软件」会跟默认「软件」组撞名，出现两个同名组。 */
const DEFAULT_GROUP_ID = {
  '文件与目录': 'files',
  '系统工具': 'tools',
  '开发': 'dev',
  '网站': 'web',
  '软件': 'apps',
};

/**
 * 按**名字**找分组，没有就新建（用于智能分类：把「游戏/设计/办公」这类类别名落成组）。
 * ★ 默认组名（软件/开发/网站/系统工具/文件与目录）优先按固定 id 复用，绝不另起同名组；
 *   其余类别名（游戏/设计/办公/媒体/下载/AI/社交）找不到才新建 auto 组。
 * ★ 名字命中是幂等的：组一旦建了，下次分类再按名字找就找到它，不会重复建。
 */
function ensureGroupByName(cfg, name, icon) {
  const fixedId = DEFAULT_GROUP_ID[name];
  let g = fixedId ? (cfg.groups || []).find(x => x && x.id === fixedId) : null;
  if (!g) g = (cfg.groups || []).find(x => x && x.name === name);
  if (!g) {
    g = {
      id: fixedId || uid(),
      name, icon: icon || '📦',
      color: PALETTE[(cfg.groups || []).length % PALETTE.length],
      items: [],
    };
    // 只有非默认组才标 auto（分类体系组）；默认组按默认 id 重建，不标 auto
    if (!fixedId) g.auto = true;
    cfg.groups.push(g);
  }
  if (!Array.isArray(g.items)) g.items = [];
  return g;
}

function configDir() { return configPath ? path.dirname(configPath) : app.getPath('userData'); }
function configFile() { return configPath || init(); }

/** 判断"同一个启动项"的指纹：类型 + 路径（大小写不敏感）。改过名字也算同一项。 */
function itemKey(i) {
  return `${(i && i.type) || 'app'}|${String((i && i.path) || '').toLowerCase()}`;
}

/**
 * 恢复默认分组 / 默认启动项 —— **只补不删**，幂等。
 *
 * 用途：用户「全选 → 删除」把「文件与目录 / 系统工具 / 开发 / 网站 / 软件」误删之后，
 * 一键把它们找回来。刻意不做"清空重来"：那会把用户自己建的分组、改过的名字、
 * 挑过的图标、收藏与使用次数一起冲掉 —— 恢复应该是加法，不是重置。
 *
 * 规则：
 *  - 分组 id 已存在 → 只补它缺的默认项，追加到**末尾**（按 type|path 去重，改过名也不重复）
 *  - 分组不存在 → 整组追加到**末尾**（不打乱用户自己的分组顺序）
 *  - 用户自建的分组、自己加的项、所有设置，一律不碰
 *  - `dropped` / `scanned` 这类"按需生成"的分组不在默认里，不会被凭空造出来
 *
 * @returns {{groupsAdded:number, itemsAdded:number, groups:string[]}}
 */
function restoreDefaults(cfg) {
  const out = { groupsAdded: 0, itemsAdded: 0, groups: [] };
  if (!cfg || !Array.isArray(cfg.groups)) return out;

  for (const d of buildGroups()) {
    let g = cfg.groups.find(x => x && x.id === d.id);
    if (!g) {
      g = {
        id: d.id, name: d.name, icon: d.icon, color: d.color,
        items: (d.items || []).map(i => Object.assign({}, i)),
      };
      // ★ 用 topSlotIndex 落位而不是 push：补回的「系统工具 / 桌面收纳 / 文件与目录」
      //   得回到最前面那三格（否则用户点完「恢复默认」看到顺序又乱了，还以为没恢复）。
      cfg.groups.splice(topSlotIndex(cfg.groups, d.id), 0, g);
      out.groupsAdded++;
      out.itemsAdded += g.items.length;
      out.groups.push(`${g.name}（+${g.items.length}）`);
      continue;
    }
    if (!Array.isArray(g.items)) g.items = [];
    const have = new Set(g.items.map(itemKey));
    let n = 0;
    for (const di of (d.items || [])) {
      const k = itemKey(di);
      if (have.has(k)) continue;
      g.items.push(Object.assign({}, di));
      have.add(k);
      n++;
    }
    if (n) {
      out.itemsAdded += n;
      out.groups.push(`${g.name}（+${n}）`);
    }
  }
  return out;
}

/* ---------------------------------------------- 网站：前两项固定 */

/**
 * 「网站」第一项 = Google、第二项 = 百度。
 *
 * ★ 光改 `buildGroups()` 只对新装生效 —— 配置一旦落盘就再也不看默认值了，
 *   老用户永远是当初那套顺序（GitHub / 阿里云在最前）。所以这里补一次
 *   **一次性修正**，开关是 `settings.webOrderRev`：
 *    - 已有的 Google / 百度 → **移**到最前两位（不重新造，收藏与使用次数都留着）
 *    - 没有 → 补在第一位 / 第二位
 *    - 认项**按网址域名**，不按名字：用户把「百度」改名成「搜中文」也认得出
 *    - 其余项（含用户自建的）保持原来的相对顺序，一个都不删
 *    - 只跑一次；跑完置 rev，之后用户自己怎么排都不再干预
 */
const WEB_ORDER_REV = 1;

/** 取网址的 host（小写、去 www、去端口）。不是 http(s) 开头的返回 ''。 */
function hostOf(p) {
  const m = String(p || '').trim().match(/^[a-z]+:\/\/([^/?#]+)/i);
  if (!m) return '';
  return m[1].toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
}

const WEB_TOP = [
  { name: 'Google', icon: '🔍', path: 'https://www.google.com/', desc: 'google.com',
    test: h => /^google\.[a-z.]+$/.test(h) },
  { name: '百度', icon: '🐾', path: 'https://www.baidu.com/', desc: 'baidu.com',
    test: h => /^baidu\.com$/.test(h) },
];

/**
 * @returns {{changed:boolean, added:number, moved:number, note:string}}
 *   changed=true 表示 cfg 被改动过（含仅仅置了 rev），调用方据此决定要不要写盘。
 */
function ensureWebOrder(cfg) {
  const out = { changed: false, added: 0, moved: 0, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};

  // 修正过就再也不动它 —— 之后是用户自己的顺序
  if (Number(cfg.settings.webOrderRev || 0) >= WEB_ORDER_REV) return out;

  cfg.settings.webOrderRev = WEB_ORDER_REV;
  out.changed = true;

  const g = Array.isArray(cfg.groups) ? cfg.groups.find(x => x && x.id === 'web') : null;
  if (!g || !Array.isArray(g.items)) {
    // 分组被删掉 / 还没建：只打标记。恢复默认时会按新顺序整组补回来
    out.note = '没有「网站」分组，只记标记';
    return out;
  }

  const posBefore = new Map();
  g.items.forEach((i, n) => { if (i) posBefore.set(i, n); });

  const rest = g.items.slice();
  const head = [];
  for (const t of WEB_TOP) {
    const idx = rest.findIndex(i => i && i.type === 'url' && t.test(hostOf(i.path)));
    if (idx >= 0) head.push(rest.splice(idx, 1)[0]);
    else { head.push(newItem(t.name, t.icon, 'url', t.path, { desc: t.desc })); out.added++; }
  }
  // 已有项里真的被挪了位置的有几个（只用于日志，别拿它当"变没变"的判据）
  head.forEach((i, n) => { if (posBefore.has(i) && posBefore.get(i) !== n) out.moved++; });

  g.items = head.concat(rest);
  out.note = `新增 ${out.added} 项、挪动 ${out.moved} 项`;
  return out;
}

/* ---------------------------------------------- 分组改名迁移（v2.0.0） */

/**
 * 一次性分组迁移：把老配置里的旧组名 / 旧分类改成新体系。
 *
 * 做的事：
 *   1. 「常用网站」组 → 改名「网站」（id 仍是 web）
 *   2. 「易语言」组 → 整组并入「开发」（.e/.ec 不再单独成组）
 *
 * 开关 `settings.groupRev`（rev 1）—— 只跑一次。光改 buildGroups 只对新装生效，
 * 老配置落盘后再也不看默认值，所以这里补一次修正。
 */
const GROUP_REV = 2;

function migrateGroups(cfg) {
  const out = { changed: false, renamed: 0, merged: 0, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (Number(cfg.settings.groupRev || 0) >= GROUP_REV) return out;

  cfg.settings.groupRev = GROUP_REV;
  out.changed = true;

  const groups = Array.isArray(cfg.groups) ? cfg.groups : null;
  if (!groups) return out;

  // ①「常用网站」→「网站」
  for (const g of groups) {
    if (g && g.name === '常用网站') { g.name = '网站'; out.renamed++; }
  }

  // ②「易语言」组整组并入「开发」，删掉易语言组
  const eIdx = groups.findIndex(g => g && g.name === '易语言');
  if (eIdx >= 0) {
    const e = groups[eIdx];
    const items = Array.isArray(e.items) ? e.items : [];
    const dev = groups.find(g => g && (g.id === 'dev' || g.name === '开发'));
    if (dev) {
      if (!Array.isArray(dev.items)) dev.items = [];
      dev.items.push(...items);
      out.merged += items.length;
    }
    groups.splice(eIdx, 1);
    out.changed = true;
  }

  // ③ 合并「同名默认组」（rev 2）：老数据可能同时存在默认组（apps「软件」）和智能分类
  //    新建的同名 auto 组（「软件」），导致两个同名组。把重复组的项并入默认组、删掉重复组。
  for (const name of Object.keys(DEFAULT_GROUP_ID)) {
    const defId = DEFAULT_GROUP_ID[name];
    const dups = groups.filter(g => g && g.name === name && g.id !== defId);
    if (!dups.length) continue;
    let target = groups.find(g => g && g.id === defId);
    if (!target) {
      // 默认组缺失：让第一个重复组顶替成默认组（改 id、去 auto），其余并入它
      target = dups[0];
      target.id = defId;
      delete target.auto;
      dups.shift();
    }
    if (!Array.isArray(target.items)) target.items = [];
    for (const d of dups) {
      target.items.push(...(Array.isArray(d.items) ? d.items : []));
      out.merged += Array.isArray(d.items) ? d.items.length : 0;
    }
    for (const d of dups) {
      const idx = groups.indexOf(d);
      if (idx >= 0) groups.splice(idx, 1);
    }
    out.changed = true;
  }

  const notes = [];
  if (out.renamed) notes.push(`常用网站→网站 ${out.renamed} 组`);
  if (out.merged) notes.push(`合并重复项 ${out.merged} 项`);
  out.note = notes.join('；');
  return out;
}

/* ---------------------------------------------- 「文件与目录」补系统位置（v2.0.14 / v2.0.15） */

/**
 * 一次性给「文件与目录」补齐资源管理器左侧那几个标准位置（图片 / 视频 / 回收站）。
 *
 * ★ 同 Web 顺序一样：光改 `buildGroups()` 只对新装生效，老配置落盘后再不看默认值。
 *   开关 `settings.filesRev` —— 只跑一次（v2.0.14=rev1 补图片/视频；v2.0.15=rev2 补回收站）。
 * 规则：
 *   - 已有同路径（不分大小写）→ 不动（用户自己加过就不重复加）
 *   - 每项各自指定「插在谁后面」（`after`），锚点找不到就追加到末尾
 *   - 只碰 files 这一组，其余组与用户自建项一个都不动
 */
const FILES_REV = 2;

const FILES_EXTRA = [
  { name: '图片', icon: '🖼️', dir: 'Pictures', desc: 'Pictures', after: '文档' },
  { name: '视频', icon: '🎬', dir: 'Videos', desc: 'Videos', after: '图片' },
  { name: '回收站', icon: '🗑️', cmd: 'explorer.exe "shell:RecycleBinFolder"', desc: '资源管理器 · 回收站', after: '本机磁盘' },
];

function migrateFilesGroup(cfg, homeDir) {
  const out = { changed: false, added: 0, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (Number(cfg.settings.filesRev || 0) >= FILES_REV) return out;

  cfg.settings.filesRev = FILES_REV;
  out.changed = true;

  const groups = Array.isArray(cfg.groups) ? cfg.groups : null;
  const g = groups ? groups.find(x => x && (x.id === 'files' || x.name === '文件与目录')) : null;
  if (!g || !Array.isArray(g.items)) {
    out.note = '没有「文件与目录」分组，只记标记';
    return out;
  }

  const home = homeDir || app.getPath('home');
  const seen = new Set(g.items.filter(Boolean).map(i => String(i.path || '').toLowerCase()));

  for (const e of FILES_EXTRA) {
    const p = e.cmd || path.join(home, e.dir);
    if (seen.has(p.toLowerCase())) continue;
    seen.add(p.toLowerCase());
    const it = e.cmd
      ? newItem(e.name, e.icon, 'cmd', e.cmd, { desc: e.desc })
      : newItem(e.name, e.icon, 'folder', p, { desc: e.desc });
    const anchorIdx = g.items.findIndex(i => i && i.name === e.after);
    const at = anchorIdx >= 0 ? anchorIdx + 1 : g.items.length;
    g.items.splice(at, 0, it);
    out.added++;
  }
  out.note = out.added ? `新增 ${out.added} 项系统位置` : '已经有了，不用补';
  return out;
}

/* ---------------------------------------------- 默认分组顺序（v2.0.20 / v2.0.22） */

/**
 * 把「桌面收纳 / 系统工具 / 文件与目录」提到侧栏最前面（顺序就是 `cfg.groups` 的数组顺序）。
 *
 * ★ 只跑一次（`settings.groupOrderRev`）：侧栏顺序允许用户手动拖（`reorderGroup()`），
 *   跑过一次之后就再也不干预 —— 否则每次启动都把人家拖好的顺序重置，那就成 bug 了。
 * ★ 不新建分组，只调整**已有的**那几组的相对位置；没有「桌面收纳」的配置保持原样。
 * ★ rev 2（v2.0.22）：用户要求把「桌面收纳」从第二位挪到**最上面**，所以升一版再跑一次
 *   （rev 1 是 tools/stash/files，rev 2 是 stash/tools/files）。
 */
const GROUP_ORDER_REV = 2;

function ensureGroupOrder(cfg) {
  const out = { changed: false, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (Number(cfg.settings.groupOrderRev || 0) >= GROUP_ORDER_REV) return out;
  cfg.settings.groupOrderRev = GROUP_ORDER_REV;

  const groups = Array.isArray(cfg.groups) ? cfg.groups : [];
  if (!groups.length) return out;
  const top = TOP_ORDER.map(id => groups.find(g => g && g.id === id)).filter(Boolean);
  if (!top.length) { out.note = '没有需要提前的分组，只记标记'; return out; }
  const next = top.concat(groups.filter(g => top.indexOf(g) < 0));
  if (next.every((g, i) => g === groups[i])) return out;      // 已经是对的，不用写盘
  cfg.groups = next;
  out.changed = true;
  out.note = '顺序调整为「' + top.map(g => g.name).join(' / ') + '」在最前';
  return out;
}

/* ---------------------------------------------- Windows 自带工具改中文名（v2.0.20） */

/**
 * 开始菜单进来的系统工具是 `.lnk`，导入时用的是文件名 —— 于是「计算器」变成了 `Calculator`。
 * 这里一次性把**确实是 Windows 自带工具**的项改成中文名（判定在 `lib/winname.js`）：
 * 名字精确命中 + 路径像系统工具（System32 / .msc / .cpl / 开始菜单的系统文件夹 / 裸命令名），
 * 两条同时满足才改 —— 用户自己叫 `Notepad` 的第三方程序不会被误改。
 * ★ 只跑一次（`settings.winNameRev`）：之后用户手动改的名字不再动。
 */
const WIN_NAME_REV = 1;

function localizeToolNames(cfg) {
  const out = { changed: false, renamed: 0, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (Number(cfg.settings.winNameRev || 0) >= WIN_NAME_REV) return out;
  cfg.settings.winNameRev = WIN_NAME_REV;

  for (const g of (cfg.groups || [])) {
    for (const it of (g && g.items) || []) {
      if (!winname.shouldRename(it)) continue;
      it.name = winname.zhName(it.name) || it.name;
      out.renamed++;
    }
  }
  out.changed = out.renamed > 0;
  if (out.renamed) out.note = `${out.renamed} 个 Windows 自带工具改成中文名`;
  return out;
}

/* ---------------------------------------------- `.url` 项的 type 修正（v2.0.21） */

/**
 * 开始菜单里的 `.url`（Internet 快捷方式）以前被当成「指向 .url 文件的程序」导进来：
 * `type: 'app'`、`path: '…\方舟 生存飞升.url'`。但文件里存的是 `URL=steam://rungameid/2399830` ——
 * 它其实是个**网址**。type 判错的直接后果是同一款游戏两条记录：
 *   一条 `app|…\xxx.url`（在「游戏」组），一条 `url|steam://rungameid/…`（在「网站」组），
 * 而判重身份里带 type 和路径，两条永远认不出是同一个，「清理重复项」也就清不掉。
 *
 * 这里一次性把已有的 `.url` 项改成 `type: 'url'` + 真实地址（`scan.js` 导入侧已同步修好）。
 * ★ 读不到 `URL=` / 文件已删的项原样不动 —— 转换必须基于真数据，不能凭空造地址。
 * ★ 图标不重提：项里已提取好的 `icon`（dataURL）原样保留，转换后不会退化成 🌐。
 * ★ `desc` 只在原来为空时才补，不覆盖用户自己写的说明。
 */
const URL_TYPE_REV = 1;

function normalizeUrlItems(cfg) {
  const out = { changed: false, fixed: 0, moved: 0, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (Number(cfg.settings.urlTypeRev || 0) >= URL_TYPE_REV) return out;
  cfg.settings.urlTypeRev = URL_TYPE_REV;

  for (const g of (cfg.groups || [])) {
    for (const it of (g && g.items) || []) {
      if (!it || it.type !== 'app') continue;
      if (!/\.url$/i.test(String(it.path || ''))) continue;
      const sc = urlsc.readUrlShortcut(it.path);
      const url = sc ? urlsc.normalizeUrl(sc.url) : '';
      if (!url) continue;                     // 读不到就保持原样，别把项改成打不开的东西
      it.type = 'url';
      it.path = url;
      if (!it.desc) it.desc = urlsc.descForUrl(url);
      out.fixed++;
    }
  }

  // 归位：游戏平台协议（steam:// …）本该在「游戏」，之前全被「url→网站」抓进了「网站」。
  // ★ 只搬这一种、只搬「不在游戏组」的项；其它分类偏差留给用户点「一键整理」。
  // ★ 绝不碰「桌面收纳」组（用户明确要求：那组等于桌面镜像，已经分过一次类了）。
  const gameGid = ((cfg.groups || []).find(x => x && x.name === '游戏' && x.id !== 'stash') || {}).id;
  if (gameGid && classify.GAME_PROTO) {
    for (const g of (cfg.groups || [])) {
      if (!g || g.id === 'stash' || g.id === gameGid) continue;
      const stay = [];
      for (const it of (g.items || [])) {
        const isGameUrl = it && it.type === 'url' && classify.GAME_PROTO.test(String(it.path || '').trim());
        if (isGameUrl) {
          const dst = (cfg.groups || []).find(x => x && x.id === gameGid);
          if (dst) { (dst.items || (dst.items = [])).push(it); out.moved++; continue; }
        }
        stay.push(it);
      }
      g.items = stay;
    }
  }

  out.changed = out.fixed > 0 || out.moved > 0;
  const bits = [];
  if (out.fixed) bits.push(`${out.fixed} 个 .url 快捷方式改成真实网址`);
  if (out.moved) bits.push(`${out.moved} 个游戏链接从「网站」挪到「游戏」`);
  if (bits.length) out.note = bits.join('，');
  return out;
}

const STASH_VIEW_REV = 1;

/**
 * 把「桌面收纳」组里的历史项按分类归位（v2.0.33）。
 *
 * 由来（用户明确的设计意图）：
 *   「桌面收纳」应该是**桌面图标的镜像**（桌面上的东西都同步进来），
 *   而分类是另一回事 —— 一个从桌面收进来的游戏，应该同时出现在「游戏」组。
 *   所以收纳项不再常驻 stash 组，而是按 `classify` 落到各自的分组；
 *   `settings.stashIds` 记着「来源 = 收纳」，界面据此把「桌面收纳」渲染成**视图**
 *   （同一份数据、两个入口，跟「最近使用」「收藏」一个机制）。
 *
 * ★ 只跑一次（`stashViewRev`）：之后收纳进来的项在 `importStashed` 里就直接分类了。
 * ★ 不删任何项、不动文件：搬的只是配置里的归属。找不到分类的落「拖入的快捷方式」兜底。
 */
function migrateStashGroup(cfg, rules) {
  const out = { changed: false, moved: 0, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (Number(cfg.settings.stashViewRev || 0) >= STASH_VIEW_REV) return out;
  cfg.settings.stashViewRev = STASH_VIEW_REV;

  const g = (cfg.groups || []).find(x => x && x.id === 'stash');
  if (!g) return out;
  const items = (g.items || []).slice();
  if (!items.length) return out;

  const ids = new Set(Array.isArray(cfg.settings.stashIds) ? cfg.settings.stashIds : []);
  const use = rules || classify.builtinRules();

  for (const it of items) {
    if (!it || !it.id) continue;
    ids.add(it.id);   // 来源标记：界面靠它把「桌面收纳」渲染成视图
    const c = classify.classifyItem(it, use);
    const dst = c ? ensureGroupByName(cfg, c.name, c.icon)
      : ensureGroup(cfg, 'dropped', '拖入的快捷方式', '📥');
    if (!dst.items) dst.items = [];
    dst.items.push(it);
    out.moved++;
  }
  g.items = [];                       // 组本身留着（视图要用它的 id 与名字），只是不再装项
  cfg.settings.stashIds = [...ids];
  out.changed = out.moved > 0;
  if (out.moved) out.note = `${out.moved} 个收纳项按分类归位，「桌面收纳」改为镜像视图`;
  return out;
}

const RULE_TABLES_REV = 2;

/**
 * 分类规则表初始化（v2.0.34 起；v2.0.36 预置 Steam 游戏库 / 应用库）。
 * 老版本只有写死的单一云端 classify.json；现在改成「规则表列表」：
 *   - 官方 GitHub 表默认启用（地址由调用方传入，store 不硬编码 URL）
 *   - v2.0.36：预置两张 GitHub 网络表（Steam 游戏库 / Steam 应用库），**默认关闭**，用户手动启用
 *   - 用户可以手动添加第三方网络表 / 本地 JSON 文件并逐张开关
 * ★ 只跑一次（`settings.ruleTablesRev`）：之后用户删/关/加都不再干预。
 */
function ensureRuleTables(cfg, officialUrl, steamUrl) {
  const out = { changed: false, added: 0, note: '' };
  if (!cfg || typeof cfg !== 'object') return out;
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (Number(cfg.settings.ruleTablesRev || 0) >= RULE_TABLES_REV) return out;
  cfg.settings.ruleTablesRev = RULE_TABLES_REV;
  const cur = Array.isArray(cfg.settings.ruleTables) ? cfg.settings.ruleTables.slice() : [];
  if (!cur.some(t => t && t.id === 'official')) {
    cur.unshift({
      id: 'official', name: '官方规则表（GitHub）', kind: 'github',
      source: String(officialUrl || ''), enabled: true, format: 'rules',
    });
    cfg.settings.ruleTables = cur;
    out.added = 1;
    out.changed = true;
    out.note = '已加入官方分类规则表（GitHub）';
  }
  const presets = [
    { id: 'steam-games', name: 'Steam 游戏库（GitHub）', kind: 'url', source: steamUrl && steamUrl.games, enabled: false, format: 'steam' },
    { id: 'steam-apps', name: 'Steam 应用库（GitHub）', kind: 'url', source: steamUrl && steamUrl.apps, enabled: false, format: 'steam-apps' },
  ];
  let addedSteam = 0;
  for (const p of presets) {
    const src = String(p.source || '').trim();
    if (!/^https?:\/\//i.test(src)) continue;
    p.source = src;
    const dup = cur.some(t => t && (t.id === p.id
      || (t.kind === 'url' && String(t.source || '').trim().replace(/\\/g, '/').toLowerCase() === src.replace(/\\/g, '/').toLowerCase())));
    if (dup) continue;
    // 放在已有表之后：Steam 表是独立索引，不影响关键词表的顺序优先级
    cur.push(p);
    addedSteam++;
  }
  if (addedSteam) {
    cfg.settings.ruleTables = cur;
    out.added += addedSteam;
    out.changed = true;
    out.note = out.note
      ? `${out.note}；并预置「Steam 游戏库」「Steam 应用库」（默认关闭，手动启用）`
      : '已预置「Steam 游戏库」「Steam 应用库」（默认关闭，手动启用）';
  }
  return out;
}

module.exports = {
  init, load, save, annotate, defaultConfig, buildGroups, ensureGroup, ensureGroupByName, restoreDefaults,
  ensureWebOrder, migrateGroups, migrateFilesGroup, ensureGroupOrder, localizeToolNames, normalizeUrlItems,
  migrateStashGroup, ensureRuleTables,
  WEB_TOP, hostOf, WEB_ORDER_REV, GROUP_REV, FILES_REV, GROUP_ORDER_REV, WIN_NAME_REV, URL_TYPE_REV, STASH_VIEW_REV, RULE_TABLES_REV, TOP_ORDER,
  expandEnv, pathExists, itemOk, uid, newItem,
  configDir, configFile, PALETTE,
};
