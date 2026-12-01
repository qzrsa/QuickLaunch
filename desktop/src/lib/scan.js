'use strict';
/**
 * 软件扫描：开始菜单快捷方式 + 注册表安装信息
 * 结果缓存 120 秒。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const importer = require('./importer');
const winname = require('./winname');
const urlsc = require('./urlshortcut');

const SKIP_WORDS = ['卸载', 'uninstall', 'readme', '帮助', 'help', '文档', 'docs',
  'license', '许可', 'changelog', '更新日志', '官方网站', 'website', '网址',
  'repair', '修复', 'setup', '安装程序'];

const cache = { ts: 0, data: [] };

/* ------------------------------------------------ 开始菜单 */

/**
 * 把一个 `.url` 文件读成「网址项」。读不到 `URL=` 返回 null（调用方退回当文件处理）。
 *
 * ★★ v2.0.21：`.url` 是「Internet 快捷方式」，里面存的是**真实地址**
 *   （`URL=steam://rungameid/431960`）。以前扫描完全没解析，把它当成
 *   「指向一个 .url 文件的程序」导进来：type 判成 app、path 是文件路径。后果有两条 ——
 *     ① 和已有的 url 项认不出是同一个（同一款游戏两条，一条在「游戏」、`steam://` 那条在「网站」），
 *        「清理重复项」也清不掉（判重身份里带 type 和路径）；
 *     ② `steam://` 那种被当成普通网址分类。
 *   `importer.buildItems`（拖入那条路）一直是解析的，现在两边判定对齐。
 *   `_iconFile` 带出去给主进程提图标，否则这些项会退化成 🌐。
 */
function urlItemOf(file, name) {
  const sc = urlsc.readUrlShortcut(file, { fs });
  const url = sc ? urlsc.normalizeUrl(sc.url) : '';
  if (!url) return null;
  return {
    name, path: url, type: 'url', source: '开始菜单',
    desc: urlsc.descForUrl(url), _iconFile: sc.iconFile || '',
  };
}

function walk(dir, root, depth, out) {
  if (depth > 3) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walk(full, root, depth + 1, out);
    } else {
      const low = e.name.toLowerCase();
      if (!low.endsWith('.lnk') && !low.endsWith('.url')) continue;
      const name = path.basename(e.name, path.extname(e.name));
      const lname = name.toLowerCase();
      if (SKIP_WORDS.some(w => lname.includes(w))) continue;
      // ★ 开始菜单里的系统工具是 .lnk，文件名是英文（Calculator / Task Manager）——
      //   导入前先换成中文名，否则「系统工具」组里全是看不懂的英文（v2.0.20）
      const zh = winname.shouldRename({ name, path: full }) ? winname.zhName(name) : null;
      const shown = zh || name;

      if (low.endsWith('.url')) {
        const u = urlItemOf(full, shown);
        if (u) { out.push(u); continue; }
        // 读不到 `URL=` 就退回当成文件处理（至少双击还能打开）
      }
      out.push({ name: shown, path: full, type: 'app', source: '开始菜单' });
    }
  }
}

