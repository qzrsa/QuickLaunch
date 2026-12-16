'use strict';
/**
 * 智能分类引擎（纯函数，零 electron 依赖，方便单测）。
 *
 * 设计原则：**宁可落桶，也不分错**。只认确定性信号，拿不准的软件（.exe）落「软件」组，
 * 其余（file 等）落「拖入的快捷方式」。
 *
 * 判定顺序（越靠前越确定，命中即返回）：
 *   1. 类型规则 —— url→网站（游戏平台协议除外，见下）、folder→文件与目录、script→开发
 *      ★ v2.0.21：`steam://` / `uplay://` 这类**游戏平台协议**归「游戏」，不归「网站」
 *   2. 开发扩展名 —— .e/.ec（易语言源文件）→ 开发
 *   3. 文档扩展名 —— txt/ini/word/pdf/xml/json/lua… → 文本文档
 *   4. 系统目录 —— System32 / SystemApps，或 .msc/.cpl → 系统工具
 *   5. 关键词表 —— 云端 classify.json 的软件类别（游戏/设计/办公/媒体/下载/AI…），按数组顺序匹配
 *   6. 兜底 —— app（.exe）→ 软件；其余 null（不猜）
 *
 * 关键词表（rules）结构：`{ version, rules: [{ group, icon, match: string[] }] }`。
 * group 是「目标分组名」—— 调用方按名字去找现有分组（含默认组）或新建。
 * 这样默认组「系统工具 / 开发」也能被关键词表命中时复用，而不是另起一个同名的组。
 */

const path = require('path');

/* 内置兜底表：打包进程序，离线永远可用。云端 classify.json 是它的超集/更新版。
   关键词一律小写、按**路径子串**匹配（不是文件名），写目录级特征最稳。
   ★ 泛化特征词（v1.8.0）：一个词覆盖一类，而不是逐个精确项目名 ——
     downloader→下载、ocr→办公、office→办公套件、mpc/mpv/ffmpeg→媒体、blender→设计 等。 */
const BUILTIN_RULES = [
  { group: '游戏', icon: '🎮', match: ['\\steam\\', 'steamapps', 'epic games', 'epicgames', 'wegame', 'ubisoft', 'riot games', 'battlenet', 'gog galaxy', 'origin games', '\\games\\', '\\game\\', 'rockstar', 'heroic', 'overwolf', 'heybox', '小黑盒', 'ldplayer', 'leidian', 'dnplayer', 'fevergames', 'matonline', '\\uu\\', 'mihoyo', 'hoyoverse', 'hoyoplay'] },
  { group: '设计', icon: '🎨', match: ['adobe', 'autodesk', 'corel', 'affinity', 'blender', 'figma', 'sketchup', 'canva', 'krita', 'gimp'] },
  { group: '办公', icon: '📝', match: ['office', 'wps', 'libreoffice', 'kingsoft', 'onenote', 'notion', 'typora', 'ocr', 'joplin', 'obsidian'] },
  { group: '开发', icon: '💻', match: ['nodejs', 'python.exe', '易语言', '\\python', 'python3', '\\git\\', 'visual studio', 'vs code', 'jetbrains', 'android studio', 'goland', 'pycharm', 'intellij', 'eclipse', '\\mingw', '\\go\\', '\\rust\\', '\\java\\', 'sublime text', '\\vim\\', 'neovim', '\\npm\\', 'poetry', 'hexo', 'rustscan', 'workbuddy', '按键精灵', 'quickmacro', 'githubdesktop', 'github desktop', 'cmake', 'xterminal', 'windows kits', 'anaconda', '\\conda', 'postman', 'navicat', 'dbeaver', 'docker'] },
  { group: '媒体', icon: '🎬', match: ['potplayer', 'vlc', 'obs studio', 'obs-studio', 'obs64', 'spotify', 'foobar2000', 'mpc', 'k-lite', 'mpv', 'ffmpeg', 'handbrake', 'video2x', '\\obs\\', 'kugou', 'cloudmusic', 'qqmusic', 'iqiyi', 'qyclient', 'youku', 'qqlive', 'bilibili', 'bililive', 'livehime', 'baomihua', 'filmora', 'shanaencoder', 'imageglass'] },
  { group: '下载', icon: '⬇️', match: ['\\thunder\\', 'thunder network', 'download manager', '\\idm\\', 'qbittorrent', 'bitcomet', '\\utorrent\\', 'motrix', 'aria2', 'transmission', 'deluge', 'bilidown', 'downloader', 'baidunetdisk', 'aliyundrive', '\\quark\\', 'quarkcloud', 'nutstore', '\\onedrive\\', '\\weiyun\\', '\\ecloud\\', 'dropbox', 'google drive', 'googledrive', '\\mega\\', '123pan', 'mcloud', 'vidjuice', 'hyperdown', 'pikpak'] },
  { group: 'AI', icon: '🤖', match: ['llama', 'gpt', 'chatgpt', 'openai', 'claude', 'ollama', 'whisper', 'rvc', 'stable diffusion', 'sd-webui', 'comfyui', 'gemini', 'lm studio', 'lmstudio'] },
  { group: '社交', icon: '💬', match: ['wechat', '\\qq\\', 'tencent', 'telegram', 'discord', 'dingtalk', 'feishu', 'lark', '\\wecom\\', 'teamspeak', 'kook'] },
  /* ★ 工具（v2.0.19）：第三方**实用工具** —— 解压、系统监控、输入法、外设驱动、投屏、远程、网络代理。
     与「系统工具」的分界是清楚的：系统工具=Windows 自带（只认路径，见 SYS_MENU_DIR / SYS_EXE），
     工具=用户自己装的第三方小工具。放在最后：前面那些类别（游戏/媒体/开发…）优先，
     一个装在 Tools 目录下的游戏启动器仍然归「游戏」。 */
  { group: '工具', icon: '🧰', match: ['7-zip', '7zip', 'winrar', 'bandizip', 'bandisoft', 'peazip', 'nanazip', 'wiztree', '\\everything\\', 'systeminformer', 'processhacker', 'process monitor', 'ccleaner', 'huorong', '火绒', 'trafficmonitor', 'msi afterburner', 'rivatuner', 'lghub', 'logitech', 'armoury', 'asus', '\\weasel', '小狼毫', '\\rime', 'sogou', '输入法', 'scrcpy', 'linkandroid', '搞机', 'sunshine', 'moonlight', 'todesk', 'sunlogin', '向日葵', 'anydesk', 'teamviewer', 'parsec', 'clash', 'v2ray', 'easytier', 'zerotier', 'tailscale', 'snipaste', 'pixpin', 'adguard'] },
  /* ★ v2.0.1：「系统工具」不再设关键词。它只认**路径**（System32 / SystemApps / .msc / .cpl），
     也就是 Windows 自带的系统工具。第三方监控/清理/投屏工具（Process Monitor、TrafficMonitor、
     QtScrcpy、CCleaner…）是「软件」，落 SOFTWARE_GROUP 兜底，不能靠 cleaner/monitor/scrcpy 拉进来。 */
];

/* 类型规则命中的目标组名（必须与 store.buildGroups 的默认组名一字不差） */
const TYPE_GROUP = {
  url: { name: '网站', icon: '🌐' },
  folder: { name: '文件与目录', icon: '📁' },
  script: { name: '开发', icon: '💻' },
};

const SYS_GROUP = { name: '系统工具', icon: '🛠️' };

/* Windows 自带系统工具的**可执行文件名**白名单（v2.0.2）。这些工具常以「裸命令名」存储
   （taskmgr.exe / regedit.exe / calc.exe …，没有完整 System32 路径），光靠路径规则认不到，
   会在「整理」时被误判成「软件」。按**精确 basename** 匹配（不子串），不会误拉第三方工具。 */
const SYS_EXE = [
  'taskmgr.exe', 'regedit.exe', 'calc.exe', 'notepad.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe',
  'control.exe', 'explorer.exe', 'mstsc.exe', 'msconfig.exe', 'dxdiag.exe',
  'resmon.exe', 'perfmon.exe', 'cleanmgr.exe', 'winver.exe', 'msinfo32.exe',
  'charmap.exe', 'magnify.exe', 'mspaint.exe', 'wordpad.exe', 'snippingtool.exe',
];