function scanStartMenu() {
  const out = [];
  const roots = [];
  if (process.env.ProgramData) {
    roots.push(path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  }
  if (process.env.APPDATA) {
    roots.push(path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  }
  for (const r of roots) {
    try { if (fs.existsSync(r)) walk(r, r, 1, out); } catch { /* noop */ }
  }
  return out;
}

/* ------------------------------------------------ 注册表 */

const PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$paths = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
Get-ItemProperty $paths -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -and $_.DisplayIcon -and -not $_.SystemComponent } |
  ForEach-Object {
    [pscustomobject]@{
      name = [string]$_.DisplayName
      icon = [string]($_.DisplayIcon -replace ',\\s*-?\\d+\\s*$', '')
    }
  } | ConvertTo-Json -Compress -Depth 3
`;

/* 注册表里 DisplayIcon 经常指向**卸载器 / 安装包**（`uninstall.exe`、`Package Cache\vcredist_x64.exe`），
   把它们导入成启动项纯属噪声 —— 点一下就是"要不要卸载"，很吓人。
   ★ 只在注册表这一侧过滤：开始菜单里的 `setup.exe`（如 Visual Studio Installer）是真入口。 */
const REG_BAD_EXE = /^(unins|unwise|setup|install|update|vcredist|vc_redist|dxsetup|dxwebsetup|dotnet|oinstall|msiexec)/i;
const REG_BAD_DIR = /\\(package cache|installer)\\/i;

function scanRegistry() {
  return new Promise(resolve => {
    const b64 = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    const child = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
      { windowsHide: true });

    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* noop */ } }, 20000);

    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('close', () => {
      clearTimeout(timer);
      const items = [];
      try {
        let parsed = JSON.parse(out.trim() || '[]');
        if (!Array.isArray(parsed)) parsed = [parsed];
        for (const r of parsed) {
          const icon = String(r.icon || '').replace(/^"|"$/g, '').trim();
          if (!icon || !icon.toLowerCase().endsWith('.exe')) continue;
          // 卸载器 / 安装包不要（见 REG_BAD_EXE 注释）
          const base = path.basename(icon).replace(/\.exe$/i, '');
          if (REG_BAD_EXE.test(base) || REG_BAD_DIR.test(icon)) continue;
          const dn = String(r.name || '').trim().toLowerCase();
          if (SKIP_WORDS.some(w => dn.includes(w))) continue;
          let exists = false;
          try { exists = fs.existsSync(icon); } catch { /* noop */ }
          if (!exists) continue;
          items.push({ name: String(r.name || '').trim(), path: icon, type: 'app', source: '注册表' });
        }
      } catch (e) {
        if (err) console.error('[scan] PowerShell 错误:', err.slice(0, 500));
      }
      resolve(items);
    });
  });
}

/* ------------------------------------------------ 汇总 */

/**
 * 合并两个来源，按「真正要启动的东西」去重。
 *
 * ★★ v2.0.17 之前这里是按**名字**和**文件名**去重的，结果是：
 *   - 开始菜单导入的是 `.lnk`、注册表导入的是 `.exe` → 同一个程序两条记录；
 *   - 名字不同的两份（`爱奇艺` / `爱奇艺PC客户端`）也认不出来；
 *   - 更糟的是按名字去重会**误杀**：两个不同程序同名就只剩一个。
 * 现在先把开始菜单的 .lnk 解析成真实目标，再按 `exe + 参数` 判重：
 *   - 开始菜单内部：同 exe 但参数不同 → 都留（`Command Prompt` 与 `Developer Command Prompt`
 *     都指向 cmd.exe，参数不一样，后者会加载 VS 环境，绝不能当重复删掉）；
 *   - 注册表：exe 已经在开始菜单出现过 → 跳过（注册表那条只是"安装信息"，
 *     没有参数、图标也常常不是主程序，留着只会变成重复项）。
 */
async function scan(force = false) {
  if (!force && cache.data.length && Date.now() - cache.ts < 120000) return cache.data;

  const menu = scanStartMenu();
  const lnks = menu.filter(it => /\.lnk$/i.test(it.path)).map(it => it.path);

  const [reg, resolved] = await Promise.all([
    scanRegistry(),
    importer.resolveShortcuts(lnks),
  ]);

  // 开始菜单：把 .lnk 换成真实目标（图标从 exe 提更准，去重也才认得出来）
  const menuOut = [];
  const exeSeen = new Set();
  const menuKeys = new Set();
  for (const it of menu) {
    const r = resolved.get(it.path);
    let out = (r && r.target)
      ? { name: it.name, path: r.target, type: 'app', source: '开始菜单', args: r.args || '', cwd: r.cwd || '' }
      : it;
    // ★★ 双层快捷方式：`.lnk` 的目标本身是个 `.url`（Windows Kits 的文档快捷方式就是这么做的）。
    //   只解析一层的话，path 会停在 `.url` 文件上、type 还是 app —— 又是"指向文件的程序"。
    //   再解析一层拿到真地址，这类项才会和 `steam://` / `https://` 那批同台判重。
    if (/\.url$/i.test(String(out.path || ''))) {
      const u = urlItemOf(out.path, out.name);
      if (u) out = u;
    }
    const key = `${String(out.path).toLowerCase()}|${String(out.args || '').toLowerCase()}`;
    if (menuKeys.has(key)) continue;
    menuKeys.add(key);
    if (r && r.target) exeSeen.add(String(r.target).toLowerCase());
    menuOut.push(out);
  }

  const regKeys = new Set();
  const regOut = [];
  for (const it of reg) {
    if (!it.name) continue;
    const exe = String(it.path || '').toLowerCase();
    if (exeSeen.has(exe)) continue;          // 开始菜单已经有它了，注册表这条是重复的
    if (regKeys.has(exe)) continue;          // 注册表内部（HKLM/WOW6432Node/HKCU）重复
    regKeys.add(exe);
    regOut.push(it);
  }

  const uniq = menuOut.concat(regOut).filter(it => it.name);
  uniq.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  cache.ts = Date.now();
  cache.data = uniq.slice(0, 400);
  return cache.data;
}

module.exports = { scan };