/* ★ v2.0.19：Windows 开始菜单里的**系统文件夹**。
   里面的东西是 Windows 自带的，但项是 `.lnk`：path 指向 Start Menu（不是 System32），
   basename 又是「Calculator.lnk」「Task Manager.lnk」（不是 calc.exe / taskmgr.exe）——
   前面两条路径规则都认不到，于是几十个自带工具被一键整理成「软件」。
   ★ 判据仍然是**路径**，不是关键词：系统工具永远只认 Windows 自带。
   中英文两套文件夹名都写上（Start Menu 的物理目录名一般是英文，但本地化版本可能不同）。
   允许中间还有层级 —— `Programs\Accessories\System Tools\Character Map.lnk`。 */
const SYS_MENU_DIR = /\/start menu\/programs\/(?:[^/]+\/)*(accessories|administrative tools|system tools|accessibility|windows powershell|windows administrative tools|附件|管理工具|系统工具|轻松使用)\//;

/* ★ v2.0.21：游戏平台协议。
   `steam://rungameid/431960` 这类项 type 是 url，原来被第 1 条「url→网站」一把抓走，
   于是「方舟 生存飞升」「七日世界」这些游戏全跑到「网站」组，跟 Google / 百度 摆在一起。
   它们其实是**游戏启动链接**，该归「游戏」。
   ★ 只认白名单里的游戏平台协议，不敢写成「非 http 就算游戏」——
     `mailto:` / `ms-settings:` / `vscode://` 之类同样不是网址，但它们不是游戏。 */
const GAME_PROTO = /^(?:steam|uplay|ubisoft|origin2?|epic|com\.epicgames\.launcher|battlenet|blizzard|goggalaxy|gog|rockstar|eadesktop|wegame|fevergames|xbox|ms-gamingoverlay|hoyoplay|hoyoverse|playstation|nintendo|ea):\/\//i;

/* ★ v2.0.35：Steam 游戏库表（apps 表）的匹配。数据是 `games: { appid: 名称 }`，
   两种都支持：
     ① 按 appid：`steam://rungameid/<id>`，或启动参数里的 `-applaunch <id>`
     ② 按名字：启动项路径里的文件名 / 目录名（或显示名）与 Steam 游戏名
        **归一化后精确相等**（转小写、NFKC、去标点/空白/™®）才归「游戏」
   ★ 不做子串包含 —— 21 万条名字里大量短名（`V` / `140` / `Sin` / `Rip`…），
     子串会大面积误伤。归一化后长度 < 4 的名字直接不参与名字匹配（只留 appid）。
   ★ 只有「有辨识度」的名字才进名字索引（见 usableGameName）：Steam 名单里混着大量
     单个通用英文词（Games / Data / Test / Notes / Chrome / Edge / Word / Steam …，
     甚至 `G.A.M.E.S` 这种归一化后也等于 games），拿它们去比路径目录名会把
     `D:\Games`、`C:\...\Chrome\`、`D:\MyTools\notes.exe` 判成游戏。
     所以名字索引只收**多词**（含空格/连字符/冒号等，且存在长度≥2的词：Dota 2 /
     Counter-Strike 2 / Black Myth: Wukong）或**非 ASCII**（中文/日文名，≥3 字）。
     纯单个英文词（Terraria / Hades / Rust）不靠名字认 —— 它们装在 `steamapps\common`
     或 `\Games\` 下，关键词表/路径规则本来就能认出来，且 appid 匹配仍然覆盖 steam:// 链接。
   ★ 它在关键词表之前跑：Steam 库是「确定性名单」，比泛化关键词更准。 */
const STEAM_NAME_MIN = 4;

/** 游戏名 / 路径片段的归一化：全角→半角、转小写、只留字母与数字（Unicode）。 */
function normGameName(s) {
  return String(s == null ? '' : s).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 这条 Steam 游戏名是否「有辨识度」、值得进名字索引（避免通用单词撞路径片段，见上）。 */
function usableGameName(label) {
  const s = String(label == null ? '' : label).normalize('NFKC').trim();
  if (!s) return false;
  const norm = normGameName(s);
  if (norm.length < STEAM_NAME_MIN) return false;
  // 中文 / 日文 / 俄文等非 ASCII 字母（去掉标点/商标符再看）：≥3 字就够有辨识度
  if (/[^\x00-\x7F]/.test(s.replace(/[\p{P}\p{S}]/gu, ''))) return norm.length >= 3;
  // 纯 ASCII：要求多词，避免 Games / Data / Test / Notes / Chrome / Edge / G.A.M.E.S 这类通用词
  const tokens = s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return tokens.length >= 2 && tokens.some(t => t.length >= 2);
}

/** 按 appid 命中索引：steam://rungameid|run|launch/<id>，或启动参数 -applaunch <id>。 */
function matchSteamAppid(item, idx) {
  if (!item || !idx || !idx.appids || !idx.appids.size) return false;
  const raw = String(item.path || '').trim();
  const m = /^steam:\/\/(?:rungameid|run|launch)\/(\d+)/i.exec(raw);
  if (m && idx.appids.has(m[1])) return true;
  const args = String(item.args || '');
  if (args) {
    const re = /(?:^|\s)-applaunch\s+(\d+)(?=\s|$)/gi;
    let mm;
    while ((mm = re.exec(args))) {
      if (idx.appids.has(mm[1])) return true;
    }
  }
  return false;
}

/** 启动项是否命中 Steam 列表（steam = mergeRules 合并出来的索引）。 */
function matchSteam(item, steam) {
  if (!item || !steam) return false;
  // ① appid：steam://rungameid/570、steam://run/570、steam://launch/570；参数 -applaunch 570
  if (matchSteamAppid(item, steam)) return true;
  // ② 名字：路径片段（末段文件名去扩展名再试一次）+ 启动项显示名
  if (steam.names && steam.names.size) {
    const raw = String(item.path || '').trim();
    const test = s => {
      const n = normGameName(s);
      return !!n && steam.names.has(n);
    };
    if (raw) {
      const segs = raw.replace(/\\/g, '/').split('/');
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        if (!seg || /^[a-zA-Z]:$/.test(seg)) continue;
        if (test(seg)) return true;
        if (i === segs.length - 1) {
          const noExt = seg.replace(/\.[a-zA-Z0-9]{1,8}$/, '');
          if (noExt !== seg && test(noExt)) return true;
        }
      }
    }
    const nm = String(item.name || '').replace(/\.(?:lnk|url)$/i, '');
    if (test(nm)) return true;
  }
  return false;
}

/* 文档类文件：扩展名是确定性信号（和路径无关），txt/ini/word/markdown/pdf/办公表格 等归「文本文档」。
   与「系统工具」同级，都是不用猜的硬规则。 */
const DOC_GROUP = { name: '文本文档', icon: '📄' };
const DOC_EXT = [
  // 纯文本 / 标记 / 配置
  '.txt', '.ini', '.md', '.markdown', '.log',
  '.xml', '.json', '.yaml', '.yml', '.toml',
  // Word / 排版 / 电子书
  '.doc', '.docx', '.pdf', '.rtf', '.odt', '.wps', '.pages',
  '.tex', '.epub', '.mobi',
  // 表格 / 数据
  '.csv', '.tsv', '.xls', '.xlsx', '.xlsm', '.xlsb', '.ods', '.et',
  // 演示
  '.ppt', '.pptx', '.pps', '.ppsx', '.dps',
  // 脚本（用户归入文档类）
  '.lua',
];

/* 易语言源文件：.e / .ec 归「开发」（v2.0.0 起不再单独成组，用户点名合并）。
   扩展名极短但高度专属，优先于通用文档扩展名。 */
const DEV_GROUP = { name: '开发', icon: '💻' };
const DEV_EXT = ['.e', '.ec'];

/* 易语言主程序（v2.0.5）：IDE 可执行文件名是 Ve.exe（标准版也有 e.exe），安装目录名就叫 e，
   路径里没有「易语言」三个字，光靠关键词表匹配不到 → 按精确 basename 认，归「开发」。
   与 SYS_EXE 同策略：精确 basename（不子串），ve.exe/e.exe 是易语言专属名，不会误拉别的。 */
const DEV_EXE = ['ve.exe', 'e.exe'];

/* 拿不准的软件（.exe 等 app 类型）→ 落「软件」组。v2.0.0 新增：普通软件有了明确落点，
   不用再挤「拖入的快捷方式」。 */
const SOFTWARE_GROUP = { name: '软件', icon: '🚀' };
const GAME_GROUP = { name: '游戏', icon: '🎮' };

/** 校验并解析云端分类表。结构不对返回 null（调用方退回缓存/内置表）。 */
function parseRules(jsonText) {
  try {
    const o = JSON.parse(String(jsonText || ''));
    if (!o || typeof o !== 'object') return null;
    if (!Array.isArray(o.rules)) return null;
    const rules = [];
    for (const r of o.rules) {
      if (!r || typeof r.group !== 'string' || !r.group.trim()) return null;
      if (!Array.isArray(r.match)) return null;
      const match = r.match
        .map(k => String(k).trim().toLowerCase())
        .filter(Boolean);
      if (!match.length) return null;
      rules.push({ group: r.group.trim(), icon: String(r.icon || '📦'), match });
    }
    if (!rules.length) return null;
    return { version: Number(o.version) || 0, rules };
  } catch {
    return null;
  }
}

/** 内置表 → 与云端表同构（parseRules 已归一化，这里直接返回一份干净的副本）。 */
function builtinRules() {
  return parseRules(JSON.stringify({ version: 0, rules: BUILTIN_RULES }));
}

/**
 * 给一个启动项判分类。
 * @param {{type?:string, path?:string}} item  只需要 type / path
 * @param {{rules:Array}} rules                已 parseRules 过的规则表
 * @returns {{name:string, icon:string}|null}  目标分组名（+图标）；null = 不猜，落桶
 */
function classifyItem(item, rules) {
  if (!item) return null;
  const type = item.type || 'app';

  // 1) 类型规则：与路径无关，最确定
  //    ★ v2.0.21 例外：游戏平台协议的 url 归「游戏」，不归「网站」（见 GAME_PROTO）
  //    ★ v2.0.36：Steam 应用库里标出的**非游戏**应用（Wallpaper Engine / Blender / SteamVR…）
  //      即使是 steam:// 也归「软件」，不再一律当游戏
  if (TYPE_GROUP[type]) {
    if (type === 'url') {
      const rawU = String(item.path || '').trim();
      if (GAME_PROTO.test(rawU)) {
        if (/^steam:\/\//i.test(rawU) && rules && rules.steamApps
          && matchSteamAppid(item, rules.steamApps)) return SOFTWARE_GROUP;
        return GAME_GROUP;
      }
    }
    return TYPE_GROUP[type];
  }

  const raw = String(item.path || '').trim();
  if (!raw) return null;
  // 含环境变量没展开的路径，不猜（展开后再跑一次才是真路径）
  if (raw.includes('%')) return null;
  // 归一化分隔符 + 小写，后续匹配统一用 /
  const p = raw.replace(/\\/g, '/').toLowerCase();

  // 2) 易语言源文件（.e / .ec，扩展名高度专属，优先于通用文档）→ 开发
  if (DEV_EXT.some(ext => p.endsWith(ext))) return DEV_GROUP;

  // 2.5) 易语言主程序（Ve.exe / e.exe，安装目录就叫 e，路径无「易语言」字样）→ 开发
  if (DEV_EXE.includes(path.basename(p))) return DEV_GROUP;

  // 3) 文档扩展名（确定性信号，和路径无关）
  if (DOC_EXT.some(ext => p.endsWith(ext))) return DOC_GROUP;

  // 4) 系统目录 / 管理单元
  if (/\.(msc|cpl)$/.test(p) || p.includes('/system32/') || p.includes('/windows/systemapps/')) {
    return SYS_GROUP;
  }

  // 4.5) Windows 自带工具按「可执行文件名」认（裸命令名没有路径，路径规则认不到）
  if (SYS_EXE.includes(path.basename(p))) return SYS_GROUP;

  // 4.6) Windows 开始菜单的系统文件夹（附件 / 管理工具 / 系统工具 / 轻松使用 / Windows PowerShell）
  if (SYS_MENU_DIR.test(p)) return SYS_GROUP;

  // 4.7) Steam 表（v2.0.35）：游戏库按 appid 或名字精确匹配 → 游戏；
  //      Steam 应用库（v2.0.36，非游戏条目）命中 → 软件
  if (rules && rules.steam && matchSteam(item, rules.steam)) return GAME_GROUP;
  if (rules && rules.steamApps && matchSteam(item, rules.steamApps)) return SOFTWARE_GROUP;

  // 5) 关键词表（顺序即优先级，命中第一个就停）
  const list = (rules && Array.isArray(rules.rules)) ? rules.rules : [];
  for (const r of list) {
    if (!r || !Array.isArray(r.match)) continue;
    if (r.match.some(k => matchPath(p, k))) return { name: r.group, icon: r.icon || '📦' };
  }

  // 6) 拿不准的软件（app 类型）→ 「软件」组；其余（file 等）仍 null 不猜
  if (type === 'app') return SOFTWARE_GROUP;

  return null;
}

/** 归一化路径分隔符后做子串匹配（测试与关键词都容忍 / 与 \ 混写）。 */
function matchPath(p, keyword) {
  const a = String(p || '').replace(/\\/g, '/').toLowerCase();
  const b = String(keyword || '').replace(/\\/g, '/').toLowerCase();
  return a.includes(b);
}

/**
 * 计算「一键整理」要移动的项（纯函数，落地由调用方做）。
 * @param {Array} groups   [{id,name,items:[{id,name,type,path}],auto?}]
 * @param {object} rules   parseRules 结果
 * @param {string[]} [defaultIds]  默认组的 id 集合（这些组 + auto 组 = 可整理）。
 *   默认含 dropped（拖入待分类）与 scanned（扫描导入待分类）——两者都是「入口组」，
 *   里面的项恰恰最需要一键整理；漏掉 scanned 会让「扫描本机软件」导入的软件一个都分不了。
 * @returns {{itemId:string,name:string,fromGid:string,fromGname:string,toName:string,toIcon:string}[]}
 * 规则：
 *  - 自定义组（非默认 id、无 auto 标记）里的项一律不碰 —— 尊重用户手动摆放
 *  - 拿不准（classifyItem 返回 null）的项不动
 *  - 已经在正确组（组名 == 目标组名）的项不动
 */
function computeMoves(groups, rules, defaultIds) {
  const defaults = new Set(defaultIds || ['files', 'tools', 'dev', 'web', 'apps', 'dropped', 'scanned']);
  const moves = [];
  for (const g of (groups || [])) {
    if (!g || !Array.isArray(g.items)) continue;
    if (!defaults.has(g.id) && g.auto !== true) continue;   // 自定义组不碰
    for (const it of g.items) {
      const c = classifyItem(it, rules);
      if (!c) continue;
      if (c.name === g.name) continue;
      moves.push({ itemId: it.id, name: it.name, fromGid: g.id, fromGname: g.name, toName: c.name, toIcon: c.icon });
    }
  }
  return moves;
}

module.exports = {
  BUILTIN_RULES, TYPE_GROUP, SYS_GROUP, SYS_EXE, SYS_MENU_DIR, DOC_GROUP, DOC_EXT, DEV_GROUP, DEV_EXT, DEV_EXE,
  SOFTWARE_GROUP, GAME_GROUP, GAME_PROTO, STEAM_NAME_MIN,
  parseRules, builtinRules, classifyItem, matchPath, computeMoves, normGameName, usableGameName, matchSteam, matchSteamAppid,
};
