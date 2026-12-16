'use strict';
/**
 * 无界面冒烟测试：用桩替换 electron，验证 store / actions / scan 三个模块。
 * 运行： node test/smoke.js      （在 desktop 目录下）
 */

const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');

// 注意：不要用 .tmpdata —— 那是开发态 userData 与 --shot/--import-probe 截图的家，
// 测试末尾会整目录删除，跑一次测试就会把开发配置和截图一起清掉。
const TMP = path.join(__dirname, '..', '.tmpdata-smoke');
const TMP_HOME = path.join(TMP, 'home');

/* ---------- electron 桩 ---------- */
const stub = {
  app: {
    isPackaged: false,
    getVersion: () => '1.0.0',
    getPath: name => ({
      home: TMP_HOME,
      userData: path.join(TMP, 'userData'),
      exe: process.execPath,
      temp: os.tmpdir(),
    }[name] || TMP),
    setLoginItemSettings: () => {},
    getLoginItemSettings: () => ({ openAtLogin: false }),
    quit: () => {},
    // 图标提取用的桩：返回一个"非空图片"，用来验证「存在路径 → 能转出 dataURL」这条链路。
    // ★ 真实 Windows 上 getFileIcon 对**不存在**的路径不报错、也不返回空，而是给个通用白板图标 ——
    //   所以 icon.js 自己用 fs.existsSync 挡了一道，这条桩不模拟那个坑，由断言单独覆盖。
    // ★ 记下最后一次调用路径：用来断言「.lnk 是先解析出目标再取图标」。
    getFileIcon: async p => {
      stub.__lastIconPath = p;
      return {
        isEmpty: () => false,
        getSize: () => ({ width: 32, height: 32 }),
        resize: () => ({ toDataURL: () => 'data:image/png;base64,ICON' }),
        toDataURL: () => 'data:image/png;base64,ICON',
      };
    },
  },
  shell: {
    openPath: async p => { stub.__lastOpenPath = p; return ''; },
    openExternal: async () => {},
    showItemInFolder: p => { stub.__lastFolder = p; },
    // .lnk 解析的桩：真机上是 shell.readShortcutLink(lnk) → {target, icon, ...}。
    // ★ 真实行为（本机实测 4/4）：对 .lnk 直接 getFileIcon 只会拿到同一张通用图；
    //   解析出 target 再取，才拿到各自不同的真图标。
    readShortcutLink: p => {
      const v = (stub.__lnk || {})[p];
      if (!v) throw new Error('不是有效的快捷方式');
      return v;
    },
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  BrowserWindow: class { static fromWebContents() { return null; } },
  Tray: class {}, Menu: { buildFromTemplate: () => ({}) }, ipcMain: { handle: () => {} },
  globalShortcut: { register: () => true, unregisterAll: () => {}, isRegistered: () => true },
  nativeImage: {
    // `.url` 里的 IconFile → 图片走的**就是这条**（nativeImage 直读，.ico 也可以）。
    // ★ 桩里按"文件是否存在"决定空不空，才能验出「不存在就返回空、不挂假图」。
    // ★★ 真机实测（v1.4.4）：`.ico` 走 getFileIcon 只会得到同一张 32×32 通用图
    //    （多个不同 .ico 哈希一模一样），只有 nativeImage 直读才拿到 256×256 的真图。
    createFromPath: p => {
      let exists = false;
      try { exists = require('fs').existsSync(p); } catch { exists = false; }
      if (!exists) return { isEmpty: () => true };
      return {
        isEmpty: () => false,
        getSize: () => ({ width: 256, height: 256 }),
        resize: () => ({ toDataURL: () => 'data:image/png;base64,ICO' }),
        toDataURL: () => 'data:image/png;base64,ICO',
      };
    },
    createFromDataURL: () => ({ isEmpty: () => true }),
  },
};

const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return stub;
  return origLoad.call(this, request, ...rest);
};

/* ---------- 断言 ---------- */
let pass = 0, fail = 0;
function ok(cond, label, extra = '') {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${label} ${extra}`); }
}
function section(t) { console.log(`\n\x1b[1m${t}\x1b[0m`); }

/* ---------- 主流程 ---------- */
(async () => {
  // ★ 开头先把上一轮的残留整个清掉：结尾会清一次，但上一轮若在收尾前崩溃/被掐，
  //   TMP 里会留下半截夹具（如 old-only.txt、.update/2.0.0、locales/zh-CN.pak），
  //   下一次运行那些"恰好 N 个文件 / 恰好这几个文件"的断言就会报红 —— 而且报红的样子
  //   跟"刚改的代码坏了"一模一样，会把人带进沟里白查半天。所以**测试自己必须先摆平状态，
  //   不能依赖上一轮**（datadir 的 mig 段也是这么干的）。
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP_HOME, { recursive: true });
  fs.rmSync(path.join(TMP, 'userData'), { recursive: true, force: true });

  const store = require('../src/lib/store');
  const actions = require('../src/lib/actions');
  const scanner = require('../src/lib/scan');

  section('store 配置存储');
  const cfgPath = store.init();
  ok(fs.existsSync(cfgPath), 'config.json 已创建', cfgPath);
  const cfg = store.load();
  ok(Array.isArray(cfg.groups) && cfg.groups.length > 0, `默认分组数 = ${cfg.groups.length}`);
  ok(cfg.settings.hotkey === 'Ctrl+Alt+Space', `默认热键 = ${cfg.settings.hotkey}`);
  ok(cfg.settings.hoverActions === false, '悬停操作条默认关闭（改用右键）');
  const all = cfg.groups.flatMap(g => g.items);
  ok(all.length > 0, `默认启动项数 = ${all.length}`);
  ok(all.every(i => typeof i.favorite === 'boolean'), '每项都有 favorite 字段');

  store.annotate(cfg);
  ok(all.every(i => typeof i._exists === 'boolean'), 'annotate 注入 _exists');

  /* ---- 恢复默认分组：只补不删、幂等（v1.4.9，「全选误删」的后悔药） ---- */
  section('恢复默认分组（只补不删）');
  {
    // 模拟「全选 → 删除」：默认分组和默认项全没了，只剩一个用户自建分组
    const broken = store.defaultConfig();
    broken.groups = [{ id: 'mine', name: '我的分组', icon: '⭐', color: '#3b6cf6', items: [
      store.newItem('自制项', '🚀', 'app', 'notepad.exe'),
    ] }];
    const r1 = store.restoreDefaults(broken);
    ok(r1.groupsAdded === 5, `缺失的 5 个默认分组被整组补回（实际 ${r1.groupsAdded}）`);
    ok(r1.itemsAdded > 0, `补回默认启动项 ${r1.itemsAdded} 个`);
    ok(broken.groups[0].id === 'mine' && broken.groups[0].items.length === 1,
      '★ 用户自建分组与自加项原样保留（恢复是加法，不是重置）');
    ok(broken.groups.some(g => g.id === 'files') && broken.groups.some(g => g.id === 'tools')
      && broken.groups.some(g => g.id === 'dev') && broken.groups.some(g => g.id === 'web')
      && broken.groups.some(g => g.id === 'apps'),
      '五个默认分组都回来了');
    ok(!broken.groups.some(g => g.id === 'stash'),
      '★ 「桌面收纳」不算默认分组 —— 它是按需创建的（没开启收纳就不该被补回来，否则侧栏多一格空的）');
    ok(broken.groups.filter(g => store.TOP_ORDER.includes(g.id)).map(g => g.id).join(',') === 'tools,files',
      `★ 补回的两组按 系统工具 → 文件与目录 的相对顺序排在一起（当前：${broken.groups.map(g => g.name).join(' / ')}`);
    ok(broken.groups.findIndex(g => g.id === 'files') < broken.groups.findIndex(g => g.id === 'dev'),
      '★ 两组都在「开发」之前（用户自建的「我的分组」仍在原位，不被挪走）');

    // 幂等：再点一次不该重复添加
    const before = broken.groups.reduce((n, g) => n + g.items.length, 0);
    const r2 = store.restoreDefaults(broken);
    ok(r2.groupsAdded === 0 && r2.itemsAdded === 0, '★ 再点一次不重复添加（幂等）');
    ok(broken.groups.reduce((n, g) => n + g.items.length, 0) === before, '总项数没变');

    // 分组还在、只删了里面几项 → 只补缺的那几项，且按 type|path 去重（改过名也算同一项）
    const partial = store.defaultConfig();
    const files = partial.groups.find(g => g.id === 'files');
    const keepItem = files.items[0];
    files.items = [{ ...keepItem, name: '我自己改的名字' }];   // 路径没变，只是改了名
    const r3 = store.restoreDefaults(partial);
    ok(r3.groupsAdded === 0, '分组还在就不整组重建');
    ok(!files.items.some(i => i.path === keepItem.path && i.name === keepItem.name),
      '★ 改过名的默认项不会被再插一条（按 type|path 去重）');
    ok(files.items.length === store.defaultConfig().groups.find(g => g.id === 'files').items.length,
      `缺的默认项补齐（${files.items.length} 项）`);
  }

  section('itemOk 存在性判定');
  ok(store.itemOk({ type: 'url', path: 'https://github.com' }) === true, '网址恒为存在');
  ok(store.itemOk({ type: 'app', path: 'notepad.exe' }) === true, '裸命令名 notepad.exe 命中 System32');
  ok(store.itemOk({ type: 'app', path: 'powershell.exe' }) === true,
    'powershell.exe 不在 System32 但 PATH 里有 → 不许再报「路径不存在」');
  ok(store.itemOk({ type: 'app', path: 'C:\\__nope__\\x.exe' }) === false, '不存在的绝对路径判为缺失');
  ok(store.itemOk({ type: 'app', path: 'services.msc' }) === true, '.msc 交给 shell 关联');
  ok(store.itemOk({ type: 'app', path: 'definitely_not_here_xyz.exe' }) === false,
    'PATH 里也没有的裸名字判为缺失（以前这条会假阳性）');
  ok(store.itemOk({ type: 'cmd', path: 'explorer.exe "shell:MyComputerFolder"' }) === true,
    '「命令」是一整行 shell 语句，不校验路径（与 keep() 的保留条件一致）');
  ok(store.expandEnv('%SystemRoot%\\System32') === (process.env.SystemRoot + '\\System32'), '环境变量展开');

  /* ---- 裸命令名解析：store 与 actions 共用的一份实现 ---- */
  section('lib/resolve：裸命令名与控制台判定');
  const resolveLib = require('../src/lib/resolve');
  ok(resolveLib.isBareName('notepad.exe') === true, '裸名字识别');
  ok(resolveLib.isBareName('C:\\Windows\\notepad.exe') === false, '绝对路径不算裸名字');
  ok(resolveLib.isBareName('sub/x.exe') === false, '带分隔符不算裸名字');
  const psResolved = resolveLib.resolveCommand('powershell.exe');
  ok(path.isAbsolute(psResolved) && fs.existsSync(psResolved),
    'powershell.exe 解析成真实绝对路径', psResolved);
  ok(resolveLib.resolveCommand('C:\\__nope__\\x.exe') === 'C:\\__nope__\\x.exe', '绝对路径原样返回');
  ok(resolveLib.resolveCommand('no_such_cmd_zz.exe') === 'no_such_cmd_zz.exe', '找不到就原样返回');
  ok(resolveLib.exists('no_such_cmd_zz.exe') === false, 'exists() 对找不到的裸名字给 false');

  // 注入假 fs / 假 env：不碰本机，验搜索顺序与 PATHEXT 展开
  const fakeFs = { existsSync: p => String(p).toLowerCase() === 'c:\\shim\\thing.exe' };
  const fakeEnv = { SystemRoot: 'C:\\Windows', PATH: 'C:\\shim', PATHEXT: '.EXE' };
  ok(resolveLib.resolveCommand('thing', { fs: fakeFs, env: fakeEnv }).toLowerCase() === 'c:\\shim\\thing.exe',
    '按 PATHEXT 展开（thing → thing.exe）');
  ok(resolveLib.candidates('thing', fakeEnv)[0].toLowerCase() === 'c:\\windows\\system32\\thing',
    '搜索顺序从 System32 开始');
  ok(resolveLib.candidates('ps1', fakeEnv).some(p => /windows ?powershell/i.test(p)),
    'PowerShell 5.1 的目录在候选里（PATH 被精简也找得到）');

  ok(resolveLib.isConsoleExe(psResolved) === true, 'powershell.exe 识别为控制台程序');
  ok(resolveLib.isConsoleExe(path.join(process.env.SystemRoot, 'System32', 'notepad.exe')) === false,
    'notepad.exe 识别为窗口程序');
  ok(resolveLib.isConsoleExe(path.join(TMP, 'no-such.exe')) === false,
    '读不到 PE 头时不当成控制台程序（宁可普通启动）');

  section('actions 启动动作');
  const out = path.join(TMP, 'launch-ok.txt');
  try { fs.unlinkSync(out); } catch {}
  let r = await actions.launch({ type: 'cmd', path: `echo ql-ok > "${out}"` });
  ok(r.ok, 'cmd 类型执行返回 ok', r.msg);
  await new Promise(res => setTimeout(res, 700));
  const content = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : '';
  ok(content === 'ql-ok', '命令真的落盘（引号与重定向正确）', JSON.stringify(content));

  r = await actions.launch({ type: 'app', path: 'C:\\__nope__\\nope.exe' });
  ok(r.ok === false && /找不到/.test(r.msg),
    '不存在的程序必须明确报错 —— 以前 spawn 的 ENOENT 没人接，会假装成功', r.msg);

  r = await actions.launch({ type: 'folder', path: TMP });
  ok(r.ok, '目录类型可打开', r.msg);

  r = await actions.launch({ type: 'url', path: 'github.com' });
  ok(r.ok, '网址自动补 http:// 并交给 shell', r.msg);

  // ★ v1.4.4：协议链接（Steam / 游戏平台）以前被套成 `http://steam://…`，
  //   浏览器打开一个不存在的地址 → 用户看到的是"点了没反应"。
  r = await actions.launch({ type: 'url', path: 'steam://rungameid/400040' });
  ok(r.ok && r.msg.includes('steam://rungameid/400040') && !/http:\/\/steam/.test(r.msg),
    '★ 协议链接原样交给 shell（不再套 http://）', r.msg);

  ok(path.basename(actions.resolveTarget('notepad.exe')).toLowerCase() === 'notepad.exe',
    'resolveTarget 解析裸命令名');
  ok(actions.resolveTarget('powershell.exe') !== 'powershell.exe',
    'resolveTarget 也能解析只在 PATH 里的命令');

  /* ---- 打开所在位置：必须真的定位到东西（v1.4.8） ----
     以前直接把 path 丢给 showItemInFolder：
       · 裸命令名（taskmgr.exe / notepad.exe / services.msc）→ 相对路径 → Windows 静默无反应
       · .lnk（扫描导入存的是开始菜单里的快捷方式）→ 定位到开始菜单，不是程序真正所在
       · 路径不存在 → 静默无反应
     这三条就是用户说的「不是真的打开所在位置」。 */
  section('打开所在位置：裸命令名 / .lnk / 不存在');
  stub.__lastFolder = null; stub.__lastOpenPath = null;
  r = await actions.openContaining('cmd.exe');
  ok(r.ok && !!stub.__lastFolder && path.isAbsolute(stub.__lastFolder)
    && path.basename(stub.__lastFolder).toLowerCase() === 'cmd.exe',
    '★ 裸命令名先解析成绝对路径再定位（直接丢给 showItemInFolder 会静默无反应）',
    stub.__lastFolder);

  stub.__lastFolder = null;
  r = await actions.openContaining(TMP);
  ok(r.ok && stub.__lastFolder === path.normalize(TMP), '存在的目录 → 资源管理器里定位', stub.__lastFolder);

  // .lnk → 跟到真实目标（扫描导入存的是开始菜单里的 .lnk 本身）
  const lnkTest = path.join(TMP, 'ql-open-containing.lnk');
  const lnkReal = path.join(TMP, 'ql-real-target.exe');
  fs.writeFileSync(lnkTest, '');
  fs.writeFileSync(lnkReal, 'x');
  stub.__lnk = { [lnkTest]: { target: lnkReal, icon: '' } };
  stub.__lastFolder = null;
  r = await actions.openContaining(lnkTest);
  ok(r.ok && stub.__lastFolder === lnkReal,
    '★ .lnk 定位到 target（不是快捷方式自己所在的开始菜单文件夹）', stub.__lastFolder);
  stub.__lnk = {};

  // 路径不存在 → 打开最近一个存在的上级目录并说明，别装没事
  stub.__lastFolder = null; stub.__lastOpenPath = null;
  r = await actions.openContaining(path.join(TMP, '__nope__', 'deep', 'x.exe'));
  ok(r.ok && stub.__lastOpenPath === path.normalize(TMP) && /不存在/.test(r.msg),
    '★ 路径不存在 → 打开最近的上级目录并说明（不再静默无反应）', r.msg);
  ok(stub.__lastFolder === null, '不存在时不该假装「已定位」');

  r = await actions.openContaining('');
  ok(r.ok === false && /路径为空/.test(r.msg), '空路径 → 明确报错');
  ok(actions.nearestExistingDir('C:\\__ql_nope__\\a\\b\\c.exe') === 'C:\\',
    'nearestExistingDir 一路向上找到盘符根');

  /* ---- 静态铁律：启动形态是被实测逼出来的，别改回去 ---- */
  section('启动形态铁律（实测对照见探针手册）');
  const actSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'actions.js'), 'utf8');
  // 先剥注释再断言：注释里会写到被禁的写法（否则这条永远红）
  const actCode = actSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(!/detached:\s*true/.test(actCode),
    'actions.js 里不许再有 detached:true（控制台程序没有控制台，一行都不执行就退出）');
  ok(/\/c start "" /.test(actCode),
    '可执行文件统一经 cmd 的 start 启动（实测唯一「父进程退出后还活着」的形态）');
  ok(/windowsVerbatimArguments:\s*true/.test(actCode),
    'cmd 命令行必须原样传参（交给 CRT 再转义一遍会 exit 1，一个进程都起不来）');
  ok(/isConsoleExe\(/.test(actCode),
    '控制台程序自动给窗口，不指望用户自己去勾「显示命令行窗口」');
  ok(/urlsc\.normalizeUrl\(target\)/.test(actCode),
    '网址 / 协议链接统一走 urlshortcut.normalizeUrl（唯一实现，别在两处各写一份）');
  ok(!/'http:\/\/'\s*\+\s*target/.test(actCode),
    '★ 不许再手写「不是 http 就补 http://」（`steam://` 会被套成双层协议，点了打不开）');
  ok(/resolveLib\.resolveCommand\(t\)/.test(actCode),
    '★ openContaining 也走 resolve.js 解析裸命令名（否则「能启动但定位不到」）');
  ok(/readShortcut\(t\)/.test(actCode) && /info\.target/.test(actCode),
    '★ .lnk 定位跟到真实 target');
  ok(/nearestExistingDir\(t, fs\)/.test(actCode),
    '★ 路径不存在时退到最近的上级目录，不静默无反应');

  section('scan 软件扫描');
  const t0 = Date.now();
  const items = await scanner.scan(true);
  const dt = Date.now() - t0;
  ok(items.length > 0, `扫到 ${items.length} 个候选（${dt}ms）`);
  ok(items.every(i => i.name && i.path && i.source), '每项含 name/path/source');
  // ★ v2.0.21：`.url` 项现在是 url 类型（以前被当成"指向 .url 文件的程序"）
  ok(items.every(i => i.type === 'app' || i.type === 'url'), '类型只有 app 与 url 两种');
  ok(items.filter(i => /\.url$/i.test(i.path)).length === 0,
    '★ 扫描结果里不该再有 path 指向 `.url` 文件的项 —— 都该解析成真实地址了');
  // ★ v2.0.17 起改判「真正要启动的东西」：目标 + 参数。
  //   按名字去重是错的 —— 两个不同程序同名（`Steam` 装了两份、`Microsoft Edge` 的主程序与
  //   带参数的快捷方式）会被误杀；反过来同一个程序挂两个名字（`爱奇艺` / `爱奇艺PC客户端`）又认不出来。
  const dup = items.length - new Set(items.map(i => `${String(i.path).toLowerCase()}|${String(i.args || '').toLowerCase()}`)).size;
  ok(dup === 0, `按「目标 + 参数」去重，重复 ${dup} 条`);
  const stillLnk = items.filter(i => /\.lnk$/i.test(i.path));
  // ★ 少数 .lnk 的目标是 shell 命名空间（「此电脑」「控制面板」「运行」）或网址，
  //   TargetPath 本来就是空的，解析不出来是正常的；旧 bug 则是几百条一条都解析不出。
  ok(stillLnk.length < items.length * 0.1,
    `开始菜单的 .lnk 基本都解析成了真实目标（残留 ${stillLnk.length}/${items.length} 条，都是没有目标路径的 shell 快捷方式）`);
  ok(items.filter(i => /(^|\\)unins|vcredist|\\Package Cache\\/i.test(i.path)).length === 0,
    '★ 注册表里的卸载器/安装包没被当成启动项导入（点一下就是"要不要卸载"，纯噪声）');
  console.log('    示例:', items.slice(0, 5).map(i => `${i.name}[${i.source}]`).join(', '));

  const t1 = Date.now();
  await scanner.scan(false);
  ok(Date.now() - t1 < 50, '二次扫描命中缓存');

  /* ---- 扫描导入：进度 + 不许取消 + 不许重复点 ----
     导入两百多项时每项都要异步提图标（十几秒）。以前既没进度也不锁：用户会以为卡死，
     再点一次「导入到分组」就重复导入一整批，点「取消」/按 Esc 就把进度丢了。 */
  section('扫描导入：进度条与防重复');
  const scanHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const scanJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const scanCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
  ok(/id="scanProgress"/.test(scanHtml) && /id="scanBar"/.test(scanHtml) && /id="scanProgressPct"/.test(scanHtml),
    '扫描弹窗里有进度条：轨道 + 填充 + 百分比');
  ok(/id="scanProgress"[^>]*\shidden/.test(scanHtml), '进度条默认隐藏（不占位）');
  ok(/function setScanProgress/.test(scanJs) && /style\.width = pct \+ '%'/.test(scanJs),
    '进度宽度按 done/total 真算（不是假动画）');
  ok(/function setScanBusy/.test(scanJs), '有 setScanBusy() 统一开关"导入中"状态');
  ok(/'#btnScanImport', '#btnScanAll', '#btnScanNone', '#scanQ'/.test(scanJs),
    '导入中禁用 导入 / 全选 / 全不选 / 筛选');
  ok(/querySelectorAll\('\[data-close\]'\)[\s\S]{0,60}disabled = !!on/.test(scanJs),
    '★ 导入中「取消」与右上角 ✕ 一起禁用（不能取消）');
  ok(/async function importScan\(\)[\s\S]{0,160}if \(state\.importing\) return;/.test(scanJs),
    '★ 重复点「导入到分组」直接忽略（不会重复导入）');
  const lockUses = (scanJs.match(/overlayLocked\(/g) || []).length;
  ok(/function overlayLocked/.test(scanJs) && lockUses >= 4,
    `★ 所有关闭入口（✕ / 遮罩 / Esc）都过 overlayLocked 这道闸（${lockUses} 处）`);
  ok(/async function openScan\(\)[\s\S]{0,120}state\.importing/.test(scanJs),
    '导入中重开扫描弹窗会被挡住（否则进度与冻结的勾选被冲掉）');
  ok(/if \(state\.importing\) return;\s*\/\/ 导入中不再改勾选/.test(scanJs),
    '导入中列表不再响应勾选');
  ok(/have\.has\(key\)/.test(scanJs) && /have\.add\(key\)/.test(scanJs),
    '同一批里重复路径也去重（边筛边把 key 塞进 have）');
  ok(/Math\.min\(6, total\)/.test(scanJs), '图标提取 6 路并发（两百多项串行要十几秒）');
  ok(/g\.items\.push\(\.\.\.slots\)/.test(scanJs), '先按顺序占槽位再并发 → 导入顺序仍与候选列表一致');
  ok(/#scanOverlay\.is-busy \.scan-list/.test(scanCss), '导入中列表变灰且点不动');
  ok(/\.btn:disabled/.test(scanCss), '禁用态有视觉反馈（否则按钮看着还能点）');
  // ★ 预览模式的 TDZ 坑：createMockBridge() 在初始化时就用 PALETTE，
  //   所以 API/PREVIEW 不能声明在 PALETTE 之前，否则普通浏览器里整页白屏
  //   （桌面版因为走 window.ql 碰不到这条路，一直没被发现）。
  const iPal = scanJs.indexOf('const PALETTE =');
  const iApi = scanJs.indexOf('const API = window.ql');
  ok(iPal > 0 && iApi > iPal,
    'API / PREVIEW 初始化排在 PALETTE 之后（放最前面会让预览模式踩 TDZ 白屏）');

  section('menus 右键菜单模板');
  const menus = require('../src/lib/menus');
  const labels = tpl => tpl.filter(i => i.type !== 'separator').map(i => i.label);

  // —— 卡片：普通应用 ——
  let ct = menus.cardMenuTemplate({ type: 'app', path: 'C:\\Windows\\notepad.exe', favorite: false });
  let acts = ct.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(acts.includes('launch'), '卡片菜单含 启动');
  ok(acts.includes('elevate'), 'app 类型含 以管理员身份运行');
  ok(acts.includes('folder'), '本地路径含 打开所在位置');
  ok(acts.includes('copy') && acts.includes('edit') && acts.includes('del'), '含 复制/编辑/删除');
  ok(acts.includes('multiselect'), '卡片菜单含 多选编辑');
  ok(labels(ct).includes('加入收藏'), '未收藏时显示「加入收藏」');

  ct = menus.cardMenuTemplate({ type: 'app', path: 'C:\\Windows\\notepad.exe', favorite: true });
  ok(labels(ct).includes('取消收藏'), '已收藏时显示「取消收藏」');

  // —— 卡片：网址 ——
  ct = menus.cardMenuTemplate({ type: 'url', path: 'https://github.com' });
  acts = ct.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(!acts.includes('folder'), '网址类型不出现 打开所在位置');
  ok(!acts.includes('elevate'), '网址类型不出现 提权');

  // —— 卡片：cmd ——
  ct = menus.cardMenuTemplate({ type: 'cmd', path: 'echo hi' });
  acts = ct.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(acts.includes('elevate'), 'cmd 类型含 提权');
  ok(!acts.includes('folder'), 'cmd 类型不出现 打开所在位置');

  // —— 卡片：路径缺失 ——
  ct = menus.cardMenuTemplate({ type: 'app', path: 'C:\\__nope__\\x.exe', _exists: false });
  ok(labels(ct).some(l => l.includes('路径可能不存在')), '缺失路径给出提示文案');

  // —— 卡片：桌面收纳组的项不给「删除」（v2.0.27，文件是收纳搬进来的，删了会变孤儿）——
  ct = menus.cardMenuTemplate({ type: 'app', path: 'C:\\stash\\x.lnk', groupId: 'stash' });
  acts = ct.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(acts.includes('launch') && acts.includes('edit') && !acts.includes('del'),
    '★★ 桌面收纳组的卡片菜单没有「删除」，其余动作照常');
  ct = menus.cardMenuTemplate({ type: 'app', path: 'C:\\a.lnk', groupId: 'apps' });
  acts = ct.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(acts.includes('del'), '普通分组的卡片菜单仍有「删除」');
  // ★★ v2.0.28：最近使用里删除=清记录，收纳组的项也得给「从最近使用移除」
  ct = menus.cardMenuTemplate({ type: 'app', path: 'C:\\stash\\x.lnk', groupId: 'stash', inRecent: true });
  acts = ct.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(acts.includes('del') && labels(ct).includes('从最近使用移除'),
    '★★ 最近使用视图里，收纳组的项右键也有「从最近使用移除」（只清记录，不删图标）');
  ok(!labels(ct).includes('删除'), '最近使用里不再出现「删除」字样（避免误以为会删掉图标）');

  // —— 分组 ——
  const gt = menus.groupMenuTemplate({ name: '常用', icon: '🚀', count: 3, color: '#7c5cff' });
  const gacts = gt.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(labels(gt)[0].includes('常用'), '分组菜单首项显示分组名');
  ok(gacts.includes('new') && gacts.includes('rename') && gacts.includes('del'), '含 新建/重命名/删除');
  ok(gacts.includes('newgroup'), '分组菜单含 新建分组(newgroup)');
  const colorItem = gt.find(i => i.label === '更换颜色');
  ok(Array.isArray(colorItem.submenu) && colorItem.submenu.length === 8, `颜色子菜单 8 项`);
  ok(colorItem.submenu.every(c => typeof c.click === 'function' && c.click().startsWith('color:#')),
    '颜色子菜单项可点击且回传 color:#rrggbb');
  ok(colorItem.submenu.some(c => c.checked && c.click() === 'color:#7c5cff'), '当前颜色被勾选');
  ok(labels(gt).some(l => l.includes('含 3 项')), '删除项提示包含条目数');

  // —— 空白 ——
  const bt = menus.blankMenuTemplate();
  const bacts = bt.filter(i => typeof i.click === 'function').map(i => i.click());
  ok(bacts.join(',') === 'new,newgroup,multiselect,scan,prune,settings', '空白菜单动作 = new,newgroup,multiselect,scan,prune,settings', bacts.join(','));

  ok(menus.DEFAULT_COLORS.length === 8 && menus.DEFAULT_COLORS.every(c => c.name && /^#[0-9a-f]{6}$/i.test(c.value)),
    'DEFAULT_COLORS 均为合法 #rrggbb');

  section('importer 拖入导入');
  const importer = require('../src/lib/importer');

  // 造几个真实文件，验证按扩展名分类
  const work = path.join(TMP, 'drop');
  fs.mkdirSync(path.join(work, '我的文件夹'), { recursive: true });
  const mk = (rel, body = 'x') => {
    const p = path.join(work, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  const exeP = mk('tool.exe');
  const batP = mk('run.bat');
  const pyP = mk('bot.py');
  const mdP = mk('readme.md');
  const pngP = mk('shot.png');
  const zipP = mk('pack.zip');
  const urlP = mk('GitHub.url', '[InternetShortcut]\r\nURL=https://github.com/qzrsa\r\n');
  const badUrlP = mk('broken.url', 'nothing here');
  const dirP = path.join(work, '我的文件夹');

  ok(importer.classifyBasic(dirP).type === 'folder', '目录 → folder');
  ok(importer.classifyBasic(dirP).icon === '📁', '目录图标 📁');
  ok(importer.classifyBasic(exeP).type === 'app', '.exe → app');
  ok(importer.classifyBasic(batP).type === 'script', '.bat → script');
  ok(importer.classifyBasic(pyP).type === 'script', '.py → script');
  ok(importer.classifyBasic(mdP).type === 'file', '.md → file');
  ok(importer.classifyBasic(pngP).icon === '🖼️', '.png 图标 🖼️');
  ok(importer.classifyBasic(zipP).icon === '📦', '.zip 图标 📦');
  ok(importer.classifyBasic('') === null, '空字符串返回 null');
  ok(importer.classifyBasic('C:\\__nope__\\x.exe').type === 'app', '不存在的 .exe 仍按 app 处理');

  ok(importer.cleanName('C:\\x\\微信 - 快捷方式.lnk') === '微信', '去掉「 - 快捷方式」后缀');
  ok(importer.cleanName('C:\\x\\Chrome.lnk') === 'Chrome', '去掉 .lnk 扩展名');
  ok(importer.cleanName('D:\\a\\我的工具.exe') === '我的工具', '中文名保留');
  ok(importer.hostOf('https://www.github.com/x') === 'github.com', 'hostOf 去掉 www');
  ok(importer.parseUrlFile(urlP) === 'https://github.com/qzrsa', '解析 .url 里的 URL=');
  ok(importer.parseUrlFile(badUrlP) === null, '无效 .url 返回 null');

  let r2 = await importer.buildItems({
    paths: [dirP, exeP, batP, 'C:\\__nope__\\x.exe'],
    urls: ['github.com', 'https://example.com/a'],
    existing: [],
  });
  ok(r2.items.length === 6, `分类出 ${r2.items.length} 项（含 2 个网址）`);
  ok(r2.items.filter(i => i.type === 'url').length === 2, '两个网址都是 url 类型');
  const gh = r2.items.find(i => i.type === 'url' && i.path === 'http://github.com');
  ok(!!gh, '裸域名自动补 http://', gh && gh.path);
  ok(r2.items.find(i => i.name === '我的文件夹').type === 'folder', '中文目录名正确');

  // .url 文件应被解析成网址而不是文件
  r2 = await importer.buildItems({ paths: [urlP], urls: [], existing: [] });
  ok(r2.items.length === 1 && r2.items[0].type === 'url', '.url 文件解析为网址类型');
  ok(r2.items[0].path === 'https://github.com/qzrsa', '.url 目标正确', r2.items[0].path);
  ok(r2.items[0].name === 'GitHub', '.url 名称取文件名');

  // ---- 协议型 .url（Steam / 游戏平台）：v1.4.4 的核心修复 ----
  // 以前：URL=steam://… → 套成 http://steam://…（点不开），图标写死 🌐，
  //       同一行下面的 IconFile=…ico 压根没读过。本机 11 个游戏全是同一个大地球。
  const steamUrlP = mk('ShareX.url',
    '[InternetShortcut]\r\nIconIndex=0\r\nURL=steam://rungameid/400040\r\nIconFile=C:\\icons\\a.ico\r\n');
  const rSteam = await importer.buildItems({ paths: [steamUrlP], urls: [], existing: [] });
  const si = rSteam.items[0];
  ok(!!si && si.type === 'url', '协议型 .url 仍是 url 类型');
  ok(si.path === 'steam://rungameid/400040', '★ 协议原样保留（不再套成 http://steam://…）', si.path);
  ok(si.desc === 'steam', '.url 说明取协议名（不是 hostname rungameid）', si.desc);
  ok(si._iconFile === 'C:\\icons\\a.ico', '.url 把 IconFile 带出去给主进程取图');
  // 没有 IconFile 的（普通网页快捷方式）也不许崩
  ok(r2.items[0]._iconFile === '', '没有 IconFile → 空串');

  // 去重：同样的输入第二次应全部跳过
  r2 = await importer.buildItems({ paths: [dirP, exeP], urls: ['github.com'], existing: [] });
  const again = await importer.buildItems({
    paths: [dirP, exeP], urls: ['github.com'], existing: r2.items,
  });
  ok(again.items.length === 0, '与 existing 重复时不再导入');
  ok(again.skipped.length === 3, `重复项计入 skipped（${again.skipped.length}）`);

  // 同一批里重复的路径只留一个
  const dupBatch = await importer.buildItems({ paths: [exeP, exeP, exeP], urls: [], existing: [] });
  ok(dupBatch.items.length === 1, '同一批内重复路径只保留一项');
  ok(dupBatch.skipped.length === 2, '批内重复计入 skipped');

  // 上限保护：超出 MAX_ITEMS 的部分要截断，而且**明确回报**被截掉多少（不静默丢）
  const many = await importer.buildItems({
    urls: Array.from({ length: importer.MAX_ITEMS + 10 }, (_, i) => `https://h${i}.example.com`), existing: [],
  });
  ok(many.items.length === importer.MAX_ITEMS, `单次上限 ${importer.MAX_ITEMS} 项`);
  ok(many.truncated === 10, `★ 超出上限的 10 项回报为 truncated（不再静默丢弃）`, String(many.truncated));
  ok(importer.MAX_ITEMS > 50, '单次拖入上限已从 50 放开（有并发 + 进度条才敢放开）');

  ok(importer.keyOf({ type: 'app', path: 'C:\\A.EXE' }) === 'app|c:\\a.exe', 'keyOf 大小写归一');

  // .lnk 解析（真机上是 PowerShell + WScript.Shell）
  const lnkSrc = mk('Notepad.lnk');
  const lnkMap = await importer.resolveShortcuts([lnkSrc]);
  if (process.platform === 'win32') {
    ok(lnkMap instanceof Map, 'resolveShortcuts 始终返回 Map');
    if (lnkMap.get(lnkSrc) && lnkMap.get(lnkSrc).target) {
      ok(true, `.lnk 解析到目标：${path.basename(lnkMap.get(lnkSrc).target)}`);
    } else {
      ok(true, '.lnk 为伪造文件，按预期解析不到目标（真实 lnk 才会命中）');
    }
  } else {
    ok(lnkMap.size === 0, '非 Windows 平台不做 .lnk 解析');
  }

  const lnkFallback = await importer.buildItems({ paths: [lnkSrc], urls: [], existing: [] });
  ok(lnkFallback.items.length === 1, '解析不出的 .lnk 仍保留为一项');
  ok(lnkFallback.items[0].type === 'app' && lnkFallback.items[0].path === lnkSrc,
    '.lnk 兜底存 lnk 本身，交给 shell 关联');

  // 真实快捷方式：开始菜单里捞几个，验证 COM 解出来的是目标本体而不是 lnk 自己
  // （这条是回归护栏 —— PS 5.1 下 @($x | ConvertFrom-Json) 会把数组包成单元素，
  //   曾经导致所有 .lnk 的 target 全是空字符串）
  const smRoots = [
    process.env.ProgramData && path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ].filter(Boolean);
  const realLnks = [];
  const collect = (dir, depth) => {
    if (depth > 4 || realLnks.length >= 6) return;
    let es = [];
    try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (realLnks.length >= 6) return;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) collect(f, depth + 1);
      else if (e.name.toLowerCase().endsWith('.lnk')) realLnks.push(f);
    }
  };
  smRoots.forEach(r => collect(r, 1));

  if (realLnks.length >= 2) {
    const realMap = await importer.resolveShortcuts(realLnks);
    const hit = [...realMap.values()].filter(v => v.target);
    ok(hit.length >= 1, `真实快捷方式解析：${hit.length}/${realLnks.length} 拿到目标`);
    const sample = hit[0];
    if (sample) {
      console.log('    示例:', path.basename(realLnks.find(p => (realMap.get(p) || {}).target === sample.target) || ''),
        '=>', sample.target, sample.args ? `(args: ${sample.args})` : '');
      ok(/^[a-zA-Z]:\\/.test(sample.target), '解析出的目标是被引用的绝对路径');
    }
    const realBuilt = await importer.buildItems({ paths: realLnks, urls: [], existing: [] });
    ok(realBuilt.items.every(i => i.type === 'app' || i.type === 'script'),
      '真实快捷方式统一分类为 app / script');
    ok(realBuilt.items.some(i => i.path !== realLnks[0]),
      '至少有一项存的是目标本体而非 .lnk 自身');
  } else {
    ok(true, '本机没找到开始菜单快捷方式，跳过真实 .lnk 解析断言');
  }

  /* --------------------------------------------- 桌面新增图标自动同步（v2.0.8） */
  section('桌面新增图标自动同步');
  {
    const dw = require('../src/lib/desktopwatch');
    // 严格过滤：白名单扩展名 + 跳过隐藏/临时
    ok(dw.shouldSync('Chrome.lnk') && dw.shouldSync('官网.url')
      && dw.shouldSync('app.exe') && dw.shouldSync('Game.appref-ms'),
      '严格过滤认 .lnk/.url/.exe/.appref-ms');
    ok(!dw.shouldSync('desktop.ini') && !dw.shouldSync('Thumbs.db')
      && !dw.shouldSync('a.tmp') && !dw.shouldSync('note.txt'),
      '严格过滤排除 desktop.ini/Thumbs.db/临时/其他扩展名');
    ok(!dw.shouldSync('.hidden.lnk') && !dw.shouldSync('~$doc.lnk'),
      '严格过滤跳过隐藏/临时前缀（. 与 ~ 开头）');
    ok(dw.shouldSync('desktop.ini', { all: true }) && dw.shouldSync('a.tmp', { all: true }),
      'all 模式不过滤，桌面任何文件都收');
    // ★★ v2.0.24：白名单补齐 shell 快捷方式全集 + 「接管桌面」用收纳那套规则
    ok(dw.WATCH_EXT.includes('.website') && dw.WATCH_EXT.includes('.pif')
      && dw.shouldSync('站点.website') && dw.shouldSync('老程序.pif'),
      '★★ 白名单补齐 .website/.pif/.scf/.cda —— 它们同样是双击就能打开的快捷方式');
    ok(dw.shouldSync('报告.txt', { stash: true }) && dw.shouldSync('图.png', { stash: true })
      && dw.shouldSync('某文件夹', { stash: true, isDir: true }),
      '★★ 「新图标直接收进收纳」时按**收纳规则**收（txt/png/文件夹都收），否则桌面永远搬不空');
    ok(!dw.shouldSync('desktop.ini', { stash: true }) && !dw.shouldSync('Thumbs.db', { stash: true })
      && !dw.shouldSync('a.tmp', { stash: true }),
      '★ 接管模式仍然跳过 desktop.ini / Thumbs.db / 临时文件（与 stash.shouldStash 同一套）');
    ok(!dw.shouldSync('报告.txt') && !dw.shouldSync('sub', { isDir: true }),
      '默认模式仍然只认快捷方式、不自动收文件夹（避免一开同步就把整个目录搬进去）');
    ok(dw.isJunk('desktop.ini', false) && dw.isJunk('.x', false) && !dw.isJunk('a.lnk', false),
      'isJunk 单独可测（轮询与「补全未识别」共用同一套垃圾判定）');
    // snapshot 返回 Map<名字, 是否文件夹>（v2.0.24：轮询也要能认文件夹）
    const fakeFs = { readdirSync: () => [
      { name: 'a.lnk', isDirectory: () => false },
      { name: 'b.txt', isDirectory: () => false },
      { name: 'sub', isDirectory: () => true },
    ] };
    const snap = dw.snapshot('/desk', fakeFs);
    ok(snap instanceof Map && snap.get('a.lnk') === false && snap.get('sub') === true,
      'snapshot 记下每个条目是不是文件夹（v2.0.24：接管桌面时文件夹也要收）');
    ok(dw.diffNew(new Map([['a.lnk', false]]), new Map([['a.lnk', false], ['c.exe', false]])).join(',') === 'c.exe',
      'diffNew 只返回新增（Map 版）');
    ok(dw.diffNew(new Set(['a.lnk']), new Set(['a.lnk', 'c.exe'])).join(',') === 'c.exe',
      'diffNew 对 Set 也照旧能用（向下兼容）');
    // 源码接线
    const dwMain = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const dwStore = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'store.js'), 'utf8');
    const dwHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    const dwJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    ok(/function startDesktopWatch/.test(dwMain) && /function stopDesktopWatch/.test(dwMain)
      && /function desktopWatchTick/.test(dwMain) && /desktopwatch\.diffNew/.test(dwMain),
      '★ 主进程三件套：startDesktopWatch / stopDesktopWatch / desktopWatchTick');
    ok(/function finalizeImport/.test(dwMain) && /finalizeImport\(cfg, r, \{ groupId, emit \}\)/.test(dwMain),
      '★ ql:import 与桌面同步共用 finalizeImport（提图标/落组只有一份）');
    ok(/desktopWatch: false/.test(dwStore) && /desktopWatchAll: false/.test(dwStore),
      '★ 默认关闭：desktopWatch / desktopWatchAll 都是 false');
    // ★ v2.0.33：同一个 tick 也服务「收纳目录新条目」，所以两个开关任一开着都要跑
    ok(/\(cfg\.settings\.desktopWatch \|\| cfg\.settings\.stashAutoSync !== false\) && !ANY_PROBE\) startDesktopWatch/.test(dwMain),
      '★ 启动时按设置开监控（桌面同步 或 启动自动对账任一开着），探针跳过（离线可重复）');
    ok(/'desktopWatch' in patch \|\| 'stashAutoSync' in patch/.test(dwMain) && /stopDesktopWatch\(\);/.test(dwMain),
      '★ 设置保存时启停监控（两个开关都算）+ 退出时停监控');
    ok(/id="sDesktopWatch"/.test(dwHtml) && /id="sDesktopWatchAll"/.test(dwHtml),
      '设置面板有「桌面新增图标自动同步」+「同步所有文件」两个开关');
    ok(/sDesktopWatch'\)\.checked/.test(dwJs) && /sDesktopWatchAll'\)\.checked/.test(dwJs)
      && /\$\('#sDesktopWatchAll'\)\.disabled = !\$\('#sDesktopWatch'\)\.checked/.test(dwJs),
      '★ settingsFromDom / saveSettings 都收两字段 + 总开关关掉时「同步所有文件」置灰联动');
  }

  /* --------------------------------------------- 拖入导入：进度与上限（v1.4.9） */
  section('拖入导入：进度条 / 上限放开 / 恢复默认接线');
  {
    const mainSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const preloadSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
    const appSrc2 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const htmlSrc2 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    const cssSrc2 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');

    ok(/send\('ql:import-progress'/.test(mainSrc2), '★ 主进程逐项推 ql:import-progress（没进度就像卡死）');
    ok(/Math\.min\(6, total\)/.test(mainSrc2), '提图标 6 路并发（串行时上百项要等很久）');
    ok(/phase: 'resolve'/.test(mainSrc2) && /progress\('icons'/.test(mainSrc2) && /phase: 'done'/.test(mainSrc2),
      '三个阶段都推：解析 / 提图标 / 完成');
    ok(/\.unshift\(\.\.\.slots\)/.test(mainSrc2), '并发提图后按原顺序插回（先占槽位再回填）');
    ok(/'ql:import-progress'/.test(preloadSrc2), 'preload 白名单登记了 ql:import-progress');

    ok(/id="dropProgress"/.test(htmlSrc2) && /id="dropBar"/.test(htmlSrc2), '拖入遮罩里有进度条元素');
    ok(/function setDropProgress/.test(appSrc2) && /function showDropProgress/.test(appSrc2),
      '渲染层有 setDropProgress / showDropProgress');
    ok(/API\.on\('ql:import-progress'/.test(appSrc2), '渲染层订阅导入进度');
    ok(/state\.importingDrop/.test(appSrc2), '导入中再拖一次直接忽略（避免同一批导两遍）');
    ok(/truncated/.test(appSrc2), '★ 超出上限会明确告诉用户（不再静默丢弃）');
    ok(/\.dv-bar/.test(cssSrc2) && /indeterminate/.test(cssSrc2), '进度条样式齐全（含解析阶段的滑块动画）');

    ok(/ql:config:restore-defaults/.test(mainSrc2) && /restoreDefaults/.test(preloadSrc2),
      '恢复默认：IPC 通道与 preload 桥都齐（漏一个就是静默失效）');
    ok(/id="btnRestoreDefaults"/.test(htmlSrc2) && /restoreDefaultGroups/.test(appSrc2),
      '设置面板有「恢复默认分组」按钮并已接线');
    ok(/restoreDefaults: async/.test(appSrc2), '预览模式 mock 也实现了 restoreDefaults');
  }

  /* --------------------------------------------- 拖入落点 + 导入后分配（v1.5.9）
     问题：以前不管从哪儿拖进来，一律落到「拖入的快捷方式」；一次拖几十个，
     就得逐张长按 0.5 秒搬走 —— 整理 20 项要 20 次手势。
     现在两级：站在某个分组里拖进来 = 进那个组；落在桶里则给一次「分配到分组…」。
     ------------------------------------------------------------------ */
  section('拖入落点与导入后分配');
  {
    const appSrcD = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const cssSrcD = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');

    // ★ 纯函数直接抠出来跑，不写"镜像实现"（镜像实现永远通过 = 没测）
    const dropFnSrc = (appSrcD.match(/function dropGroupFor\s*\([\s\S]*?\n\}/) || [''])[0];
    ok(!!dropFnSrc, 'dropGroupFor 能抠出来');
    const dropGroupFor = new Function('return (' + dropFnSrc + ')')();
    const groups = [{ id: 'g1', name: '一' }, { id: 'g2', name: '二' }];

    ok(dropGroupFor({ sidebarId: 'g2', active: 'g1', groups }) === 'g2',
      '松手在侧栏分组上 → 用侧栏那个（优先级最高）');
    ok(dropGroupFor({ sidebarId: null, active: 'g1', groups }) === 'g1',
      '★ 站在分组里拖到空白 → 进当前分组（本次改动的核心）');
    ok(dropGroupFor({ sidebarId: null, active: 'all', groups }) === null,
      '「全部」视图不猜分组 → 走兜底的「拖入的快捷方式」');
    ok(dropGroupFor({ sidebarId: 'recent', active: 'all', groups }) === null
      && dropGroupFor({ sidebarId: 'fav', active: 'g1', groups }) === 'g1',
      '虚拟视图既不算侧栏分组，也不改当前分组的判定');
    ok(dropGroupFor({ sidebarId: 'deleted', active: 'g2', groups }) === 'g2',
      '侧栏分组刚被删（id 失效）→ 退回当前分组，而不是掉进桶里');
    ok(dropGroupFor({}) === null, '没参数 / 空配置也不炸');

    // 落点提示必须把后果说清楚（以前只说"松开即可导入"，用户不知道会进桶）
    ok(/将放入「拖入的快捷方式」/.test(appSrcD), '遮罩文案写明兜底落点');

    // toast 动作按钮
    ok(/opts\.action/.test(appSrcD) && /className = 't-act'/.test(appSrcD),
      'toast 支持可选动作按钮（opts.action）');
    ok(/opts\.ttl \|\|/.test(appSrcD), '带按钮的提示能自定义停留时长');
    ok(/\.toast \.t-act\s*\{[^}]*pointer-events:\s*auto/.test(cssSrcD),
      '★ .toasts 是 pointer-events:none，按钮必须自己把事件收回来，否则点不动');

    // 分配入口：只在落桶时出现；进多选时把这批预先勾上
    ok(/r\.groupId === 'dropped'/.test(appSrcD), '只有落到「拖入的快捷方式」才给「分配…」');
    ok(/function assignImported/.test(appSrcD) && /setEditMode\(true, alive\)/.test(appSrcD),
      '「分配…」= 进多选 + 整批预勾选（复用现成的批量移动）');
    ok(/Array\.isArray\(preselect\)/.test(appSrcD),
      'setEditMode 接受 id 数组（原来只收单个）');
    ok(/if \(ids\.length && state\.q\)/.test(appSrcD),
      '预勾选时清空搜索词（否则"已选 12 项"配一个空网格）');
  }

  /* --------------------------------------------- 右键「发送到」→ 快捷启动（v1.6.0）
     用户：文件右键 → 发送到 → 多一项「快捷启动」，一键把文件/快捷方式加进来。
     实现：SendTo 目录放一条指向本 exe 的 .lnk；系统把文件路径当参数再起一个实例，
     second-instance 里挑出路径走导入链路（与拖入同一套）。
     ------------------------------------------------------------------ */
  section('右键「发送到」快捷启动');
  {
    const mainSrcS = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const appSrcS = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');

    // 默认关：往系统 SendTo 目录写东西必须是用户主动开
    ok(store.defaultConfig().settings.sendTo === false, '★ 默认关闭（要主动开才往 SendTo 写快捷方式）');

    // 主进程：创建 / 删除 + 参数解析只有一份实现
    ok(/function applySendTo/.test(mainSrcS) && /function createSendToLink/.test(mainSrcS),
      '创建 / 删除 SendTo 快捷方式只有一份实现');
    ok(/appData'\), 'Microsoft', 'Windows', 'SendTo'/.test(mainSrcS),
      '落点在用户级 %APPDATA%\\Microsoft\\Windows\\SendTo（不用管理员权限）');
    ok(/WScript\.Shell/.test(mainSrcS) && /IconLocation/.test(mainSrcS),
      '用 WScript.Shell 建 .lnk（带图标，指向当前 exe）');
    ok(/function sendToPathsFromArgs/.test(mainSrcS) && /!a\.startsWith\('--'\)/.test(mainSrcS),
      '从 argv 挑文件路径时过滤掉自己的 -- 开关');
    ok(/sendToPathsFromArgs\(argv\)/.test(mainSrcS) && /paths: paths\.length \? paths : \[\]/.test(mainSrcS),
      'second-instance 挑出文件路径透传给渲染层');

    // 渲染层：带 paths 就是一次导入请求
    ok(/function handleSendTo/.test(appSrcS)
      && /importAndShow\(\{ paths: \(paths \|\| \[\]\)\.filter\(Boolean\)/.test(appSrcS),
      '「发送到」走导入链路（与拖入同一套，落桶 + 一键分配）');
    ok(/function importAndShow/.test(appSrcS),
      '导入结果处理只有一份实现（拖入与发送到共用，防漂移）');
    ok(/info\.paths/.test(appSrcS), 'second-instance 订阅里识别带文件的请求');

    // 设置项：字段贯通 DOM → patch → 主进程
    ok((appSrcS.match(/sendTo:\s*\$\('#sSendTo'\)\.checked/g) || []).length >= 2,
      'sendTo 字段贯通 settingsFromDom 与 saveSettings（未保存提示不会漏）');
  }

  /* -------------------------------- 网站：前两项固定（v1.5.1） */
  section('网站：第一项 Google、第二项百度');
  {
    const w = store.buildGroups().find(g => g.id === 'web');
    ok(!!w && w.items.length >= 2, '「网站」分组存在');
    ok(store.hostOf(w.items[0].path) === 'google.com', `默认第一项是 Google（实际 ${w.items[0].name}）`);
    ok(store.hostOf(w.items[1].path) === 'baidu.com', `默认第二项是百度（实际 ${w.items[1].name}）`);
    ok(w.items.every(i => i.type === 'url'), '网站都是网址类型');
    ok(w.items.length >= 6, `原有站点一个没丢（共 ${w.items.length} 项）`);

    // hostOf 是「按域名认项」的地基：改名/换图标都不影响识别
    ok(store.hostOf('https://www.google.com/') === 'google.com', '去 www');
    ok(store.hostOf('http://WWW.Baidu.com/s?wd=1') === 'baidu.com', '小写 + 去路径');
    ok(store.hostOf('https://www.google.com.hk/') === 'google.com.hk', '域名原样（google.com.hk 也算 Google）');
    ok(store.hostOf('https://localhost:3000/x') === 'localhost', '去端口');
    ok(store.hostOf('') === '' && store.hostOf('notepad.exe') === '', '非网址 → 空串');

    // 老配置（<= v1.5.0）：GitHub 第一、阿里云第二，压根没有 Google / 百度
    const old = store.defaultConfig();
    const web = old.groups.find(g => g.id === 'web');
    web.items = [
      store.newItem('GitHub', '🐙', 'url', 'https://github.com/qzrsa'),
      store.newItem('阿里云控制台', '☁️', 'url', 'https://ecs.console.aliyun.com/'),
      store.newItem('我的收藏夹', '⭐', 'url', 'https://example.com/'),
    ];
    const r1w = store.ensureWebOrder(old);
    ok(r1w.changed === true && r1w.added === 2, '老配置补上 Google / 百度两项');
    ok(store.hostOf(web.items[0].path) === 'google.com' && store.hostOf(web.items[1].path) === 'baidu.com',
      '★ 补在最前两位，不是追加到末尾');
    ok(web.items.length === 5, '原有 3 项一个都不丢');
    ok(web.items[2].path === 'https://github.com/qzrsa'
      && web.items[3].path === 'https://ecs.console.aliyun.com/'
      && web.items[4].path === 'https://example.com/', '其余项保持原来的相对顺序');
    ok(old.settings.webOrderRev === store.WEB_ORDER_REV, '置 webOrderRev 标记');

    // 幂等：再跑一次什么都不做
    const r2w = store.ensureWebOrder(old);
    ok(r2w.changed === false && r2w.added === 0, '★ 只跑一次（幂等）');

    // 已有 Google / 百度 但排在后面 → 挪上来，**不重新造**（收藏与使用次数一起搬）
    const mid = store.defaultConfig();
    const web2 = mid.groups.find(g => g.id === 'web');
    web2.items = [
      store.newItem('GitHub', '🐙', 'url', 'https://github.com/qzrsa'),
      store.newItem('搜中文', '🐾', 'url', 'https://www.baidu.com/', { favorite: true, useCount: 99 }),
      store.newItem('Google 香港', '🔍', 'url', 'https://www.google.com.hk/'),
    ];
    const baiduId = web2.items[1].id;
    const r3w = store.ensureWebOrder(mid);
    ok(r3w.added === 0 && r3w.moved === 1, `已有项只挪不新增（挪动 ${r3w.moved} 项）`);
    ok(web2.items.length === 3, '总项数不变');
    ok(store.hostOf(web2.items[0].path) === 'google.com.hk', '★ google.com.hk 也认作 Google，排第一');
    ok(web2.items[1].id === baiduId, '★ 改过名的百度排第二（按域名认，不按名字）');
    ok(web2.items[1].favorite === true && web2.items[1].useCount === 99, '收藏与使用次数一起跟着搬');

    // rev 之后是用户的顺序，再也不干预。
    // ★★ 前提：defaultConfig() 里**绝不能**出现 webOrderRev —— load() 会拿默认值补字段，
    //    默认值一旦带上 rev，老配置一读进来就被标成"已修正"，迁移永远不跑（静默失效）。
    ok(!('webOrderRev' in store.defaultConfig().settings),
      '★ defaultConfig 不含 webOrderRev（否则 load 补齐后迁移永远不跑）');

    const later = store.defaultConfig();
    later.settings.webOrderRev = store.WEB_ORDER_REV;   // 模拟"已经修正过"
    const web3 = later.groups.find(g => g.id === 'web');
    web3.items.reverse();
    const firstAfter = web3.items[0].id;
    const r4w = store.ensureWebOrder(later);
    ok(r4w.changed === false, '★ rev 已置位后不再动用户的顺序');
    ok(web3.items[0].id === firstAfter, '顺序原样（真实分组里用户自己拖过的顺序必须尊重）');

    // 分组被删了 → 只记标记，不报错、不凭空建组（恢复默认会按新顺序整组补回）
    const noWeb = store.defaultConfig();
    noWeb.groups = noWeb.groups.filter(g => g.id !== 'web');
    const r5w = store.ensureWebOrder(noWeb);
    ok(r5w.changed === true && r5w.added === 0, '没有该分组时不报错、不凭空建组');
    ok(noWeb.groups.length === 4, '分组数没变');

    // 接线：必须跑在 whenReady 里，且排在 createWindow() 之前
    const mainSrcW = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const bootAt = mainSrcW.indexOf('app.whenReady()');
    const bootSrcW = bootAt >= 0 ? mainSrcW.slice(bootAt, bootAt + 2600) : '';
    ok(/store\.ensureWebOrder\(/.test(bootSrcW), '主进程启动时调用 ensureWebOrder');
    ok(bootSrcW.indexOf('store.ensureWebOrder(') < bootSrcW.indexOf('createWindow();'),
      '★ 修正排在 createWindow() 之前（否则首屏先铺旧顺序，再闪一下变成新的）');

    const appSrcW = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    ok(/name: 'Google'/.test(appSrcW) && /name: '百度'/.test(appSrcW), '预览模式的 demo 数据也同步了前两项');
  }

  section('urlshortcut .url 快捷方式（协议 + 图标）');
  const urlsc = require('../src/lib/urlshortcut');

  // 真实文件长这样（本机 11 个桌面游戏快捷方式都是这个形状，CRLF / LF 都有）
  const scText = '[InternetShortcut]\r\nIDList=\r\nIconIndex=0\r\n'
    + 'URL=steam://rungameid/400040\r\nIconFile=C:\\icons\\game.ico\r\n';
  const scOne = urlsc.parseInternetShortcut(scText);
  ok(!!scOne && scOne.url === 'steam://rungameid/400040', '解析出 URL=');
  ok(scOne.iconFile === 'C:\\icons\\game.ico', '解析出 IconFile=');
  ok(scOne.iconIndex === 0, '解析出 IconIndex=');
  ok(urlsc.parseInternetShortcut('not a shortcut') === null, '没有 URL= 行 → null');
  ok(urlsc.parseInternetShortcut('') === null, '空文本 → null');
  ok(urlsc.parseInternetShortcut('[InternetShortcut]\nURL="https://a.b/x"\n').url === 'https://a.b/x',
    'URL 值带引号 → 去掉引号');
  ok(urlsc.parseInternetShortcut('\uFEFF[InternetShortcut]\r\nURL=https://a.b\r\n').url === 'https://a.b',
    '带 BOM 也能解析');
  ok(urlsc.parseInternetShortcut('URL=ftp://x/y\n').iconFile === '', '没有 IconFile → 空串（不报错）');

  // ★ 双层协议：v1.4.3 及以前把 `steam://` 当成裸网址又套了一层 http://
  ok(urlsc.normalizeUrl('steam://rungameid/400040') === 'steam://rungameid/400040',
    '★ 协议链接原样保留（这套错一层就点不开）');
  ok(urlsc.normalizeUrl('fevergames://mygame/?gameId=63') === 'fevergames://mygame/?gameId=63',
    '自定义协议原样保留');
  ok(urlsc.normalizeUrl('https://a.b/c') === 'https://a.b/c', 'https 原样');
  ok(urlsc.normalizeUrl('github.com') === 'http://github.com', '裸域名补 http://');
  ok(urlsc.normalizeUrl('localhost:3000') === 'http://localhost:3000', 'host:port 不当成协议');
  ok(urlsc.normalizeUrl('') === '', '空串 → 空串');
  ok(urlsc.stripBogusScheme('http://steam://rungameid/1') === 'steam://rungameid/1', '修双层协议');
  ok(urlsc.stripBogusScheme('http://fevergames://x/?g=1') === 'fevergames://x/?g=1', '修双层协议（自定义）');
  ok(urlsc.stripBogusScheme('https://github.com/x') === '', '正常网址不动');
  ok(urlsc.stripBogusScheme('http://a.b:8080/x') === '', 'host:port 不动');
  ok(urlsc.schemeOf('STEAM://x') === 'steam', 'schemeOf 取小写协议名');
  // 协议链接没有"主机名"：new URL('steam://rungameid/1').hostname === 'rungameid'
  ok(urlsc.descForUrl('steam://rungameid/1') === 'steam',
    '★ 协议链接的说明 = 协议名（不是 hostname `rungameid`）');
  ok(urlsc.descForUrl('https://www.github.com/x') === 'github.com', '网页说明 = 主机名（去 www）');
  ok(urlsc.urlKey('HTTPS://A.B/x/') === 'https://a.b/x', 'urlKey 忽略大小写与结尾斜杠');

  // 假 fs：递归扫目录 + 建索引（不碰真磁盘）
  const vtree = {
    'C:\\dd': [{ name: 'a.url', isDirectory: () => false },
      { name: 'note.txt', isDirectory: () => false },
      { name: 'sub', isDirectory: () => true }],
    'C:\\dd\\sub': [{ name: 'b.url', isDirectory: () => false }],
  };
  const vtext = {
    'C:\\dd\\a.url': 'URL=steam://1\nIconFile=C:\\a.ico\n',
    'C:\\dd\\sub\\b.url': 'URL=https://b.c/\n',
  };
  const vfs = {
    readdirSync: d => { if (!vtree[d]) throw new Error('ENOENT'); return vtree[d]; },
    readFileSync: p => { if (!vtext[p]) throw new Error('ENOENT'); return vtext[p]; },
  };
  const found = urlsc.scanUrlShortcuts(['C:\\dd'], { fs: vfs });
  ok(found.length === 2, `递归扫到 2 个 .url（实得 ${found.length}）`);
  ok(found[0].url === 'steam://1' && found[0].file === 'C:\\dd\\a.url', '先扫根目录，带回源文件路径');
  ok(found[1].url === 'https://b.c/', '子目录也扫到了');
  ok(urlsc.scanUrlShortcuts(['C:\\nope'], { fs: vfs }).length === 0, '目录不存在 → 空数组（不抛）');
  const vix = urlsc.iconFileIndex(found);
  ok(vix.get('steam://1') === 'C:\\a.ico', '索引：URL → IconFile');
  ok(urlsc.iconFileIndex([{ url: 'https://b.c/' }, { url: 'x', iconFile: 'y.ico' }]).size === 1,
    '没有 IconFile 的快捷方式不进索引');
  ok(urlsc.defaultScanDirs({ USERPROFILE: 'C:\\U', APPDATA: 'C:\\U\\AppData\\Roaming' }).length === 4,
    '默认扫桌面 + 公共桌面 + 两个开始菜单');

  // 真实 .url 读盘（有就顺手验一把，没有也不红）
  const scReal = urlsc.readUrlShortcut(urlP);
  ok(!!scReal && scReal.url === 'https://github.com/qzrsa', 'readUrlShortcut 读真实文件');
  ok(urlsc.readUrlShortcut(badUrlP) === null, '不是快捷方式的文件 → null');

  /* ---------------------------------------------------------- 搜索拼音匹配（v1.4.6） */
  section('搜索：拼音（全拼 / 首字母）匹配中文名');
  // ★ pinyin-pro 是本地 vendored 的 UMD（renderer/pinyin-pro.js，v3.29.5），
  //   在 node 里也能 require（走 exports 分支），所以这里能直接验转换结果，
  //   顺带锁定"库没被换掉 / 全局名没改"。
  const pinyinPro = require('../renderer/pinyin-pro.js');
  ok(!!pinyinPro && typeof pinyinPro.pinyin === 'function', 'pinyin-pro 加载成功（UMD）');
  const pyFull = s => pinyinPro.pinyin(s, { toneType: 'none', type: 'string' }).replace(/\s+/g, '').toLowerCase();
  const pyFirst = s => pinyinPro.pinyin(s, { toneType: 'none', type: 'string', pattern: 'first' })
    .replace(/\s+/g, '').toLowerCase();
  ok(pyFull('记事本') === 'jishiben', '记事本 全拼 = jishiben', pyFull('记事本'));
  ok(pyFirst('记事本') === 'jsb', '记事本 首字母 = jsb', pyFirst('记事本'));
  ok(pyFull('微信') === 'weixin' && pyFirst('微信') === 'wx', '微信 = weixin / wx');
  ok(pyFull('重庆') === 'chongqing', '多音字按常见读音（重庆 = chongqing）', pyFull('重庆'));

  // 渲染层接线（静态对账）：index.html 先引入 pinyin-pro 再引入 app.js；matches 里真的用到它
  const searchHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const searchJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const ppPos = searchHtml.indexOf('pinyin-pro.js');
  const appPos = searchHtml.indexOf('app.js');
  ok(ppPos !== -1 && appPos !== -1 && ppPos < appPos,
    '★ index.html 里 pinyin-pro.js 在 app.js 之前引入（否则 window.pinyinPro 是 undefined）');
  ok(/function pinyinKeys/.test(searchJs), '渲染层有 pinyinKeys()（名字 → 全拼 + 首字母）');
  ok(/window\.pinyinPro\.pinyin\(name/.test(searchJs), '★ 用的是 window.pinyinPro（全局名，别手写错）');
  ok(/pinyinKeys\(name\)/.test(searchJs) && /function matches/.test(searchJs),
    '★ matches() 里挂了拼音匹配分支');
  ok(/!\/\[\\u4e00-\\u9fff\]\/\.test\(q\)/.test(searchJs),
    '★ 查中文时跳过拼音转换（只在纯字母/数字查询词时才转换，省得白算）');
  ok(/pinyinCache/.test(searchJs) && /Map/.test(searchJs), '拼音结果按 name 缓存（搜索时上千项不卡）');
  ok(/搜索名称、路径或描述，拼音也行/.test(searchHtml), '搜索框占位文案提示了支持拼音');

  /* ---------------------------------------------------------- 侧栏分组拖动排序（v1.4.7） */
  section('侧栏分组：拖动改变顺序');
  const navCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
  ok(/function reorderGroup/.test(searchJs), '渲染层有 reorderGroup()（splice 移动分组顺序）');
  ok(/const gs = state\.config\.groups/.test(searchJs) && /gs\.splice/.test(searchJs),
    '★ 排序就是改 state.config.groups 数组顺序（splice 移动，别无第二份数据源）');
  ok(/draggable="true"/.test(searchJs), 'renderNav 给分组行加了 draggable="true"');
  ok((searchJs.match(/draggable="true"/g) || []).length === 1,
    '★ draggable 只出现在真实分组那一行（「全部/最近/收藏」和「新建分组」不可拖）');
  ok(/addEventListener\('dragstart'/.test(searchJs) && /addEventListener\('dragover'/.test(searchJs)
    && /addEventListener\('drop'/.test(searchJs) && /addEventListener\('dragend'/.test(searchJs),
    '★ 四个拖拽事件都挂上了（dragstart / dragover / drop / dragend）');
  ok(/const navGroupAt = e =>/.test(searchJs) && /state\.config\.groups\.find\(g => g\.id === btn\.dataset\.nav\)/.test(searchJs),
    '★ navGroupAt 只在真实分组里找（虚拟视图 / 新建分组当不了拖拽落点）');
  ok(/setData\('text\/plain'/.test(searchJs), '★ dragstart 里 setData 了（Firefox 缺这个不触发拖拽）');
  ok(/requestAnimationFrame/.test(searchJs) && /\.dragging/.test(searchJs),
    '拖影半透明等下一帧再上（避免拖影带上透明度）');
  ok(/reorderGroup\(fromId, g\.id/.test(searchJs), 'drop 时调用 reorderGroup(fromId, g.id, 上半/下半)');
  ok(/\.drop-before/.test(navCss) && /\.drop-after/.test(navCss), '★ CSS 有 drop-before / drop-after 两条插入线');
  ok(/\.nav-item\[draggable="true"\]\s*\{\s*cursor:\s*grab/.test(navCss), '可拖分组鼠标悬停是抓手 cursor:grab');
  ok(/\.nav-item\.dragging\s*\{\s*opacity:\s*\.45/.test(navCss), '拖拽中源行半透明（opacity .45）');
  // 侧栏点击切视图必须同步刷新高亮（v1.7.4 修）：只 render() 会导致卡片区换了、
  // 红点还停在旧分组（实测：选中「社交」但高亮仍在「拖入的快捷方式」）
  ok(/rememberGroup\(state\.active\);\s*\n\s*renderNav\(\);/.test(searchJs),
    '★ 点侧栏分组：renderNav + render 成对（高亮跟内容一起切，不停在旧分组）');

  /* ---------------------------------------------------------- 图标提取 */
  /* ---- 从 PE 资源里抠图标（v1.4.5 的核心：不再信 app.getFileIcon）---- */
  section('exeicon 从 PE 里抠图标');
  const exeicon = require('../src/lib/exeicon');
  ok(typeof exeicon.parseIcon === 'function' && typeof exeicon.readIconResource === 'function',
    'exeicon 暴露 parseIcon / readIconResource');
  const selfBuf = fs.readFileSync(process.execPath);
  const selfIco = exeicon.parseIcon(exeicon.bufferReader(selfBuf));
  ok(Buffer.isBuffer(selfIco) && selfIco.length > 100, '真 exe（本进程自己）解出 ICO 字节');
  ok(selfIco && selfIco.readUInt16LE(0) === 0 && selfIco.readUInt16LE(2) === 1,
    '★ 拼出来的头是合法 ICONDIR（reserved=0 / type=1）');
  ok(selfIco && selfIco.readUInt16LE(4) >= 1, '至少含 1 张图', selfIco && String(selfIco.readUInt16LE(4)));
  ok(exeicon.parseIcon(exeicon.bufferReader(Buffer.from('MZ'))) === null,
    '只有 MZ 头的残片 → null（不抛）');
  ok(exeicon.parseIcon(exeicon.bufferReader(Buffer.from('not a pe at all'))) === null, '不是 PE → null');
  ok(exeicon.parseIcon(exeicon.bufferReader(Buffer.alloc(0))) === null, '空 buffer → null');
  // 指定一个不存在的组 → null（不许"猜"一张别的图顶上）
  ok(exeicon.parseIcon(exeicon.bufferReader(selfBuf), { group: 99 }) === null,
    '★ 指定的图标组不存在 → null（不拿别组的图凑数）');
  // .url 的 IconIndex 0 就该拿到东西（大多数程序只有一组，组 0 就是主图标）
  ok(Buffer.isBuffer(exeicon.parseIcon(exeicon.bufferReader(selfBuf), { group: 0 })),
    'group=0 取第一组图标');
  ok(exeicon.readIconResource(process.execPath) === null || Buffer.isBuffer(exeicon.readIconResource(process.execPath)),
    'readIconResource 对真文件返回 Buffer / null 之一');
  ok(Buffer.isBuffer(exeicon.readIconResource(process.execPath)), 'readIconResource 读真 exe 有结果');
  ok(exeicon.readIconResource('C:\\__nope__\\x.exe') === null, '不存在的文件 → null（不抛）');
  ok(exeicon.readIconResource('') === null, '空路径 → null');
  const cacheA = exeicon.readIconResource(process.execPath);
  exeicon.clearCache();
  const cacheB = exeicon.readIconResource(process.execPath);
  ok(cacheA && cacheB && cacheA.equals(cacheB), '清了缓存重读，结果一致（幂等）');
  ok(exeicon.MAX_ICO_BYTES > 0 && exeicon.MAX_ICO_BYTES <= 4 * 1024 * 1024,
    'MAX_ICO_BYTES 有上限（防巨型资源）', String(exeicon.MAX_ICO_BYTES));

  /* ---- Win10/11 的「图标搬家」：%SystemRoot%\SystemResources\<名字>.mun ----
     本机实测：notepad.exe / mspaint.exe / mstsc.exe / magnify.exe / dfrgui.exe / shell32.dll
     这些文件的资源表里**一张图标都没有**（只剩 RT_VERSION / RT_MANIFEST），图标全在
     同名的 .mun MUI 文件里。不接这条路，记事本/画图/远程桌面就是永远修不好的通用图。
     ★ 这条断言必须**自适应**：Windows Server 的 runner 常常没有 SystemResources\*.mun
       （那边图标还在文件本体里）。写死"必须有 .mun"会让 CI 红在本机绿 —— 第一版就是这么翻的。 */
  ok(typeof exeicon.munFor === 'function', 'exeicon 暴露 munFor');
  const npPath = path.join(process.env.SystemRoot, 'System32', 'notepad.exe');
  const npMun = fs.existsSync(npPath) ? exeicon.munFor(npPath, fs) : '';
  if (npMun) {
    ok(/SystemResources/i.test(npMun) && /notepad\.exe\.mun$/i.test(npMun),
      '★ notepad.exe → 找到 SystemResources\\notepad.exe.mun', npMun);
    const npIco = exeicon.readIconResource(npPath);
    ok(Buffer.isBuffer(npIco) && npIco.length > 1000,
      '★ 记事本（资源表里没有图标）→ 从 .mun 里抠到了图标', npIco && String(npIco.length));
  } else {
    ok(true, '这台机没有 SystemResources\\notepad.exe.mun（Server 版常见），跳过 .mun 断言');
  }
  ok(exeicon.munFor('C:\\__nope__\\x.exe', fs) === '', '找不到 .mun → 空串（不抛）');
  ok(exeicon.munFor(path.join(process.env.SystemRoot, 'SystemResources', 'a.dll.mun'), fs) === '',
    '.mun 自己不再去套 .mun（不然无限递归）');
  ok(exeicon.munFor('', fs) === '', '空路径 → 空串');
  const munSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'exeicon.js'), 'utf8');
  ok(/SystemResources/.test(munSrc), '★ 源码里写死了 SystemResources（唯一的 .mun 位置）');
  ok(/deps\.mun !== false/.test(munSrc), '回退可关闭（单测/诊断要能只看文件本身）');
  // ★ 静态对账：icon.js 取 exe 图标必须经 exeicon，不许退回 getFileIcon
  const iconLibSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'icon.js'), 'utf8');
  ok(/require\('\.\/exeicon'\)/.test(iconLibSrc), 'icon.js 引入 exeicon（唯一实现）');
  ok(/\.\(exe\|dll\|cpl\|scr\|ocx\)\$/.test(iconLibSrc), 'icon.js 对可执行扩展名走 PE 解析');
  ok(/createFromBuffer/.test(iconLibSrc) === false || /不支持/.test(iconLibSrc),
    '★ 没有拿 createFromBuffer 去喂 ICO（它不认，会得到空图）');
  ok(/unlinkSync/.test(iconLibSrc), '临时 ico 读完就删（不往系统临时目录堆垃圾）');
  const mainSrcPe = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  ok(/require\('\.\/lib\/icon'\)/.test(mainSrcPe) || /lib\/icon/.test(mainSrcPe),
    'main.js 的图标 IPC 仍走 lib/icon（不要在 main 里另开一份实现）');

  section('icon.js 图标提取与判定');
  const iconMod = require('../src/lib/icon');
  ok(typeof iconMod.isImageIcon === 'function', 'icon.js 暴露 isImageIcon');
  ok(iconMod.isImageIcon('data:image/png;base64,xxx') === true, 'data: 开头判为图片图标');
  ok(iconMod.isImageIcon('data:image/png;base64,'.replace('data:', 'data:')) === true, 'data:image 前缀识别（PNG）');
  ok(iconMod.isImageIcon('🚀') === false, 'emoji 不是图片图标');
  ok(iconMod.isImageIcon('') === false, '空串不是图片图标');
  ok(iconMod.isImageIcon(null) === false, 'null 不是图片图标');
  ok(iconMod.isImageIcon('data:text/plain;base64,xxx') === false, '非 image 的 data: 不算图片图标');
  ok(typeof iconMod.imageToDataUrl === 'function', 'icon.js 暴露 imageToDataUrl');
  ok(iconMod.imageToDataUrl(null) === '', 'null 图片转 dataURL → 空（不抛）');
  ok(iconMod.imageToDataUrl({ isEmpty: () => true }) === '', '空图片转 dataURL → 空');
  ok(typeof iconMod.MAX_NATIVE === 'number' && iconMod.MAX_NATIVE > 0, 'MAX_NATIVE 有合理值');
  ok(typeof iconMod.fileDefaultIconToDataUrl === 'function', 'icon.js 暴露 fileDefaultIconToDataUrl');
  ok(typeof iconMod.imageFileToDataUrl === 'function', 'icon.js 暴露 imageFileToDataUrl');
  /* v1.4.5：`.exe` 不再问系统，自己解 PE 资源。
     ★ app.getFileIcon 在本机对 notepad.exe / QuickLaunch.exe / clash-verge.exe 只回同一张
       32×32 通用图（哈希相同），对 python.exe / WeaselServer.exe 又给 48×48 真图 —— 不能依赖。 */
  stub.__lastIconPath = null;
  const icReal = await iconMod.fileDefaultIconToDataUrl(process.execPath, 128);
  ok(icReal === 'data:image/png;base64,ICO', '真 exe → 解 PE 拿到图标', icReal);
  ok(stub.__lastIconPath === null, '★ 取 exe 图标时**没有**走 getFileIcon（它就爱回通用图）');
  // 没有图标资源的 exe（假文件）→ 空，保持 emoji，别拿通用图糊
  const icFake = await iconMod.fileDefaultIconToDataUrl(exeP, 128);
  ok(icFake === '', '没有图标资源的 exe → 空（不拿通用图糊上去）', icFake);
  // ★ 不存在的路径必须返回空（否则会给"稍后才接入的盘"挂上通用白板图标，而不是保持 emoji）
  const icMissing = await iconMod.fileDefaultIconToDataUrl('C:\\__nope__\\x.exe', 128);
  ok(icMissing === '', '不存在的路径 → 空（不会拿到通用假图标）', icMissing);
  // %ENV% 展开：%SystemRoot%\explorer.exe 应被当成真实存在（同样自适应资源是否存在）
  const icEnv = await iconMod.fileDefaultIconToDataUrl('%SystemRoot%\\explorer.exe', 128);
  if (Buffer.isBuffer(exeicon.readIconResource(path.join(process.env.SystemRoot, 'explorer.exe')))) {
    ok(icEnv === 'data:image/png;base64,ICO', '%ENV% 展开后按存在处理', icEnv);
  } else {
    ok(true, '这台机的 explorer.exe 没有可抠的图标资源，跳过 %ENV% 断言');
  }

  /* ---- .url 的 IconFile：只能 nativeImage 直读 ----
     1.4.3 之前的真实事故：11 个桌面游戏快捷方式（Steam / FeverGames）全是同一个 🌐。
     本机实测：对 `.ico` 调 app.getFileIcon **回同一张 32×32 通用图**（多文件同哈希），
     nativeImage.createFromPath 才是 256×256 且 11 个文件 11 张不同图。 */
  ok(typeof iconMod.urlIconFileToDataUrl === 'function', 'icon.js 暴露 urlIconFileToDataUrl');
  const icoFileP = mk('game-icon.ico');
  ok(iconMod.urlIconFileToDataUrl(icoFileP, 128) === 'data:image/png;base64,ICO',
    'IconFile 存在 → 读到图片（走 nativeImage，不是 getFileIcon）');
  stub.__lastIconPath = null;
  ok(iconMod.urlIconFileToDataUrl('C:\\__nope__\\gone.ico') === '', 'IconFile 不存在 → 空（保持 emoji）');
  ok(iconMod.urlIconFileToDataUrl(mk('container.dll')) === '',
    '.dll 多图标容器读不了 → 空（要 IconIndex 才有意义，别硬凑假图）');
  ok(stub.__lastIconPath === null,
    '★ 取 .ico 时**不许**调 getFileIcon（它对 .ico 只回通用图）');

  /* ---- .lnk 必须解析出目标再取图标 ----
     1.3.1 的真实事故：开始菜单里 173 个 .lnk 拿到的图标**哈希完全一样**（一张 32×32 通用图），
     界面上就是"一片空白"，而桌面上都正常。真机实测 4/4 解析出 target 后各不相同。 */
  ok(typeof iconMod.shortcutTarget === 'function', 'icon.js 暴露 shortcutTarget');
  const lnkP = mk('desk-shortcut.lnk');
  const tgtP = mk('target-app.exe');
  stub.__lnk = { [lnkP]: { target: tgtP, icon: '', args: '' } };
  ok(iconMod.shortcutTarget(lnkP) === tgtP, '.lnk → 解析出真实目标');
  /* v1.4.5：目标既然是 .exe，就去解它的 PE —— 桩里 tgtP 是随便写的假文件（没有资源），
     于是返回空。真正要守的是「.lnk 的图标只能来自它解析出的目标」，所以再拿一个真 exe 验一遍。 */
  stub.__lnk = { [lnkP]: { target: process.execPath, icon: '', args: '' } };
  stub.__lastIconPath = null;
  const icLnk = await iconMod.fileDefaultIconToDataUrl(lnkP, 128);
  ok(icLnk === 'data:image/png;base64,ICO', '.lnk 也能提出图标');
  ok(stub.__lastIconPath === null,
    '★ .lnk 走的也是「解析目标 + 解 PE」，没退回 getFileIcon（它对 .lnk 只回通用图）');
  // 目标是别的类型的可执行文件（假文件，无 PE 资源）→ 空，不能拿通用图糊
  stub.__lnk = { [lnkP]: { target: tgtP, icon: '', args: '' } };
  ok(await iconMod.fileDefaultIconToDataUrl(lnkP, 128) === '',
    '.lnk 的目标没有图标资源 → 空（保持 emoji）');
  // 目标不存在 → 不采信，退回 .lnk 自身
  stub.__lnk = { [lnkP]: { target: 'C:\\__nope__\\gone.exe', icon: '' } };
  ok(iconMod.shortcutTarget(lnkP) === '', '目标不存在 → 不被采信');
  // 自定义 .ico 优先
  const icoP = mk('my-custom.ico');
  stub.__lnk = { [lnkP]: { target: tgtP, icon: icoP } };
  ok(iconMod.shortcutTarget(lnkP) === icoP, '.lnk 指定了 .ico → 优先用这张');
  /* v1.4.5：`.lnk` 的 icon 指向 `.dll` / `.exe` 时要按 `iconIndex` 去那个 PE 里取"那一张"。
     本机实例：iSCSI Initiator.lnk 的 icon = iscsicpl.dll + iconIndex=-1，而它的 target
     `iscsicpl.exe` 自己一张图标都没有 —— 以前直接忽略 .dll，这类程序只能退回通用图。 */
  stub.__lnk = { [lnkP]: { target: tgtP, icon: 'C:\\Windows\\system32\\shell32.dll', iconIndex: 3 } };
  const dllSrc = iconMod.shortcutSource(lnkP);
  ok(dllSrc && /shell32\.dll$/i.test(dllSrc.path) && dllSrc.group === 3,
    '★ icon 指向 .dll + iconIndex=3 → 记住「取第 3 组」', JSON.stringify(dllSrc));
  ok(iconMod.shortcutTarget(lnkP) === 'C:\\Windows\\system32\\shell32.dll',
    '旧接口 shortcutTarget 仍只回路径（别的地方还在用）');
  stub.__lnk = { [lnkP]: { target: tgtP, icon: 'C:\\Windows\\system32\\shell32.dll', iconIndex: -1 } };
  const dllNeg = iconMod.shortcutSource(lnkP);
  ok(dllNeg && dllNeg.id === 1 && dllNeg.group === undefined,
    '★ 负数 iconIndex = 资源 ID 就是 -N（-1 → id 1），不是"第 -1 组"', JSON.stringify(dllNeg));
  stub.__lnk = { [lnkP]: { target: tgtP, icon: 'C:\\Windows\\system32\\shell32.dll', iconIndex: 0 } };
  // ★ 自适应：这台机的 shell32.dll 能不能取到图标（有没有 .mun）不该由断言写死 ——
  //   CI 的 Windows Server 与本机不一样，写死就变成"本机绿、CI 红"。
  const shProbe = exeicon.readIconResource('C:\\Windows\\system32\\shell32.dll');
  if (Buffer.isBuffer(shProbe)) {
    ok(await iconMod.fileDefaultIconToDataUrl(lnkP, 128) === 'data:image/png;base64,ICO',
      '★ 从 dll 的第 0 组真拿到了图标（走 PE，不碰 getFileIcon）');
  } else {
    ok(true, '这台机的 shell32.dll 取不到图标，跳过 dll 组断言');
  }
  stub.__lnk = { [lnkP]: { target: tgtP, icon: 'C:\\Windows\\system32\\shell32.dll', iconIndex: 9999 } };
  ok(await iconMod.fileDefaultIconToDataUrl(lnkP, 128) === '',
    '★ 指定的那组不存在 → 空（绝不拿别组的图凑数，那比留空更难查）');
  ok(iconMod.shortcutSource('C:\\__nope__\\broken.lnk') === null, '读不了 .lnk → null 且不抛');
  // 读不了 .lnk → 空且不抛
  ok(iconMod.shortcutTarget('C:\\__nope__\\broken.lnk') === '', '读不了 .lnk → 返回空且不抛');
  stub.__lnk = {};

  // 渲染层判定函数与主进程同一约定（静态对账：app.js 里必须是正则 data:image 开头）
  const iconAppSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const iconHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const iconStoreSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'store.js'), 'utf8');
  /* ---- 老数据自愈（<=1.3.1 存进去的是通用占位图，光修提取逻辑救不了存量数据）---- */
  ok(/iconRev: 1/.test(iconStoreSrc), 'store 默认值带 iconRev（一次性自愈的开关）');
  ok(/function reextractIcons/.test(iconAppSrc), '渲染层有 reextractIcons()（补老数据的图标）');
  ok(/function placeholderIconItems/.test(iconAppSrc), '渲染层有 placeholderIconItems()（挑出占位图条目）');
  ok(/\(use\.get\(ic\) \|\| 0\) >= 3/.test(iconAppSrc),
    '★ 只挑「同一张图被 >=3 个条目共用」的项 —— 用户自己挑的图片不会被冲掉');
  ok(/isImageIcon\(ic\) && \(use\.get\(ic\) \|\| 0\) >= 3 && GENERIC_ICON_PATH\.test/.test(iconAppSrc),
    '★ 自愈只处理 .lnk / .exe / .url 条目（通用占位图就是它们贡献的）');
  ok(/GENERIC_ICON_PATH = \/\\\.\(lnk\|exe\|url\)\$\/i/.test(iconAppSrc),
    '★ 通用图标污染的路径类型是 .lnk/.exe/.url（.exe 那批是 v1.4.5 才认的）');
  ok(/settings\.iconRev = ICON_REV/.test(iconAppSrc), '自愈跑完会写回 iconRev，避免每次启动重扫');
  // v1.4.5：`.exe` 自己解 PE 了 → rev 升到 4，存量数据里那批"窗口+蓝块"才会被重提
  ok(/const ICON_REV = 4/.test(iconAppSrc), 'ICON_REV 升到 4（.exe 通用图标修复也要补存量数据）');
  ok(/'🚀'/.test(iconAppSrc) && /cleared\+\+/.test(iconAppSrc),
    '★ 真取不到图标时退回 emoji（不许留一张通用白板当"坏了的图"）');
  ok(/function healUrlItems/.test(iconAppSrc) && /function healAllIcons/.test(iconAppSrc),
    '渲染层有 healUrlItems / healAllIcons（.url 先修协议补图标，再补 .lnk 占位图）');
  ok(/healAllIcons\(\{ quiet: true \}\)/.test(iconAppSrc),
    '启动时的一次性自愈走 healAllIcons（两条链路都不落下）');
  ok(/btnReextractIcons/.test(iconHtmlSrc) && /btnReextractIcons/.test(iconAppSrc),
    '设置里有「重新提取图标」手动入口');
  ok(/readShortcutLink/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'icon.js'), 'utf8')),
    '主进程用 shell.readShortcutLink 解析 .lnk（不是硬编码/手写 LNK 解析）');
  ok(/^data:image\//i.test('data:image/png;base64,x'), '数据URL格式约定可被 isImageIcon 识别');
  ok(/function iconHtml/.test(iconAppSrc), '渲染层有 iconHtml()（卡片/弹窗图片图标渲染）');
  ok(/function applyIcon/.test(iconAppSrc), '渲染层有 applyIcon()（选中图片/emoji 后统一刷新预览）');
  ok(/tile-img/.test(iconAppSrc), '卡片用图片图标的缩略图类');
  ok(/mh-img/.test(iconAppSrc), '弹窗头部图标支持图片缩略图');
  ok(/btnIconDefault/.test(iconHtmlSrc) && /btnIconPick/.test(iconHtmlSrc) && /btnIconClear/.test(iconHtmlSrc),
    '编辑弹窗有「还原默认图标 / 选择图片 / 清除自定义」三个按钮');
  ok(/API\.iconDefault\(/.test(iconAppSrc) && /API\.iconPick\(/.test(iconAppSrc),
    '渲染层接线了 iconDefault / iconPick 两个 IPC');
  // 主进程注册了对应 handle（静态对账）：main.js 里必须有这两条 IPC
  const iconMainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  ok(/ql:icon:default/.test(iconMainSrc) && /ql:icon:pick/.test(iconMainSrc),
    '主进程注册 ql:icon:default / ql:icon:pick 两个 handle');
  ok(/ipcMain\.handle\('ql:heal:urls'/.test(iconMainSrc) && /ipcMain\.handle\('ql:icon:url'/.test(iconMainSrc),
    '主进程注册 ql:heal:urls / ql:icon:url（.url 自愈的唯一实现，渲染层只叫一声）');
  ok(/urlsc\.stripBogusScheme/.test(iconMainSrc) && /urlsc\.scanUrlShortcuts/.test(iconMainSrc),
    '主进程复用 urlshortcut（修协议与扫盘都只有一份实现）');

  /* ---------------------------------------------------------- 数据目录 */
  section('datadir 数据目录决策');
  const datadir = require('../src/lib/datadir');

  ok(datadir.DATA_DIR_NAME === 'data', '数据子目录名叫 data');

  // ① 开发态：写在项目内，不碰真实配置
  const devRes = datadir.resolveDataDir({
    isPackaged: false, devDataDir: path.join(TMP, 'devUserData'),
    legacyDir: path.join(TMP, 'appdata'), programDir: path.join(TMP, 'prog'),
  });
  ok(devRes.dir === path.join(TMP, 'devUserData'), '开发态用项目内目录');
  ok(devRes.inProgramDir === false, '开发态标记为“不随程序走”');

  // ② 打包态 + 程序目录可写：数据落在 <程序目录>/data
  const progDir = path.join(TMP, 'prog');
  fs.mkdirSync(progDir, { recursive: true });
  const packRes = datadir.resolveDataDir({
    isPackaged: true, devDataDir: path.join(TMP, 'devUserData'),
    legacyDir: path.join(TMP, 'appdata'), programDir: progDir,
  });
  ok(packRes.dir === path.join(progDir, 'data'), '打包态数据落在 <程序目录>/data');
  ok(packRes.inProgramDir === true, '打包态标记为“数据随程序走”');
  ok(fs.existsSync(path.join(progDir, 'data')), '决策后目录真的被建出来了');

  // ③ 打包态 + 程序目录不可写：回落到系统目录，并且**说出来**
  //    —— 这条真实环境很难复现（Windows 上没法随手把目录变成只读），
  //       所以注入一个 mkdirSync 必抛的假 fs
  const failFs = {
    mkdirSync: () => { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; },
    existsSync: () => false, writeFileSync: () => {}, unlinkSync: () => {}, copyFileSync: () => {},
  };
  const fallbackRes = datadir.resolveDataDir({
    isPackaged: true, devDataDir: path.join(TMP, 'devUserData'),
    legacyDir: path.join(TMP, 'appdata'), programDir: progDir, fs: failFs,
  });
  ok(fallbackRes.dir === path.join(TMP, 'appdata'), '程序目录不可写时回落到系统目录');
  ok(fallbackRes.inProgramDir === false, '回落时如实标记为“不随程序走”');
  ok(/不可写|回落/.test(fallbackRes.note), `回落原因会写进 note（实际：${fallbackRes.note}）`);

  // ④ 目标目录就是源目录时，迁移必须自己认出「这是同一个文件」而不是硬拷
  const selfDir = path.join(TMP, 'self');
  fs.mkdirSync(selfDir, { recursive: true });
  fs.writeFileSync(path.join(selfDir, 'config.json'), '{"groups":[]}');
  ok(datadir.migrateLegacyConfig(selfDir, selfDir) === false, '源与目标同一目录时不迁移');
  ok(fs.readFileSync(path.join(selfDir, 'config.json'), 'utf8') === '{"groups":[]}',
    '同一目录时文件内容没被动过');

  // ⑤ ensureWritable：真临时目录可写；路径落在一个**文件**底下则不可写（确定性失败）
  const wDir = path.join(TMP, 'writable-check');
  ok(datadir.ensureWritable(wDir) === true, '正常临时目录判定为可写');
  ok(!fs.existsSync(path.join(wDir, '.ql-write-probe-' + process.pid)),
    '探测文件用完被清掉了，不留下垃圾');
  const blocker = path.join(TMP, 'blocker.txt');
  fs.writeFileSync(blocker, 'x');
  ok(datadir.ensureWritable(path.join(blocker, 'sub')) === false,
    '路径穿过一个文件时判定为不可写（ENOTDIR）');

  // ⑥ migrateLegacyConfig：搬旧配置，但不能覆盖已有的新配置
  // ★ 先把 mig 目录清干净：下面第 1 条断言要求"新位置还没有配置"。
  //   如果上一次跑崩在收尾之前（崩溃路径早期没清 TMP），这里会读到残留的
  //   mig/data/config.json，断言就变成**偶发失败** —— 实测踩过：1/3 的概率报红，
  //   而且红的那次看不出和上一次崩溃有关。**测试自己必须先把状态摆平，不能依赖上一轮。**
  fs.rmSync(path.join(TMP, 'mig'), { recursive: true, force: true });
  const migTarget = path.join(TMP, 'mig', 'data');
  const migLegacy = path.join(TMP, 'mig', 'appdata');
  fs.mkdirSync(migLegacy, { recursive: true });
  fs.writeFileSync(path.join(migLegacy, 'config.json'), '{"groups":[]}');
  fs.mkdirSync(path.join(migLegacy, 'backup'), { recursive: true });
  fs.writeFileSync(path.join(migLegacy, 'backup', 'classify-1.json'), '{"snap":1}');
  ok(datadir.migrateLegacyConfig(migTarget, migLegacy) === true, '新位置没有配置时会把旧的搬过来');
  ok(fs.existsSync(path.join(migTarget, 'config.json')), '迁移后新位置确实有 config.json');
  ok(fs.existsSync(path.join(migLegacy, 'config.json')), '旧位置用的是复制不是移动，原文件还在');
  ok(fs.existsSync(path.join(migTarget, 'backup', 'classify-1.json')),
    '★ backup 目录（整理快照/清理备份）也一起搬，不是只搬 config.json');
  fs.writeFileSync(path.join(migTarget, 'config.json'), '{"groups":[1]}');
  ok(datadir.migrateLegacyConfig(migTarget, migLegacy) === false, '新位置已有配置时不覆盖');
  ok(fs.readFileSync(path.join(migTarget, 'config.json'), 'utf8') === '{"groups":[1]}',
    '不覆盖意味着内容原样保留');
  ok(datadir.migrateLegacyConfig(migTarget, path.join(TMP, 'nope')) === false,
    '旧位置没有配置时什么也不做');

  /* ---- 侧栏布局不变量：分组多了要能滚、底部栏与「新建分组」常驻 ----
     这些是 UI 几何的关键约束，回归成本低，直接扫 style.css 文本。 */
  section('侧栏布局不变量');
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
  const rule = sel => {
    // ★ 锚到「行首」才是这个选择器的规则体；否则 .rail 会误匹配 body.has-bg .rail 这类覆盖规则。
    const m = css.match(new RegExp('(^|\\n)\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}'));
    return m ? m[2] : '';
  };
  ok(/grid-template-rows:\s*100%/.test(rule('.app')),
    '.app 行高写死 100%（否则隐式 auto 行被内容撑破窗口）');
  ok(/overflow:\s*hidden/.test(rule('.app')), '.app 自身不溢出');
  ok(/min-height:\s*0/.test(rule('.rail')) && /overflow:\s*hidden/.test(rule('.rail')),
    '.rail min-height:0 + overflow:hidden');
  ok(/min-height:\s*0/.test(rule('.nav')), '.nav min-height:0（否则 flex 子项撑开不滚）');
  ok(/flex:\s*none/.test(css.match(/\.nav\s*>\s*\*\s*\{([^}]*)\}/)[1]),
    '.nav > * flex:none（否则行被压扁而不是滚动）');
  ok(/flex:\s*none/.test(rule('.rail-foot')), '.rail-foot flex:none（底部栏常驻）');
  ok(/position:\s*sticky/.test(rule('.nav-new')) && /bottom:\s*0/.test(rule('.nav-new')),
    '「新建分组」吸附列表底部');
  ok(/background:\s*var\(--panel\)/.test(rule('.nav-new')),
    '吸附按钮底色不透明（避免滚动内容透出来）');
  ok(/left:\s*0\b/.test(rule('.nav-item.active::before')) &&
    !/left:\s*-14px/.test(rule('.nav-item.active::before')),
    '选中竖条画在可视区内（left:0，而非会被裁剪的 -14px）');

  /* ---- 「启动时打开哪个分组」的设置与解析 ----
     解析函数直接**从 app.js 源码里抠出来跑**，不另写一份镜像实现
     （镜像实现永远会通过，等于没测）。 */
  section('startGroup 启动分组设置');
  const fresh = store.defaultConfig();
  ok(fresh.settings.startGroup === 'last', `默认 startGroup = ${fresh.settings.startGroup}（记住上次）`);
  ok(fresh.settings.lastGroup === 'all', `默认 lastGroup = ${fresh.settings.lastGroup}`);
  ok(cfg.settings.startGroup !== undefined, '已存在的配置文件也被补上 startGroup（load 时的默认合并）');

  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const grab = name => {
    const m = appSrc.match(new RegExp(`function ${name}\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`));
    return m ? m[0] : '';
  };
  const srcViewId = grab('isViewId');
  const srcFromCode = grab('viewFromCode');
  const srcStart = grab('startViewFromSettings');
  ok(!!srcViewId && !!srcFromCode && !!srcStart,
    '能从 app.js 抠出 isViewId / viewFromCode / startViewFromSettings');
  if (srcViewId && srcFromCode && srcStart) {
    const stub = { config: { groups: [{ id: 'g1', name: '甲' }, { id: 'g2', name: '乙' }] } };
    const fn = new Function('state',
      `${srcViewId}\n${srcFromCode}\n${srcStart}\nreturn startViewFromSettings;`);
    const resolve = fn(stub);
    const table = [
      // ★ lastGroup 也是带 g: 前缀写的，必须和 startGroup 一样被解码。
      //   只解一处的话，「记住上次打开的分组」（默认值）永远回落到「全部」。
      [{ startGroup: 'last', lastGroup: 'g:g2' }, 'g2', '记住上次 → 上次那个真实分组（g: 前缀要解）'],
      [{ startGroup: 'last', lastGroup: 'fav' }, 'fav', '记住上次 → 上次停在虚拟视图'],
      [{ startGroup: 'last' }, 'all', '记住上次但没记录过'],
      [{ startGroup: 'fav' }, 'fav', '固定收藏'],
      [{ startGroup: 'recent' }, 'recent', '固定最近使用'],
      [{ startGroup: 'g:g1' }, 'g1', '固定到指定分组（g: 前缀要解）'],
      [{ startGroup: 'g:已被删掉的分组' }, 'all', '指定的分组已不存在 → 兜底 all'],
      [{ startGroup: 'last', lastGroup: 'g:已被删掉的分组' }, 'all', '上次的分组被删了 → 兜底 all'],
      [{ startGroup: 'g:' }, 'all', '只有一个前缀没有 id → 兜底 all'],
      [{ startGroup: '' }, 'all', '空串 → 兜底 all'],
      [{}, 'all', '空 settings → 兜底 all'],
    ];
    let miss = 0;
    table.forEach(([s, want]) => { if (resolve(s) !== want) miss++; });
    ok(miss === 0, `${table.length} 条解析表全部命中（含已删分组的兜底）`, `未命中 ${miss}`);

    // 写入侧（viewToCode）与读取侧（viewFromCode）必须严格互逆 ——
    // 两侧各写一份编码规则的话，迟早会像上面那样只解一半。
    const srcToCode = grab('viewToCode');
    ok(!!srcToCode, '能从 app.js 抠出 viewToCode');
    if (srcToCode) {
      const codec = new Function('state',
        `${srcFromCode}\n${srcToCode}\nreturn { viewToCode, viewFromCode };`)(stub);
      const views = ['all', 'recent', 'fav', 'g1', 'g2', '某个真实分组 id'];
      const bad = views.filter(v => codec.viewFromCode(codec.viewToCode(v)) !== v);
      ok(bad.length === 0, `${views.length} 个视图编码↔解码往返一致`, bad.join(',') || 'ok');
      ok(codec.viewToCode('g1') === 'g:g1' && codec.viewFromCode('g:g1') === 'g1',
        '真实分组的编码格式为 g:<id>');
      ok(codec.viewToCode('all') === 'all' &&
        codec.viewToCode('recent') === 'recent' && codec.viewToCode('fav') === 'fav',
        '三个虚拟视图原样存取（不加前缀）');
    }
  }
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  ok(/id="sStartGroup"/.test(htmlSrc), '设置面板有「启动时打开」下拉');
  ok(/启动时打开/.test(htmlSrc), '下拉带中文标签');
  ok(/renderStartGroupOptions/.test(appSrc) && /\$\('#sStartGroup'\)\.value/.test(appSrc),
    '下拉由 renderStartGroupOptions 填充、由 saveSettings 读回');
  ok(/value="\$\{esc\(viewToCode\(g\.id\)\)\}"/.test(appSrc),
    '下拉 option.value 复用 viewToCode（不再手写 g: 前缀，杜绝编解码两边漂移）');
  ok(/API\.setSettings\(\{ lastGroup: enc \}\)/.test(appSrc),
    '切换视图时把当前分组记为 lastGroup（供「记住上次」用）');

  /* ---- 多选编辑模式 ---- */
  section('多选编辑模式');
  ok(/id="btnSelect"/.test(htmlSrc), '顶栏有「多选」按钮');
  ok(/id="editBar"/.test(htmlSrc), '底部有浮动操作栏 #editBar');
  ['ebCount', 'ebAll', 'ebNone', 'ebFavOn', 'ebFavOff', 'ebMove', 'ebDel', 'ebDone']
    .forEach(id => ok(new RegExp(`id="${id}"`).test(htmlSrc), `操作栏含 #${id}`));
  ok(/id="editBar"[^>]*\shidden/.test(htmlSrc), '操作栏默认隐藏（不进编辑模式不占屏幕）');

  const fns = ['setEditMode', 'updateEditBar', 'togglePick', 'pickedPairs', 'visibleItemIds',
    'renderMoveOptions', 'batchFavorite', 'batchMove', 'batchDelete'];
  const missingFn = fns.filter(n => !new RegExp(`function ${n}\\s*\\(`).test(appSrc));
  ok(missingFn.length === 0, `编辑模式 9 个函数齐备`, missingFn.join(',') || 'ok');
  ok(/case 'multiselect':\s*return setEditMode\(true, id\)/.test(appSrc),
    '卡片右键「多选编辑」进模式并顺手选中该项');
  ok(/if \(state\.editMode\) \{[\s\S]{0,260}togglePick\(pickable\.dataset\.id\)/.test(appSrc),
    '编辑模式下点卡片 = 勾选（排在「新建卡片」与右上角按钮之前）');
  ok(/function setEditMode[\s\S]{0,400}state\.picked = new Set\(\)/.test(appSrc),
    '退出/进入编辑模式都清空勾选（防上一轮的隐形残留）');
  ok(/state\.picked\.clear\(\)/.test(appSrc), '切换视图时会清空勾选');

  /* ---- v1.5.0：多选模式下也能拖动排序（按住 0.3 秒）；v1.5.6：普通模式 1.5s → 0.5s ---- */
  const cssEdit = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
  ok(/const HOLD_MS = 500/.test(appSrc), '★ 普通模式长按 0.5 秒进入拖动（v1.5.6 从 1.5 秒调短）');
  ok(/const HOLD_MS_EDIT = 300/.test(appSrc), '多选模式长按 0.3 秒即可拖动');
  ok(/function holdMsFor\(card\)/.test(appSrc), '拖动等待时长统一由 holdMsFor 决定');
  ok(/if \(!state\.editMode\) return HOLD_MS;/.test(appSrc) && /return state\.q \? 0 : HOLD_MS_EDIT;/.test(appSrc),
    '★ 普通模式 0.5s（"全部"视图也要能拖去垃圾桶）；多选模式只要不在搜索中就 0.3s');
  ok(/animation: holdFill var\(--hold, 500ms\)/.test(cssEdit),
    '★ 长按进度条的 CSS 兜底时长与 HOLD_MS 一致（否则进度条走完还没起拖）');
  ok(!/function onGridPointerDown[\s\S]{0,220}state\.editMode\) return/.test(appSrc),
    '★ onGridPointerDown 不再一见多选模式就 return（否则永远拖不动）');
  ok(/card-drag-no-trash/.test(appSrc) && /card-drag-no-trash/.test(cssEdit),
    '多选模式拖动不出垃圾桶（只排序，避免"想挪位置"变成"删了一项"）');
  ok(/if \(!d\.moved && !overTrash && !dry && !state\.probeMode\) \{[\s\S]{0,60}togglePick\(d\.id\)/.test(appSrc),
    '★ 按住够久但一步没挪 → 多选当成点选（不然按重一点就既没排序也没勾上）');
  ok(/if \(state\.editMode\) togglePick\(d\.id\);[\s\S]{0,40}runItem\(d\.id\);/.test(appSrc),
    '★ 普通模式「按够但没挪就松手」= 启动一次（0.5s 门槛下慢速点击不能变成"点了没反应"）');
  ok(/card-drag-no-trash \.content \{ margin-bottom: 0/.test(cssEdit),
    '多选拖动时不预留底部 88px 死区');
  ok(/card-drag-no-trash #editBar \{[^}]*pointer-events: none/.test(cssEdit),
    '★ 拖动时操作栏不拦截指针（否则它压住的最后一行当不了落点）');

  /* ★ 快捷键守卫的两面：Esc 不能被输入框焦点挡住，Delete/Ctrl+A 必须被挡住。
     反面案例：程序启动自动聚焦搜索框 → 右键进编辑模式不移焦点 → 按 Esc 被 typing
     拦下后落到"清搜索词 / 隐藏窗口"分支，用户想退出编辑，窗口却没了。 */
  ok(/if \(state\.editMode && !anyOpen\)/.test(appSrc),
    '编辑模式快捷键只让弹窗开路，不让输入框焦点开路');
  ok(/state\.editMode && !anyOpen\)[\s\S]{0,240}if \(e\.key === 'Escape'\)/.test(appSrc),
    'Esc 退出编辑模式不受「焦点在输入框」影响');
  ok(/state\.editMode && !anyOpen\)[\s\S]{0,900}if \(!typing\) \{/.test(appSrc),
    'Delete / Ctrl+A 仍受 !typing 保护（打字不会被当成批量删除）');
  const iEditEsc = appSrc.indexOf('if (state.editMode && !anyOpen)');
  // ★ 用正则而不是 indexOf 找那个多行字面量：一旦文件被某个工具改写成 CRLF，
  //   带 `\n` 的 indexOf 会返回 -1，这条断言就会假报红（真踩过，排查了半天）。
  const mGlobalEsc = appSrc.match(/if \(e\.key === 'Escape'\) \{\r?\n\s*if \(state\.dlgCancel\)/);
  const iGlobalEsc = mGlobalEsc ? mGlobalEsc.index : -1;
  ok(iEditEsc > 0 && iGlobalEsc > 0 && iEditEsc < iGlobalEsc,
    '编辑模式的 Esc 处理排在全局 Esc 处理之前', `edit=${iEditEsc} global=${iGlobalEsc}`);
  ok(/setEditMode\(false\);[\s\S]{0,200}activeElement\.blur\(\)/.test(appSrc),
    '退出编辑模式时把焦点从输入框上摘掉（免得下一次 Esc 直接隐藏窗口）');
  ok(/const canAdd = !state\.editMode/.test(appSrc) && /card\.add\[data-add\]/.test(htmlSrc + appSrc),
    '编辑模式下隐藏「新建启动项」卡片');

  /* 编辑模式的关键样式（几何/可见性约束，扫文本回归成本最低） */
  ok(/position:\s*fixed/.test(rule('.editbar')), '.editbar 悬浮（fixed）');
  ok(/z-index:\s*140/.test(rule('.editbar')), '.editbar 层级高于垃圾桶（两者不同时出现）');
  ok(/bottom:\s*22px/.test(rule('.editbar')), '.editbar 贴底 22px');
  ok(/editRise/.test(rule('.editbar')) || /@keyframes editRise/.test(css),
    '.editbar 有入场动画 editRise');
  ok(/data-empty="1"/.test(css) && /pointer-events:\s*none/.test(css),
    '未勾选任何项时批量动作置灰（不会静默失败）');
  ok(/position:\s*absolute/.test(rule('.pick')), '.pick 勾选标记绝对定位在卡片左上');
  ok(/border-color:\s*var\(--accent\)/.test(rule('.card.picked')),
    '.card.picked 有明确的选中描边');
  ok(/body\.edit-mode\s+\.card\s+\.card-top\s*\{[^}]*padding-left/.test(css),
    '编辑模式下卡片标题让位给勾选标记');
  ok(/body\.edit-mode\s+\.content\s*\{[^}]*padding-bottom/.test(css),
    '编辑模式下内容区留出底部空间（最后一行不会被操作栏挡住）');

  /* 编辑栏的图标必须是内联 SVG：字体符号（☆ ★ 🗑）的宽度/基位取决于系统字体回退，
     小字号下会变成"看不懂的方块"或粗细不匀的按钮。 */
  const iBar = htmlSrc.indexOf('id="editBar"');
  const iBarEnd = htmlSrc.indexOf('<!--', iBar);
  const barHtml = htmlSrc.slice(iBar, iBarEnd > iBar ? iBarEnd : iBar + 3000);
  ok(iBar > 0, '能定位到编辑栏 HTML 片段', `iBar=${iBar}`);
  ok(!/[☆★🗑❐☐─]/.test(barHtml), '编辑栏不含字体符号图标');
  ok((barHtml.match(/<svg/g) || []).length >= 3, '编辑栏的收藏/取消/删除都用内联 SVG');
  ok(/\.btn\s+\.ic\.solid\s*\{[^}]*fill:\s*currentColor/.test(css),
    '.ic.solid 显式放开 fill（CSS 会盖掉 SVG 自带的 fill 呈现属性）');

  /* ------------------------------------------------------------------
   * 「关于」窗口 / 运行环境归属 —— 设置面板只放"能改的东西"
   *   历史：设置面板底部原有一整块只读的「运行环境」文本（9 行，含
   *   Electron/Chromium/Node 版本与两个绝对路径），既不可点也不可改，
   *   还把弹窗撑得老长（自检脚本得先 scrollIntoView 才能截全）。
   *   现在搬进独立的「关于」窗口，入口是侧栏底部状态行和设置页脚的「关于」。
   * ------------------------------------------------------------------ */
  section('关于窗口 / 运行环境归属');
  ok(/id="aboutOverlay"/.test(htmlSrc), '有独立的「关于」弹窗 #aboutOverlay');
  ['abGrid', 'abVer', 'abWarn', 'btnAboutCopy', 'btnOpenCfg'].forEach(id =>
    ok(new RegExp(`id="${id}"`).test(htmlSrc), `「关于」里含 #${id}`));
  ok(/id="aboutOverlay"[^>]*\shidden/.test(htmlSrc), '「关于」默认隐藏');

  // 设置面板里不该再有那块只读文本 —— 这是本轮改动的核心，写死成回归守卫
  ok(!/id="envBox"/.test(htmlSrc), '设置面板已无 #envBox（只读运行环境块已搬走）');
  ok(!/env-box/.test(css), 'style.css 里 .env-box 死样式已删除');
  // 同理：设置面板底部曾内嵌一整块「使用说明」（右键/多选/启动分组/托盘/热键/开机自启/数据 共 7 行）。
  // 那是"看一眼"的阅读材料，已搬到 README —— 别让它再爬回来（设置面板只放能改的东西）。
  ok(!/在卡片上右键可启动/.test(htmlSrc) && !/便携版移动位置后请重新勾选/.test(htmlSrc),
    '设置面板不再内嵌使用说明块（改由 README 承载）');
  ok(/id="setDataWarn"[^>]*\shidden/.test(htmlSrc) && /id="setDataWarn"/.test(htmlSrc),
    '设置面板有警示条 #setDataWarn 且默认隐藏（不占位）');
  ok(css.match(/\.warn-box\s*\{[^}]*var\(--danger-soft\)/) !== null,
    '.warn-box 用 danger-soft 底色（一眼看出是"要留意"）');

  // 「打开配置目录」搬去了「关于」；设置页脚换成「关于」
  const iSet = htmlSrc.indexOf('id="setOverlay"');
  const iAbout = htmlSrc.indexOf('id="aboutOverlay"');
  const iCfgBtn = htmlSrc.indexOf('id="btnOpenCfg"');
  ok(iSet > 0 && iAbout > iSet && iCfgBtn > iAbout,
    '「打开配置目录」在「关于」窗口里，不再占设置页脚', `set=${iSet} about=${iAbout} cfg=${iCfgBtn}`);
  ok(/id="btnAbout"/.test(htmlSrc), '设置页脚有「关于」入口');
  ok(/<button[^>]*class="conn"\s+id="conn"/.test(htmlSrc),
    '侧栏状态行是 <button>（可点、可键盘触发，不是死文本）');
  ok(/\.conn\s*\{[^}]*width:\s*100%/.test(css) && /\.conn\s*\{[^}]*text-align:\s*left/.test(css),
    '.conn 补了按钮需要的 width/text-align（按钮默认居中）');
  ok(/\.conn\.warn\s+i\s*\{[^}]*var\(--danger\)/.test(css),
    '.conn.warn 的红点用 danger 色（数据没落在程序目录时一眼可见）');

  /* ------------------------------------------------------------------
     设置面板分区（对齐 QZRS Scrcpy 的 collapsible sections）
    原来是十几个字段一路平铺：开关挤成一行换行、维护按钮混在表单里、更新源滚到底才看见。
    现在五个分区，常用默认展开、维护/更新/个性化默认收起。
     这里只钉"结构不能退回去"：分区成对出现、控件 id 一个不少、收起的 body 真的不占位。
     ------------------------------------------------------------------ */
  section('设置面板分区');
  ok(/id="setSecs"/.test(htmlSrc), '设置面板有分区容器 #setSecs');
  const secIds = (htmlSrc.match(/data-sec="[a-z]+"/g) || []).map(s => s.slice(10, -1));
  ok(JSON.stringify(secIds) === JSON.stringify(['launch', 'window', 'personal', 'maint', 'update']),
    '五个分区按「多久动一次」排序', secIds.join(','));
  const nHead = (htmlSrc.match(/class="sec-head"/g) || []).length;
  const nBody = (htmlSrc.match(/class="sec-body"/g) || []).length;
  ok(nHead === 5 && nBody === 5, '每个分区都是 head + body 成对', `head=${nHead} body=${nBody}`);
  ok((htmlSrc.match(/class="sec open"/g) || []).length === 2,
    '常用的两个分区默认展开，维护/更新默认收起（用户手点过的状态另有 localStorage 记忆）');
  ok(/\.sec:not\(\.open\) \.sec-body\s*\{\s*display:\s*none/.test(css),
    '★ 收起的分区必须真的 display:none（只切箭头不藏 body = 面板照样长，实测踩过）');
  ok(/\.sec\.open \.sec-arrow\s*\{[^}]*rotate\(90deg\)/.test(css),
    '展开时箭头从「>」转成「v」（状态靠 class 切，不换图标）');
  ok(/\.sec\.open \.sec-badge\s*\{\s*display:\s*none/.test(css),
    '展开后标题徽标隐藏（信息已在正文里，不重复）');

  // 控件 id 一个都不能少：渲染层全按 id 取值，漏一个就是无声的 undefined
  const needIds = ['sHotkey', 'sHotkeyOn', 'sAutostart', 'sSendTo', 'sStartGroup', 'sCloseAction', 'sTrayQuick',
    'sHoverActs', 'sAnimations', 'sAutoUpdate', 'sUpdateBase', 'setDirty',
    'btnReextractIcons', 'btnRestoreDefaults', 'btnPruneInvalid'];
  const lost = needIds.filter(id => !new RegExp(`id="${id}"`).test(htmlSrc));
  ok(lost.length === 0, '分区化之后所有控件 id 都还在（界面按 id 取值，不按 DOM 位置）', lost.join(',') || 'ok');
  ok((htmlSrc.match(/<label class="trow">/g) || []).length === 11,
    '11 个开关都是整行 <label>（热键/自启/发送到/悬停/动画/智能分类/桌面同步/同步所有文件/新图标收进收纳/启动自动对账/自动更新，点文字也能切，读屏能拿到名字）');

  // 折叠逻辑只有一份实现：写 localStorage、切 class、同步 aria
  ok(/const SET_SEC_KEY = ['"]ql\.settings\.secs['"]/.test(appSrc)
    && /function initSettingsSections\(\)/.test(appSrc)
    && /localStorage\.setItem\(SET_SEC_KEY/.test(appSrc),
    '折叠状态写 localStorage（下次打开保持），只有一份实现');
  ok(/aria-expanded/.test(appSrc), '折叠时同步 aria-expanded（键盘/读屏用户也要知道开没开）');
  ok(/function markSettingsDirty\(\)/.test(appSrc) && /function settingsFromDom\(\)/.test(appSrc),
    '页脚「有未保存的修改」由 DOM 快照比对得出，不靠事件记账');

  /* ★ 从源码里抠出这几个纯函数真跑，不另写"镜像实现"（镜像实现永远通过 = 没测）。
     它们只依赖 FORM_TXT / PREVIEW，抠出来就能跑。 */
  const fnSrc = n => {
    const m = appSrc.match(new RegExp(`function ${n}\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`));
    return m ? m[0] : '';
  };
  const formMapSrc = (appSrc.match(/const FORM_TXT = \{[\s\S]*?\n\};/) || [''])[0];
  const parts = ['FORM_TXT', 'formText', 'statusText', 'dataWarnText', 'aboutGroups', 'envLines', 'updateRows'];
  const got = {
    FORM_TXT: formMapSrc,
    formText: fnSrc('formText'),
    statusText: fnSrc('statusText'),
    dataWarnText: fnSrc('dataWarnText'),
    aboutGroups: fnSrc('aboutGroups'),
    envLines: fnSrc('envLines'),
    updateRows: fnSrc('updateRows'),
  };
  const missingSrc = parts.filter(n => !got[n]);
  ok(missingSrc.length === 0, '7 段源码都抠出来了', missingSrc.join(',') || 'ok');
  ok((appSrc.match(/FORM_TXT/g) || []).length === 2,
    'FORM_TXT 只有一份（定义 + formText 里取用）；状态行和「关于」共用它',
    `出现 ${(appSrc.match(/FORM_TXT/g) || []).length} 次`);

  if (missingSrc.length === 0) {
    // ★ envLines 现在还会去读 state.update（"关于"里推过来的最新快照），
    //   所以把 state 也一起注进去 —— 不注的话抽出来一跑就是 ReferenceError。
    const mk = (preview, st = {}) => new Function('PREVIEW', 'state',
      [formMapSrc, got.formText, got.statusText, got.dataWarnText, got.aboutGroups,
        got.updateRows, got.envLines].join('\n')
      + '\nreturn { formText, statusText, dataWarnText, aboutGroups, envLines, updateRows };')(preview, st);
    const A = mk(false);

    // 运行形态四种标签
    ok(A.formText({ form: 'installed' }) === '安装版', 'installed → 安装版');
    ok(A.formText({ form: 'green' }) === '绿色版', 'green → 绿色版');
    ok(/便携版/.test(A.formText({ form: 'portable' })), 'portable → 便携版');
    ok(A.formText({ form: 'dev' }) === '开发模式', 'dev → 开发模式');
    ok(A.formText({ packaged: true }) === '已打包' && A.formText({}) === '开发模式',
      '未知 form 时按 packaged 兜底');

    // 状态行：只写版本号（运行形态归「关于」），且绝不出现「已连接」
    ok(A.statusText({ version: '1.0.2', form: 'installed' }) === 'v1.0.2',
      '状态行只有版本号，不再带运行形态');
    ok(!/安装版|绿色版|便携版|开发模式/.test(A.statusText({ version: '1.0.2', form: 'installed' })),
      '首页不重复显示运行形态（它已经在「关于」里）');
    ok(!/已连接/.test(A.statusText({ version: '1.0.2', form: 'installed' })),
      '状态行不再出现「已连接」（那词会被读成在线状态）');
    ok(A.statusText({ version: '1.0.2', form: 'green' }) === 'v1.0.2', '绿色版状态行同样只有版本号');
    ok(A.statusText(null) === '初始化…' && A.statusText({ form: 'installed' }) === '初始化…',
      'info 还没到手（或没有版本字段）时说「初始化…」，不先猜一个版本号');
    ok(mk(true).statusText({ version: '1.0.2', form: 'installed' }) === '预览模式（非桌面版）',
      '预览模式（浏览器打开）显示预览文案');

    // 数据回落提示：四处共用这一份判断
    ok(A.dataWarnText({ packaged: true, dataInProgramDir: false, dataNote: '已回落到 X' }) === '已回落到 X',
      '数据没落在程序目录时给出说明');
    ok(A.dataWarnText({ packaged: true, dataInProgramDir: false }) === '数据未写在程序目录',
      '没有 dataNote 时用默认说明（不会打出 undefined）');
    ok(A.dataWarnText({ packaged: true, dataInProgramDir: true }) === '',
      '数据落在程序目录 → 无警示（正常情况不打扰用户）');
    ok(A.dataWarnText({ packaged: false, dataInProgramDir: false, dataNote: 'x' }) === '',
      '开发/预览形态不报数据回落（那本来就不落程序目录）');
    ok(A.dataWarnText(null) === '', '没有 info 时不报警示');
    ok((appSrc.match(/dataWarnText\(/g) || []).length >= 4,
      '警示条 / 状态行红点 / 关于提示 / 复制文本四处共用 dataWarnText',
      `用了 ${(appSrc.match(/dataWarnText\(/g) || []).length} 次`);

    // 「关于」的分组与复制文本
    const info = {
      version: '1.0.2', electron: '44.7.2', chrome: '152.0.0.0', node: '22.0.0',
      packaged: true, form: 'installed', exePath: 'C:\\App\\QuickLaunch.exe',
      configFile: 'C:\\App\\data\\config.json', dataDir: 'C:\\App\\data',
      dataInProgramDir: true, dataNote: '', autostart: false,
    };
    const gs = A.aboutGroups(info);
    ok(gs.length === 3, '「关于」分三组（程序 / 环境 / 数据）');
    const rows = gs.reduce((n, g) => n + g.rows.length, 0);
    ok(rows === 9, '三组共 9 条（版本/形态/exe/三个版本号/数据目录/配置/自启）');
    ok(gs.every(g => g.title && g.rows.every(r => r.k && typeof r.v === 'string')),
      '每条都有键和有值的字符串（主进程少给字段会在这里露馅）');
    const text = A.envLines(info).join('\n');
    ok(!/undefined|null|NaN/.test(text), '复制的诊断信息里没有 undefined/null/NaN');
    ok(/v1\.0\.2/.test(text) && /安装版/.test(text), '诊断信息含版本与运行形态');
    const warnInfo = { ...info, dataInProgramDir: false, dataNote: '程序目录不可写' };
    ok(/注意\s+程序目录不可写/.test(A.envLines(warnInfo).join('\n')),
      '数据回落时诊断信息里带一行「注意」（用户贴出来就能定位问题）');
    ok(!/注意/.test(text), '数据正常时诊断信息里不带「注意」');

    /* 更新段：用户报"更新下不动"时，这段字里有状态、目标版本、实际用的更新源、日志目录。
       ★ 一个 undefined 就能把整段诊断信息废掉 —— 这几条就是盯这个的。 */
    const updInfo = {
      ...info,
      update: {
        supported: true, unsupportedReason: '', form: 'green', myVersion: '1.0.2', autoUpdate: true,
        base: 'https://example.invalid/ql', baseError: '', status: 'available',
        statusText: '发现新版本', latest: '1.1.0', reason: '可以走增量',
        plan: { mode: 'delta', size: 1024, sizeText: '1.0 KiB' }, progress: null,
        checkedAt: 0, checkedAtText: '2026-10-16 10:00', busy: false,
        canCheck: true, canDownload: true, canApply: false, notice: null, dir: 'C:\\App\\.update',
      },
    };
    const updText = A.envLines(updInfo).join('\n');
    ok(/【更新】/.test(updText), '★ 诊断信息里带一段【更新】（用户贴出来就能定位更新问题）');
    ok(!/undefined|null|NaN/.test(updText), '更新段里也没有 undefined/null/NaN');
    ok(/发现新版本/.test(updText) && /1\.1\.0/.test(updText), '更新段写清了状态与目标版本');
    ok(/https:\/\/example\.invalid\/ql/.test(updText),
      '★ 更新段带上了**实际用的**更新源（更新下不动时这是第一个要看的东西）');
    ok(!/【更新】/.test(text), '拿不到更新快照时不硬造一段（宁可没有，也不要一段假的）');
    const updOff = {
      ...info,
      update: {
        supported: false, unsupportedReason: '便携版是单文件 exe，换不了自己',
        status: 'unsupported', statusText: '当前形态不支持自动更新', autoUpdate: true,
        base: '', baseError: '', latest: '', reason: '', checkedAt: 0, checkedAtText: '',
        progress: null, plan: null, dir: '—',
      },
    };
    const offText = A.envLines(updOff).join('\n');
    ok(!/undefined|null|NaN/.test(offText) && /便携版是单文件/.test(offText),
      '不支持的形态在诊断信息里也给出人话原因');
    ok(A.updateRows(null).every(r => r.k && typeof r.v === 'string'),
      'updateRows(null)（快照还没到）也不吐 undefined');
    ok(A.updateRows({ supported: true, status: 'idle', statusText: '尚未检查', autoUpdate: true })
      .every(r => typeof r.v === 'string'),
    '字段很稀疏的快照也不会吐 undefined（主进程少给字段就会在这露馅）');
  }


  /* ------------------------------------------------------------------
   * 单实例交接提示：第二个实例必须"会说话"
   *   单实例锁按 **userData 目录**上锁，而打包形态的 userData 就是程序目录下的 `data\`，
   *   所以同一个文件夹里的不同版本共用一把锁。用户双击新版 exe 时新进程拿不到锁直接
   *   退出，浮起来的是**旧版窗口** —— 看起来就像"新功能没做"（真踩过：用户报
   *   「关于加了吗？」）。原实现只有一句 showWindow()，必须补上说明。
   * ------------------------------------------------------------------ */
  section('单实例交接提示');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
  ok(/'ql:second-instance'/.test(preloadSrc), 'preload 白名单放行 ql:second-instance');
  ok(/'ql:second-probe'/.test(preloadSrc), 'preload 白名单放行 ql:second-probe');
  ok(/app\.on\('second-instance',[\s\S]{0,120}showWindow\(\)/.test(mainSrc),
    '第二个实例仍把窗口带到前台');
  ok(/app\.on\('second-instance',[\s\S]{0,600}send\('ql:second-instance'/.test(mainSrc),
    '并且把「你看到的是已在运行的那个版本」告知渲染层');
  ok(/DRAG_PROBE \|\| GROUP_PROBE[\s\S]{0,160}SECOND_PROBE/.test(mainSrc),
    '--second-probe 放开了 ql:probe-shot 的闸门（漏了会报 No handler registered，探针白跑）');
  ok(/API\.on\('ql:second-instance'/.test(appSrc), '渲染层订阅了单实例交接事件');
  ok(/已有一个实例在运行/.test(appSrc) && /托盘图标上右键退出/.test(appSrc),
    '提示既说清"看到的是哪个版本"，也说清"去哪退出再打开新版"');
  ok(/API\.on\('ql:second-instance'[\s\S]{0,300}formText\(info\)/.test(appSrc),
    '交接提示带上运行形态（它比状态行多一个 formText，就是要让人分清占着锁的是哪个版本）');
  ok(/API\.on\('ql:second-instance'[\s\S]{0,300}v\$\{info\.version/.test(appSrc),
    '交接提示里的版本号取 info.version（不是写死的字符串）');
  ok(/^function lastToast/m.test(appSrc),
    'lastToast 提到顶层（探针共用一份，不再每个探针各拷一遍）');

  /* ------------------------------------------------------------------
   * 静默失效防线：主进程往外发的每个频道都得在 preload 白名单里
   * ------------------------------------------------------------------ */
  /* ------------------------- 启动卡片不再"闪一下"（v1.5.2） */
  section('启动后不整块重绘（点卡片不再闪一下）');
  {
    const appSrcF = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const at = appSrcF.indexOf('async function runItem(');
    ok(at >= 0, '找得到 runItem');
    const body = at >= 0 ? appSrcF.slice(at, appSrcF.indexOf('\n}', at) + 2) : '';
    // 注释里会提到 refresh()（说明"为什么不要"），先按整行去掉注释再判断
    const bodyCode = body.replace(/^\s*\/\/.*$/gm, '');
    ok(!/refresh\(/.test(bodyCode), '★ runItem 里不再 refresh（主进程 runAndBump 已经广播 config-changed）');

    ok(/API\.on\('ql:config-changed', \(\) => refresh\(\{ soft: true \}\)\)/.test(appSrcF),
      '★ config-changed 走 soft 通道（只有计数变了就一次重绘都不做）');
    ok(/function softSync\(next\)/.test(appSrcF), '有 softSync（就地改「用过 N 次」）');
    ok(/if \(opts && opts\.soft && softSync\(next\)\) return;/.test(appSrcF), 'refresh 支持 soft 分支');
    ok(/render\(\{ noAnim: !!\(opts && \(opts\.noAnim \|\| opts\.soft\)\) \}\)/.test(appSrcF),
      '★ soft 落到重绘分支时也不播入场动画');
    ok(/if \(state\.sort === 'uses' \|\| state\.sort === 'recent'\) return false;/.test(appSrcF),
      '★ 按使用次数 / 最近排序时不就地同步（顺序依赖计数，必须重排）');
    ok(/if \(state\.q\) return false;/.test(appSrcF), '搜索中不就地同步（匹配结果可能变）');
    ok(/k === 'useCount' \|\| k === 'lastUsed' \|\| k === '_exists'/.test(appSrcF),
      '比对时只抹平 useCount / lastUsed / _exists 三个字段');
    ok(/span\.className = 'uses'/.test(appSrcF) && /\.card-foot/.test(appSrcF),
      '★ 0 → 1 次（原来没有这个节点）也是就地补一个 span，不整块重绘');
    ok(/if \(flatten\(cur\) !== flatten\(next\)\) return false;/.test(appSrcF),
      '★ 别处有任何差异就老实重绘（宁可多绘，不能漏掉用户的改动）');
  }

  /* --------------------- 拖到左侧分组：批量移动 + 普通模式单张（v1.5.3 → v1.5.4） */
  section('拖到左侧分组：批量移动 + 普通模式单张');
  {
    const appSrcG = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const cssSrcG = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');

    ok(/function groupAtPoint\(x, y\)/.test(appSrcG), '有 groupAtPoint（指针落在哪个分组上）');
    ok(/document\.elementFromPoint\(x, y\)/.test(appSrcG),
      '★ 用 elementFromPoint 现取，不缓存矩形（侧栏能滚动，缓存必失准）');
    ok(/state\.config\.groups\.find\(g => g\.id === btn\.dataset\.nav\)/.test(appSrcG),
      '★ 只认真实分组（全部/最近/收藏是虚拟视图，不算目的地）');
    ok(/function dragIds\(d\)/.test(appSrcG), '有 dragIds（这次拖动带走哪些项）');
    ok(/if \(d && d\.id && state\.picked\.has\(d\.id\)\) return \[\.\.\.state\.picked\];/.test(appSrcG),
      '★ 被拖的卡已勾选 = 整批走；没勾选就只移它自己（拖谁移谁）');
    ok(/function dragMoveCount\(d\)[\s\S]{0,90}dragIds\(d\)\.length \|\| 1/.test(appSrcG),
      'dragMoveCount 复用 dragIds（不另算一遍）');
    ok(/function paintGroupDrop\(gid, count\)/.test(appSrcG), '有 paintGroupDrop（落点高亮）');

    ok(/async function moveItemsTo\(gid, ids, opts\)/.test(appSrcG), '有 moveItemsTo（移动的唯一实现）');
    ok(/await moveItemsTo\(gid, pairs\.map\(p => p\.i\.id\)\)/.test(appSrcG),
      '★ 浮动栏的「移动分组」复用它，不是各写一份');
    ok(/const moving = allowed\.filter\(p => p\.g\.id !== gid\)/.test(appSrcG),
      '★ 已经在目标分组里的排除掉（否则先摘后加会把它自己摘没）');

    /* ---- v1.5.4：普通模式（非编辑）也能拖到左侧分组 ---- */
    ok(/const g = d\.overTrash \? null : groupAtPoint\(x, y\);/.test(appSrcG),
      '★ v1.5.4：分组落点判定不再只看多选模式（普通模式单张也能拖过去）');
    ok(!/if \(state\.editMode\) \{\s*const g = groupAtPoint/.test(appSrcG),
      '★ 旧的「仅多选模式才判定分组」分支已经去掉（留着就是普通模式永远拖不过去）');
    ok(/d\.overTrash \? null : groupAtPoint/.test(appSrcG),
      '★ 垃圾桶优先：指针在底部删除带里时不判定分组（否则"想删却移走"）');
    ok(/function dragWouldMove\(d, gid\)/.test(appSrcG), '有 dragWouldMove（这次拖过去有没有意义）');
    ok(/return dragIds\(d\)\.some\(id => !have\.has\(id\)\);/.test(appSrcG),
      '★ 全都已经在目标分组里 → 不算移动，不高亮也不接管');
    ok(/const overGid = \(g && dragWouldMove\(d, g\.id\)\) \? g\.id : null;/.test(appSrcG),
      '落点要过 dragWouldMove 才认');
    ok(/if \(overGid\) return;/.test(appSrcG),
      '★ 悬在分组上时停止"实时让位" —— 此刻表达的是"移走"，不是"排到这里"');
    ok(/if \(d\.overGid\) \{[\s\S]{0,240}const moving = dragIds\(d\);/.test(appSrcG),
      '★ endDrag 里松手就移进去，多选/普通同一套（普通模式勾选集是空的，自然只移一张）');
    ok(/const n = await moveItemsTo\(d\.overGid, moving, \{ quiet: true \}\);/.test(appSrcG),
      '松手时真正落库');
    ok(/\? `移入 \$\{count\} 项` : '移到这里'/.test(appSrcG),
      '单张写「移到这里」，成批才报「移入 N 项」');
    ok(/已移到「\$\{dest\.name\}」/.test(appSrcG), '单张成功的提示是「已移到「X」」（不是"移动 1 项"）');
    ok(/if \(!state\.editMode\) \{\s*toast\('info', '这里不支持拖动排序'/.test(appSrcG),
      '★ 多选在「全部/最近/收藏」里拖到空白处不弹"不支持排序"（那里本来只为拖去分组）');
    ok(/想换分组就直接拖到左侧的分组上/.test(appSrcG),
      '普通模式在虚拟视图拖空白时，提示里带上"拖到左侧分组"这条路');
    ok(/paintGroupDrop\(null\);/.test(appSrcG), '重置时清掉落点高亮');
    ok(/const stillVisible = state\.active === 'all'/.test(appSrcG),
      '★ 移走且已不在当前视图时清空勾选（否则下次批量操作作用到看不见的项）');

    ok(/\.nav-item\.drop-target \{/.test(cssSrcG), '落点高亮样式存在');
    ok(/content: attr\(data-drop-label\)/.test(cssSrcG), '高亮上直接写「移到这里 / 移入 N 项」');
    ok(/\.card\.dragging[\s\S]{0,200}pointer-events: none/.test(cssSrcG),
      '★ 被拖卡片 pointer-events:none —— elementFromPoint 才能打到侧栏');
    ok(/\.card\.dragging\.over-group \{/.test(cssSrcG),
      '★ 悬在分组上时被拖卡片让位（否则它正好盖住要高亮的那一行）');
  }

  /* --------------------- 清理无效项（v1.5.5） */
  section('清理无效项：只判「确定失效」，存疑一律不动');
  {
    const prune = require('../src/lib/prune');
    const resolveLib = require('../src/lib/resolve');
    resolveLib.resetCache();

    const ENV = { SystemRoot: 'C:\\Windows', PATHEXT: '.EXE', PATH: '' };
    const HOME = 'C:\\Users\\tester';
    /* 假 fs：键统一小写；'ok' = 存在；其它字符串 = statSync 抛该 code。
       ★ existsSync 也实现，因为裸命令要经 resolve 的 PATH 搜索。 */
    const mkFs = map => ({
      statSync(p) {
        const v = map[String(p).toLowerCase()];
        if (v === 'ok' || v === true) return { size: 0 };
        const e = new Error(v || 'ENOENT'); e.code = v || 'ENOENT'; throw e;
      },
      existsSync(p) {
        const v = map[String(p).toLowerCase()];
        return v === 'ok' || v === true;
      },
    });
    const cls = (item, map, env) => prune.classify(item, { fs: mkFs(map || {}), env: env || ENV, home: HOME });
    const it = o => Object.assign({ id: 'i', name: 'n', type: 'app', path: '' }, o);

    // ---- 不参与清理的三类 ----
    ok(cls(it({ type: 'url', path: 'https://a.b' })).level === 'ok', '网址项不参与清理');
    ok(cls(it({ type: 'cmd', path: 'explorer.exe "shell:MyComputerFolder"' })).level === 'ok',
      '★ type=cmd 是整行命令，没有"路径"可查 → 永不清理');
    ok(cls(it({ type: 'app', path: 'https://example.com/x' })).level === 'ok', 'path 是网址也不参与');

    // ---- 确定失效：绝对路径 + 盘在 + 明确 ENOENT ----
    const fsGone = mkFs({ 'd:\\': 'ok' });
    ok(prune.classify(it({ path: 'D:\\gone\\a.exe' }), { fs: fsGone, env: ENV, home: HOME }).level === 'certain',
      '★ 盘在、文件 ENOENT → 确定失效');

    // ---- 存疑的各种情形（一个都不许判成 certain） ----
    const fsNoDrive = mkFs({});   // 连 D:\ 都没有
    const rDrive = prune.classify(it({ path: 'D:\\gone\\a.exe' }), { fs: fsNoDrive, env: ENV, home: HOME });
    ok(rDrive.level === 'unsure' && /磁盘/.test(rDrive.reason),
      '★★ U 盘/移动硬盘没插（盘符不存在）→ 存疑，绝不清理', rDrive.reason);

    const fsDeny = mkFs({ 'd:\\': 'ok', 'd:\\gone\\a.exe': 'EACCES' });
    const rDeny = prune.classify(it({ path: 'D:\\gone\\a.exe' }), { fs: fsDeny, env: ENV, home: HOME });
    ok(rDeny.level === 'unsure' && /EACCES/.test(rDeny.reason),
      '★★ 没权限看不到（EACCES）→ 存疑，绝不清理（existsSync 也会回 false，不能拿它当失效）', rDeny.reason);

    ok(cls(it({ path: '\\\\nas\\share\\a.exe' })).level === 'unsure', '★★ 网络位置 → 存疑');
    ok(cls(it({ path: '' })).level === 'unsure', '没填路径 → 存疑');
    ok(cls(it({ path: 'bin\\a.exe' })).level === 'unsure', '相对路径 → 存疑');
    ok(cls(it({ path: '%NOPE_VAR%\\a.exe' })).level === 'unsure', '★ 环境变量没展开 → 存疑');

    // ★ 展开必须在"还有没有 %VAR%"的判断**之前**，否则 %SystemRoot%\… 会被全判成存疑
    const fsSys = mkFs({ 'c:\\': 'ok', 'c:\\windows\\ok.exe': 'ok' });
    ok(prune.classify(it({ path: '%SystemRoot%\\ok.exe' }), { fs: fsSys, env: ENV, home: HOME }).level === 'ok',
      '★ 能展开的环境变量先展开再判断（%SystemRoot%\\ok.exe → 路径存在）');

    // 带引号的路径：不去引号就必判失效 —— 这正是"误删"的经典来源
    const fsQ = mkFs({ 'd:\\': 'ok', 'd:\\a b\\c.exe': 'ok' });
    ok(prune.classify(it({ path: '"D:\\a b\\c.exe"' }), { fs: fsQ, env: ENV, home: HOME }).level === 'ok',
      '★ 带引号的路径先去引号（否则引号里的路径必然"不存在"→ 误删）');

    // 裸命令：PATH 里能找到就不是无效项；找不到也只算存疑
    const fsBare = mkFs({ 'c:\\windows\\system32\\zzfind1.exe': 'ok' });
    ok(prune.classify(it({ path: 'zzfind1.exe' }), { fs: fsBare, env: ENV, home: HOME }).level === 'ok',
      '裸命令能在 PATH/System32 里找到 → 正常');
    const rBare = prune.classify(it({ path: 'zznosuchcmd9.exe' }), { fs: mkFs({}), env: ENV, home: HOME });
    ok(rBare.level === 'unsure', '★ PATH 里找不到的裸命令 → 存疑（可能是 Store 别名 / 打错了）', rBare.reason);

    // ---- scan：分流 + 行内容 ----
    const cfgP = store.defaultConfig();
    cfgP.groups = [
      { id: 'g1', name: '一号组', items: [
        it({ id: 'ok1', name: '正常', path: 'C:\\Windows\\ok.exe' }),
        it({ id: 'bad1', name: '没了', path: 'D:\\gone\\a.exe' }),
        it({ id: 'u1', name: 'U 盘上的', path: 'Z:\\x\\a.exe' }),
        it({ id: 'u2', name: '裸命令', path: 'nope_zz_cmd.exe' }),
      ] },
      { id: 'g2', name: '二号组', items: [it({ id: 'bad2', name: '也没了', path: 'D:\\gone\\b.exe' })] },
    ];
    const scanMap = { 'c:\\': 'ok', 'c:\\windows\\ok.exe': 'ok', 'd:\\': 'ok' };
    const scanned = prune.scan(cfgP, { fs: mkFs(scanMap), env: ENV, home: HOME });
    ok(scanned.certain.length === 2 && scanned.unsure.length === 2,
      `scan 分流正确：确定 ${scanned.certain.length} / 存疑 ${scanned.unsure.length}`);
    ok(scanned.certain.every(r => r.gid && r.gname && r.reason && r.path),
      '★ 每行都带 gid/gname/reason/path（弹窗要按分组显示，删的时候也按 gid 回写）');
    ok(!scanned.certain.some(r => r.id === 'ok1'), '正常项不出现在清单里');
    ok(scanned.unsure.some(r => r.id === 'u1') && scanned.unsure.some(r => r.id === 'u2'),
      '存疑项进的是 unsure 组（默认不勾选）');

    // ---- prune：只删 certain；传进来的 unsure id 要跳过 ----
    const cfgQ = JSON.parse(JSON.stringify(cfgP));
    const pr = prune.prune(cfgQ, ['bad1', 'u1', 'u2', 'ok1', 'not-exist'], { fs: mkFs(scanMap), env: ENV, home: HOME });
    ok(pr.removed.length === 1 && pr.removed[0].item.id === 'bad1',
      '★ 只删确定失效那一项（存疑的 u1/u2、正常的 ok1 都不动）');
    ok(pr.skipped.length === 3 && pr.skipped.every(s => /路径存在|PATH|磁盘/.test(s.reason)),
      '★ 被跳过的项带原因回传（界面要如实告诉用户"这几项没动"）');
    ok(cfgQ.groups[0].items.map(i => i.id).join(',') === 'ok1,u1,u2',
      '★ 没被选中的项保持原顺序（不是重建数组）');
    ok(cfgQ.groups[1].items.length === 1 && cfgQ.groups[1].items[0].id === 'bad2',
      '另一组没被选中的 bad2 仍在原位');

    const prSame = prune.prune(cfgQ, ['not-exist'], { fs: mkFs(scanMap), env: ENV, home: HOME });
    ok(prSame.removed.length === 0, '传一个不存在的 id → 什么都不删（不抛错）');

    // ---- 备份：写不出来就别删（main.js 据此中止） ----
    const bakDir = path.join(TMP, 'prune-bak');
    fs.rmSync(bakDir, { recursive: true, force: true });
    const bak = prune.writeBackup(pr.removed, bakDir, Date.UTC(2026, 9, 19, 4, 5, 6));
    ok(fs.existsSync(bak) && /invalid-\d{8}-\d{6}\.json$/.test(bak), '备份文件按 invalid-日期-时间.json 落盘', path.basename(bak));
    const rawBak = fs.readFileSync(bak, 'utf8');
    ok(rawBak.charCodeAt(0) === 0x7b, '★ 备份是纯 JSON（不带 BOM，PowerShell 5.1 那种 BOM 会让 JSON.parse 抛）');
    const parsedBak = JSON.parse(rawBak);
    ok(parsedBak.removed.length === 1 && parsedBak.removed[0].gid === 'g1'
      && parsedBak.removed[0].item.id === 'bad1',
      '★ 备份里带着分组与完整 item（撤销就是照它塞回去）');
    ok(typeof parsedBak.savedAt === 'string' && !!parsedBak.note, '备份带时间与说明');

    // ---- 主进程接线：备份成功之后才 save；备份失败整批放弃 ----
    const mainSrcP = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const iWrite = mainSrcP.indexOf('prune.writeBackup');
    const iSave = mainSrcP.indexOf('store.save(cfg)', iWrite);
    ok(iWrite > 0 && iSave > iWrite, '★★ 先写备份、再 store.save（顺序反了就是"删完才发现没备份"）');
    ok(/备份没写成，已放弃这次清理/.test(mainSrcP), '★★ 备份失败 → 整批放弃，不写盘也不报"已清理"');
    ok(/const r = prune\.prune\(cfg, ids\)/.test(mainSrcP),
      '★ 服务端按同一份 classify 再判一遍（渲染层传来的 id 不可信）');

    const preSrcP = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
    ok(/scanInvalid: \(\) => ipcRenderer\.invoke\('ql:invalid:scan'\)/.test(preSrcP), 'preload 暴露 scanInvalid');
    ok(/pruneInvalid: ids => ipcRenderer\.invoke\('ql:invalid:prune', ids\)/.test(preSrcP), 'preload 暴露 pruneInvalid');
    ok(/restoreItems: pairs => ipcRenderer\.invoke\('ql:items:restore', pairs\)/.test(preSrcP), 'preload 暴露 restoreItems');
    ['ql:invalid:scan', 'ql:invalid:prune', 'ql:items:restore'].forEach(ch => {
      ok(new RegExp(`ipcMain\\.handle\\('${ch}'`).test(mainSrcP), `主进程注册了 ${ch}`);
    });

    const menusSrcP = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'menus.js'), 'utf8');
    ok(/label: '清理无效项…', click: \(\) => 'prune'/.test(menusSrcP), '空白处右键有「清理无效项…」入口');

    const appSrcP = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    ok(/const PRUNE_HINT_WARN = '存疑，默认不动'/.test(appSrcP), '存疑组有明确文案');
    ok(/state\.prune\.picked = new Set\(\(r\.certain \|\| \[\]\)\.map\(x => x\.id\)\)/.test(appSrcP),
      '★★ 打开弹窗时**只预勾**「确定失效」，存疑项必须用户自己动手');
    ok(/filter\(r => r\.level === 'certain'\)\.forEach\(r => state\.prune\.picked\.add\(r\.id\)\)/.test(appSrcP),
      '★★ 「全选」也只选确定失效 —— 一键全选不能把存疑项一起带走');
    ok(/await API\.pruneInvalid\(ids\)/.test(appSrcP), '点「清理」走主进程 IPC（不在渲染层删数据）');
    ok(/await API\.restoreItems\(last\.map/.test(appSrcP), '清理结果里能一键撤销');

    const indexSrcP = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    ok(/id="btnPruneInvalid"/.test(indexSrcP), '设置面板有入口按钮');
    ok(/id="btnPruneUndo"/.test(indexSrcP) && /id="btnPruneAll"/.test(indexSrcP), '弹窗里有撤销与全选');
  }

  section('事件白名单对账');
  {
    // preload 的 EVENTS 白名单漏登记一个频道，API.on 会**静默**返回空函数 ——
    // 探针看起来跑了，其实渲染层一个字都没收到（--perf-probe 真栽过这个，
    // 白白等了 5 分钟看门狗才退出，日志里只有一行"用了 300757ms"）。
    const evLine = (preloadSrc.match(/const EVENTS = \[[\s\S]*?\];/) || [''])[0];
    const declared = new Set((evLine.match(/'ql:[^']+'/g) || []).map(s => s.slice(1, -1)));
    const sent = [...new Set((mainSrc.match(/send\(\s*'ql:[^']+'/g) || [])
      .map(s => s.match(/'ql:[^']+'/)[0].slice(1, -1)))];
    // ★ 先把"两边都解析出来了"钉死：解析失败会得到空集合，下面的差集断言就**永远为绿**，
    //   等于没写（本项目吃过好几次"空集合上的断言"的亏）。
    ok(declared.size >= 15, 'preload 的 EVENTS 白名单解析成功', `解析到 ${declared.size} 条`);
    ok(sent.length >= 15, "main.js 的 send('ql:…') 解析成功", `解析到 ${sent.length} 条`);
    ok(!/EVENTS\.push/.test(preloadSrc),
      '白名单是字面量数组（如果改成 push，上面这条静态对账就失效了，得换写法）');
    const missing = sent.filter(c => !declared.has(c));
    ok(missing.length === 0,
      '★ main.js 每个 send(\'ql:…\') 频道都在 preload 白名单里（漏了就是「探针白跑」）',
      `缺: ${missing.join(', ')}`);
    ok(declared.has('ql:perf-probe') && /PERF_PROBE/.test(mainSrc),
      '--perf-probe 的频道与常量都已就位');

    /* ---- invoke / handle 对账（v1.4.4 补的）----
       preload 漏挂一个方法 → 渲染层那次调用直接抛 TypeError，被 catch 吞掉：
       ".url 自愈永远没生效"，而且日志里一个字都没有（v1.4.4 就踩了这个：写了
       ql:heal:urls 的 handler 却忘了在 preload 暴露 healUrls）。
       主进程漏挂 handler → invoke 只回 "No handler registered"，同样是静默的。 */
    const invoked = [...new Set((preloadSrc.match(/invoke\(\s*'ql:[^']+'/g) || [])
      .map(s => s.match(/'ql:[^']+'/)[0].slice(1, -1)))];
    const handled = new Set((mainSrc.match(/ipcMain\.handle\(\s*'ql:[^']+'/g) || [])
      .map(s => s.match(/'ql:[^']+'/)[0].slice(1, -1)));
    ok(invoked.length >= 15, "preload 的 invoke('ql:…') 解析成功", `解析到 ${invoked.length} 条`);
    ok(handled.size >= 15, "main.js 的 ipcMain.handle('ql:…') 解析成功", `解析到 ${handled.size} 条`);
    const noHandler = invoked.filter(c => !handled.has(c));
    ok(noHandler.length === 0,
      '★ preload 每个 invoke 的频道主进程都有 handle（漏了渲染层只看到 "No handler registered"）',
      `缺: ${noHandler.join(', ')}`);
    ok(invoked.includes('ql:heal:urls') && handled.has('ql:heal:urls'),
      '.url 自愈的 ql:heal:urls 两边都在（少一边 = 永远静默失败）');
  }

  /* ------------------------------------------------------------------
   * 差量引擎 vcdiff —— 纯函数、不碰 fs，所以能直接在这里跑
   * ------------------------------------------------------------------ */
  section('差量引擎 vcdiff');
  const vc = require('../src/lib/vcdiff');
  /* 确定性伪随机（xorshift32）：每次跑出来的字节完全一样，CI 上不会飘。
     ★ 这里**不能**用 LCG（`s = s*1103515245 + 12345`）：它的字节分布是退化的
       （实测卡方 151774，理想值约 255），Gear 哈希在这种数据上一次都不切块，
       于是"平均块长"这条断言会假失败 —— 而真实数据、xorshift 数据都正常。
       一旦测试数据退化，断言既会假红也可能假绿，等于没测。 */
  const xs32 = (n, seed) => {
    const b = Buffer.allocUnsafe(n);
    let x = (seed >>> 0) || 1;
    for (let i = 0; i < n; i++) {
      x ^= x << 13; x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5; x >>>= 0;
      b[i] = x & 0xff;
    }
    return b;
  };
  // 生成器的质量本身也要验：卡方偏得离谱就说明后面的断言不可信
  {
    const probe = xs32(65536, 3);
    const cnt = new Array(256).fill(0);
    for (const v of probe) cnt[v]++;
    const exp = probe.length / 256;
    const chi = cnt.reduce((s, c) => s + (c - exp) ** 2 / exp, 0);
    ok(chi < 400, `测试数据生成器分布正常（卡方 ${Math.round(chi)}，255 自由度下理想≈255）`);
  }

  const big = xs32(256 * 1024, 5);
  const cs = vc.chunkify(big);
  ok(cs.every(c => c.len >= vc.MIN_CHUNK && c.len <= vc.MAX_CHUNK), '每个块长度都在 [MIN_CHUNK, MAX_CHUNK] 内');
  ok(cs.reduce((s, c) => s + c.len, 0) === big.length, '所有块长度之和 = 文件长度（不丢字节）');
  ok(cs.every((c, i) => i === 0 || cs[i - 1].start + cs[i - 1].len === c.start), '块首尾相接，无缝隙无重叠');
  const avgChunk = big.length / cs.length;
  ok(avgChunk > 1500 && avgChunk < 26000,
    `平均块长 ${Math.round(avgChunk)} 字节落在合理区间（设计期望 ~10 KiB）`);

  /* ★★ 内容定义分块的**核心性质**：中间插入一段，后面所有边界只做平移、不重新洗牌。
     固定长度分块（以及"切得太稀、退化成固定长度"）会在这里立刻失败。 */
  const ins = Buffer.alloc(3000, 0x5a);
  const at = 100000;
  const shifted = Buffer.concat([big.subarray(0, at), ins, big.subarray(at)]);
  const starts2 = new Set(vc.chunkify(shifted).map(c => c.start));
  const eligible = cs.map(c => c.start).filter(s => s > at + 2 * vc.MAX_CHUNK);
  const keep = eligible.filter(s => starts2.has(s + ins.length)).length;
  ok(eligible.length > 5, '有足够多的边界可用来验证平移性质', `eligible=${eligible.length}`);
  ok(keep / eligible.length >= 0.8,
    `中间插入 ${ins.length} 字节后，${(keep / eligible.length * 100).toFixed(0)}% 的后续边界仍复用在平移后的位置（≥80%）`);
  // ★ 实测过：Gear 的低位只由最后一个字节决定，用低位掩码去切，真实数据上几乎切不动
  //   （app.asar 变成平均 23 KiB 一块，复用率 0/11，差量对该文件直接失效）。
  ok((vc.MASK & 0xff) === 0, '切割掩码不使用低 8 位（Gear 低位没混匀，会在真实数据上退化成大块）');

  /* ---- 目录级差量 ---- */
  const A = { path: 'a.bin', data: xs32(300 * 1024, 7) };        // 原样不变
  const B = { path: 'b.bin', data: xs32(1024 * 1024, 21) };      // 中间改 19 字节
  const C = { path: 'gone.bin', data: xs32(50 * 1024, 9) };      // 被删掉
  const D = { path: 'new.bin', data: xs32(20 * 1024, 11) };      // 新增
  const bNew = Buffer.from(B.data);
  bNew.write('CHANGED-QUICKLAUNCH!', 500000, 'utf8');

  const dp = vc.makeDirPatch([A, B, C], [A, { path: 'b.bin', data: bNew }, D]);
  const byPath = new Map(dp.manifest.files.map(f => [f.path, f]));
  ok(byPath.get('a.bin').action === 'same', '内容没变的文件标为 same（客户端保留本地那份，零下载）');
  ok(byPath.get('b.bin').action === 'patch', '内容变了的文件标为 patch');
  ok(byPath.get('new.bin').action === 'patch', '新增的文件标为 patch');
  ok(dp.manifest.removed.length === 1 && dp.manifest.removed[0] === 'gone.bin', '被删掉的文件进 removed 列表');

  /* ★ 回归：指令必须是统一的 4 元组 [type, a, b, len]。
     一开始 COPY 写 4 元、DATA 写 3 元，长度落在不同下标上 → 还原算出 NaN 直接炸。 */
  const allOps = dp.manifest.files.filter(f => f.action === 'patch').flatMap(f => f.ops);
  ok(allOps.length > 0 && allOps.every(o => Array.isArray(o) && o.length === 4),
    '所有指令都是 4 元组（长度恒在 index 3）');
  /* ★ 回归：相邻同类指令必须合并。不合并的话，1 MB 文件会产出上百条 COPY 指令，
     manifest 光是指令表就能膨胀到几百 KB，增量也就白做了。 */
  ok(byPath.get('b.bin').ops.length <= 5,
    `改 19 字节的 1 MB 文件只有 ${byPath.get('b.bin').ops.length} 条指令（≤5，说明合并生效）`);
  ok(dp.pack.length < (B.data.length + D.data.length) / 4,
    `差量包 ${dp.pack.length} 字节，远小于全量的 ${B.data.length + D.data.length} 字节`);

  const local = new Map([[A.path, A.data], [B.path, B.data], [C.path, C.data]]);
  let produced = null, applyErr = null;
  try { produced = vc.applyDirPatch(local, dp.manifest, dp.pack); } catch (e) { applyErr = e; }
  ok(!applyErr, '正常补丁能应用', applyErr && applyErr.message);
  const om = new Map((produced || []).map(f => [f.path, f.data]));
  ok(om.size === 2, `产出 2 个文件（实际 ${om.size}）`);
  ok(om.has('b.bin') && om.get('b.bin').equals(bNew), 'b.bin 还原后**逐字节**等于新版本');
  ok(om.has('new.bin') && om.get('new.bin').equals(D.data), 'new.bin 还原后**逐字节**等于新版本');
  ok(!om.has('a.bin'), '标为 same 的文件不重复产出（客户端本来就有一模一样的那份）');

  /* ---- 坏输入必须抛错：宁可退回全量下载，也不能打出半残的程序 ---- */
  const badPack = Buffer.from(dp.pack);
  badPack[0] ^= 0xff;
  let pe = null; try { vc.applyDirPatch(local, dp.manifest, badPack); } catch (e) { pe = e; }
  ok(!!pe, '补丁包被改一个字节 → 抛错（哈希校验兜住）');

  const tampered = new Map(local);
  tampered.set('b.bin', Buffer.alloc(B.data.length, 0x00));
  let te = null; try { vc.applyDirPatch(tampered, dp.manifest, dp.pack); } catch (e) { te = e; }
  ok(!!te, '本地基准文件被改过 → 抛错（上层据此自动退回全量下载）');

  const missing = new Map(local);
  missing.delete('gone.bin');
  let me = null; try { vc.applyDirPatch(missing, dp.manifest, dp.pack); } catch (e) { me = e; }
  ok(!!me, '本地缺基准文件 → 抛错');

  /* ---- 增量 / 全量的判定：判据是**占比**，不是"文件大不大" ---- */
  ok(vc.shouldUseDelta(0.25 * 1048576, 153 * 1048576, 0.6) === true, '差量占 0.16% → 走增量');
  ok(vc.shouldUseDelta(100 * 1048576, 153 * 1048576, 0.6) === false, '差量占 65% → 超过阈值，走全量');
  ok(vc.shouldUseDelta(1024, 0, 0.6) === false, '全量大小未知/为 0 → 不冒险，走全量');

  /* ------------------------------------------------------------------
   * 自更新纯逻辑 updater-core —— 决定「走增量还是走全量」以及各种拒绝条件
   * ------------------------------------------------------------------ */
  section('自更新 决策与校验 updater-core');
  const core = require('../src/lib/updater-core');

  // 拿真实引擎造一份小清单，别手写假数据（手写的假数据只能证明假数据自洽）
  const o1 = Buffer.from('hello quicklaunch '.repeat(4000));          // 约 68 KB
  const n1 = Buffer.from(o1);
  n1.write('CHANGED', 30000, 'utf8');
  const pk = vc.makeDirPatch([{ path: 'f.bin', data: o1 }], [{ path: 'f.bin', data: n1 }]);
  const mkManifest = (over = {}) => Object.assign({
    schema: 1,
    app: 'QuickLaunch',
    channel: 'green',
    version: '2.0.0',
    unpackedSize: n1.length,
    full: { asset: 'QuickLaunch-Green-2.0.0.zip', size: pk.pack.length * 20, sha256: 'f'.repeat(64) },
    files: [{ path: 'f.bin', size: n1.length, sha256: vc.sha256hex(n1) }],
    patches: [{
      from: '1.0.0',
      asset: 'QuickLaunch-Delta-1.0.0-to-2.0.0.bin',
      size: pk.pack.length,
      sha256: vc.sha256hex(pk.pack),
      plan: pk.manifest,
    }],
  }, over);

  const localOk = [{ path: 'f.bin', size: o1.length, sha256: vc.sha256hex(o1) }];
  const man = mkManifest();

  ok(core.validManifest(man) === man, '合法清单通过校验');
  ok(core.validManifest(null) === null, 'null 清单 → 判为不可用（上层退全量，而不是崩）');
  ok(core.validManifest({ ...man, schema: 9 }) === null, 'schema 不认识 → 判为不可用（不猜格式）');
  ok(core.validManifest({ ...man, full: { asset: 'x.zip' } }) === null, '全量包缺 sha256 → 判为不可用（没法验签就不敢下）');
  ok(core.validManifest({ ...man, files: 'oops' }) === null, 'files 不是数组 → 判为不可用');

  const okPlan = core.selectPlan(man, '1.0.0', localOk);
  ok(okPlan.mode === 'delta', '本机版本有对应差量 + 基准全对 → 走增量', `mode=${okPlan.mode}`);
  ok(core.selectPlan(man, '0.9.0', localOk).mode === 'full', '本机版本没有对应差量 → 走全量');
  ok(core.selectPlan(man, '', localOk).mode === 'full', '本机版本未知 → 走全量');
  ok(core.selectPlan(man, '1.0.0', []).mode === 'full', '没有任何本地文件可比对 → 走全量');
  ok(core.selectPlan(man, '1.0.0', [{ path: 'f.bin', size: o1.length, sha256: 'a'.repeat(64) }]).mode === 'full',
    '本地文件哈希对不上旧清单 → 走全量（被改过或版本不符）');
  ok(core.selectPlan(man, '1.0.0', [{ path: 'f.bin', size: o1.length + 1, sha256: vc.sha256hex(o1) }]).mode === 'full',
    '本地文件大小对不上 → 走全量');
  const tooBig = mkManifest();
  tooBig.patches[0].size = Math.ceil(tooBig.full.size * 0.7);
  const tb = core.selectPlan(tooBig, '1.0.0', localOk);
  ok(tb.mode === 'full' && /阈值/.test(tb.reason), '差量占 70% → 走全量，且 reason 说明是阈值问题', tb.reason);
  ok(core.DELTA_LIMIT === 0.6, '默认阈值是 60%');

  // 增量产出必须落在清单内；applyDelta 会拒收清单之外/受保护路径
  const applied = core.applyDelta(man, man.patches[0], pk.pack,
    new Map([['f.bin', o1]]));
  ok(applied.length === 1 && applied[0].data.equals(n1), 'applyDelta 产出逐字节等于目标文件');

  const badPlan = JSON.parse(JSON.stringify(man));
  badPlan.patches[0].plan.files = [{ path: 'data/config.json', size: 4, sha256: 'x', action: 'patch', ops: [[1, 0, 0, 4]] }];
  let pe2 = null;
  try { core.applyDelta(badPlan, badPlan.patches[0], pk.pack, new Map()); } catch (e) { pe2 = e; }
  ok(!!pe2, '差量清单里出现 data/ 下的文件 → 直接抛错拒做（更新器绝不碰用户数据）');

  const outside = JSON.parse(JSON.stringify(man));
  outside.patches[0].plan.files = [{ path: 'not/in/manifest.bin', size: 1, sha256: 'x', action: 'patch', ops: [[1, 0, 0, 1]] }];
  let pe3 = null;
  try { core.applyDelta(outside, outside.patches[0], pk.pack, new Map()); } catch (e) { pe3 = e; }
  ok(!!pe3, '补丁产出清单之外的文件 → 抛错');

  const rl = core.removalList({ plan: { removed: ['data/config.json', 'old.txt'] } });
  ok(rl.paths.length === 1 && rl.paths[0] === 'old.txt', '待删列表只留非受保护路径');
  ok(rl.skipped.length === 1 && rl.skipped[0] === 'data/config.json', '受保护路径进 skipped：只报告、绝不删');

  const vv = core.verifyDir(man, [{ path: 'f.bin', size: n1.length, sha256: vc.sha256hex(n1) }]);
  ok(vv.ok && vv.checked === 1, '完整正确的目录 → verifyDir 通过');
  ok(!core.verifyDir(man, []).ok, '空目录 → verifyDir 不通过（会报 missing）');
  ok(core.verifyDir(man, []).missing.length === 1, '空目录报出缺失的文件');
  const ve = core.verifyDir(man, [
    { path: 'f.bin', size: n1.length, sha256: vc.sha256hex(n1) },
    { path: 'user-added.txt', size: 3, sha256: 'z'.repeat(64) },
  ]);
  ok(ve.ok && ve.extra.length === 1, '多出来的文件不算失败，但要报出来（更新器不主动删看不懂的文件）');
  ok(core.verifyDir(man, [{ path: 'f.bin', size: n1.length, sha256: 'b'.repeat(64) }]).differ.length === 1,
    '内容不符会被 verifyDir 单独列进 differ');
  ok(/v2\.0\.0/.test(core.summarize(man)), 'summarize 里带版本号', core.summarize(man));

  /* ------------------------------------------------------------------
   * 自更新 执行层（updater.js）—— 传输层注入，全程离线
   * ------------------------------------------------------------------ */
  section('自更新 执行层 updater');
  const updater = require('../src/lib/updater');

  // ---- 版本比较 ----
  ok(updater.isNewer('1.2.0', '1.1.1') === true, '1.2.0 比 1.1.1 新');
  ok(updater.isNewer('1.1.1', '1.1.1') === false, '同版本不算新');
  ok(updater.isNewer('1.1.0', '1.1.1') === false, '旧版本不算新');
  ok(updater.isNewer('2.0.0', '1.9.9') === true, '主版本号优先');
  ok(updater.isNewer('1.10.0', '1.9.0') === true, '1.10.0 > 1.9.0（按数字比，不是按字符串比）');
  // ★ 解析不出来时必须"不算新"：假报有更新会把用户引向一个不存在的资产
  ok(updater.isNewer('abc', '1.0.0') === false, '版本号解析不出来 → 保守地判"不是新版"');
  ok(updater.isNewer('1.0.0', '') === false, '本机版本为空 → 判"不是新版"');
  ok(updater.parseVer('v1.2.3') === null && updater.parseVer('1.2.3') !== null, 'parseVer 只认裸三段数字');

  // ---- 更新源 ----
  ok(updater.normalizeBase('') === updater.DEFAULT_BASE, '空更新源 → 默认 GitHub latest');
  ok(updater.DEFAULT_BASE.includes('/releases/latest/download'),
    '默认走 releases/latest/download（会 302 到最新 Release 的资产）');
  ok(updater.normalizeBase(' https://mirror.example/ql/ ') === 'https://mirror.example/ql',
    '更新源去掉首尾空白与尾部斜杠');
  let nbaseErr = null;
  try { updater.normalizeBase('ftp://x'); } catch (e) { nbaseErr = e.message; }
  ok(!!nbaseErr && /http\(s\)/.test(nbaseErr), '非 http(s) 的更新源直接报错', nbaseErr || '');
  ok(updater.feedUrl('https://m') === 'https://m/update.json', 'feedUrl 拼的是 update.json');

  // ---- 形态支持 ----
  ok(updater.canSelfUpdate('installed').ok && updater.canSelfUpdate('green').ok,
    '安装版与绿色版都支持自更新');
  ok(updater.canSelfUpdate('portable').ok === false, '便携版不做自更新（单文件 exe 换不了自己）');
  ok(/单文件/.test(updater.canSelfUpdate('portable').reason), '便携版给出人话原因',
    updater.canSelfUpdate('portable').reason);
  ok(updater.canSelfUpdate('dev').ok === false, '开发模式不做自更新');

  // ---- 扫本机程序目录：受保护目录必须整棵跳过 ----
  const PROG = path.join(TMP, 'prog');
  const put = (rel, content) => {
    const p = path.join(PROG, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  put('QuickLaunch.exe', 'EXE');
  put('resources/app.asar', 'ASAR');
  put('locales/zh-CN.pak', 'PAK');
  put('data/config.json', '{"secret":1}');          // 诱饵：绝不能进清单
  put('data/nested/deep.bin', 'DEEP');
  put('.probe-shot/shot.png', 'SHOT');              // 诱饵
  put('.update/1.0.0/files/x', 'STAGE');            // 诱饵：暂存区
  const scanned = updater.scanProgramDir(PROG);
  const rels = scanned.map(f => f.path);
  ok(rels.length === 3, `扫到 3 个程序文件（实际 ${rels.length}：${rels.join(',')}）`);
  ok(rels.includes('QuickLaunch.exe') && rels.includes('resources/app.asar'), '程序文件在清单里');
  ok(rels.every(p => !p.startsWith('data/')), '★ data/ 下的文件一个都没进清单');
  ok(rels.every(p => !p.startsWith('.probe-shot/') && !p.startsWith('.update/')),
    '★ .probe-shot / .update 也没进清单');
  ok(scanned.every(f => f.sha256 === vc.sha256hex(fs.readFileSync(path.join(PROG, ...f.path.split('/'))))),
    '每个文件的 sha256 与磁盘上的真实内容一致（不是占位值）');
  ok(scanned.every(f => typeof f.size === 'number' && /^[0-9a-f]{64}$/.test(f.sha256)), '每项都有 size 与 sha256');

  // ---- check()：注入传输，把各种上游情况都走一遍 ----
  const feed = (payload, opts = {}) => async (url, o) => {
    if (opts.throwStatus) { const e = new Error('HTTP ' + opts.throwStatus); e.status = opts.throwStatus; throw e; }
    if (opts.throwMsg) throw new Error(opts.throwMsg);
    if (payload === null) return Buffer.from('not json at all');
    void url; void o;
    return Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  };

  const mkUpd = (over = {}) => Object.assign({
    schema: 1, app: 'QuickLaunch', channel: 'green', version: '2.0.0',
    full: { asset: 'QuickLaunch-Green-2.0.0.zip', size: 1000, sha256: 'a'.repeat(64) },
    files: [{ path: 'QuickLaunch.exe', size: 3, sha256: vc.sha256hex(Buffer.from('EXE')) }],
    patches: [],
  }, over);

  const c404 = await updater.check({ myVersion: '1.1.1', programDir: PROG, getBuffer: feed(null, { throwStatus: 404 }) });
  ok(c404.ok === true && c404.available === false, '★ 更新源 404（还没有清单）不算错误');
  ok(/还没有发布更新清单/.test(c404.reason), '404 给出人话原因', c404.reason);

  const cNet = await updater.check({ myVersion: '1.1.1', programDir: PROG, getBuffer: feed(null, { throwMsg: 'socket hang up' }) });
  ok(cNet.ok === false && cNet.available === false, '网络失败 → ok:false 但不算"有更新"');
  ok(/取更新清单失败/.test(cNet.reason), '网络失败的原因可读', cNet.reason);

  const cBad = await updater.check({ myVersion: '1.1.1', programDir: PROG, getBuffer: feed(null) });
  ok(cBad.ok === false && /不是合法 JSON/.test(cBad.reason), '清单不是 JSON → 明确报错', cBad.reason);

  const cShape = await updater.check({ myVersion: '1.1.1', programDir: PROG, getBuffer: feed({ schema: 9 }) });
  ok(cShape.ok === false && /格式不认识/.test(cShape.reason), '清单形状不认识 → 明确报错', cShape.reason);

  const cChan = await updater.check({ myVersion: '1.1.1', programDir: PROG, getBuffer: feed(mkUpd({ channel: 'nsis' })) });
  ok(cChan.ok === true && cChan.available === false && /渠道/.test(cChan.reason),
    '渠道不符（不是 green/installed/any）→ 不算有更新', cChan.reason);

  const cSame = await updater.check({ myVersion: '2.0.0', programDir: PROG, getBuffer: feed(mkUpd()) });
  ok(cSame.ok === true && cSame.available === false && /已是最新/.test(cSame.reason), '同版本 → 已是最新');

  // ★ 没有对应本机版本的差量时，绝不该去扫本机目录（扫一次要读 500 MB）
  const cFull = await updater.check({ myVersion: '1.1.1', programDir: PROG, getBuffer: feed(mkUpd()) });
  ok(cFull.available === true && cFull.plan.mode === 'full', '没有差量清单 → 走全量');
  ok(cFull.scanned === 0, '★ 走全量时没有扫本机目录（启动路径不能被 500 MB 读盘拖慢）');
  ok(/没有 1\.1\.1 → 2\.0\.0/.test(cFull.plan.reason), '退回全量的原因是人话', cFull.plan.reason);

  // 有对应差量时才扫；本机文件与补丁基准不符 → 仍然退回全量
  //   ★ 这里必须给一条**真的对不上**的 olds：给空 olds 的话 selectPlan 会合理地判"能走增量"，
  //     那条断言就会因为错误的原因变绿（第一次就是这么写错的）。
  const cCand = await updater.check({
    myVersion: '1.1.1', programDir: PROG,
    getBuffer: feed(mkUpd({
      patches: [{
        from: '1.1.1', asset: 'p.bin', size: 100, sha256: 'b'.repeat(64),
        plan: { version: 1, olds: [{ path: 'QuickLaunch.exe', size: 999999, sha256: 'c'.repeat(64) }], files: [], removed: [] },
      }],
    })),
  });
  ok(cCand.available === true, '有对应差量时认为有更新');
  ok(cCand.scanned > 0, `有对应差量时会扫本机目录（扫到 ${cCand.scanned} 个文件）`);
  ok(cCand.plan.mode === 'full', '★ 基准与补丁清单不符 → 仍然自动退回全量', cCand.plan.reason);
  ok(/不符|被改动/.test(cCand.plan.reason), '退回全量的原因指出了是基准不符', cCand.plan.reason);

  // ---- downloadAsset：三种失败都要能兜住，且不留垃圾 ----
  // ★ 注入的传输层必须**遵守真实传输层的约定**：给了 destPath 就要往那里写盘。
  //   只返回 Buffer、不落盘的假实现会让这条链路"看起来通过、其实根本没验到写盘"。
  const DL = path.join(TMP, 'dl.bin');
  const dlSha = vc.sha256hex(Buffer.from('PAYLOAD'));
  const serveFile = (body) => async (url, o) => {
    void url;
    if (o && o.destPath) {
      fs.writeFileSync(o.destPath, body);
      return { path: o.destPath, size: body.length, total: body.length };
    }
    return Buffer.from(body);
  };
  const dlOk = await updater.downloadAsset({
    base: 'https://m', asset: 'p.bin', size: 7, sha256: dlSha, dest: DL,
    getBuffer: serveFile('PAYLOAD'),
  });
  ok(dlOk.ok && fs.readFileSync(DL, 'utf8') === 'PAYLOAD', '下载正常路径通过（真的落了盘）');

  const dlShaBad = await updater.downloadAsset({
    base: 'https://m', asset: 'p.bin', size: 7, sha256: 'f'.repeat(64), dest: DL,
    getBuffer: serveFile('PAYLOAD'),
  });
  ok(dlShaBad.ok === false && /sha256/.test(dlShaBad.reason), 'sha256 不符 → 失败并说明原因', dlShaBad.reason);
  ok(!fs.existsSync(DL), '★ 校验失败的文件被立刻删掉（绝不留一个看似下好的坏包）');

  const dlSizeBad = await updater.downloadAsset({
    base: 'https://m', asset: 'p.bin', size: 999, sha256: dlSha, dest: DL,
    getBuffer: serveFile('PAYLOAD'),
  });
  ok(dlSizeBad.ok === false && /大小不符/.test(dlSizeBad.reason), '大小不符 → 失败', dlSizeBad.reason);

  const dlErr = await updater.downloadAsset({
    base: 'https://m', asset: 'p.bin', size: 7, sha256: dlSha, dest: DL,
    getBuffer: async () => { throw new Error('ECONNRESET'); },
  });
  ok(dlErr.ok === false && /ECONNRESET/.test(dlErr.reason), '传输异常 → 失败并带上原始原因', dlErr.reason);
  ok(!fs.existsSync(DL), '传输异常后也没有残留文件');

  // ---- ★ 真传输层 httpGetBuffer：给了 destPath 必须真的落盘 ----
  //   上面所有假传输层都"守规矩地"落了盘，却从没验过**真实现**也守规矩 —— "下载后读不到文件：
  //   ENOENT" 那个线上 bug 就藏在这儿：httpGetBuffer 曾把 destPath 写死成 null，于是真实下载
  //   只把字节收进内存 Buffer、从不写盘，下游 statSync 直接 ENOENT。
  //   这里起一个 127.0.0.1 本地服务（**不触外网**，离线可重复）直接跑真实现。
  {
    const http = require('http');
    const payload = Buffer.from('DELTA-PAYLOAD-'.repeat(64)); // 896 字节
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const url = `http://127.0.0.1:${port}/QuickLaunch-Delta-1.1.1-to-2.0.0.bin`;
    const outFile = path.join(TMP, 'real-dl.bin');
    try { fs.unlinkSync(outFile); } catch { /* noop */ }
    try {
      // ① 给了 destPath：必须落盘，且返回 {path,size,total}
      const rWrite = await updater.httpGetBuffer(url, { destPath: outFile });
      ok(fs.existsSync(outFile), '★ 真传输层：给了 destPath 就会真的写盘（线上 ENOENT 的根因）');
      const onDisk = fs.existsSync(outFile) ? fs.readFileSync(outFile) : Buffer.alloc(0);
      ok(onDisk.equals(payload), '★ 真传输层落盘的字节与响应体逐字节一致');
      ok(!!(rWrite && rWrite.path === outFile && rWrite.size === payload.length),
        '真传输层给了 destPath 时返回 {path,size}', JSON.stringify(rWrite));

      // ② 不给 destPath：返回 Buffer（getJson 走这条，别把这条也改坏）
      const rBuf = await updater.httpGetBuffer(url);
      ok(Buffer.isBuffer(rBuf) && rBuf.equals(payload), '真传输层不给 destPath 时返回 Buffer');
    } finally {
      srv.close();
    }
  }

  // ---- stage()：用真引擎造真差量，端到端摊进暂存区 ----
  const oldExe = Buffer.from('OLD-EXE-'.repeat(300));
  const newExe = Buffer.from(oldExe); newExe.write('NEW', 100, 'utf8');
  const newPak = Buffer.from('BRAND-NEW-PAK');
  const made = vc.makeDirPatch(
    [{ path: 'QuickLaunch.exe', data: oldExe }, { path: 'old-only.txt', data: Buffer.from('bye') }],
    [{ path: 'QuickLaunch.exe', data: newExe }, { path: 'locales/new.pak', data: newPak }]);
  const patchEntry = {
    from: '1.1.1', asset: 'QuickLaunch-Delta-1.1.1-to-2.0.0.bin',
    size: made.pack.length, sha256: vc.sha256hex(made.pack), plan: made.manifest,
  };
  const stManifest = mkUpd({
    // ★ 清单的 files 是"目标版本的权威文件列表"，applyDelta 会拒绝产出清单之外的文件。
    //   所以这里必须把两个目标文件都声明上 —— 少写一个，stage 会（正确地）拒绝。
    files: [
      { path: 'QuickLaunch.exe', size: newExe.length, sha256: vc.sha256hex(newExe) },
      { path: 'locales/new.pak', size: newPak.length, sha256: vc.sha256hex(newPak) },
    ],
    patches: [patchEntry],
  });
  // ★ 本机真实文件必须与补丁基准**逐字节**一致 —— applyDirPatch 会校验旧清单里的每一个文件
  //   （包括本次不参与 COPY 的 old-only.txt）。基准不对只会得到"补丁打不上"，
  //   那就验不到我们想验的路径了。
  put('QuickLaunch.exe', oldExe);
  put('old-only.txt', 'bye');
  const stg = updater.stage({
    manifest: stManifest, mode: 'delta', patch: patchEntry, pack: made.pack,
    programDir: PROG, myVersion: '1.1.1', exePath: path.join(PROG, 'QuickLaunch.exe'),
  });
  ok(stg.ok === true, 'stage 成功', stg.reason || '');
  // stg.stage 在失败时不存在；用防御式读取让后续断言**变红**，而不是把整个套件崩掉
  // （崩溃会把后面几十条断言一起吞掉，看起来像"改动只坏了一条"）。
  const stgRoot = stg.stage || path.join(TMP, 'stage-missing');
  const readIf = (p) => { try { return fs.readFileSync(p); } catch { return null; } };
  const readJsonIf = (p) => { const b = readIf(p); return b ? JSON.parse(b.toString('utf8')) : null; };
  const stgExe = readIf(path.join(stgRoot, 'files', 'QuickLaunch.exe'));
  ok(!!stgExe && stgExe.equals(newExe), '★ 暂存的 exe 是真引擎还原出来的新版（逐字节等于目标）');
  const stgPak = readIf(path.join(stgRoot, 'files', 'locales', 'new.pak'));
  ok(!!stgPak && stgPak.equals(newPak), '新增文件也摊进暂存区了');
  ok(!fs.existsSync(path.join(stgRoot, 'files', 'old-only.txt')), '旧版本独有的文件不会被摊进暂存区');
  const ajRaw = readIf(path.join(stgRoot, 'apply.json'));
  const aj = ajRaw ? (JSON.parse(ajRaw.toString('utf8')) || {}) : {};
  ok(aj.schema === 1 && aj.to === '2.0.0' && aj.from === '1.1.1', 'apply.json 带 schema/版本');
  ok((aj.writes || []).length === 2 && (aj.writes || []).every(w => /^[0-9a-f]{64}$/.test(w.sha256)),
    'apply.json 的 writes 带 sha256（助手会照着再校一遍）');
  ok((aj.deletes || []).join(',') === 'old-only.txt', 'apply.json 的 deletes 是"新版没有了的旧文件"');
  ok(Array.isArray(aj.protectedTop) && JSON.stringify(aj.protectedTop) === JSON.stringify(datadir.PROTECTED_TOP),
    '★ apply.json 的受保护名单与 datadir.PROTECTED_TOP 完全一致（没有第二份定义）',
    JSON.stringify(aj.protectedTop));
  ok((aj.protectedTop || []).includes('.update'), '★ 名单里含 .update（暂存区自己也算运行时目录）');
  const stStateRaw = readIf(path.join(PROG, '.update', 'state.json'));
  const stState = stStateRaw ? JSON.parse(stStateRaw.toString('utf8')) : {};
  ok(stState.state === 'staged' && stState.to === '2.0.0', 'state.json 记为 staged');
  // ★ 暂存区自己也在受保护名单里 —— 否则它会被算成"程序文件"打进下一个清单
  ok(datadir.isProtectedPath('.update/2.0.0/files/QuickLaunch.exe'), '★ 暂存区路径被判为受保护');

  // 本机基准被动过 → stage 必须失败而不是硬打
  put('QuickLaunch.exe', 'TAMPERED-BEFORE-STAGE');
  const stgBad = updater.stage({
    manifest: stManifest, mode: 'delta', patch: patchEntry, pack: made.pack,
    programDir: PROG, myVersion: '1.1.1',
  });
  ok(stgBad.ok === false && /无法应用/.test(stgBad.reason), '★ 本机基准被改过 → stage 拒绝，绝不硬打半残', stgBad.reason);
  put('QuickLaunch.exe', oldExe);

  // 补丁包被改一个字节 → stage 也必须拒绝
  const tamperedPack = Buffer.from(made.pack); tamperedPack[0] ^= 0xff;
  const stgPack = updater.stage({
    manifest: stManifest, mode: 'delta', patch: patchEntry, pack: tamperedPack,
    programDir: PROG, myVersion: '1.1.1',
  });
  ok(stgPack.ok === false, '★ 补丁包被篡改 → stage 拒绝');

  // 清单少声明了一个目标文件 → 也必须拒绝（补丁不得产出"清单之外"的东西）
  const stgUnder = updater.stage({
    manifest: mkUpd({ files: [stManifest.files[0]], patches: [patchEntry] }),
    mode: 'delta', patch: patchEntry, pack: made.pack, programDir: PROG, myVersion: '1.1.1',
  });
  ok(stgUnder.ok === false && /清单之外/.test(stgUnder.reason),
    '★ 补丁产出了清单里没声明的文件 → 拒绝', stgUnder.reason);

  /* ------------------------------------------------------------------
   * ZIP 读取器 + 全量回退 stageFull —— 用**真写器**产 zip，避免自己造自己的假数据
   * ------------------------------------------------------------------ */
  section('ZIP 读取器 unzip + 全量回退 stageFull');
  const uz = require('../src/lib/unzip.js');
  const cp = require('child_process');

  // 造"目标版本"目录：big.bin 用**压不动**的字节（→ 走 store 分支），
  // app.asar 用高重复文本（→ 走 deflate 分支）。两个分支都要跑到。
  // ★ 这里踩过坑：原先写 `(i * 2654435761) & 0xff`，看着像伪随机，其实是**256 字节的循环**
  //   —— deflate 把 70000 压成 597，于是整包没有一条走 store，断言红；更要命的是包因此只有
  //   1 KB 出头，后面"截断的 zip"那条用 subarray(0, 2000) 压根没截到，等于什么都没测。
  //   写器选 store 的判据是 `deflated.length < raw.length`，所以测试数据必须真的不可压缩。
  const NEWDIR = path.join(TMP, 'newver');
  const putNew = (rel, content) => {
    const p = path.join(NEWDIR, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const bigRnd = Buffer.alloc(70000);
  {
    let seed = 0x2545f491;
    for (let i = 0; i < bigRnd.length; i++) {
      seed ^= seed << 13; seed >>>= 0;
      seed ^= seed >>> 17;
      seed ^= seed << 5; seed >>>= 0;
      bigRnd[i] = seed & 0xff;
    }
  }
  const asarTxt = Buffer.from('ASAR-CONTENT-'.repeat(900));
  putNew('big.bin', bigRnd);
  putNew('resources/app.asar', asarTxt);
  putNew('locales/zh-CN.pak', Buffer.from('中文内容'.repeat(400)));
  putNew('data/secret.json', '{"must":"not be packed"}');   // 诱饵：写器必须排除

  const ZIP = path.join(TMP, 'green.zip');
  const pg = cp.spawnSync(process.execPath,
    [path.join(__dirname, '..', 'scripts', 'pack-green.mjs'), '--src', NEWDIR, '--out', ZIP, '--need', 'resources/app.asar'],
    { encoding: 'utf8', cwd: path.join(__dirname, '..') });
  ok(pg.status === 0, '用真写器（pack-green.mjs）成功打出 zip', String(pg.stderr || '').split('\n')[0]);
  const zipBuf = fs.readFileSync(ZIP);
  const zlist = uz.listZip(zipBuf);
  ok(zlist.length === 3, `zip 里 3 个条目（实际 ${zlist.length}）`);
  ok(!zlist.some(e => e.name.startsWith('data/')), '★ 运行时目录 data/ 没被打进 zip（写器的排除守卫生效）');
  // ★ 先证明 fixture 本身合格，再看 store/deflate 分支 —— 否则"没走到 store"会被误读成写器的 bug
  ok(require('zlib').deflateRawSync(bigRnd, { level: 9 }).length >= bigRnd.length,
    'fixture 的 big.bin 真的压不动（写器才会选 store）');
  ok(zlist.some(e => e.method === 0) && zlist.some(e => e.method === 8),
    '两种压缩方式都覆盖到了（store + deflate），两个分支都真跑过',
    zlist.map(e => `${e.name}=${e.method}`).join(' '));
  ok(zipBuf.length > 2000, `整包比"截断测试"的截断长度还长（实际 ${zipBuf.length} 字节）`);
  const zall = uz.extractAll(zipBuf);
  const srcOf = (rel) => fs.readFileSync(path.join(NEWDIR, ...rel.split('/')));
  ok(zall.every(f => f.data.equals(srcOf(f.name))), '★ 逐字节读回来与源文件一致',
    zall.filter(f => !f.data.equals(srcOf(f.name))).map(f => f.name).join(','));
  const EXTRACTED = path.join(TMP, 'unzipped');
  const wrote = uz.extractToDir(zipBuf, EXTRACTED);
  ok(wrote.length === 3 && wrote.every(f => fs.readFileSync(path.join(EXTRACTED, ...f.path.split('/'))).equals(srcOf(f.path))),
    '解包到目录也逐字节一致');
  ok(uz.crc32(Buffer.from('123456789')) === 0xCBF43926, 'CRC32 标准向量对得上（0xCBF43926）');

  // 坏一个数据字节 → 必须抛（不能悄悄写进程序目录）
  {
    const bad = Buffer.from(zipBuf);
    const e0 = zlist[0];
    bad[e0.localOffset + 30 + Buffer.byteLength(e0.name) + 2] ^= 0xff;
    let err = null;
    try { uz.extractEntry(bad, e0); } catch (e) { err = e.message; }
    ok(!!err && /CRC|解压/.test(err), '★ 数据被改一个字节 → 抛错（不是"尽力而为"地解出半残文件）', err || '');
  }
  // 不认识的压缩方式 → 明确抛
  {
    const bad = Buffer.from(zipBuf);
    const eocd = uz.findEocd(bad);
    const cdOff = bad.readUInt32LE(eocd + 16);
    bad.writeUInt16LE(99, cdOff + 10);
    let err = null;
    try { uz.listZip(bad); } catch (e) { err = e.message; }
    ok(!!err && /压缩方式/.test(err), '不认识的压缩方式 → 明确报错', err || '');
  }
  // zip slip / 受保护路径（纯函数直测）
  {
    const bad = (n) => { try { uz.assertSafeName(n, datadir.isProtectedPath); return 'ok'; } catch (e) { return e.message; } };
    ok(/绝对路径/.test(bad('/etc/passwd')), '绝对路径条目名被拒');
    ok(/绝对路径/.test(bad('C:/win.exe')), '盘符开头的条目名被拒');
    ok(/含 \.\./.test(bad('../evil.txt')) || /\.\./.test(bad('../evil.txt')), '.. 穿越条目名被拒');
    ok(/反斜杠/.test(bad('a\\b.txt')), '反斜杠条目名被拒');
    ok(/受保护/.test(bad('data/config.json')), '★ 落在受保护目录的条目名被拒');
    ok(bad('resources/app.asar') === 'ok', '正常条目名放行');
  }

  // ---- stageFull：全量回退的端到端 ----
  const PROG2 = path.join(TMP, 'prog2');
  const putP = (rel, content) => {
    const p = path.join(PROG2, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const mkFullManifest = (zipB, files) => ({
    schema: 1, app: 'QuickLaunch', channel: 'green', version: '2.0.0',
    full: { asset: 'QuickLaunch-Green-2.0.0.zip', size: zipB.length, sha256: vc.sha256hex(zipB) },
    files: files.map(f => ({ path: f.name, size: f.data.length, sha256: vc.sha256hex(f.data) })),
    patches: [],
  });
  const FULL_MAN = mkFullManifest(zipBuf, zall);

  // 本机：big.bin 与目标**完全相同**、app.asar 是旧的、locales/new.pak 缺
  putP('big.bin', bigRnd);
  putP('resources/app.asar', Buffer.from('OLD-ASAR'));
  const sf = await updater.stageFull({
    manifest: FULL_MAN, base: 'https://m', programDir: PROG2, myVersion: '1.1.1',
    getBuffer: serveFile(zipBuf),
  });
  ok(sf.ok === true, 'stageFull 成功', sf.reason || '');
  const sfRoot = sf.stage || path.join(TMP, 'sf-missing');
  const sfAj = readJsonIf(path.join(sfRoot, 'apply.json'));
  ok(!!sfAj && sfAj.mode === 'full', 'apply.json 记的是 full 模式');
  const sfPaths = ((sfAj && sfAj.writes) || []).map(w => w.path).sort();
  ok(sfPaths.join(',') === 'locales/zh-CN.pak,resources/app.asar',
    '★ 只摊了真正变了的文件（big.bin 本机已一致，没有被重复写）', sfPaths.join(','));
  ok(!!sfAj && Array.isArray(sfAj.deletes) && sfAj.deletes.length === 0,
    '★ 全量路径的 deletes 恒为空（不知道本机多出来的是什么，就绝不删）');
  ok(!!sfAj && JSON.stringify(sfAj.protectedTop) === JSON.stringify(datadir.PROTECTED_TOP),
    '★ 全量路径写出的受保护名单同样来自 datadir（两条路都过同一道闸）');
  ok(!fs.existsSync(path.join(sfRoot, 'QuickLaunch-Green-2.0.0.zip')), 'zip 用完就删（不把 160 MB 留在用户盘上）');
  ok(fs.readFileSync(path.join(PROG2, 'big.bin')).equals(bigRnd), '本机没被动的文件仍然原样');

  // 本机已经全对 → 什么都不做，并且不留暂存区
  putP('resources/app.asar', asarTxt);
  putP('locales/zh-CN.pak', Buffer.from('中文内容'.repeat(400)));
  const sfSame = await updater.stageFull({
    manifest: FULL_MAN, base: 'https://m', programDir: PROG2, myVersion: '1.1.1',
    getBuffer: serveFile(zipBuf),
  });
  ok(sfSame.ok === true && sfSame.nothingToDo === true, '★ 本机已与目标一致 → 明确返回"无需替换"', sfSame.reason);
  ok(!fs.existsSync(path.join(PROG2, '.update', '2.0.0')), '★ 无事可做时暂存区被清掉（不留几百 MB）');

  // 包与清单不符 → 必须拒绝，并清场
  {
    const wrong = JSON.parse(JSON.stringify(FULL_MAN));
    wrong.files.find(f => f.path === 'resources/app.asar').sha256 = 'd'.repeat(64);
    const r = await updater.stageFull({
      manifest: wrong, base: 'https://m', programDir: PROG2, myVersion: '1.1.1', getBuffer: serveFile(zipBuf),
    });
    ok(r.ok === false && /不符/.test(r.reason), '★ 包内容与清单不符 → 拒绝替换', r.reason);
    ok(!fs.existsSync(path.join(PROG2, '.update', '2.0.0')), '失败后暂存区被清场');
  }
  // 坏 zip → 明确报"解不开"，并清场
  {
    // ★ 按比例截：原先写死 subarray(0, 2000)，而当时的包只有 1 KB 出头 —— 等于**没有截**，
    //   这条断言在"产品代码完全正常"和"解包完全不校验"两种情况下都是绿的。
    const cut = zipBuf.subarray(0, Math.floor(zipBuf.length / 2));
    ok(cut.length < zipBuf.length, `截断体确实比整包短（${cut.length} < ${zipBuf.length}）`);

    // ① 清单仍按整包描述 → 第 1 步的大小校验就该拦住，连解都不去解
    const r1 = await updater.stageFull({
      manifest: FULL_MAN, base: 'https://m', programDir: PROG2, myVersion: '1.1.1',
      getBuffer: serveFile(cut),
    });
    ok(r1.ok === false && /大小不符/.test(r1.reason),
      '★ 下到一半的包在第 1 步就被拦住（不浪费时间去解它）', r1.reason);

    // ② 清单也按截断体描述（模拟"包本身就是坏的/清单被改过"）→ 必须倒在解包这一步
    const cutMan = JSON.parse(JSON.stringify(FULL_MAN));
    cutMan.full.size = cut.length;
    cutMan.full.sha256 = vc.sha256hex(cut);
    const r2 = await updater.stageFull({
      manifest: cutMan, base: 'https://m', programDir: PROG2, myVersion: '1.1.1',
      getBuffer: serveFile(cut),
    });
    ok(r2.ok === false && /解不开/.test(r2.reason),
      '★ 坏包 → 明说解不开（绝不尽力解出半残文件）', r2.reason);
    ok(!fs.existsSync(path.join(PROG2, '.update', '2.0.0')), '坏包失败后暂存区同样被清场');
  }
  // hash 不符的 zip → downloadAsset 就该拦住
  {
    const wrong = JSON.parse(JSON.stringify(FULL_MAN));
    wrong.full.sha256 = 'e'.repeat(64);
    const r = await updater.stageFull({
      manifest: wrong, base: 'https://m', programDir: PROG2, myVersion: '1.1.1', getBuffer: serveFile(zipBuf),
    });
    ok(r.ok === false && /sha256/.test(r.reason), '★ zip 校验失败在第 1 步就被拦住（不会解一个坏包）', r.reason);
  }

  /* ------------------------------------------------------------------
   * 构建后清理 prune-dist：dist\ 只留当前版本，旧版本全删
   * ------------------------------------------------------------------
   * 用户需求：「每次编译完之后删掉之前的版本 只保留最新版」。
   * 规则从严：只删**认识得出来**的产物名（Setup/Portable/Green/Delta/blockmap +
   * 版本号在内容里的 update.json）；目录（win-unpacked/data）和不认识的文件
   * （latest.yml / builder-debug.yml / build.log）绝不碰 —— 宁可少删不能误删。
   */
  section('构建后清理 prune-dist');
  {
    const { artifactVersion, pruneDist } = await import('../scripts/lib/prune-dist.mjs');

    // ---- 版本提取规则（纯函数，逐条钉死）----
    ok(artifactVersion('QuickLaunch-Setup-1.2.1.exe') === '1.2.1', 'Setup 提出版本');
    ok(artifactVersion('QuickLaunch-Portable-1.2.1.exe') === '1.2.1', 'Portable 提出版本');
    ok(artifactVersion('QuickLaunch-Green-1.2.1.zip') === '1.2.1', 'Green 提出版本');
    ok(artifactVersion('QuickLaunch-Setup-1.2.1.exe.blockmap') === '1.2.1',
      'Setup 的 .blockmap 跟着 Setup 的版本走');
    ok(artifactVersion('QuickLaunch-Delta-1.2.0-to-1.2.1.bin') === '1.2.1',
      '★ 差量包属于 to（目标版本），from 是它的基准不算数');
    ok(artifactVersion('latest.yml') === null
      && artifactVersion('builder-debug.yml') === null
      && artifactVersion('build.log') === null
      && artifactVersion('QuickLaunch-Weird-1.0.0.txt') === null
      && artifactVersion('update.json') === null,
      '不认识的文件名一律返回 null（update.json 的版本在内容里，单独判）');

    // ---- 真删真留（真实临时目录 + 真 fs）----
    const PDIR = path.join(TMP, 'prune-dist');
    fs.rmSync(PDIR, { recursive: true, force: true });
    const putP = (name, content) => {
      const p = path.join(PDIR, ...name.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      return p;
    };
    const CUR = '1.2.1', OLD = '1.2.0';

    // 期望被删的：4 个旧产物 + 旧版 update.json（无版本号后缀，版本在内容里）
    const doomed = [
      [`QuickLaunch-Setup-${OLD}.exe`, 'x'.repeat(300)],
      [`QuickLaunch-Portable-${OLD}.exe`, 'x'.repeat(300)],
      [`QuickLaunch-Green-${OLD}.zip`, 'x'.repeat(300)],
      [`QuickLaunch-Delta-1.1.1-to-${OLD}.bin`, 'x'.repeat(300)],
      ['update.json', JSON.stringify({ version: OLD })],
    ];
    const expectFreed = doomed.reduce((n, [, c]) => n + Buffer.byteLength(c), 0);
    doomed.forEach(([n, c]) => putP(n, c));

    // 期望保留的：当前版本产物 + 不认识的文件 + 目录（目录里放诱饵防误删）
    putP(`QuickLaunch-Setup-${CUR}.exe`, 'new');
    putP(`QuickLaunch-Setup-${CUR}.exe.blockmap`, 'new');
    putP(`QuickLaunch-Portable-${CUR}.exe`, 'new');
    putP(`QuickLaunch-Green-${CUR}.zip`, 'new');
    putP(`QuickLaunch-Delta-${OLD}-to-${CUR}.bin`, 'new');   // to=当前版 → 留
    putP('latest.yml', 'yml');
    putP('builder-debug.yml', 'yml');
    putP('build.log', 'log');
    putP('update.json.old', '干扰项：名字不认识');
    putP('win-unpacked/QuickLaunch.exe', 'app');             // 目录
    putP('data/config.json', '{"private":1}');               // 目录（可能是本机私人配置）

    const r = pruneDist({ distDir: PDIR, version: CUR, log: () => {} });
    ok(r.removed.length === 5,
      `删了 5 个（4 个旧产物 + 旧版 update.json；实际 ${r.removed.length}：${r.removed.map(x => x.name).join(', ')}）`);
    ok(r.removed.every(x => x.name === 'update.json' || x.name.includes(OLD)),
      '删掉的全是旧版本产物（差量包按 to 判，1.1.1-to-1.2.0 属于 1.2.0）');
    ok(r.freed === expectFreed, `释放字节数 = 被删文件合计（实际 ${r.freed} / 期望 ${expectFreed}）`);
    ok([`QuickLaunch-Setup-${CUR}.exe`, `QuickLaunch-Setup-${CUR}.exe.blockmap`,
      `QuickLaunch-Portable-${CUR}.exe`, `QuickLaunch-Green-${CUR}.zip`,
      `QuickLaunch-Delta-${OLD}-to-${CUR}.bin`].every(n => r.kept.includes(n)),
      '当前版本产物 + 属于当前版的差量包全保留');
    ok(r.kept.includes('latest.yml') && r.kept.includes('builder-debug.yml')
      && r.kept.includes('build.log') && r.kept.includes('update.json.old'),
      '★ 构建元数据等不认识的名字一个都没动');
    ok(r.kept.includes('win-unpacked/') && r.kept.includes('data/'),
      '★ 目录一律绕开（win-unpacked 是产物本体，data 可能是本机私人配置）');
    ok(fs.readFileSync(path.join(PDIR, 'data', 'config.json'), 'utf8') === '{"private":1}',
      '目录里的文件原样保留');

    // update.json 的版本判断：当前版留（可重复执行） / 旧版删 / 坏 JSON 不动
    fs.writeFileSync(path.join(PDIR, 'update.json'), JSON.stringify({ version: CUR }));
    ok(pruneDist({ distDir: PDIR, version: CUR }).removed.length === 0,
      'update.json 版本 = 当前版本 → 保留（再跑一遍什么都不删，可重复执行）');
    fs.writeFileSync(path.join(PDIR, 'update.json'), JSON.stringify({ version: OLD }));
    ok(pruneDist({ distDir: PDIR, version: CUR }).removed.map(x => x.name).join(',') === 'update.json',
      'update.json 版本 ≠ 当前版本 → 删');
    fs.writeFileSync(path.join(PDIR, 'update.json'), '{ 坏掉的 JSON');
    ok(pruneDist({ distDir: PDIR, version: CUR }).removed.length === 0,
      '★ update.json 读不出版本（坏 JSON）→ 当不认识，不动');

    // dist 目录不存在 → 不抛、当空处理
    const rNone = pruneDist({ distDir: path.join(TMP, 'no-such-dist'), version: CUR });
    ok(rNone.removed.length === 0 && rNone.kept.length === 0, 'dist 目录不存在 → 不抛、当空处理');

    // ★ 单个删除失败 → 记录进 failed、继续删其他的（绝不"删一半就中断"）
    const FDIR = path.join(TMP, 'prune-fail');
    fs.rmSync(FDIR, { recursive: true, force: true });
    fs.mkdirSync(FDIR, { recursive: true });
    const boomFs = {
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      rmSync: (p) => {
        if (String(p).includes('Green-1.2.0.zip')) {
          const e = new Error('EBUSY: 被占用'); e.code = 'EBUSY'; throw e;
        }
        return fs.rmSync(p, { force: true });
      },
    };
    [`QuickLaunch-Green-${OLD}.zip`, `QuickLaunch-Portable-${OLD}.exe`, `QuickLaunch-Setup-${OLD}.exe`]
      .forEach(n => fs.writeFileSync(path.join(FDIR, n), 'x'.repeat(100)));
    const rFail = pruneDist({ distDir: FDIR, version: CUR, fsMod: boomFs });
    ok(rFail.failed.length === 1 && rFail.failed[0].name === `QuickLaunch-Green-${OLD}.zip`
      && /EBUSY/.test(rFail.failed[0].reason),
      '★ 删除失败如实记进 failed（带原因），而不是中断或静默');
    ok(rFail.removed.length === 2, '失败后其余文件继续删（不中断）');
    ok(fs.existsSync(path.join(FDIR, `QuickLaunch-Green-${OLD}.zip`)),
      '删失败的那个还在（没被假装删掉）');

    // ---- CLI 端到端（跟 pack-green 同一测法：spawn 真进程；--dist 指定临时目录）----
    const CLI = path.join(__dirname, '..', 'scripts', 'prune-dist.mjs');
    fs.rmSync(PDIR, { recursive: true, force: true });
    fs.mkdirSync(PDIR, { recursive: true });
    fs.writeFileSync(path.join(PDIR, `QuickLaunch-Green-${OLD}.zip`), 'x'.repeat(500));
    fs.writeFileSync(path.join(PDIR, `QuickLaunch-Green-${CUR}.zip`), 'new');
    // ★ 必须显式 --version CUR：否则 CLI 读真实 package.json 的版本，升版本后
    //   夹具里的"当前版(=CUR)"会被当成旧版删掉，这两条断言会莫名其妙变红。
    const pr = cp.spawnSync(process.execPath, [CLI, '--dist', PDIR, '--version', CUR], { encoding: 'utf8' });
    ok(pr.status === 0, 'CLI（--dist 指定目录）退出码 0', String(pr.stderr || '').split('\n')[0]);
    ok(!fs.existsSync(path.join(PDIR, `QuickLaunch-Green-${OLD}.zip`))
      && fs.existsSync(path.join(PDIR, `QuickLaunch-Green-${CUR}.zip`)),
      'CLI 真删了旧版、真留了当前版');
    ok(/已删 1 个旧产物/.test(pr.stdout || ''), 'CLI 输出带删除统计（让人看得见删了多少）',
      (pr.stdout || '').trim().split('\n').pop());
    // CLI 不传 --dist 时指向真实 ../dist —— 真实 dist 的清理由 npm run dist 末尾自动执行，
    // 这里不在 smoke 里对真 dist 干跑（那会把真实产物删掉）。
  }

  /* ------------------------------------------------------------------
     verify-apply 的收尾不许把整套自检判死（v1.5.8 发版真踩过）
     ⑦ 的「换完文件拉不起新版」用例会"启动" restartfail 里的假程序，Windows 还占着句柄，
     收尾 rmSync(ROOT) 抛 EBUSY → 53 项全绿、退出码 1 → CI 的 Release 直接没发出来。
     结论：清理必须"带重试 + 兜异常"，删除失败只告警，不能改结论。
     ------------------------------------------------------------------ */
  section('verify-apply 收尾');
  const vaSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'verify-apply.mjs'), 'utf8');
  ok(/function rmTolerant\(/.test(vaSrc), '临时目录删除走 rmTolerant（带重试）');
  ok(/maxRetries:\s*\d+/.test(vaSrc), 'rmTolerant 真的带 maxRetries（不是空壳）');
  ok(!/^fs\.rmSync\(ROOT/m.test(vaSrc),
    '★ 不再直接 rmSync(ROOT)：一次 EBUSY 就能把全绿的 53 项判成失败');

  /* ------------------------------------------------------------------
   * asar 补丁：打包后才会踩到的坑
   * ------------------------------------------------------------------
   * Electron 会把**任何以 `.asar` 结尾的路径**当 asar 存档（大小写不敏感）：
   * `<程序目录>\resources\app.asar` 这个**文件本身**读不出来、statSync 还谎报 size=0。
   * 而更新器必须把它当普通文件（算 sha256、摊进暂存区、从 zip 解出来），每个真机上都有它。
   *
   * ★ 为什么单测以前全绿也漏掉了：纯 Node 下**根本没有这个补丁**。所以这里自己造一个
   *   **忠实的替身**（行为逐条来自 Electron 44.7.2 实测，见 .workbuddy/memory/探针手册.md），
   *   再由注入的 fs 灌进真实现里跑 —— 不然这一节测的只是"我以为补丁会做什么"。
   * ★ 先断言替身**真的会拦**（前提），再看真实现能不能扛住：否则一条假替身能让整节假绿。
   */
  section('asar 补丁：程序目录里的 app.asar 必须当普通文件');
  const asarSafe = require('../src/lib/asar-safe.js');
  // ★ 自己 require 一份：update-probe 在后面那个段落里才 require，"借用"会踩暂存死区
  const asarFx = require('../src/lib/update-probe');

  // ---- A. withoutAsar 的契约 ----
  ok(!process.noAsar, '起点：补丁是开着的');
  ok(asarSafe.withoutAsar(() => process.noAsar) === true, '守卫体里 noAsar 是 true');
  ok(!process.noAsar, '跑完自动还原');
  try { asarSafe.withoutAsar(() => { throw new Error('boom'); }); } catch { /* 预期 */ }
  ok(!process.noAsar, '★ 里面抛错也必须还原（否则整个程序读不到自己的 app.asar）');
  ok(asarSafe.withoutAsar(() => asarSafe.withoutAsar(() => process.noAsar)) === true, '嵌套的内层同样生效');
  ok(!process.noAsar, '嵌套跑完还原');
  process.noAsar = true;
  asarSafe.withoutAsar(() => {});
  ok(process.noAsar === true, '★ 外面本来就是 true 时，内层不许把它改回 false');
  process.noAsar = false;

  // ---- B. 忠实的"asar 补丁"替身 + 前提断言 ----
  // 拦（读不到 / 谎报）：readFileSync openSync statSync lstatSync realpathSync writeFileSync(Buffer)
  //                       existsSync（不抛，谎报 false）
  // 不拦：readdirSync unlinkSync renameSync copyFileSync mkdirSync rmSync
  //       writeFileSync(字符串)（Node 的 C++ 快路径绕过了 JS 层的 openSync，于是侥幸写进去）
  const isAsarPath = (p) => /\.asar$/i.test(String(p == null ? '' : p));
  const patchedFs = (base) => new Proxy(base, {
    get(t, k) {
      const fn = t[k];
      if (typeof k !== 'string' || typeof fn !== 'function') return fn;
      return (...args) => {
        const first = args[0];
        if (process.noAsar === true || typeof first !== 'string' || !isAsarPath(first)) {
          return fn.apply(t, args);
        }
        if (k === 'existsSync') return false;                                  // 谎报
        if (k === 'statSync' || k === 'lstatSync') {                           // 谎报 size=0
          return { size: 0, isFile: () => true, isDirectory: () => false, mtimeMs: 0,
            isSymbolicLink: () => false, isBlockDevice: () => false, isCharacterDevice: () => false,
            isFIFO: () => false, isSocket: () => false, dev: 0, ino: 0, mode: 0, nlink: 1,
            uid: 0, gid: 0, rdev: 0, blksize: 0, blocks: 0, atimeMs: 0, ctimeMs: 0, birthtimeMs: 0,
            atime: new Date(0), mtime: new Date(0), ctime: new Date(0), birthtime: new Date(0) };
        }
        if (k === 'writeFileSync' && typeof args[1] === 'string') return fn.apply(t, args); // 侥幸
        if (k === 'readFileSync' || k === 'openSync' || k === 'realpathSync' || k === 'writeFileSync') {
          throw new Error('Invalid package ' + first);                          // 抛
        }
        return fn.apply(t, args);
      };
    },
  });

  const PATCHED = patchedFs(fs);
  const ASAR_PROG = path.join(TMP, 'prog-asar');
  const asarAbs = path.join(ASAR_PROG, 'resources', 'app.asar');
  const asarBytes = Buffer.from('这是 app.asar 的字节，绝不能当存档'.repeat(40));
  fs.mkdirSync(path.join(ASAR_PROG, 'resources'), { recursive: true });
  fs.writeFileSync(asarAbs, asarBytes);
  fs.writeFileSync(path.join(ASAR_PROG, 'other.dll'), Buffer.from('plain'));
  const asarShaTruth = vc.sha256hex(asarBytes);

  // 前提：替身真的会拦（这几条绿了，下面才算测到东西）
  let intercepted = null;
  try { PATCHED.readFileSync(asarAbs); } catch (e) { intercepted = e.message; }
  ok(/Invalid package/.test(intercepted || ''), '★ 替身真的会拦 *.asar（否则这一节全是假绿）', intercepted || '没拦');
  ok(PATCHED.statSync(asarAbs).size === 0, '替身像真补丁一样把 app.asar 的 size 谎报成 0');
  ok(PATCHED.existsSync(asarAbs) === false, '替身像真补丁一样 existsSync 谎报 false');
  ok(PATCHED.readdirSync(path.join(ASAR_PROG, 'resources')).includes('app.asar'),
    '替身不拦 readdirSync（与实测一致：列目录能看到它）');
  ok(PATCHED.readFileSync(path.join(ASAR_PROG, 'other.dll')).toString() === 'plain',
    '替身只拦 .asar，普通文件照常读');
  ok(isAsarPath('X:\\p\\resources\\App.ASAR') && !isAsarPath('X:\\p\\resources\\app.asar.txt'),
    '判据是"后缀正好是 .asar"（大小写不敏感，多一个后缀就不算）');

  // ---- C. 读：扫描本机程序目录要拿到真 size / 真 sha256 ----
  let scanPatched = null, scanErr = null;
  try { scanPatched = updater.scanProgramDir(ASAR_PROG, { fs: PATCHED }); } catch (e) { scanErr = e.message; }
  ok(scanErr === null, '★ 带补丁的 fs 也能扫完程序目录（不炸）', scanErr || '');
  const rowAsar = (scanPatched || []).find(f => f.path === 'resources/app.asar');
  ok(!!rowAsar, '扫描结果里有 resources/app.asar（不能因为补丁就"看不见"它）');
  ok(!!rowAsar && rowAsar.size === asarBytes.length,
    `★ app.asar 的 size 是真的（${asarBytes.length}，不是补丁谎报的 0）`,
    rowAsar ? String(rowAsar.size) : '');
  ok(!!rowAsar && rowAsar.sha256 === asarShaTruth, '★ app.asar 的 sha256 与真实字节一致',
    rowAsar ? rowAsar.sha256.slice(0, 16) : '');
  ok(updater.sha256File(asarAbs, PATCHED) === asarShaTruth, 'sha256File 自己就带守卫（回退用）');

  // ---- D. 写：从 zip 里解出 app.asar ----
  const ASAR_OUT = path.join(TMP, 'unzip-asar');
  fs.rmSync(ASAR_OUT, { recursive: true, force: true });
  let wroteAsar = null, wErr = null;
  try { wroteAsar = uz.extractToDir(zipBuf, ASAR_OUT, { fs: PATCHED }); } catch (e) { wErr = e.message; }
  ok(wErr === null && !!wroteAsar, '★ 带补丁的 fs 也能把 zip 解到目录（不炸）', wErr || '');
  const outAsar = readIf(path.join(ASAR_OUT, 'resources', 'app.asar'));
  ok(!!outAsar && outAsar.equals(asarTxt), '★ 解出来的 resources/app.asar 与源文件逐字节一致');

  // ---- E. 全量：stageFull 端到端（注入补丁 fs） ----
  const EPROG = path.join(TMP, 'prog-asar-full');
  fs.mkdirSync(path.join(EPROG, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(EPROG, 'resources', 'app.asar'), Buffer.from('OLD-ASAR'));
  fs.writeFileSync(path.join(EPROG, 'QuickLaunch.exe'), Buffer.from('OLD-EXE'));
  // 诱饵：更新器绝不能碰的文件（断言"内容没变"，比断言"不存在"强 —— 后者恒真）
  const eDecoy = path.join(EPROG, 'data', 'config.json');
  fs.mkdirSync(path.dirname(eDecoy), { recursive: true });
  fs.writeFileSync(eDecoy, '{"private":"用户数据"}');
  const eManifest = mkUpd({
    files: [{ path: 'resources/app.asar', size: asarTxt.length, sha256: vc.sha256hex(asarTxt) }],
    full: { asset: path.basename(ZIP), size: zipBuf.length, sha256: vc.sha256hex(zipBuf) },
    patches: [],
  });
  const eFull = await updater.stageFull({
    manifest: eManifest, base: 'https://fx.example', programDir: EPROG, version: '2.0.0', fs: PATCHED,
    getBuffer: asarFx.transport({ served: [{ name: path.basename(ZIP), body: zipBuf }] }),
  });
  ok(eFull.ok === true, '★ 全量路径在补丁 fs 下也能摊进暂存区', eFull.reason || '');
  const eStaged = readIf(path.join(eFull.stage || path.join(TMP, 'nope'), 'files', 'resources', 'app.asar'));
  ok(!!eStaged && eStaged.equals(asarTxt), '★ 暂存区里的 app.asar 是 zip 里那一份');
  ok(fs.readFileSync(eDecoy, 'utf8') === '{"private":"用户数据"}', '全量路径没碰受保护目录（config.json 一个字节都没动）');

  // ---- F. 差量：stage 端到端（覆盖 lazyLocalStore 读本机 app.asar） ----
  const DPROG = path.join(TMP, 'prog-asar-delta');
  const dPut = (rel, content) => {
    const p = path.join(DPROG, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const oldAsar = Buffer.from('OLD-ASAR-BYTES-'.repeat(300));
  const newAsar = Buffer.from(oldAsar); newAsar.write('NEW', 40, 'utf8');
  const oldExeD = Buffer.from('OLD-EXE-'.repeat(50));
  const newExeD = Buffer.from(oldExeD); newExeD.write('NEW', 10, 'utf8');
  dPut('resources/app.asar', oldAsar);
  dPut('QuickLaunch.exe', oldExeD);
  const madeD = vc.makeDirPatch(
    [{ path: 'resources/app.asar', data: oldAsar }, { path: 'QuickLaunch.exe', data: oldExeD }],
    [{ path: 'resources/app.asar', data: newAsar }, { path: 'QuickLaunch.exe', data: newExeD }]);
  const dPatch = { from: '1.1.1', asset: 'QuickLaunch-Delta-1.1.1-to-2.0.0.bin',
    size: madeD.pack.length, sha256: vc.sha256hex(madeD.pack), plan: madeD.manifest };
  const dManifest = mkUpd({
    files: [
      { path: 'resources/app.asar', size: newAsar.length, sha256: vc.sha256hex(newAsar) },
      { path: 'QuickLaunch.exe', size: newExeD.length, sha256: vc.sha256hex(newExeD) },
    ],
    patches: [dPatch],
  });
  const dStage = updater.stage({
    manifest: dManifest, mode: 'delta', patch: dPatch, pack: madeD.pack, fs: PATCHED,
    programDir: DPROG, myVersion: '1.1.1',
  });
  ok(dStage.ok === true, '★ 差量路径在补丁 fs 下也能摊进暂存区', dStage.reason || '');
  const dStagedAsar = readIf(path.join(dStage.stage || path.join(TMP, 'nope'), 'files', 'resources', 'app.asar'));
  ok(!!dStagedAsar && dStagedAsar.equals(newAsar), '★ 差量还原出的 app.asar 逐字节等于新版');

  /* ------------------------------------------------------------------
   * 自更新 界面接线（一处在主进程、一处在 preload、一处在渲染层）
   * ------------------------------------------------------------------
   * 这几条盯的都是"接错线"型的 bug —— 通道名打错一个字母、白名单忘登记、
   * 界面自己另拼一份状态。这类错误不会崩，只会静默不工作。
   */
  section('自更新 界面接线');
  ok(/id="updBox"/.test(htmlSrc) && /id="updState"/.test(htmlSrc), '设置面板「软件更新」分区里有更新块 #updBox');
  for (const id of ['updCheck', 'updDown', 'updApply', 'updLog', 'updMsg', 'updBarIn']) {
    ok(new RegExp(`id="${id}"`).test(htmlSrc), `设置面板更新块含 #${id}`);
  }
  ok(/id="updDown"[^>]*\shidden/.test(htmlSrc) && /id="updApply"[^>]*\shidden/.test(htmlSrc),
    '「下载」与「重启并更新」默认隐藏（没有可下载的东西时不该出现）');
  ok(/id="sAutoUpdate"/.test(htmlSrc) && /id="sUpdateBase"/.test(htmlSrc),
    '设置面板里有「启动时自动检查更新」与「更新源」两项');
  // v1.9.0：更新块从「关于」挪进「软件更新」分区，和「更新源 / 自动检查」凑成一处
  const iUpdSec = htmlSrc.indexOf('data-sec="update"');
  const iAboutSec = htmlSrc.indexOf('id="aboutOverlay"');
  ok(iUpdSec > 0 && iAboutSec > iUpdSec && htmlSrc.slice(iUpdSec, iAboutSec).includes('id="updCheck"'),
    '更新块在「软件更新」分区里（和更新源/自动检查凑一处）');
  ok(htmlSrc.slice(iAboutSec).includes('id="updCheck"') === false,
    '「关于」弹窗里不再有更新块（只剩运行环境信息）');
  ok(/autoUpdate: \$\('#sAutoUpdate'\)\.checked/.test(appSrc),
    '保存设置时把开关读进 autoUpdate（不是硬编码 true）');
  ok(/const updateBase = \$\('#sUpdateBase'\)\.value\.trim\(\)/.test(appSrc)
    && /\^https\?:\\\/\\\//.test(appSrc),
    '保存设置时校验更新源格式（不合格就拦下来，不把垃圾写进配置）');
  ok(/openSettings[\s\S]{0,1400}\$\('#sAutoUpdate'\)\.checked = s\.autoUpdate !== false/.test(appSrc),
    '打开设置面板时把配置回填到开关（默认开：只有显式 false 才算关）');

  /* ---- v1.5.7：界面动画开关 ---- */
  const appSrcAnim = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const htmlSrcAnim = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const cssAnim = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
  ok(store.defaultConfig().settings.animations === true, '★ 默认开启动画（animations 默认 true）');
  ok(/id="sAnimations"/.test(htmlSrcAnim), '设置面板里有「界面动画」开关');
  ok(/animations: \$\('#sAnimations'\)\.checked/.test(appSrcAnim),
    '保存设置时把开关读进 animations（不是硬编码）');
  ok(/\$\('#sAnimations'\)\.checked = s\.animations !== false/.test(appSrcAnim),
    '打开设置面板时回填动画开关（默认开：只有显式 false 才算关）');
  ok(/setAttribute\('data-anim', 'off'\)/.test(appSrcAnim),
    '★ 关动画 = 给 <html> 挂 data-anim="off"（不是逐处 if）');
  ok(/html\[data-anim="off"\] \*/.test(cssAnim),
    '★ CSS 用一条规则停掉所有装饰性动画（animation-duration:0）');
  ok(/html\[data-anim="off"\] \.card\.holding::before/.test(cssAnim) && /animation: none !important/.test(cssAnim),
    '★ 长按进度条等「功能提示」动画被单独豁免，不被误关');

  ok(/\.conn\.upd\s+i\s*\{[^}]*var\(--accent\)/.test(css), '.conn.upd 的蓝点用 accent 色（有新版本一眼可见）');
  ok(/\.upd-state\.hot\s*\{/.test(css) && /\.upd-box\s*\{/.test(css), '更新块的样式齐备（.upd-box / .upd-state.hot）');
  ok(/\.conn\s+span\s*\{[^}]*text-overflow:\s*ellipsis/.test(css),
    '.conn span 会被裁（窄窗口下这行文案不折行顶掉底部栏）');

  // 状态行只有一份实现：以前内联在 refresh() 里，现在加了更新角标，很容易又抄一份
  ok((appSrc.match(/conn\.querySelector\('span'\)/g) || []).length === 1,
    '★ 状态行只有一处实现（paintStatusLine），不是刷新和更新各画一遍',
    `出现 ${(appSrc.match(/conn\.querySelector\('span'\)/g) || []).length} 次`);
  ok(/function paintStatusLine\(\)/.test(appSrc), '有 paintStatusLine()');
  ok(/const alert = updAlert\(u\)[\s\S]{0,300}可更新/.test(appSrc),
    '状态行在有新版本时会补上「可更新」（更新不自动下载，没有常驻提示就等于没这功能）');
  ok(/updAlert\(u\)[\s\S]{0,300}openSettingsToUpdate\(\)[\s\S]{0,120}openSettingsToUpdate/.test(appSrc)
    || /#conn'\)\.addEventListener\('click'[\s\S]{0,300}openSettingsToUpdate\(\)/.test(appSrc),
    '★ 点版本号统一跳「设置 → 软件更新」锚点（v2.0.27，不再区分有无新版本）；运行环境细节走「关于」窗口');
  ok(/renderUpdate\(\)/.test(appSrc) && /applyUpdateState\(/.test(appSrc),
    '快照到了就重绘更新块（不是重开一次窗口）');
  ok((appSrc.match(/API\.on\('ql:update-state'/g) || []).length === 1, '只订阅一次更新快照事件');
  ok(/API\.on\('ql:update-available'/.test(appSrc) === false,
    '不再单开一条"有新版本"事件（同一个状态走同一条通道，免得两处口径不一致）');

  ok(/'ql:update-state'/.test(preloadSrc) && /'ql:update-probe'/.test(preloadSrc),
    'preload 白名单放行 ql:update-state / ql:update-probe');
  ok(/'ql:update-state', 'ql:update-available'/.test(preloadSrc),
    'ql:update-available 仍在白名单里（早期版本可能用到，去掉会让它静默收不到）');
  for (const m of ['updateState', 'updateCheck', 'updateDownload', 'updateApply']) {
    ok(new RegExp(`${m}:\\s*\\(\\)`).test(preloadSrc), `preload 暴露 ${m}()`);
  }

  for (const ch of ['ql:update:state', 'ql:update:check', 'ql:update:download', 'ql:update:apply']) {
    ok(new RegExp(`ipcMain\\.handle\\('${ch.replace(/:/g, ':')}'`).test(mainSrc), `主进程注册 ${ch}`);
  }
  ok(/ql:info'[\s\S]{0,900}update: svc \? svc\.snapshot\(\)/.test(mainSrc),
    '★ ql:info 里带上更新快照（界面打开「关于」时不必再单独问一次）');
  ok(/startGroup|START_CHECK_DELAY_MS/.test(mainSrc) && /setTimeout\(async \(\) => \{[\s\S]{0,400}svc\.check\(\{ silent: true \}\)/.test(mainSrc),
    '★ 启动时的静默检查是延后跑的（不抢启动那一下）');
  ok(/cfg\.settings\.autoUpdate !== false && !ANY_PROBE && svc\.canSelfUpdate\(\)\.ok/.test(mainSrc),
    '★ 静默检查有三重门：设置里开着 + 不是探针 + 形态支持（探针必须离线可重复）');
  ok((mainSrc.match(/svc\.download\(\)/g) || []).length === 1,
    '★ 全项目只有 IPC 一处会调用下载 —— 下载永远等用户点，不会自己动',
    `出现 ${(mainSrc.match(/svc\.download\(\)/g) || []).length} 次`);
  ok((mainSrc.match(/svc\.applyAndRestart\(\)/g) || []).length === 1,
    '★ 也只有一处会交接助手（那一步会退出程序，绝不能被别处顺手调到）');
  // ★ 一条事件只许一个气泡。这一条是 --update-probe 的**截图**逼出来的：
  //   applyUpdateState 与「检查更新」按钮的处理器都在报"发现新版本"，于是同屏两个气泡。
  ok((appSrc.match(/toast\([^)]*发现新版本/g) || []).length === 1,
    '★ 「发现新版本」的气泡只有一处实现（两处会同时弹两个）',
    `实际 ${(appSrc.match(/toast\([^)]*发现新版本/g) || []).length} 处`);
  ok(/const ANY_PROBE = /.test(mainSrc) && /UPDATE_PROBE/.test(mainSrc),
    'ANY_PROBE 常量存在且把新探针算了进去');
  // ★ 各探针共用的 ql:probe-shot 是**条件注册**的：漏把新探针加进那个条件，
  //   渲染层就会报 "No handler registered"，探针看起来"跑完了"其实一张图都没出。
  const shotRegAt = mainSrc.indexOf("ipcMain.handle('ql:probe-shot'");
  const shotGate = shotRegAt > 0 ? mainSrc.slice(Math.max(0, shotRegAt - 900), shotRegAt) : '';
  ok(/UPDATE_PROBE/.test(shotGate), '★ ql:probe-shot 的注册条件里加上了 --update-probe（漏了探针就白跑）');
  ok(/UPDATE_PROBE = !app\.isPackaged/.test(mainSrc), '--update-probe 只在未打包时生效（打包态不会误开假更新源）');

  /* ------------------------------------------------------------------
   * 自更新 编排层（update-service.js）—— 依赖全注入，完整状态机离线跑
   * ------------------------------------------------------------------
   * 这一层是"检查 → 下载 → 暂存 → 交接助手"的串线人，也是最容易出接线错误的地方
   * （比如把 st.patch 传成 st.plan、或者把"不支持的形态"也放进网络请求路径）。
   * 所以这里不 mock 内部：给真的 updater.js、真的 zip、真的补丁包，只把传输层与
   * 程序目录换成临时目录。
   */
  section('自更新 编排层 update-service');
  const { createUpdateService } = require('../src/lib/update-service');
  const probeFx = require('../src/lib/update-probe');

  function mkSvc(o = {}) {
    const sent = [];
    const settings = Object.assign({ autoUpdate: true, updateBase: '' }, o.settings || {});
    const svc = createUpdateService({
      version: () => o.version || '1.1.1',
      form: () => o.form || 'green',
      programDir: () => o.programDir || PROG,
      exePath: () => o.exePath || 'C:\\P\\QuickLaunch.exe',
      getSettings: () => settings,
      setSettings: p => Object.assign(settings, p),
      send: (ch, u) => sent.push({ ch, u }),
      quit: () => { sent.push({ ch: 'QUIT', u: null }); if (o.order) o.order.push('quit'); },
      fs,
      getBuffer: o.getBuffer,
      spawn: o.spawn,
      now: o.now,
    });
    return { svc, sent, settings };
  }

  /* ---- A. 形态：便携版/开发模式根本不该去碰网络 ---- */
  let netHits = 0;
  const sPortable = mkSvc({ form: 'portable', getBuffer: async () => { netHits++; return Buffer.from('{}'); } });
  const bp = sPortable.svc.boot();
  ok(bp.ok === false, '便携版 boot 明确返回"不支持"');
  ok(sPortable.svc.snapshot().status === 'unsupported', '便携版状态 = unsupported');
  ok(/单文件/.test(sPortable.svc.snapshot().unsupportedReason), '不支持的原因是人话',
    sPortable.svc.snapshot().unsupportedReason);
  const spSnap = sPortable.svc.snapshot();
  ok(spSnap.canCheck === false && spSnap.canDownload === false && spSnap.canApply === false,
    '不支持时三个按钮全不可用（不给用户一个点了没用的按钮）');
  const cpPortable = await sPortable.svc.check();
  ok(cpPortable.unsupported === true, '便携版调 check 直接返回不支持');
  ok(netHits === 0, '★ 不支持的形态一次网络请求都没发（连尝试都没有）');

  /* ---- B. 启动收尾：上次更新的结果 ---- */
  const P3 = path.join(TMP, 'prog3');
  const UPD3 = path.join(P3, '.update');
  const putP3 = (rel, content) => {
    const p = path.join(P3, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const writeState = (o) => {
    fs.mkdirSync(UPD3, { recursive: true });
    fs.writeFileSync(path.join(UPD3, 'state.json'), JSON.stringify(o, null, 2), 'utf8');
  };
  const rmState = () => { try { fs.unlinkSync(path.join(UPD3, 'state.json')); } catch { /* noop */ } };
  putP3('QuickLaunch.exe', 'EXE');

  writeState({ state: 'applied', to: '1.1.1', from: '1.1.0', at: '2026-10-16T00:00:00', note: '' });
  const sAppl = mkSvc({ programDir: P3 });
  const bAppl = sAppl.svc.boot();
  ok(bAppl.applied === '1.1.1', '上次更新成功 → 认出来');
  const nAppl = sAppl.svc.snapshot().notice;
  ok(!!nAppl && nAppl.kind === 'applied', '启动后挂上一条"已更新"提示');
  ok(/已更新到 v1\.1\.1/.test(nAppl.title), '提示文案带上目标版本', nAppl.title);
  ok(sAppl.settings.lastUpdateNotice === 'applied|1.1.1|2026-10-16T00:00:00',
    '已报过的记号被写进设置（跨重启去重靠它）');

  const sAppl2 = mkSvc({ programDir: P3, settings: sAppl.settings });
  sAppl2.svc.boot();
  ok(sAppl2.svc.snapshot().notice === null, '★ 同一件事重启后不再重复提示（不唠叨）');

  writeState({ state: 'applied', to: '1.0.0', from: '0.9', at: 'T2' });
  const sOld = mkSvc({ programDir: P3 });
  sOld.svc.boot();
  ok(sOld.svc.snapshot().notice === null,
    '★ 结果记的是**别的版本** → 不吹牛（那说明替换其实没生效，当前跑的还是旧版）');

  writeState({ state: 'failed', to: '1.2.0', from: '1.1.1', at: 'T3', note: '暂存文件校验失败：resources/app.asar' });
  const sFail = mkSvc({ programDir: P3 });
  sFail.svc.boot();
  const nFail = sFail.svc.snapshot().notice;
  ok(!!nFail && nFail.kind === 'failed',
    '★ 上次更新失败**必须**报出来（不报的话用户以为更新成功了，其实还在用旧版）');
  ok(/校验失败/.test(nFail.text), '失败提示带上原始原因', nFail.text);
  ok(/apply-1\.2\.0\.log/.test(nFail.text), '失败提示指出去哪看日志', nFail.text);

  /* ---- C. staged 恢复 / 清理 ---- */
  const stageDir3 = path.join(UPD3, '1.2.0');
  fs.mkdirSync(path.join(stageDir3, 'files'), { recursive: true });
  fs.writeFileSync(path.join(stageDir3, 'apply.json'), JSON.stringify({ schema: 1, to: '1.2.0' }), 'utf8');
  writeState({ state: 'staged', to: '1.2.0', from: '1.1.1', at: 'T4' });
  const sResume = mkSvc({ programDir: P3 });
  sResume.svc.boot();
  const rs = sResume.svc.snapshot();
  ok(rs.status === 'staged' && rs.canApply === true,
    '★ 上次下好了但没重启 → 恢复成"重启即可更新"（不让用户白下 160 MB）');
  ok(rs.latest === '1.2.0', '恢复出的目标版本正确', rs.latest);
  ok(rs.dir === UPD3, '快照里的更新目录就是程序目录下的 .update', rs.dir);
  ok(/上次已下好/.test(rs.reason), '恢复时的说明是人话', rs.reason);

  // 残留：暂存目标是**更老**的版本（比如用户手动换了回旧版）→ 该清掉
  const staleDir = path.join(UPD3, '1.0.0');
  fs.mkdirSync(path.join(staleDir, 'files'), { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'apply.json'), '{"to":"1.0.0"}', 'utf8');
  writeState({ state: 'staged', to: '1.0.0', from: '0.9', at: 'T5' });
  const sStale = mkSvc({ programDir: P3 });
  const br = sStale.svc.boot();
  ok(br.discarded === '1.0.0', '暂存目标是**更老**的版本 → 判为残留');
  ok(!fs.existsSync(staleDir), '★ 残留暂存区被清掉（不把上百 MB 白留在用户盘上）');
  ok(fs.existsSync(stageDir3), '而"比本机新"的那份暂存区留着没动（那是可用的）');
  ok(!fs.existsSync(path.join(UPD3, 'state.json')), '残留的 state.json 一起清掉（否则每次启动都判一遍）');

  /* ---- D. 检查的各条失败路径 ---- */
  const feedThrow = (msg, status) => async () => {
    const e = new Error(msg);
    if (status) e.status = status;
    throw e;
  };
  const s404 = mkSvc({ programDir: P3, getBuffer: feedThrow('HTTP 404', 404) });
  const r404 = await s404.svc.check({ silent: true });
  const s404s = s404.svc.snapshot();
  ok(r404.ok === true && r404.available === false, '★ 更新源还没有清单（404）不算错误');
  ok(s404s.status === 'uptodate' && /还没有发布更新清单/.test(s404s.reason),
    '404 落到"已是最新"并给出人话原因（不然更新器刚上线，用户一启动就看到红报错）');

  const sNet = mkSvc({ programDir: P3, getBuffer: feedThrow('getaddrinfo ENOTFOUND github.com') });
  const rNet = await sNet.svc.check();
  ok(rNet.ok === false && /ENOTFOUND/.test(rNet.reason), '网络异常 → 失败并带上原始原因', rNet.reason);
  ok(sNet.svc.snapshot().status === 'failed', '网络异常后状态 = failed（界面能看到"失败"而不是一直转）');

  const sBadJson = mkSvc({ programDir: P3, getBuffer: async () => Buffer.from('<html>不是 JSON</html>') });
  const rBadJson = await sBadJson.svc.check();
  ok(rBadJson.ok === false && /合法 JSON/.test(rBadJson.reason), '清单不是 JSON → 明确报错', rBadJson.reason);

  const hang = () => new Promise(() => { /* 永远不返回 */ });
  const sHang = mkSvc({ programDir: P3, getBuffer: hang });
  const rHang = await sHang.svc.check({ timeoutMs: 40 });
  ok(rHang.ok === false && /检查超时/.test(rHang.reason), '★ 更新源不响应 → 超时兜住（不会永远停在"正在检查"）',
    rHang.reason);
  ok(sHang.svc.snapshot().status === 'failed' && sHang.svc.snapshot().busy === false,
    '超时后不再显示"进行中"');

  const sBadBase = mkSvc({ programDir: P3, getBuffer: hang, settings: { updateBase: 'ftp://mirror' } });
  const rBadBase = await sBadBase.svc.check();
  ok(rBadBase.ok === false && /http\(s\)/.test(rBadBase.reason), '★ 更新源填错直接明说，不静默回落成默认源',
    rBadBase.reason);
  const bb = sBadBase.svc.snapshot();
  ok(bb.status === 'failed' && bb.base === '' && !!bb.baseError, '快照里两处都如实反映（base 空 + baseError 有值）');

  /* ---- E. 全量路径端到端（真 zip，离线假更新源）---- */
  const fx = probeFx.makeFixture(path.join(TMP, 'updfx'), '1.2.0');
  const rawTransport = probeFx.transport(fx, { slow: false });
  const hits = [];
  const sFull = mkSvc({
    programDir: fx.progDir,
    getBuffer: (u, o) => { hits.push(u); return rawTransport(u, o); },
  });
  sFull.svc.boot();
  const f1 = await sFull.svc.check({ silent: true });
  ok(f1.ok === true && f1.available === true && f1.version === '1.2.0', '检查到新版本 1.2.0（夹具）', f1.reason);
  const fs1 = sFull.svc.snapshot();
  ok(fs1.status === 'available' && fs1.canDownload === true && fs1.canApply === false,
    '状态 = 可下载；此时"重启并更新"还不该出现（还没下）');
  ok(!!fs1.plan && fs1.plan.mode === 'full' && fs1.plan.size === fx.zipBuf.length,
    '方案 = 完整包，大小取自清单');
  ok(fs1.base === updater.DEFAULT_BASE, '快照里的更新源是默认 GitHub（设置里留空）');
  ok(fs1.supported === true && fs1.autoUpdate === true, '快照如实反映"支持自更新 + 自动检查开着"');

  const f2 = await sFull.svc.download();
  ok(f2.ok === true && f2.staged === true && f2.mode === 'full', '★ 下载 + 暂存走通（全量）', f2.reason || '');
  const fs2 = sFull.svc.snapshot();
  ok(fs2.status === 'staged' && fs2.canApply === true && fs2.canDownload === false,
    '状态 = 已就绪，「重启并更新」这时才出现');
  ok(/重启/.test(fs2.reason), '就绪的说明写清了下一步是重启', fs2.reason);
  ok(fs2.progress === null, '下载完成后进度被清空（不留在界面上）');

  const ajFull = readJsonIf(path.join(fx.progDir, '.update', '1.2.0', 'apply.json'));
  ok(!!ajFull && ajFull.mode === 'full' && ajFull.restart === true,
    'apply.json 记了 full，且要求助手换完把自己拉起来');
  ok(!!ajFull && ajFull.writes.length === 2,
    `只摊了真正变了的 2 个文件（实际 ${ajFull ? ajFull.writes.length : '?'}）`);
  ok(!!ajFull && ajFull.deletes.length === 0, '全量路径 deletes 恒为空（不认识的本机文件绝不删）');
  ok(!!ajFull && JSON.stringify(ajFull.protectedTop) === JSON.stringify(datadir.PROTECTED_TOP),
    '受保护名单来自 datadir（编排层没有另写一份）');
  ok(fs.readFileSync(path.join(fx.progDir, 'data', 'config.json'), 'utf8').includes('用户数据'),
    '★ 整条更新流程没碰用户的 data/');

  ok(hits.some(u => /update\.json$/.test(u)), '去更新源取过 update.json');
  ok(hits.some(u => /\.zip$/.test(u)), '也取过绿色版 zip');
  ok(hits.length === 2, `整个"检查 + 下载"只发 2 次请求（实际 ${hits.length}）—— 不多余轮询`);

  const dlPushes = sFull.sent.filter(e => e.u && e.u.status === 'downloading');
  ok(dlPushes.length >= 1, '下载过程中推过状态（界面才有进度可显示）');
  ok(dlPushes.some(e => e.u.progress && e.u.progress.got > 0), '推的快照里带真实进度字节数');
  ok(dlPushes.some(e => e.u.progress && e.u.progress.pct !== null),
    '进度带百分比（不然进度条无从画）');
  ok(dlPushes.length <= 4, `★ 进度事件被节流（${dlPushes.length} 次推送；zip ${fx.zipBuf.length} 字节、切片 64 KiB）`);
  ok(sFull.sent.some(e => e.u && e.u.status === 'available'), '状态迁移经过 available（不是一步跳到 staged）');
  ok(!sFull.sent.some(e => e.ch === 'QUIT'), '★ 下载完**不会**自动退出重启 —— 动手必须等用户点');

  /* ---- F. 交接助手 ---- */
  // ★ 用一个共享的 order 记"谁先谁后"：必须先起助手、再退出自己 —— 顺序反了的话
  //   主进程一走，还没 spawn 的助手就再也没人起了，更新会永远停在"正在退出"。
  const order = [];
  const spawnCalls = [];
  // ★ 真助手起来第一件事就是往暂存区写 apply.log，主进程靠它判断"助手活了没有"。
  //   夹具必须照做，否则活体检查必然判失败（那反而是对的：没日志就是没活）。
  const fakeSpawn = (exe, args, opts) => {
    order.push('spawn');
    spawnCalls.push({ exe, args, opts, unrefed: false });
    const rec = spawnCalls[spawnCalls.length - 1];
    if (fakeSpawn.sayAlive !== false) {
      const plan = readJsonIf(path.join(fx.progDir, '.update', '1.2.0', 'apply.json'));
      try { fs.writeFileSync(path.join(plan.stageDir, 'apply.log'), '助手启动（夹具）\r\n'); } catch { /* noop */ }
    }
    return { pid: 4242, unref() { rec.unrefed = true; }, kill() { rec.killed = true; } };
  };

  // ① 什么都没暂存 → 必须拒绝，且**不能**空转一次退出
  const sEmpty = mkSvc({ programDir: P3, spawn: fakeSpawn, order });
  sEmpty.svc.boot();
  const applyIdle = await sEmpty.svc.applyAndRestart();
  ok(applyIdle.ok === false && /还没有下载好/.test(applyIdle.reason),
    '★ 没暂存就点"重启并更新" → 拒绝（绝不空转一次"退出→什么都没发生"）', applyIdle.reason);
  ok(spawnCalls.length === 0, '被拒绝时不会去起助手进程');
  ok(!sEmpty.sent.some(e => e.ch === 'QUIT'), '被拒绝时不会退出程序');

  // ② 有暂存（上一步全量下载留下的 state.json 还在）→ 真的交接
  const sApply = mkSvc({ programDir: fx.progDir, spawn: fakeSpawn, order });
  ok(sApply.svc.boot().resumed === '1.2.0', '（前置）这份暂存区能被恢复成"已就绪"');
  const applyOk = await sApply.svc.applyAndRestart();
  ok(applyOk.ok === true && applyOk.helperPid === 4242, '★ 有暂存时交接成功并拿到助手 pid', applyOk.reason || '');
  ok(spawnCalls.length === 1, '正好起了一个助手进程（不多不少）');
  const sc = spawnCalls[0];
  ok(/cmd\.exe$/i.test(sc.exe),
    '★ 用**绝对路径**起 cmd 当下"中间父母"（PowerShell 一旦成孤儿就会被结束）', sc.exe);
  // ★★ 1.4.0 真事故的反向守卫：detached 会让 libuv 带上 DETACHED_PROCESS，
  //    powershell.exe 在没有控制台的形态下**一行脚本都不执行就 exit 0** →
  //    「点了重启并更新 → 程序关掉 → 什么都没发生」。
  ok(sc.opts && sc.opts.detached !== true && sc.opts.stdio === 'ignore' && sc.opts.windowsHide === true,
    '★ 起助手**不许**用 detached（会让 PowerShell 静默不执行）+ 忽略 stdio + 隐藏窗口',
    JSON.stringify(sc.opts));
  // ★★ cmd 的 /c 引号规矩与 CRT 的 \" 转义不是一回事：必须整条命令行自己拼 + verbatim
  ok(sc.opts.windowsVerbatimArguments === true,
    '★ windowsVerbatimArguments：命令行整条自己拼（交给 Node 用 \\" 转义会得到一个跑不起来的命令行）');
  ok(sc.unrefed === true, '★ 调了 unref()（否则主进程会等它，退出就卡住）');

  const cmdLine = String(sc.args[sc.args.length - 1]);
  ok(/^\/c ""/.test(cmdLine) && /""$/.test(cmdLine),
    '★ 命令行按 cmd 的规矩用 /c ""…"" 包起来', cmdLine.slice(0, 46) + '…');
  ok(/powershell\.exe"/i.test(cmdLine), '命令行里的 PowerShell 是绝对路径且加了引号');
  ok(cmdLine.includes('-NoProfile') && cmdLine.includes('-NonInteractive'),
    '离线、非交互地跑（不加载用户 profile，不会卡在提示上）');
  ok(/-File "[^"]*apply\.ps1"/.test(cmdLine),
    '★ 脚本走 -File（cmd 命令行 8191 字符上限塞不进 -EncodedCommand 那 13 KB base64）');
  ok(!cmdLine.includes('-EncodedCommand'), '不再用 -EncodedCommand（塞不进 cmd /c）');

  // 落盘的助手脚本：带 BOM（PowerShell 5.1 认 BOM 才按 UTF-8 解析 → 中文路径不会废）
  const aj2 = readJsonIf(path.join(fx.progDir, '.update', '1.2.0', 'apply.json'));
  const ps1Path = path.join(aj2.stageDir, 'apply.ps1');
  ok(fs.existsSync(ps1Path), '助手脚本落成暂存目录里的 apply.ps1（更新成功后随暂存区一起删）');
  const ps1Raw = fs.existsSync(ps1Path) ? fs.readFileSync(ps1Path) : Buffer.alloc(0);
  ok(ps1Raw.length > 3 && ps1Raw[0] === 0xEF && ps1Raw[1] === 0xBB && ps1Raw[2] === 0xBF,
    '★ apply.ps1 以 UTF-8 BOM 开头（不带 BOM 的话 PowerShell 5.1 会按本地代码页解释中文路径）');
  const helperScript = ps1Raw.subarray(3).toString('utf8');
  ok(helperScript.length > 500 && /Assert-Safe/.test(helperScript),
    '★ 助手脚本是完整的那段（守卫、换文件、自检都在）');
  ok(helperScript.includes("'" + fx.progDir + "'"), '助手脚本里带上了真实程序目录');
  ok(helperScript.includes('$restart = $true'), '★ 交接时强制要求"换完把我拉起来"（不是照抄 apply.json）');
  ok(datadir.PROTECTED_TOP.every(p => helperScript.includes(`'${p}'`)),
    '★ 受保护名单由主进程从 datadir 注入到助手脚本里（不是助手自己硬编码）');
  ok(/Move-Item -LiteralPath \$p\.Tmp/.test(helperScript), '用原子 Move 换文件（不留半截 exe）');
  ok(/try \{ Start-Process -FilePath \$appExe \}/.test(helperScript),
    '★ 「拉不起来新版」被单独兜住：文件已经换好了，不能因此谎报更新失败');
  // 退出是延后 300 ms 的（留给渲染层把"正在整理更新…"画出来），所以要等一等
  await new Promise(r => setTimeout(r, 600));
  ok(sApply.sent.some(e => e.ch === 'QUIT'), '交接之后确实退出了自己');
  ok(order.join(',') === 'spawn,quit',
    `★ 顺序是「先起助手，再退出自己」（实际 ${order.join(' → ') || '什么都没发生'}）`);

  // ③ 助手起不来（apply.log 一直没出现）→ 必须**放弃退出**并把原因说出来。
  //    这是 1.4.0 那个 Bug 的兜底：再也不能出现"程序关掉、什么都没发生、重开还是旧版"。
  //    now 注入成"每问一次就跳 5 秒"，这样 4 秒的等待窗口不用真等 4 秒。
  fakeSpawn.sayAlive = false;
  let fakeT = 0;
  const sNoHelper = mkSvc({
    programDir: fx.progDir, spawn: fakeSpawn, order,
    now: () => (fakeT += 5000),
  });
  sNoHelper.svc.boot();
  const applyDead = await sNoHelper.svc.applyAndRestart();
  ok(applyDead.ok === false && /助手没能启动/.test(applyDead.reason),
    '★★ 助手没报活 → 拒绝退出（否则就是"点了更新、程序关掉、什么都没发生"）', applyDead.reason);
  ok(!sNoHelper.sent.some(e => e.ch === 'QUIT'), '★★ 助手没起来时绝不退出程序');
  ok(spawnCalls[spawnCalls.length - 1].killed === true, '助手没起来就把它收掉（不留野进程）');
  ok(sNoHelper.svc.snapshot().status === 'staged', '状态仍是"已就绪"（能再点一次，不用重新下载）');
  fakeSpawn.sayAlive = true;

  /* ---- G. 差量路径（真补丁包）---- */
  const dOldExe = Buffer.from('OLD-EXE-'.repeat(400));
  const dNewExe = Buffer.from(dOldExe); dNewExe.write('NEW', 120, 'utf8');
  const dPak = Buffer.from('NEW-PAK-CONTENT');
  const made2 = vc.makeDirPatch(
    [{ path: 'QuickLaunch.exe', data: dOldExe }],
    [{ path: 'QuickLaunch.exe', data: dNewExe }, { path: 'locales/new.pak', data: dPak }]);
  const P4 = path.join(TMP, 'prog4');
  const putP4 = (rel, content) => {
    const p = path.join(P4, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  putP4('QuickLaunch.exe', dOldExe);
  const deltaMan = mkUpd({
    version: '1.3.0',
    full: { asset: 'QuickLaunch-Green-1.3.0.zip', size: made2.pack.length * 100, sha256: 'b'.repeat(64) },
    files: [
      { path: 'QuickLaunch.exe', size: dNewExe.length, sha256: vc.sha256hex(dNewExe) },
      { path: 'locales/new.pak', size: dPak.length, sha256: vc.sha256hex(dPak) },
    ],
    patches: [{
      from: '1.1.1', asset: 'QuickLaunch-Delta-1.1.1-to-1.3.0.bin',
      size: made2.pack.length, sha256: vc.sha256hex(made2.pack), plan: made2.manifest,
    }],
  });
  const dHits = [];
  const sDelta = mkSvc({
    programDir: P4, getBuffer: (u, o) => {
      dHits.push(u);
      const body = /update\.json$/.test(u)
        ? Buffer.from(JSON.stringify(deltaMan), 'utf8')
        : made2.pack;
      if (o && o.destPath) { fs.writeFileSync(o.destPath, body); return { path: o.destPath, size: body.length, total: body.length }; }
      return body;
    },
  });
  sDelta.svc.boot();
  const d1 = await sDelta.svc.check({ silent: true });
  ok(d1.available === true && d1.plan.mode === 'delta',
    '★ 有对应本机版本的差量且占比够小 → 选增量（用户要的"智能识别"）', d1.plan && d1.plan.reason);
  const dSnap1 = sDelta.svc.snapshot();
  ok(!!dSnap1.plan && dSnap1.plan.mode === 'delta', '快照把方案报成增量（界面才知道要下的是补丁包）');
  ok(dSnap1.plan.size === made2.pack.length, '大小取自补丁包（差量只有几十 KB 时不能显示成 160 MB）');

  const d2 = await sDelta.svc.download();
  ok(d2.ok === true && d2.staged === true && d2.mode === 'delta', '★ 差量路径：下载 + 还原 + 暂存走通', d2.reason || '');
  const ajDelta = readJsonIf(path.join(P4, '.update', '1.3.0', 'apply.json'));
  ok(!!ajDelta && ajDelta.mode === 'delta', 'apply.json 记的是 delta 模式');
  const stgExe2 = readIf(path.join(P4, '.update', '1.3.0', 'files', 'QuickLaunch.exe'));
  ok(!!stgExe2 && stgExe2.equals(dNewExe), '★ 暂存的 exe 是补丁真还原出来的新版（逐字节等于目标）');
  ok(dHits.some(u => /\.bin$/.test(u)) && !dHits.some(u => /\.zip$/.test(u)),
    '★ 走增量时下的是补丁包，**没有**去下 160 MB 的全量 zip');
  ok(dHits.length === 2, `差量路径同样只发 2 次请求（实际 ${dHits.length}）`);

  // 夹在中间的：download 之前不能下
  const sEarly = mkSvc({ programDir: P4, getBuffer: async () => Buffer.from('{}') });
  const eDl = await sEarly.svc.download();
  ok(eDl.ok === false && /先检查更新/.test(eDl.reason), '还没检查就点下载 → 明确拒绝并告诉他先检查', eDl.reason);

  // 下载中途失败 → 落到 failed，且**不**留下半截
  // ★ 先把上一次成功暂存留下的 .update 清掉，否则"没有 apply.json"这条断言是在
  //   看别人的产物（第一次写这条时正是这么假绿的）。
  const stage4 = path.join(P4, '.update');
  fs.rmSync(stage4, { recursive: true, force: true });
  const sDlFail = mkSvc({
    programDir: P4,
    getBuffer: async (u, o) => {
      if (/update\.json$/.test(u)) return Buffer.from(JSON.stringify(deltaMan), 'utf8');
      throw new Error('ECONNRESET');
    },
  });
  sDlFail.svc.boot();
  await sDlFail.svc.check({ silent: true });
  const fDl = await sDlFail.svc.download();
  ok(fDl.ok === false && /ECONNRESET/.test(fDl.reason), '补丁包下载失败 → 失败并带上原始原因', fDl.reason);
  ok(sDlFail.svc.snapshot().status === 'failed', '下载失败后状态 = failed');
  ok(!fs.existsSync(path.join(stage4, '1.3.0', 'apply.json')),
    '★ 下载失败**不留** apply.json（否则下次启动会把它当成"已下好可重启"，换出一份半残）');
  ok(!fs.existsSync(path.join(stage4, 'state.json')),
    '★ 下载失败也不写 state.json（不然下次启动会"恢复"出一个根本不存在的暂存）');
  ok(!fs.existsSync(path.join(stage4, '1.3.0', 'QuickLaunch-Delta-1.1.1-to-1.3.0.bin')),
    '失败后没留下半截的补丁包');

  // 补丁被篡改 → 也要拒绝
  const sTamper = mkSvc({
    programDir: P4,
    getBuffer: async (u, o) => {
      if (/update\.json$/.test(u)) return Buffer.from(JSON.stringify(deltaMan), 'utf8');
      const bad = Buffer.from(made2.pack);
      bad[20] ^= 0xff;
      if (o && o.destPath) { fs.writeFileSync(o.destPath, bad); return { path: o.destPath, size: bad.length, total: bad.length }; }
      return bad;
    },
  });
  sTamper.svc.boot();
  await sTamper.svc.check({ silent: true });
  const fTam = await sTamper.svc.download();
  ok(fTam.ok === false && /sha256/.test(fTam.reason), '★ 补丁包被篡改 → 下载阶段就拦住', fTam.reason);

  /* ---- H. 快照自身的诚实性 ---- */
  const sU = mkSvc({ programDir: P3, form: 'dev' });
  sU.svc.boot();
  ok(sU.svc.snapshot().supported === false, '开发模式不支持自更新');
  ok(sU.svc.canSelfUpdate().ok === false, 'canSelfUpdate 与快照口径一致');
  const sIdle = mkSvc({ programDir: P3, settings: { autoUpdate: false } });
  sIdle.svc.boot();
  ok(sIdle.svc.snapshot().autoUpdate === false, '设置里关掉自动检查 → 快照如实反映');
  // 每个状态都得有人话，界面与诊断信息都直接用 statusText
  const svcStates = Object.values(sU.svc.STATE);
  ok(svcStates.every(s => typeof sU.svc.STATE_TXT[s] === 'string' && sU.svc.STATE_TXT[s].length > 0),
    `${svcStates.length} 个状态每个都有人话文案（界面与诊断信息直接用 statusText）`);

  /* -------------------------------- 智能分类（v1.7.0） */
  section('智能分类：引擎 / 云端表 / 一键整理');
  {
    const cls = require('../src/lib/classify');

    // —— 内置表与云端表同构，parseRules 归一化 ——
    const builtin = cls.builtinRules();
    ok(!!builtin && Array.isArray(builtin.rules) && builtin.rules.length >= 6,
      `内置兜底表非空（${builtin.rules.length} 类），离线永远可用`);
    ok(builtin.rules.every(r => r.group && Array.isArray(r.match) && r.match.length > 0),
      '内置表结构合法（每组有 group + 非空 match）');
    const cloud = cls.parseRules(JSON.stringify({ schema: 1, version: 3, rules: [{ group: '游戏', icon: '🎮', match: ['steam'] }] }));
    ok(!!cloud && cloud.version === 3 && cloud.rules[0].match[0] === 'steam', '云端表解析成功');
    ok(cls.parseRules('not json') === null, '坏 JSON → null');
    ok(cls.parseRules('{}') === null, '缺 rules → null');
    ok(cls.parseRules('{"rules":[]}') === null, '空 rules → null');
    ok(cls.parseRules('{"rules":[{"group":" ","match":["x"]}]}') === null, '空 group → null');

    // —— 类型规则：与路径无关，最确定 ——
    ok(cls.classifyItem({ type: 'url', path: 'https://a.b/' }, builtin).name === '网站', '网址 → 网站');
    ok(cls.classifyItem({ type: 'folder', path: 'D:\\x' }, builtin).name === '文件与目录', '文件夹 → 文件与目录');
    ok(cls.classifyItem({ type: 'script', path: 'a.bat' }, builtin).name === '开发', '脚本 → 开发');

    // —— 文档扩展名：txt/ini/word/markdown/pdf 归「文本文档」（v1.7.1）——
    ok(cls.classifyItem({ type: 'file', path: 'D:\\notes\\备忘.txt' }, builtin).name === '文本文档', '.txt → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'C:\\Windows\\win.ini' }, builtin).name === '文本文档', '.ini → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\报告.docx' }, builtin).name === '文本文档', '.docx → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\readme.md' }, builtin).name === '文本文档', '.md → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\手册.pdf' }, builtin).name === '文本文档', '.pdf → 文本文档');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\doc\\a.doc' }, builtin).name === '文本文档', '★ .lnk 解析出的 .doc 也归文档（不限定 type=file）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Steam\\steamapps\\x.exe' }, builtin).name === '游戏', '★ .exe 不被文档扩展名误判');
    ok(cls.classifyItem({ type: 'file', path: 'C:\\Tools\\random.exe' }, builtin) === null, '★ 无扩展名/未知扩展名不猜（random.exe 不在文档表也不在关键词表）');

    // —— 办公/数据/标记格式也归「文本文档」（v1.7.2）——
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\config.xml' }, builtin).name === '文本文档', '.xml → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\data.json' }, builtin).name === '文本文档', '.json → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\code\\script.lua' }, builtin).name === '文本文档', '.lua → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\报表.xlsx' }, builtin).name === '文本文档', '.xlsx → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\报表.xls' }, builtin).name === '文本文档', '.xls → 文本文档');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\演示.pptx' }, builtin).name === '文本文档', '.pptx → 文本文档');

    // —— 易语言源文件（v2.0.0 起归「开发」，不再单独成组）——
    ok(cls.classifyItem({ type: 'file', path: 'D:\\易语言\\主程序.e' }, builtin).name === '开发', '.e → 开发');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\易语言\\模块.ec' }, builtin).name === '开发', '.ec → 开发');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\易语言\\主程序.e' }, builtin).name === '开发', '★ .lnk 解析出的 .e 也归开发（不限定 type）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\易语言\\易语言.exe' }, builtin).name === '开发', '★ 易语言 exe（路径含「易语言」）→ 开发（v2.0.4）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files (x86)\\e\\Ve.exe' }, builtin).name === '开发', '★ 易语言主程序 Ve.exe（安装目录叫 e，路径无「易语言」）→ 开发（v2.0.5）');
    ok(cls.classifyItem({ type: 'app', path: 'Ve.exe' }, builtin).name === '开发', '★ 裸 Ve.exe → 开发（精确 basename，不子串）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files (x86)\\e\\e.exe' }, builtin).name === '开发', '★ 易语言标准版 e.exe → 开发');
    ok(cls.classifyItem({ type: 'file', path: 'D:\\doc\\readme.epub' }, builtin).name === '文本文档', '★ .epub 不被 .e 误判（endsWith 精确到扩展名）');

    // —— 系统目录 / 管理单元 ——
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Windows\\System32\\mstsc.exe' }, builtin).name === '系统工具', 'System32 → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\x\\devmgmt.msc' }, builtin).name === '系统工具', '.msc → 系统工具');

    // —— Windows 自带工具按「裸命令名」认（v2.0.2）：没有路径也能认到，别被整理成「软件」 ——
    ok(cls.classifyItem({ type: 'app', path: 'taskmgr.exe' }, builtin).name === '系统工具', '裸 taskmgr.exe → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'regedit.exe' }, builtin).name === '系统工具', '裸 regedit.exe → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'calc.exe' }, builtin).name === '系统工具', '裸 calc.exe → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'notepad.exe' }, builtin).name === '系统工具', '裸 notepad.exe → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'cmd.exe' }, builtin).name === '系统工具', '裸 cmd.exe → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'powershell.exe' }, builtin).name === '系统工具', '裸 powershell.exe → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'control.exe' }, builtin).name === '系统工具', '裸 control.exe → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\任意目录\\regedit.exe' }, builtin).name === '系统工具', '★ 任意目录下的 regedit.exe 也认（按 basename）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Windows\\System32\\notepad.exe' }, builtin).name === '系统工具', '★ 完整 System32 路径 + basename 双重命中仍是系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\tools\\mycalc.exe' }, builtin).name === '软件', '★ mycalc.exe 不是精确名，不误判（basename 精确匹配，不子串）');

    // —— 关键词表：按路径子串，顺序即优先级 ——
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\x.exe' }, builtin).name === '游戏', 'steamapps → 游戏');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Microsoft VS Code\\Code.exe' }, builtin).name === '开发', 'vs code → 开发');
    ok(cls.classifyItem({ type: 'app', path: 'python.exe' }, builtin).name === '开发', '★ 裸 python.exe → 开发（v2.0.3，不再落软件）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Python311\\python.exe' }, builtin).name === '开发', '★ 带路径 python.exe → 开发');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\WorkBuddy\\WorkBuddy.exe' }, builtin).name === '开发', '★ WorkBuddy → 开发（v2.0.6）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files (x86)\\按键精灵\\按键精灵2014.exe' }, builtin).name === '开发', '★ 按键精灵 → 开发（v2.0.6）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Adobe\\Photoshop.exe' }, builtin).name === '设计', 'adobe → 设计');

    // —— 下载分组：下载器 + 云盘（v1.7.3），排在「社交」之前防止被 tencent 抢 ——
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files (x86)\\Thunder Network\\Thunder\\Thunder.exe' }, builtin).name === '下载', '迅雷 → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\Internet Download Manager\\IDMan.exe' }, builtin).name === '下载', 'IDM → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\qBittorrent\\qbittorrent.exe' }, builtin).name === '下载', 'qBittorrent → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\BaiduNetdisk\\BaiduNetdisk.exe' }, builtin).name === '下载', '百度网盘 → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\AliyunDrive\\AliyunDrive.exe' }, builtin).name === '下载', '阿里云盘 → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files (x86)\\Tencent\\Weiyun\\Weiyun.exe' }, builtin).name === '下载', '★ 腾讯微云 → 下载（不被「社交」的 tencent 抢）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files (x86)\\Tencent\\QQ\\QQ.exe' }, builtin).name === '社交', '★ QQ 仍归社交（tencent 未被下载抢占）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\Mozilla Thunderbird\\thunderbird.exe' }, builtin).name === '软件', '★ Thunderbird 不被「迅雷」误判（\\thunder\\ 目录边界）→ 拿不准落软件');

    // —— 影音播放器 + 视频下载器补漏（v1.7.5）——
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\MPC-BE x64\\mpc-be64.exe' }, builtin).name === '媒体', 'MPC-BE → 媒体（影音）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\Github\\mpv-lazy\\mpv.exe' }, builtin).name === '媒体', '★ mpv-lazy → 媒体（\\mpv\\ 边界漏了 mpv-lazy）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\BiliDown\\BiliDown.exe' }, builtin).name === '下载', 'bilidown → 下载');

    // —— 泛化特征词（v1.8.0）：一个词覆盖一类，不再逐个精确项目名 ——
    ok(builtin.rules.some(r => r.group === 'AI'), '★ 内置表新增「AI」分组（llama/gpt/whisper…）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\Github\\ffmpeg\\ffmpeg.exe' }, builtin).name === '媒体', 'ffmpeg → 媒体（泛化词）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\Github\\HandBrake\\HandBrake.exe' }, builtin).name === '媒体', 'handbrake → 媒体（泛化词）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\Github\\KS-Downloader\\KS-Downloader.exe' }, builtin).name === '下载', '★ downloader → 下载（任何 *downloader 都归下载）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\Github\\llama\\llama-server.exe' }, builtin).name === 'AI', 'llama → AI');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\Github\\Umi-OCR\\Umi-OCR.exe' }, builtin).name === '办公', '★ ocr → 办公（Umi-OCR 这类自编译 OCR 也能命中）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Blender\\blender.exe' }, builtin).name === '设计', '★ blender（不再要求 "blender foundation" 全名）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Microsoft Office\\WINWORD.EXE' }, builtin).name === '办公', '★ office → 办公（不再要求 "microsoft office" 全名）');

    // —— 系统工具只靠路径，不靠关键词（v2.0.1）：第三方监控/清理/投屏工具是「软件」 ——
    ok(!builtin.rules.some(r => r.group === '系统工具'), '★ 内置表不再有「系统工具」关键词组（cleaner/monitor/scrcpy 已删）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Users\\QZRS\\Desktop\\Process Monitor 4.0.exe' }, builtin).name === '工具', '★ Process Monitor → 工具（第三方小工具，仍不是系统工具）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\GitHub\\LiteMonitor_v1.3.0-win-x64\\LiteMonitor.exe' }, builtin).name === '软件', 'LiteMonitor → 软件（表里没有它，不硬猜）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\233\\GitHub\\QtScrcpy-win-x64\\QtScrcpy.exe' }, builtin).name === '工具', '★ QtScrcpy → 工具（投屏工具，仍不是系统工具）');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\TrafficMonitor\\TrafficMonitor.exe' }, builtin).name === '工具', '★ TrafficMonitor → 工具（网速监控，仍不是系统工具）');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Windows\\System32\\taskmgr.exe' }, builtin).name === '系统工具', '★ taskmgr（System32）仍是系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Windows\\System32\\regedit.exe' }, builtin).name === '系统工具', '★ regedit（System32）仍是系统工具');

    // —— v2.0.19：Windows 开始菜单的系统文件夹 → 系统工具 ——
    // 这些项是 .lnk：path 指向 Start Menu（不是 System32），basename 又是
    // 「Calculator.lnk」「Task Manager.lnk」（不是 calc.exe / taskmgr.exe）→ 前两条路径规则都认不到，
    // 几十个 Windows 自带工具被一键整理成「软件」（本机实测 48 个）。
    const SM = n => `C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\${n}`;
    ok(cls.classifyItem({ type: 'app', path: SM('Accessories\\Calculator.lnk') }, builtin).name === '系统工具',
      '★ 附件里的 Calculator.lnk → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: SM('System Tools\\Task Manager.lnk') }, builtin).name === '系统工具',
      '★ 系统工具文件夹里的 Task Manager.lnk → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: SM('Administrative Tools\\Event Viewer.lnk') }, builtin).name === '系统工具',
      '管理工具里的 Event Viewer → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: SM('Accessories\\System Tools\\Character Map.lnk') }, builtin).name === '系统工具',
      '★ 嵌套一层（附件\\系统工具）也认');
    ok(cls.classifyItem({ type: 'app', path: SM('Accessibility\\Narrator.lnk') }, builtin).name === '系统工具', '轻松使用 → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: SM('Windows PowerShell\\Windows PowerShell.lnk') }, builtin).name === '系统工具', 'Windows PowerShell 文件夹 → 系统工具');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\我的软件\\工具集.lnk' }, builtin).name === '软件',
      '★ 自己的开始菜单文件夹不误判（只认 Windows 那几个固定文件夹名）');
    ok(cls.SYS_MENU_DIR instanceof RegExp, 'SYS_MENU_DIR 是**路径**规则（系统工具永不设关键词）');

    // —— v2.0.19：新增「工具」分组（第三方实用工具）+ 照用户真实软件补的词 ——
    ok(builtin.rules.some(r => r.group === '工具'), '★ 内置表新增「工具」分组（解压/监控/输入法/驱动/投屏/远程/网络）');
    const tool = p => cls.classifyItem({ type: 'app', path: p }, builtin).name;
    ok(tool('C:\\Program Files\\7-Zip\\7zFM.exe') === '工具', '7-Zip → 工具');
    ok(tool('D:\\Program Files\\Bandizip\\Bandizip.exe') === '工具', 'Bandizip → 工具');
    ok(tool('D:\\Program Files\\WizTree\\WizTree64.exe') === '工具', 'WizTree → 工具');
    ok(tool('C:\\Program Files\\Everything\\Everything.exe') === '工具', '★ Everything → 工具（用 \\everything\\ 目录边界，怕被当子串）');
    ok(tool('D:\\Program Files\\Rime\\weasel-0.17.4\\WeaselServer.exe') === '工具', '★ 小狼毫（Rime/weasel）→ 工具');
    ok(tool('C:\\Program Files\\Huorong\\Sysdiag\\bin\\HipsMain.exe') === '工具', '火绒 → 工具');
    ok(tool('D:\\Program Files\\Clash Verge\\clash-verge.exe') === '工具', 'Clash → 工具');
    ok(tool('C:\\Program Files\\Moonlight Game Streaming\\Moonlight.exe') === '工具', 'Moonlight 串流 → 工具');
    ok(tool('D:\\Program Files\\AdGuard\\Adguard.Launcher.exe') === '工具', 'AdGuard → 工具');
    ok(tool('D:\\Program Files (x86)\\ASUS\\ArmouryDevice\\asus_framework.exe') === '工具', 'ASUS 外设驱动 → 工具');
    ok(tool('C:\\Program Files\\Custom\\EverythingElse\\premier.exe') === '软件', '★ EverythingElse 不命中（目录边界，不是子串）');

    // 其余分组按用户真实软件补词（都是泛化特征词，不写死版本号/项目名）
    ok(cls.classifyItem({ type: 'app', path: 'D:\\HRSoftstore\\Install\\kugouyinyue\\KuGou.exe' }, builtin).name === '媒体', '酷狗音乐 → 媒体');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\IQIYI Video\\LStyle\\QyClient.exe' }, builtin).name === '媒体', '爱奇艺 → 媒体');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe' }, builtin).name === '媒体', '★ obs-studio（带连字符）也能命中 → 媒体');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\bililive\\livehime\\livehime.exe' }, builtin).name === '媒体', 'B 站直播姬 → 媒体');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\Netease\\BaoMiHua\\BaoMiHua.exe' }, builtin).name === '媒体', '网易爆米花 → 媒体');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files (x86)\\Filmora\\Wondershare Filmora X.exe' }, builtin).name === '媒体', '万兴神剪手 → 媒体');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\123pan\\123pan.exe' }, builtin).name === '下载', '123 云盘 → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files (x86)\\mCloud\\mCloud.exe' }, builtin).name === '下载', '移动云盘 → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\VidJuice\\VidJuice UniTube\\VidJuice UniTube.exe' }, builtin).name === '下载', 'VidJuice → 下载');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\Rockstar Games\\Launcher\\LauncherPatcher.exe' }, builtin).name === '游戏', 'Rockstar 启动器 → 游戏');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files (x86)\\LDPlayer9\\dnplayer.exe' }, builtin).name === '游戏', '雷电模拟器 → 游戏');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files (x86)\\Qingfeng\\HeyboxDesktop\\小黑盒.exe' }, builtin).name === '游戏', '小黑盒 → 游戏');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\Heroic\\Heroic.exe' }, builtin).name === '游戏', 'Heroic → 游戏');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Users\\QZRS\\AppData\\Local\\GitHubDesktop\\GitHubDesktop.exe' }, builtin).name === '开发', 'GitHub Desktop → 开发');
    ok(cls.classifyItem({ type: 'app', path: SM('CMake\\CMake (cmake-gui).lnk') }, builtin).name === '开发', 'CMake → 开发');
    ok(cls.classifyItem({ type: 'app', path: SM('Windows Kits\\Windows Software Development Kit\\Documentation for Desktop Apps.lnk') }, builtin).name === '开发', 'Windows Kits → 开发');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Program Files\\Joplin\\Joplin.exe' }, builtin).name === '办公', 'Joplin 笔记 → 办公');
    ok(cls.classifyItem({ type: 'app', path: 'D:\\Program Files\\TeamSpeak 3\\ts3client_win64.exe' }, builtin).name === '社交', 'TeamSpeak → 社交');
    // ★ 「工具」排在最后：装在 Tools 目录下的游戏启动器仍该归「游戏」
    ok(tool('C:\\Program Files\\Steam\\Tools\\steam.exe') === '游戏', '★ 顺序正确：「游戏」比「工具」先命中');

    // —— ★ 内置表与仓库根的 classify.json 必须一字不差（改一处忘另一处 = 老客户端分错类）——
    const cloudParsed = cls.parseRules(fs.readFileSync(path.join(__dirname, '..', '..', 'classify.json'), 'utf8'));
    ok(!!cloudParsed, 'classify.json 能解析');
    ok(JSON.stringify(cloudParsed.rules) === JSON.stringify(builtin.rules),
      '★★ 内置表与 classify.json 完全一致（关键词一字不差）');

    // —— 拿不准一律不猜（落桶） ——    ok(cls.classifyItem(null, builtin) === null, 'null 项 → 不猜');
    ok(cls.classifyItem({ type: 'app', path: '' }, builtin) === null, '空路径 → 不猜');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Users\\me\\%APPDATA%\\x.exe' }, builtin) === null, '残留 %VAR% → 不猜');
    ok(cls.classifyItem({ type: 'app', path: 'C:\\Windows\\write.exe' }, builtin).name === '软件', '★ 普通 .exe 拿不准 → 落「软件」（v2.0.0 兜底）');

    // —— matchPath 容忍 / 与 \ 混写 ——
    ok(cls.matchPath('C:\\Steam\\x.exe', '\\steam\\') === true, '反斜杠关键词匹配');
    ok(cls.matchPath('c:/steam/x.exe', '\\steam\\') === true, '正斜杠路径 vs 反斜杠关键词');

    // —— computeMoves：只挪「确定的、且不在正确组的」；自定义组一律不碰 ——
    const groups = [
      { id: 'files', name: '文件与目录', items: [{ id: 'a1', name: '一个目录', type: 'folder', path: 'D:\\x' }] },
      { id: 'tools', name: '系统工具', items: [{ id: 'a2', name: '磁盘管理', type: 'app', path: 'C:\\Windows\\System32\\diskmgmt.msc' }] },
      { id: 'dev', name: '开发', items: [{ id: 'a3', name: 'VSCode', type: 'app', path: 'D:\\Microsoft VS Code\\Code.exe' }] },
      { id: 'dropped', name: '拖入的快捷方式', items: [
        { id: 'a4', name: '某游戏', type: 'app', path: 'C:\\Steam\\steamapps\\g.exe' },
        { id: 'a5', name: '没名字', type: 'app', path: 'C:\\Windows\\write.exe' },
      ] },
      { id: 'custom1', name: '我的收藏', items: [{ id: 'a6', name: '另一个游戏', type: 'app', path: 'C:\\Steam\\steamapps\\h.exe' }] },
    ];
    const moves = cls.computeMoves(groups, builtin);
    ok(moves.length === 2
      && moves.some(m => m.itemId === 'a4' && m.toName === '游戏')
      && moves.some(m => m.itemId === 'a5' && m.toName === '软件'),
      `挪「游戏」和「软件」各 1 项（实际 ${moves.length}），别的一律不动`);
    ok(!moves.some(m => m.itemId === 'a2' || m.itemId === 'a3'),
      '已在正确组（系统工具/开发）的不动');
    ok(!moves.some(m => m.itemId === 'a6'), '自定义组里的项不碰');

    // —— 扫描导入的「已安装软件」组（scanned）也要能一键整理（v2.0.12 修复：漏了它一个都分不了） ——
    const scannedG = [{ id: 'scanned', name: '已安装软件', items: [
      { id: 's1', name: 'Steam', type: 'app', path: 'C:\\Steam\\steam.exe' },
      { id: 's2', name: '微信', type: 'app', path: 'D:\\WeChat\\WeChat.exe' },
    ] }];
    const scannedMoves = cls.computeMoves(scannedG, builtin);
    ok(scannedMoves.length === 2
      && scannedMoves.some(m => m.itemId === 's1' && m.toName === '游戏')
      && scannedMoves.some(m => m.itemId === 's2' && m.toName === '社交'),
      `scanned（已安装软件）组也参与一键整理（实际 ${scannedMoves.length}）`);

    // —— 自动生成的组（auto 标记）算分类体系组，可被整理 ——
    const autoG = [{ id: 'g_auto', name: '游戏', auto: true, items: [{ id: 'b1', name: 'x', type: 'app', path: 'C:\\Steam\\x.exe' }] }];
    ok(cls.computeMoves(autoG, builtin).length === 0, 'auto 组里已在正确组 → 不动（auto 组不是自定义组）');

    // —— 主进程接线 ——
    const mainSrcC = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    ok(/raw\.githubusercontent\.com\/qzrsa\/QuickLaunch\/main\/classify\.json/.test(mainSrcC),
      '★ 云端分类表挂在仓库 main 分支（改表 push 即生效，不绑版本）');
    ok(/function loadClassifyRules/.test(mainSrcC) && /function refreshClassifyRules/.test(mainSrcC),
      '读缓存 + 后台拉取 各有一份实现');
    ok(/function writeConfigBackup\(cfg, tag = 'classify'\)/.test(mainSrcC)
      && /\$\{tag\}-\$\{stamp\}\.json/.test(mainSrcC)
      && /function writeClassifyBackup[\s\S]{0,120}writeConfigBackup\(cfg, 'classify'\)/.test(mainSrcC),
      '一键整理前先备份整份配置到 data/backup/classify-*（收纳共用一份实现，按 tag 分文件）');
    ok(/smartClassify !== false && !groupId/.test(mainSrcC),
      '★ 只在「没指定落点」时才智能分类（显式拖到分组/侧栏 = 有明确意图，不猜）');
    ok(/classify\.classifyItem\(created, classifyRules\)/.test(mainSrcC)
      && /store\.ensureGroupByName\(cfg, c\.name, c\.icon\)/.test(mainSrcC),
      '导入时逐项分类，目标组按名字找/建（默认组复用，不另起同名）');
    ok(/ipcMain\.handle\('ql:classify:all'/.test(mainSrcC)
      && /computeMoves\(cfg\.groups, classifyRules\)/.test(mainSrcC),
      '一键整理：computeMoves 纯函数规划，主进程只落地');
    ok(/if \(dryRun\) \{[\s\S]{0,200}ok: true, dryRun: true/.test(mainSrcC)
      && /moves: moves\.map\(m => \(\{ itemId: m\.itemId/.test(mainSrcC),
      '★ dryRun 只算不写盘，且返回逐项详情（渲染层勾选用）');
    ok(/Array\.isArray\(itemIds\)/.test(mainSrcC) && /keep\.has\(mv\.itemId\)/.test(mainSrcC),
      '★ 执行整理按 itemIds 过滤（只动勾选的项）');
    ok(/ipcMain\.handle\('ql:classify:list'/.test(mainSrcC)
      && /\^\(classify\|stash\|dedup\)-/.test(mainSrcC),
      '★ 主进程暴露快照列表 classify:list（整理 + 收纳 + 去重三类都列）');
    ok(/MAX_CONFIG_SNAPS/.test(mainSrcC) && /files\.slice\(MAX_CONFIG_SNAPS\)/.test(mainSrcC),
      '★ 配置快照（整理/收纳/去重）最多保留 10 份，超出删最旧（v2.0.5）');
    ok(/ipcMain\.handle\('ql:classify:undo'/.test(mainSrcC)
      && /\^\(classify\|stash\|dedup\)-/.test(mainSrcC)
      && /!p\.startsWith\(dir\)/.test(mainSrcC),
      '恢复只认 data/backup 下的 classify-* / stash-* / dedup-*，且必须在备份目录里，别的不放行');
    ok(/ipcMain\.handle\('ql:bg:pick'/.test(mainSrcC) && /toJPEG\(85\)/.test(mainSrcC),
      '★ 主进程选背景图：nativeImage 缩放 + 转 JPEG dataURL（v2.0.6）');

    // —— 设置默认值 + 分组落成 ——
    ok(store.defaultConfig().settings.smartClassify === true, '★ 智能分类默认开（拿不准仍落桶）');
    ok(store.defaultConfig().settings.bg === '' && store.defaultConfig().settings.bgBlur === 0,
      '★ 个性化默认：无背景图、模糊度 0（v2.0.6）');
    const tmpCfg = store.defaultConfig();
    const byName = store.ensureGroupByName(tmpCfg, '游戏', '🎮');
    ok(!!byName && byName.auto === true, '按名字新建的组带 auto 标记（一键整理认得它是分类体系组）');
    const again = store.ensureGroupByName(tmpCfg, '游戏', '🎮');
    ok(again === byName, '★ 按名字找组幂等（同名不重复建）');
    const devReuse = store.ensureGroupByName(tmpCfg, '开发', '💻');
    ok(devReuse.id === 'dev', '默认组「开发」被名字命中而复用，不另起同名组');

    // —— 默认组名固定 id：即使默认组缺失，也按固定 id 补建，绝不另起同名 auto 组 ——
    {
      const c2 = store.defaultConfig();
      c2.groups = c2.groups.filter(g => g.id !== 'apps');   // 造「软件」默认组缺失的老数据
      const soft = store.ensureGroupByName(c2, '软件', '🚀');
      ok(soft.id === 'apps' && soft.auto !== true,
        '「软件」命中默认组：apps 缺失也按固定 id 补建，不另起同名 auto 组');
      ok(c2.groups.filter(g => g.name === '软件').length === 1, '不会出现两个「软件」组');
    }

    // —— v2.0.0：网站改名 / 新增软件组 / 易语言合并 ——
    ok(store.buildGroups().find(g => g.id === 'web').name === '网站',
      '★ 默认分组「常用网站」已改名「网站」');
    ok(store.buildGroups().find(g => g.id === 'apps').name === '软件',
      '★ 新增空「软件」默认分组（app 拿不准的落点）');
    {
      const legacy = store.defaultConfig();
      legacy.groups = legacy.groups.map(g => Object.assign({}, g));
      legacy.groups.find(g => g.id === 'web').name = '常用网站';   // 造老配置：还叫旧名
      legacy.groups.push({ id: 'g_e', name: '易语言', icon: '🅴', items: [{ id: 'e1', name: '主程序', type: 'file', path: 'D:\\易语言\\主程序.e' }] });
      const mr = store.migrateGroups(legacy);
      ok(mr.changed === true && mr.renamed >= 1 && mr.merged === 1, '★ 迁移：常用网站改名 + 易语言并入开发');
      ok(legacy.groups.find(g => g.id === 'web').name === '网站', '迁移后 web 组叫「网站」');
      ok(!legacy.groups.some(g => g.name === '易语言'), '迁移后没有「易语言」组');
      ok(legacy.groups.find(g => g.id === 'dev').items.some(i => i.id === 'e1'), '易语言的项进了「开发」组');
      ok(store.migrateGroups(legacy).changed === false, '★ 迁移只跑一次（rev 开关，幂等）');

      // —— 合并同名默认组（rev 2）：两个「软件」组 → 一个 apps ——
      const dup = store.defaultConfig();
      dup.groups.push({ id: 'g_soft_auto', name: '软件', icon: '🚀', auto: true,
        items: [{ id: 's9', name: '某软件', type: 'app', path: 'D:\\x\\y.exe' }] });
      const dr = store.migrateGroups(dup);
      ok(dr.changed === true, '★ 迁移合并同名「软件」组（rev 2）');
      ok(dup.groups.filter(g => g.name === '软件').length === 1, '合并后只剩一个「软件」组');
      ok(dup.groups.find(g => g.id === 'apps').items.some(i => i.id === 's9'),
        '重复组的项并入了默认 apps 组');
    }

    // —— v2.0.20/v2.0.22：默认分组固定在侧栏最前（桌面收纳 → 系统工具 → 文件与目录）+ 系统工具中文化 ——
    {
      // ① 新装顺序：用户明确要求「桌面收纳放到系统工具上面」
      const ids = store.buildGroups().map(g => g.id);
      ok(ids.slice(0, 2).join(',') === 'tools,files',
        `★ 新装默认组顺序 = 系统工具 → 文件与目录（当前：${ids.slice(0, 3).join(' / ')}）`);
      ok(!ids.includes('stash'),
        '★★ 「桌面收纳」不是默认组 —— 没开启收纳就不该在侧栏占一格（用户要求「开启才显示」）');
      ok(store.TOP_ORDER.join(',') === 'stash,tools,files',
        '★ TOP_ORDER 单一来源（ensureGroupOrder / topSlotIndex 都读它），且收纳排最上');

      // ② 存量迁移：把已有分组按新顺序提到最前，其余相对顺序不变
      const old = store.defaultConfig();
      // ★ 桌面收纳不在默认组里了，老配置里那条是 ensureGroup 建的 —— 手造一个模拟存量
      const stashGroup = { id: 'stash', name: '桌面收纳', icon: '🗂️', items: [{ id: 's1', name: 'x', path: 'C:\\x.lnk', type: 'app' }] };
      const byId = Object.assign({ stash: stashGroup }, ...old.groups.map(g => ({ [g.id]: g })));
      const shuffled = ['dev', 'web', 'apps', 'files', 'stash', 'tools'].map(id => byId[id]);
      const c = { settings: {}, groups: shuffled };
      const r1 = store.ensureGroupOrder(c);
      ok(r1.changed === true && c.groups.slice(0, 3).map(g => g.id).join(',') === 'stash,tools,files',
        `★★ 存量配置一次性把「桌面收纳 → 系统工具 → 文件与目录」提到最前（rev 2：收纳从第二位挪到最上，实际 ${c.groups.slice(0, 3).map(g => g.id).join(' / ')}）`);
      ok(c.groups.slice(3).map(g => g.id).join(',') === 'dev,web,apps',
        '其余分组之间的相对顺序原样保留（只提前、不乱序）');
      ok(r1.note.includes('桌面收纳'), `迁移有可读的日志：${r1.note}`);
      ok(store.ensureGroupOrder(c).changed === false,
        '★★ 只跑一次（groupOrderRev）—— 侧栏顺序允许用户手动拖，每次启动重置就是 bug');
      ok((() => { const ok2 = { settings: {}, groups: [] }; store.ensureGroupOrder(ok2); return ok2.settings.groupOrderRev === store.GROUP_ORDER_REV; })(),
        '即使没什么可挪也要落标记（否则每次启动都会白跑一遍）');

      // ③ 首次收纳时新建的 stash 组必须落在**最上面**（不能 push 到末尾）
      const noStash = { settings: {}, groups: store.defaultConfig().groups.filter(g => g.id !== 'stash') };
      const g = store.ensureGroup(noStash, 'stash', '桌面收纳', '🗂️');
      ok(g.id === 'stash' && noStash.groups[0] === g,
        '★★ 第一次收纳时建的「桌面收纳」直接落在第一位（用户要求它在系统工具上面）');

      // ④ 系统工具中文化：改前 42 项英文、改后剩 0
      const wn = require('../src/lib/winname');
      ok(wn.zhName('Calculator') === '计算器' && wn.zhName('Task Manager') === '任务管理器',
        '名字表能查到（大小写不敏感）');
      ok(wn.zhName('Calculator.lnk') === null || wn.zhName('Calculator.lnk') === undefined,
        '表里只有裸名，带扩展名的查不到 → 调用方自己剥');
      ok(wn.shouldRename({ name: 'Calculator', path: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Accessories\\Calculator.lnk' }),
        '★ 开始菜单系统文件夹里的 Calculator.lnk → 该改名');
      ok(wn.shouldRename({ name: 'Services', path: 'services.msc' }), '裸命令名 services.msc → 该改名');
      ok(wn.shouldRename({ name: 'Registry Editor', path: 'C:\\Windows\\regedit.exe' }),
        '★ Windows 根下的 regedit.exe 也算系统工具（不在 System32）');
      ok(!wn.shouldRename({ name: 'Notepad', path: 'D:\\MyTools\\Notepad.exe' }),
        '★★ 用户自己装在 D 盘的 Notepad 绝不改名（名字命中还得路径像系统工具，两条都要）');
      ok(!wn.shouldRename({ name: 'Notepad', path: 'C:\\Program Files\\Notepad++\\notepad++.exe' }),
        '第三方同名程序不改（notepad++ 不是系统工具）');
      ok(!wn.shouldRename({ name: '我的工具', path: 'calc.exe' }),
        '名字没命中表就不动（哪怕路径是系统工具）');
      ok(wn.zhName('Windows PowerShell') === 'Windows PowerShell',
        '★ 专有名词保留原文（PowerShell / 记事本 之类不要硬翻成「窗口贝壳」）');

      const cn = { settings: {}, groups: [
        { id: 'tools', name: '系统工具', items: [
          { id: 'a', name: 'Calculator', path: 'C:\\Windows\\System32\\calc.exe', type: 'app' },
          { id: 'b', name: 'Notepad', path: 'D:\\Mine\\Notepad.exe', type: 'app' },
          { id: 'c', name: '服务', path: 'services.msc', type: 'app' },
        ] },
      ] };
      const lr = store.localizeToolNames(cn);
      ok(lr.renamed === 1 && cn.groups[0].items[0].name === '计算器',
        `★ 只改系统工具那一条（实际改 ${lr.renamed} 项）`);
      ok(cn.groups[0].items[1].name === 'Notepad', '★ 用户自己的 Notepad 原样不动');
      ok(cn.groups[0].items[2].name === '服务', '已经是中文的不重复改');
      ok(store.localizeToolNames(cn).changed === false,
        '★ 只跑一次（winNameRev）—— 之后用户手动改的名字不再被覆盖');

      // ⑤ 扫描导入的那一刻就给中文名（不然「清理重复项」之前先看到一堆英文）
      const scanSrcW = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'scan.js'), 'utf8');
      ok(/require\('\.\/winname'\)/.test(scanSrcW) && /winname\.shouldRename/.test(scanSrcW),
        '★ 开始菜单扫描导入时就走 winname 判定（导入即中文，不用等迁移）');
      ok(/const shown = zh \|\| name/.test(scanSrcW) && /name: shown/.test(scanSrcW),
        '没命中表就保留原名（绝不变成空名字）');

      // ⑥ 侧栏顺序 = 配置里 groups 的数组顺序（渲染层不许自己再排一遍）
      //   否则 store 里费劲排好的「系统工具/桌面收纳/文件与目录」到界面上又乱了。
      const navSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      const navAt = navSrc.indexOf('function renderNav()');
      const navBody = navAt >= 0 ? navSrc.slice(navAt, navAt + 3000) : '';
      ok(navBody.includes('state.config.groups.forEach'),
        '★ 侧栏直接按 state.config.groups 的顺序铺（配置顺序就是看到的顺序）');
      ok(!/\.sort\(/.test(navBody),
        '★★ renderNav 里不许再 sort —— 一 sort 用户手动拖的顺序和 store 排的默认顺序都会被冲掉');
    }

    // —— v2.0.21：`.url` 的 type 判错（app → url）+ 游戏平台协议归「游戏」——
    {
      const cls = require('../src/lib/classify');
      const dedupU = require('../src/lib/dedup');
      const urlscU = require('../src/lib/urlshortcut');
      const rulesU = cls.parseRules(JSON.stringify({ version: 1, rules: cls.BUILTIN_RULES }));

      // ① 游戏平台协议不是「网站」
      const G = '游戏';
      const W = '网站';
      ok(cls.classifyItem({ type: 'url', path: 'steam://rungameid/431960' }, rulesU).name === G,
        '★★ steam://rungameid/… 归「游戏」（原来被「url→网站」一把抓进网站组，跟 Google 摆一起）');
      ok(cls.classifyItem({ type: 'url', path: 'uplay://launch/123' }, rulesU).name === G, 'uplay:// 同理');
      ok(cls.classifyItem({ type: 'url', path: 'fevergames://mygame/?gameId=63' }, rulesU).name === G,
        'fevergames:// 同理（光·遇这种第三方平台启动链接）');
      ok(cls.classifyItem({ type: 'url', path: 'https://store.steampowered.com/' }, rulesU).name === W,
        '★ 但 http(s) 的 Steam 网页仍是「网站」—— 只认协议，不认主机名里的 steam 字样');
      ok(cls.classifyItem({ type: 'url', path: 'mailto:someone@example.com' }, rulesU).name === W,
        '★★ 不敢写成「非 http 就算游戏」：mailto: / ms-settings: / vscode:// 都不是游戏，仍归网站');
      ok(cls.classifyItem({ type: 'url', path: 'ms-settings:display' }, rulesU).name === W, 'ms-settings: 同理');
      ok(cls.classifyItem({ type: 'folder', path: 'steam://x' }, rulesU).name === '文件与目录',
        'type 不是 url 时不受协议规则影响（文件夹还是文件夹）');

      // ② 扫描导入必须解析 `.url`（否则 type 又变回 app）
      const scanSrcU = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'scan.js'), 'utf8');
      ok(/require\('\.\/urlshortcut'\)/.test(scanSrcU) && /urlsc\.readUrlShortcut/.test(scanSrcU),
        '★ scan.js 自己解析 `.url`（走 urlshortcut，和 importer 那条路对齐）');
      ok(/type: 'url'/.test(scanSrcU) && /_iconFile: sc\.iconFile/.test(scanSrcU),
        '★ 解析成功就存 type=url + 真实地址，并把 IconFile 带出去提图标（否则退化成 🌐）');
      ok(/function urlItemOf\(/.test(scanSrcU) && /if \(u\) \{ out\.push\(u\); continue; \}/.test(scanSrcU)
        && /读不到 `URL=` 就退回当成文件处理/.test(scanSrcU),
        '解析不到 URL= 就退回当文件处理（别把项改成打不开的东西）');
      ok(/\.url\$\/i\.test\(String\(out\.path/.test(scanSrcU),
        '★ 双层快捷方式：.lnk 的目标本身是 .url（Windows Kits 的文档快捷方式）→ 再解析一层');

      // ③ 存量迁移：造真 .url 文件，验 type / path / 归位 / 幂等
      const urlDir = path.join(TMP, 'urlfix');
      fs.mkdirSync(urlDir, { recursive: true });
      const goodUrl = path.join(urlDir, '方舟 生存飞升.url');
      fs.writeFileSync(goodUrl, '[InternetShortcut]\r\nURL=steam://rungameid/2399830\r\nIconFile=C:\\x\\steam.ico\r\n', 'utf8');
      const webUrl = path.join(urlDir, 'Git FAQs.url');
      fs.writeFileSync(webUrl, '[InternetShortcut]\r\nURL=https://gitforwindows.org/faq\r\n', 'utf8');
      const brokenUrl = path.join(urlDir, '坏掉的.url');
      fs.writeFileSync(brokenUrl, 'this is not a shortcut\r\n', 'utf8');

      const mkCfg = () => ({
        settings: {},
        groups: [
          { id: 'web', name: '网站', items: [
            { id: 'w1', name: '方舟 生存飞升', type: 'app', path: goodUrl, icon: 'data:image/png;base64,AAA' },
            { id: 'w2', name: 'Git FAQs', type: 'app', path: webUrl },
            { id: 'w3', name: '坏掉的', type: 'app', path: brokenUrl },
            { id: 'w4', name: 'Google', type: 'url', path: 'https://www.google.com/' },
          ] },
          { id: 'game', name: '游戏', items: [] },
          { id: 'stash', name: '桌面收纳', items: [
            { id: 's1', name: '收纳里的游戏', type: 'url', path: 'steam://rungameid/111' },
          ] },
        ],
      });

      const uc = mkCfg();
      const ur = store.normalizeUrlItems(uc);
      const w = uc.groups.find(g => g.id === 'web');
      const game = uc.groups.find(g => g.id === 'game');
      ok(ur.changed === true && ur.fixed === 2, `★ 两条能读的 .url 被修好（实际修 ${ur.fixed} 条）`);
      ok(!w.items.some(i => i.id === 'w1'), '★ 游戏链接从「网站」挪走了');
      ok(game.items.some(i => i.id === 'w1'), '★ 挪到「游戏」组');
      const moved = game.items.find(i => i.id === 'w1');
      ok(moved.type === 'url' && moved.path === 'steam://rungameid/2399830',
        '★ type 从 app 改成 url，path 换成真实地址');
      ok(moved.icon === 'data:image/png;base64,AAA',
        '★★ 已提取好的图标原样保留（不重提、不退化成 🌐）');
      ok(moved.desc === 'steam', `空 desc 补成协议名（实际 ${moved.desc}）`);
      const gitItem = uc.groups.reduce((a, g) => a.concat(g.items), []).find(i => i.id === 'w2');
      ok(gitItem && gitItem.type === 'url' && gitItem.path === 'https://gitforwindows.org/faq',
        '网页型 .url 也改成 url 类型（留在原组，等用户「一键整理」或手动挪）');
      ok(gitItem.desc === 'gitforwindows.org', '网页型 desc 用主机名');
      const broken = uc.groups.reduce((a, g) => a.concat(g.items), []).find(i => i.id === 'w3');
      ok(broken && broken.type === 'app' && broken.path === brokenUrl,
        '★★ 读不到 URL= 的项原样不动（转换必须基于真数据，不能凭空造个打不开的地址）');
      ok(uc.groups.find(g => g.id === 'stash').items[0].id === 's1',
        '★★ 「桌面收纳」组里的东西一个都不挪（那组等于桌面镜像，用户明确要求不参与整理）');
      ok(store.normalizeUrlItems(uc).changed === false, '★ 只跑一次（urlTypeRev），幂等');

      // ④ 「清理重复项」：图标已提好的那条优先留下
      const imgItem = { id: 'i1', path: 'C:\\a.exe', type: 'app', icon: 'data:image/png;base64,AAA' };
      const emoItem = { id: 'i2', path: 'C:\\a.exe', type: 'app', icon: '🌐' };
      ok(dedupU.better(emoItem, imgItem) === imgItem,
        '★ 图标已经提好的那条留下（不然用户点完去重会觉得图标变差了）');
      ok(dedupU.collectItems([{ id: 'g', name: 'G', items: [imgItem] }])[0].icon === imgItem.icon,
        '★ collectItems 要把 icon 带出去，否则 better() 根本看不到图标');
    }

    // —— v2.0.22：dev 模式不许碰系统级注册（开机自启 / 发送到）——
    {
      const mainBoot = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
      const autoFn = mainBoot.slice(mainBoot.indexOf('function applyAutostart('),
        mainBoot.indexOf('function autostartState('));
      ok(/if \(!app\.isPackaged\) return/.test(autoFn),
        '★★ dev 模式直接拒绝设置开机自启 —— process.execPath 是 node_modules 里的 electron.exe，'
        + '注册出去等于「每次开机弹一个测试实例」（真踩过：HKCU\\...\\Run 里多出 electron.app.Electron）');
      ok(autoFn.indexOf('app.isPackaged') < autoFn.indexOf('setLoginItemSettings'),
        '★ 这道闸必须在 setLoginItemSettings 之前');
      const sendFn = mainBoot.slice(mainBoot.indexOf('async function applySendTo('),
        mainBoot.indexOf('function sendToPathsFromArgs('));
      ok(/!app\.isPackaged/.test(sendFn) && /applySendTo[\s\S]*electron\.exe/.test(mainBoot.slice(0, mainBoot.indexOf('async function applySendTo(')) + sendFn),
        '★ 「发送到」同理：dev 会把用户的 SendTo\\快捷启动.lnk 覆盖成指向 electron.exe');
      ok(!/applyAutostart\(true\)/.test(mainBoot.slice(0, mainBoot.indexOf('function applyAutostart('))),
        '启动流程里不能再有裸的 applyAutostart(true) 绕过这道闸');

      // 空的「桌面收纳」不占侧栏位置；有内容时画在「收藏」下面（跟目录式视图排一起、带图标）
      const navSrcS = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      ok(/const stashView = stashPairs\(\);[\s\S]{0,120}if \(stashView\.length\) \{[\s\S]{0,120}navRow\('stash', '🗃️', '桌面收纳', stashView\.length\)/.test(navSrcS),
        '★★ 空的「桌面收纳」不画到侧栏；有内容时作为固定行画在「收藏」下面、带 🗃️ 图标（计数来自视图成员）');
      ok(/function stashPairs\(\)[\s\S]{0,400}stashIds/.test(navSrcS)
        && /function isStashSourced\(id\)/.test(navSrcS),
        '★★ v2.0.33：「桌面收纳」= 按 stashIds 跨组收集的**镜像视图**（同一份数据两个入口，不复制项）');
      ok(/if \(g\.id === 'stash'\) return;/.test(navSrcS),
        '★ 桌面收纳在固定位画过了，分组循环里跳过它（别画两遍）');
      ok(/if \(state\.active === 'stash'\) \{[\s\S]{0,120}if \(!stashPairs\(\)\.length\) state\.active = 'all'/.test(navSrcS),
        '★ 正在看收纳视图时它被搬空（还原）→ 自动回到「全部」，不会停在一个已消失的分组上');

      // —— v2.0.27/v2.0.28：删除语义按视图/分组区分 ——（v2.0.33 改按"来源"判断）
      const appSrcD = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      ok(/if \(state\.active === 'recent'\) \{[\s\S]{0,400}f\.i\.lastUsed = 0/.test(appSrcD),
        '★★ 「最近使用」里删除 = 只清 lastUsed（最近记录），图标本身留在原分组');
      ok(/if \(isStashSourced\(f\.i\.id\) \|\| f\.g\.id === 'stash'\) \{[\s\S]{0,300}「还原」/.test(appSrcD),
        '★★ 收纳来源的项在 deleteItem 里兜底拒绝删除，引导走「还原」');
      ok(/const stashOwned = isStashSourced\(item\.id\) \|\| isStashView\(\)[\s\S]{0,200}data-act="del"/.test(appSrcD),
        '★★ 收纳来源的项不给删除按钮（不管停在收纳视图还是它自己的分类组）；「最近使用」里例外');
      ok(/const inRecent = state\.active === 'recent'/.test(appSrcD)
        && /title="\$\{inRecent \? '从最近使用移除' : '删除'\}"/.test(appSrcD),
        '★ 「最近使用」里删除按钮的悬停提示改成「从最近使用移除」');
      ok(/navBtn\.dataset\.nav === 'stash'\) return blankMenu\(\)/.test(appSrcD),
        '★★ 「桌面收纳」右键走空白菜单（跟全部/最近/收藏一样），不出现「删除分组」');
      ok(/inStash: isStashSourced\(f\.i\.id\) \|\| isStashView\(\)/.test(appSrcD)
        && /const inStash = !!\(item && \(item\.inStash \|\| item\.groupId === 'stash'\)\)/.test(
          fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'menus.js'), 'utf8')),
        '★★ 卡片右键把「是否来自收纳」带进菜单，菜单据此不给「删除」');
      ok(/const blocked = found\.filter\(p => isStashSourced\(p\.i\.id\)\)/.test(appSrcD),
        '★★ 收纳来源的项不许移动（改动归属会让镜像与实际收的东西对不上）');
      ok(/const pairs = all\.filter\(p => !isStashSourced\(p\.i\.id\)\)/.test(appSrcD)
        && /isStashSourced\(f\.i\.id\)[\s\S]{0,120}不能删/.test(appSrcD),
        '★★ 批量删除与拖到垃圾桶也拦（三个口子都要堵，别只堵右键）');
      ok(/const ownerOf = new Map\(\)[\s\S]{0,300}ownerOf\.set\(i\.id, g\.id\)/.test(appSrcD)
        && /ownerOf\.get\(i\.id\)/.test(appSrcD),
        '★ 卡片仍按「真实所属分组」渲染（视图里也要知道它其实是游戏/软件的项）');
      ok(!/g\.id === 'stash' \|\| g\.id === 'apps'/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'store.js'), 'utf8')),
        '★ buildGroups 不再"单独放行空 stash"（它已经不是默认组了，改为首次收纳时按需创建）');
    }

    // —— v2.0.14 / v2.0.15：默认「文件与目录」含资源管理器那几个标准位置 ——
    {
      const FAKE_HOME = 'C:\\Users\\Tester';
      // buildGroups 会 keep() 掉本机不存在的目录（测试机未必有 Pictures/Videos），
      // 所以「默认值里有没有」只能对着源码验：看定义顺序。
      const storeSrcF = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'store.js'), 'utf8');
      // ★ 结束锚点用 `id: 'dev'`（排在 files 之后）—— v2.0.20 把 tools/stash 提到了 files 之前，
      //   再拿它们当结束锚点会 slice 出空串，断言全变假失败。
      const filesBlock = storeSrcF.slice(storeSrcF.indexOf("id: 'files'"), storeSrcF.indexOf("id: 'dev'"));
      const iDl = filesBlock.indexOf("'下载'");
      const iDesk = filesBlock.indexOf("'桌面'");
      const iDoc = filesBlock.indexOf("'文档'");
      const iPic = filesBlock.indexOf("'图片'");
      const iVid = filesBlock.indexOf("'视频'");
      const iBin = filesBlock.indexOf("'回收站'");
      ok(iDoc > 0 && iPic > iDoc && iVid > iPic, '★ 新装的「文件与目录」有 文档 → 图片 → 视频');
      ok(iDl > 0 && iDesk > iDl, '★ 下载 / 桌面 仍在（顺序与资源管理器一致）');
      ok(iBin > iVid, '★ 回收站也在（v2.0.15）');
      ok(/newItem\('图片', '🖼️', 'folder', path\.join\(home, 'Pictures'\)/.test(filesBlock)
        && /newItem\('视频', '🎬', 'folder', path\.join\(home, 'Videos'\)/.test(filesBlock),
        '「图片」「视频」指向用户目录下真实存在的 Pictures / Videos');
      ok(/newItem\('回收站', '🗑️', 'cmd', 'explorer\.exe "shell:RecycleBinFolder"'/.test(filesBlock),
        '回收站走 shell:RecycleBinFolder（不是路径，删了也能开）');

      // 老配置（缺图片/视频/回收站）→ 一次性补齐，各自插在锚点后面
      const mkCfg = () => ({
        settings: {},
        groups: [{
          id: 'files', name: '文件与目录', icon: '📁', items: [
            store.newItem('下载', '📥', 'folder', path.join(FAKE_HOME, 'Downloads')),
            store.newItem('文档', '📄', 'folder', path.join(FAKE_HOME, 'Documents')),
            store.newItem('本机磁盘', '💽', 'cmd', 'explorer.exe "shell:MyComputerFolder"'),
            store.newItem('工作区', '🧰', 'folder', 'D:\\WorkBuddy'),
          ],
        }],
      });
      const oldCfg = mkCfg();
      const ofg = oldCfg.groups[0];
      const fr = store.migrateFilesGroup(oldCfg, FAKE_HOME);
      ok(fr.changed === true && fr.added === 3, '★ 老配置补上「图片」「视频」「回收站」三项');
      ok(ofg.items.length === 7, '只加这三项，其余项一个不删');
      ok(ofg.items.map(i => i.name).join('>') === '下载>文档>图片>视频>本机磁盘>回收站>工作区',
        `★ 各自贴着锚点插（实际：${ofg.items.map(i => i.name).join('>')}）`);
      ok(ofg.items[2].type === 'folder' && /Users\\Tester\\Pictures$/i.test(ofg.items[2].path),
        '「图片」指向用户目录下的 Pictures');
      ok(store.migrateFilesGroup(oldCfg, FAKE_HOME).changed === false, '★ 只跑一次（filesRev 开关，幂等）');

      // 用户自己加过同路径 → 不再重复加
      const dupe = mkCfg();
      dupe.groups[0].items.push(store.newItem('我的图', '🖼️', 'folder', path.join(FAKE_HOME, 'Pictures')));
      const dr2 = store.migrateFilesGroup(dupe, FAKE_HOME);
      ok(dr2.added === 2 && dupe.groups[0].items.filter(i => /Pictures$/i.test(i.path)).length === 1,
        '★ 已有同路径的项就不重复加（用户改过名的也认）');

      // 已经吃过 rev1（图片/视频在、只缺回收站）→ rev2 只补回收站，不重复补前两个
      const rev1 = mkCfg();
      rev1.settings.filesRev = 1;
      rev1.groups[0].items.push(store.newItem('图片', '🖼️', 'folder', path.join(FAKE_HOME, 'Pictures')));
      rev1.groups[0].items.push(store.newItem('视频', '🎬', 'folder', path.join(FAKE_HOME, 'Videos')));
      const r1 = store.migrateFilesGroup(rev1, FAKE_HOME);
      ok(r1.added === 1 && rev1.groups[0].items.filter(i => i.name === '图片').length === 1
        && rev1.groups[0].items.some(i => i.name === '回收站'),
        '★ 已升到 rev1 的配置只补回收站（rev 递增不重放旧项）');

      // 分组被删了 → 只记标记，不报错、不凭空建组
      const noFiles = store.defaultConfig();
      noFiles.groups = noFiles.groups.filter(g => g.id !== 'files');
      const nf = store.migrateFilesGroup(noFiles, FAKE_HOME);
      ok(nf.changed === true && nf.added === 0 && noFiles.groups.every(g => g.id !== 'files'),
        '没有该分组时不报错、不凭空建组');

      // 主进程启动时必须真的调到（漏了就老用户永远看不到这两项）
      const bootSrcF = mainSrcC.slice(mainSrcC.indexOf('app.whenReady()'), mainSrcC.indexOf('app.whenReady()') + 2600);
      ok(/store\.migrateFilesGroup\(/.test(bootSrcF), '主进程启动时调用 migrateFilesGroup');
      ok(bootSrcF.indexOf('store.migrateFilesGroup(') < bootSrcF.indexOf('createWindow();'),
        '★ 补系统位置排在 createWindow() 之前');
    }

    // —— v2.0.15：桌面收纳（只搬家不删，重名加 (2)，跨盘退回复制） ——
    {
      const stash = require('../src/lib/stash');
      const P = (...a) => path.join(...a);

      ok(stash.shouldStash('微信.lnk') && stash.shouldStash('项目文件夹') && stash.shouldStash('照片.jpg'),
        '普通图标 / 文件夹 / 文件都该搬');
      ok(!stash.shouldStash('desktop.ini') && !stash.shouldStash('Thumbs.db'),
        '★ desktop.ini / Thumbs.db 不搬（搬了资源管理器行为会变怪）');
      ok(!stash.shouldStash('~$报表.docx') && !stash.shouldStash('.hidden') && !stash.shouldStash('a.tmp'),
        '★ Office 临时锁 / 隐藏项 / .tmp 不搬');

      // 假 fs：足够 stash 用的最小实现（路径统一按 path.join 后的样子存）
      function memFs(init) {
        const m = new Map();
        const norm = p => String(p).replace(/\\/g, '/').toLowerCase();
        const kids = dir => {
          const pre = norm(dir).replace(/\/+$/, '') + '/';
          const out = new Set();
          for (const k of m.keys()) if (k.startsWith(pre)) out.add(k.slice(pre.length).split('/')[0]);
          return [...out];
        };
        for (const [k, v] of Object.entries(init || {})) m.set(norm(k), v);
        const err = code => Object.assign(new Error(code), { code });
        const api = {
          existsSync: p => m.has(norm(p)) || kids(p).length > 0,
          readdirSync: p => {
            const l = kids(p);
            if (!l.length && !m.has(norm(p))) throw err('ENOENT');
            return l;
          },
          mkdirSync: p => { if (!m.has(norm(p))) m.set(norm(p), { dir: true }); },
          statSync: p => {
            const v = m.get(norm(p));
            if (!v) throw err('ENOENT');
            return { isDirectory: () => !!v.dir };
          },
          renameSync: (a, b) => {
            const k = norm(a);
            if (!m.has(k)) throw err('ENOENT');
            if (api._throwRename) { const e = err(api._throwRename); api._throwRename = ''; throw e; }
            const v = m.get(k);
            m.delete(k);
            m.set(norm(b), v);
            // 目录：把里面的子项一起改名（真 fs 的行为）
            if (v && v.dir) {
              const pre = k + '/';
              for (const key of [...m.keys()]) {
                if (!key.startsWith(pre)) continue;
                const child = m.get(key);
                m.delete(key);
                m.set(norm(b) + '/' + key.slice(pre.length), child);
              }
            }
          },
          copyFileSync: (a, b) => { m.set(norm(b), { data: (m.get(norm(a)) || {}).data }); },
          unlinkSync: p => { m.delete(norm(p)); },
          rmSync: p => { const pre = norm(p); for (const k of [...m.keys()]) if (k === pre || k.startsWith(pre + '/')) m.delete(k); },
          _throwRename: '',
          _get: p => m.get(norm(p)),
          _has: p => m.has(norm(p)),
        };
        return api;
      }

      // ① rename 走得通：内容过去、源没了
      const fsA = memFs({
        [P('C:', 'desk', '微信.lnk')]: { data: 'LNK' },
        [P('C:', 'desk', '项目')]: { dir: true },
        [P('C:', 'desk', '项目', 'a.txt')]: { data: 'A' },
      });
      const planA = stash.plan(P('C:', 'desk'), fsA);
      ok(planA.names.length === 2 && planA.skipped.length === 0, '收纳计划列出桌面上的项');
      const mvA = stash.moveEntries(P('C:', 'desk'), P('C:', 'stash'), planA.names, { fs: fsA });
      ok(mvA.moved.length === 2 && mvA.failed.length === 0, '★ 两项都搬成功');
      ok(!fsA._has(P('C:', 'desk', '微信.lnk')) && fsA._get(P('C:', 'stash', '微信.lnk')).data === 'LNK',
        '★ 搬完桌面没了、内容完好（不是删除，是搬家）');
      ok(fsA._has(P('C:', 'stash', '项目', 'a.txt')), '文件夹连同里面的东西一起搬');

      // ② 目标已有同名 → 加 (2)，绝不覆盖
      const fsB = memFs({
        [P('C:', 'desk', '报告.docx')]: { data: 'NEW' },
        [P('C:', 'stash', '报告.docx')]: { data: 'OLD' },
        [P('C:', 'stash', '报告 (2).docx')]: { data: 'OLD2' },
      });
      const mvB = stash.moveEntries(P('C:', 'desk'), P('C:', 'stash'), ['报告.docx'], { fs: fsB });
      ok(mvB.moved.length === 1 && mvB.moved[0].to.endsWith('报告 (3).docx'),
        `★ 重名自动加序号、不覆盖（实际 ${mvB.moved[0] && mvB.moved[0].to}）`);
      ok(fsB._get(P('C:', 'stash', '报告.docx')).data === 'OLD', '★ 老文件一个字都没被动');

      // ③ 跨盘（rename 抛 EXDEV）→ 复制 + 删源
      const fsC = memFs({ [P('D:', 'desk', 'a.txt')]: { data: 'X' } });
      fsC._throwRename = 'EXDEV';
      const mvC = stash.moveEntries(P('D:', 'desk'), P('C:', 'stash'), ['a.txt'], { fs: fsC });
      ok(mvC.moved.length === 1 && fsC._get(P('C:', 'stash', 'a.txt')).data === 'X'
        && !fsC._has(P('D:', 'desk', 'a.txt')),
        '★ 跨盘 rename 失败 → 退回复制 + 删源（内容不丢）');

      // ④ 单项失败只跳过它，不影响别的、不抛错
      const fsD = memFs({
        [P('C:', 'desk', 'a.txt')]: { data: 'A' },
        [P('C:', 'desk', 'b.txt')]: { data: 'B' },
      });
      const realRename = fsD.renameSync;
      let calls = 0;
      fsD.renameSync = (a, b) => { calls++; if (calls === 1) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); realRename(a, b); };
      const mvD = stash.moveEntries(P('C:', 'desk'), P('C:', 'stash'), ['a.txt', 'b.txt'], { fs: fsD });
      ok(mvD.failed.length === 1 && mvD.moved.length === 1, '"被占用"的那项只记失败，别的照搬');
      ok(mvD.failed[0].name === 'a.txt' && mvD.failed[0].reason === 'EBUSY', '失败原因原样带回来（能给用户看）');

      // ⑤ 空列表 / 目录不存在都不炸
      ok(stash.moveEntries(P('C:', 'x'), P('C:', 'y'), [], { fs: memFs({}) }).moved.length === 0, '没有可搬的项 → 什么都不做');
      ok(stash.plan(P('C:', 'nope'), memFs({})).names.length === 0, '桌面读不到 → 空计划，不抛错');

      // ⑥ 默认收纳目录不在程序目录里（卸载会连 data 一起删）
      ok(/桌面收纳$/.test(stash.defaultDir('C:\\Users\\T')), '默认收纳目录 = 用户目录\\桌面收纳');
      ok(!/data|resources|QuickLaunch/i.test(stash.defaultDir('C:\\Users\\T')), '★ 默认不在程序目录里（卸载清 data 时不会连带删掉桌面图标）');

      // ⑦ 主进程接线：info/pick/run/restore 四个口都在，且 run 先备份再搬
      ok(/ipcMain\.handle\('ql:stash:info'/.test(mainSrcC) && /ipcMain\.handle\('ql:stash:run'/.test(mainSrcC)
        && /ipcMain\.handle\('ql:stash:restore'/.test(mainSrcC) && /ipcMain\.handle\('ql:stash:pick'/.test(mainSrcC),
        '主进程四个 IPC：info / pick / run / restore');
      const runAt = mainSrcC.indexOf("ipcMain.handle('ql:stash:run'");
      const runSrc = mainSrcC.slice(runAt, runAt + 2600);
      ok(runSrc.indexOf('writeConfigBackup(cfg') < runSrc.indexOf('stash.moveEntries('),
        '★ 先备份整份配置，再动文件（备份写不出来就不搬）');
      ok(/async function importStashed[\s\S]{0,400}ensureGroup\(cfg, 'stash', '桌面收纳'/.test(mainSrcC),
        '收进固定 id 的「桌面收纳」分组（不会被智能分类搬走）');
      ok(/stashIds/.test(mainSrcC), '★ 记下这次收进来的 item id，还原时按 id 精确撤掉');
      ok(/sg\.items\.length === 0/.test(mainSrcC) && /groups\.splice\(i, 1\)/.test(mainSrcC),
        '还原后空掉的「桌面收纳」分组一并撤掉（不留下一个空壳）');

      // ⑧ 渲染层接线 + 还原必须先确认
      const appSrcS = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      ok(/btnStashRun'\)\.addEventListener\('click', runStash\)/.test(appSrcS)
        && /btnStashRestore'\)\.addEventListener\('click', restoreStash\)/.test(appSrcS),
        '设置面板两个按钮都接线了');
      ok(/function runStash[\s\S]{0,900}confirmDialog\(/.test(appSrcS), '★ 收纳前先弹确认框（别让人误点就把桌面清空）');
      ok(/function restoreStash[\s\S]{0,900}confirmDialog\(/.test(appSrcS), '还原前也先确认');

      // —— v2.0.16：收纳进度 + 接管桌面 + 快照窗口 ——
      // ① 逐项回调：搬 3 项就该收到 3 次，done 从 1 递增到总数
      const fsP = memFs({
        [P('C:', 'desk', 'a.txt')]: { data: 'A' },
        [P('C:', 'desk', 'b.txt')]: { data: 'B' },
        [P('C:', 'desk', 'c')]: { dir: true },
      });
      const ticks = [];
      stash.moveEntries(P('C:', 'desk'), P('C:', 'stash'), ['a.txt', 'b.txt', 'c'], {
        fs: fsP, onEach: (done, name, total) => ticks.push(`${done}/${total}:${name}`),
      });
      ok(ticks.length === 3 && ticks[0] === '1/3:a.txt' && ticks[2] === '3/3:c',
        `★ 每搬完一项回调一次（实收 ${ticks.join(' ')}）—— 进度条靠它`);

      // ② 接管桌面：开关默认关、只认桌面同步；开启后新图标进收纳而不是留在桌面
      ok(store.defaultConfig().settings.desktopStashNew === false,
        '★ 「新图标直接收进收纳」默认关（文件从桌面消失必须用户主动要）');
      // ★ v2.0.25：公共桌面也能搬（ACL 给了 Delete，只是不能新建）→ 不再分 movable/readonly
      // ★ v2.0.33：tick 里收纳目录的条目也混进来了，桌面那几条改叫 passDesk ——
      //   要是还拿整份 pass 去 stashTasks，就会把**本来就在收纳目录里**的文件再"搬"一次。
      ok(/if \(stashNew && passDesk\.length\) \{[\s\S]{0,500}stashTasks\(cfg, passDesk\.map\(x => \(\{ dir: x\.dir, name: x\.name \}\)\)/.test(mainSrcC)
        && !/stashTasks\(cfg, pass\.map/.test(mainSrcC),
        '★ 桌面同步 tick 里：开了这个开关就走 stashTasks（两个桌面的项一起搬进收纳 + 收进分组；★ 只搬桌面那半，收纳目录的不搬）');
      ok(!/stashInto\(/.test(mainSrcC) && !/movable\.length/.test(mainSrcC),
        '★★ 旧的 stashInto（只搬用户桌面）与 movable/readonly 分流已彻底删掉 —— 留着就会「公共桌面的图标永远搬不走」');
      ok(/function stashTargets\(\)[\s\S]{0,400}userDesktopDir\(\), sharedDesktopDir\(\)/.test(mainSrcC),
        '★★ stashTargets 必须同时收用户桌面与公共桌面');
      ok(/function stashTasks\(cfg, tasks, emit\)[\s\S]{0,1200}for \(const \[dir, names\] of byDir\)/.test(mainSrcC),
        'stashTasks 按目录分组搬（两个桌面各调一次 moveEntries）');
      // ★★ v2.0.26：先点过「补全未识别的项」再点「收纳」，文件搬走了但那条启动项会留在原分组
      ok(/async function rehomeToStash\(cfg, fromPaths\)/.test(mainSrcC)
        && /rehomeToStash[\s\S]{0,600}importer\.buildItems\(\{ paths: list, existing: \[\] \}\)/.test(mainSrcC)
        && /want\.has\(importer\.keyOf\(it\)\)/.test(mainSrcC),
        '★★ 已经在启动器里的那条（导入侧当重复跳过）要按 importer.keyOf 认回来，挪进「桌面收纳」组');
      ok(/const rehomed = movedTo\.length \? await rehomeToStash\(cfg, movedTo\)/.test(mainSrcC),
        '★★ 归位必须用**搬完后的新路径**：原位置已空，.url 读不到 URL=、.lnk 解析不出目标 → 身份永远对不上');
      ok(/if \(!known\.has\(it\.id\)\) \{ known\.add\(it\.id\); cfg\.settings\.stashIds\.push\(it\.id\)/.test(mainSrcC),
        '归位时补记 stashIds（否则「还原」撤不掉它，文件回来了启动项还在）');
      ok(/ql:stash:run[\s\S]{0,600}const targets = stashTargets\(\)/.test(mainSrcC),
        '★ 「收纳」按钮也走 stashTargets（否则手动点收纳只清用户桌面，公共桌面那份永远在）');
      ok(/ql:stash:info[\s\S]{0,1200}count: all\.length/.test(mainSrcC)
        && /ql:stash:info[\s\S]{0,1200}ownCount: all\.length - pub\.length/.test(mainSrcC),
        '★ 收纳信息里的 count 含两个桌面，公共桌面单列 sharedCount');
      ok(/\$\{r\.sharedCount\} 项（也能一起收）/.test(appSrcS),
        '界面文案说清「公共桌面这几项也能一起收」（不是"搬不动"）');
      const watchAt = mainSrcC.indexOf('async function desktopWatchTick');
      const watchSrc = mainSrcC.slice(watchAt, watchAt + 4200);
      ok(watchSrc.indexOf('desktopStashNew') < watchSrc.indexOf('importer.buildItems'),
        '★ 判断排在原「只导入不搬」分支之前（否则文件已经被导入、桌面还留着）');
      ok(/desktopStashNew: \$\('#sDesktopStashNew'\)\.checked/.test(appSrcS)
        && (appSrcS.match(/desktopStashNew: \$\('#sDesktopStashNew'\)\.checked/g) || []).length >= 2,
        '★ desktopStashNew 贯通 settingsFromDom 与 saveSettings');
      ok(/\$\('#sDesktopStashNew'\)\.checked = !!s\.desktopStashNew/.test(appSrcS),
        '打开设置时回填这个开关');
      ok(/\$\('#sDesktopStashNew'\)\.disabled = !\$\('#sDesktopWatch'\)\.checked/.test(appSrcS),
        '桌面同步关着时它置灰（没有同步就谈不上接管）');

      // ③ 收纳进度：主进程推 ql:stash-progress，渲染层画条，preload 必须登记这个频道
      ok(/ql:stash-progress/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8')),
        '★ preload 的 EVENTS 登记了 ql:stash-progress（漏了渲染层一个字都收不到）');
      ok(/API\.on\('ql:stash-progress'/.test(appSrcS) && /stashBar/.test(appSrcS),
        '渲染层接进度并画条');
      ok(/onEach: \(k, name\) => \{ if \(emit\) emit\(\{ phase: 'move'[\s\S]{0,80}total: list\.length/.test(mainSrcC)
        && /phase: 'restore'/.test(mainSrcC),
        '搬与还原都推进度（不是只在收纳时推）；跨目录搬时进度按累计条数算，别每换一个目录就从 0 重数');
      ok(/function stashBusy[\s\S]{0,300}disabled = !!on/.test(appSrcS),
        '★ 跑的时候按钮置灰（防止连点两次搬两遍）');

      // ④ 快照：设置里只列 3 条，全部进独立窗口
      ok(/const SNAP_PREVIEW = 3/.test(appSrcS) && /list\.slice\(0, SNAP_PREVIEW\)/.test(appSrcS),
        '★ 设置里只显示最新 3 条快照（列表长了不把面板撑爆）');
      ok(/function openSnapshots/.test(appSrcS) && /snapAllList/.test(appSrcS),
        '「查看全部快照」独立窗口');
      ok(/snap-more/.test(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8'))
        && /snap-tag/.test(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8')),
        '快照更多按钮与「整理/收纳」标签有样式');
      ok(/const kind = f\.startsWith\('stash-'\) \? 'stash' : \(f\.startsWith\('dedup-'\) \? 'dedup' : 'classify'\)/.test(mainSrcC),
        '★ 列表带回 kind，界面上能区分「整理」「收纳」「去重」快照');
    }

    // —— v2.0.30：收纳撞名按目标判重（不再攒 (2)/(3)）+ 整理收纳目录 ——
    {
      const stash = require('../src/lib/stash');
      const stashclean = require('../src/lib/stashclean');
      const P = (...a) => path.join(...a);
      const realFs = fs;
      const ROOT = P(TMP, 'stash-judge');
      const fresh = (sub) => {
        const d = P(ROOT, sub);
        realFs.rmSync(d, { recursive: true, force: true });
        realFs.mkdirSync(P(d, 'to'), { recursive: true });
        realFs.mkdirSync(P(d, 'from'), { recursive: true });
        return d;
      };

      // ① 不撞名 → 名字原样，replace=false
      const d1 = fresh('n1');
      realFs.writeFileSync(P(d1, 'to', '任务计划.lnk'), 'OLD');
      ok(stash.pickName(P(d1, 'to'), '另一个.lnk', realFs).name === '另一个.lnk',
        '没撞名就直接用原名（不无缘无故加编号）');
      ok(stash.pickName(P(d1, 'to'), '任务计划.lnk', realFs).replace === false,
        '★ 撞名但没给判据 → replace 必须是 false（老行为，绝不默默覆盖）');

      // ② 撞名 + 判据说「是同一个」→ 顶掉旧的、名字保持干净
      const d2 = fresh('n2');
      realFs.writeFileSync(P(d2, 'to', '火绒安全软件.lnk'), 'OLD');
      let parked = '';
      const pick2 = stash.pickName(P(d2, 'to'), '火绒安全软件.lnk', realFs, {
        canReplace: () => true,
        onReplace: (n, p) => { parked = p; realFs.renameSync(p, P(d2, 'parked.lnk')); return true; },
      });
      ok(pick2.name === '火绒安全软件.lnk' && pick2.replace === true,
        `★★ 同一个快捷方式撞名 → 顶掉旧的、保留干净名字（实际 ${pick2.name}）`);
      ok(!realFs.existsSync(parked), '★★ 顶掉不是删掉：旧文件被搬走了（调用方负责搬，不硬删）');

      // ③ 判据抛异常 → 退回加编号（判据写错也只退化成老行为，不丢文件）
      const d3 = fresh('n3');
      realFs.writeFileSync(P(d3, 'to', 'x.lnk'), 'OLD');
      const pick3 = stash.pickName(P(d3, 'to'), 'x.lnk', realFs, {
        canReplace: () => { throw new Error('解析炸了'); },
        onReplace: () => true,
      });
      ok(pick3.name === 'x (2).lnk' && pick3.replace === false,
        '★ 判据抛异常 → 让路加编号（不能因为判据崩了就把旧文件弄没了）');
      ok(realFs.readFileSync(P(d3, 'to', 'x.lnk'), 'utf8') === 'OLD', '旧文件完好');

      // ④ onReplace 说成功了、但文件还在 → 仍然加编号（★★ 这条是防「硬覆盖」的最后一道闸）
      const d4 = fresh('n4');
      realFs.writeFileSync(P(d4, 'to', 'y.lnk'), 'OLD');
      const pick4 = stash.pickName(P(d4, 'to'), 'y.lnk', realFs, {
        canReplace: () => true,
        onReplace: () => true,                       // 撒谎：什么都没干
      });
      ok(pick4.name === 'y (2).lnk' && pick4.replace === false,
        '★★ onReplace 说成功但旧文件还在 → 依然让路加编号（"必须 dst 不存在"才算替换成功）');
      ok(realFs.readFileSync(P(d4, 'to', 'y.lnk'), 'utf8') === 'OLD', '★ 旧内容一个字都没被覆盖');

      // ⑤ onReplace 抛异常 → 同样让路
      const d5 = fresh('n5');
      realFs.writeFileSync(P(d5, 'to', 'z.lnk'), 'OLD');
      ok(stash.pickName(P(d5, 'to'), 'z.lnk', realFs, {
        canReplace: () => true,
        onReplace: () => { throw new Error('搬不动'); },
      }).name === 'z (2).lnk', '★ onReplace 抛异常 → 让路加编号');

      // ⑥ moveEntries 会带上判据，并把 replaced 记在结果里（进度/日志要看得到）
      const d6 = fresh('n6');
      realFs.writeFileSync(P(d6, 'from', '火绒安全软件.lnk'), 'NEW');
      realFs.writeFileSync(P(d6, 'to', '火绒安全软件.lnk'), 'OLD');
      const mv6 = stash.moveEntries(P(d6, 'from'), P(d6, 'to'), ['火绒安全软件.lnk'], {
        fs: realFs,
        canReplace: () => true,
        onReplace: (n, p) => { realFs.rmSync(p, { force: true }); return true; },
      });
      ok(mv6.moved.length === 1 && mv6.moved[0].replaced === true
        && realFs.readFileSync(P(d6, 'to', '火绒安全软件.lnk'), 'utf8') === 'NEW',
        '★★ moveEntries 走判据：搬完只有一份、内容是最新的（不再攒 (2)）');

      // ⑦ 判据只对快捷方式生效 —— 别的文件类型撞名一律让路（文本/图片内容不同，合并就是丢数据）
      ok(/if \(!\/\\\.\(lnk\|url\)\$\/i\.test\(t\.name\)\) continue;/.test(mainSrcC)
        && /if \(!linkNames\.has\(oldName\)\) return false;/.test(mainSrcC),
        '★★ 撞名判据只对 .lnk / .url 生效，其余类型绝不覆盖');
      ok(/const STASH_PARKED = '\.已替换';/.test(mainSrcC),
        '★ 被顶掉的旧文件搬到「.已替换」而不是删掉（守住"只搬不删"，事后能翻回去）');
      ok(/canReplace: judge\.canReplace,[\s\S]{0,80}onReplace: judge\.onReplace,/.test(mainSrcC),
        '★ stashTasks 把判据真的接进 moveEntries 了（造了不用等于没修）');
      ok(/const old = path\.join\(sdir, t\.name\);[\s\S]{0,80}want\.push\(old\)/.test(mainSrcC),
        '★ 已在收纳目录里的那份也要解析目标（不解析就比不出"是不是同一个"）');

      // ⑧ 清理判据：只认快捷方式
      ok(stashclean.isCleanable('a.lnk') && stashclean.isCleanable('b.URL'),
        '清理只碰 .lnk / .url');
      ok(!stashclean.isCleanable('报告.docx') && !stashclean.isCleanable('照片.jpg')
        && !stashclean.isCleanable('某文件夹'),
        '★ 文档 / 图片 / 文件夹不参与整理（它们同名是内容不同，合并就是丢数据）');

      ok(stashclean.baseNameOf('火绒 (2).lnk') === '火绒.lnk'
        && stashclean.baseNameOf('火绒（3）.lnk') === '火绒.lnk'
        && stashclean.baseNameOf('火绒.lnk') === '火绒.lnk',
        '认得出全角/半角的副本编号');
      ok(stashclean.linkKey('C:/A/X.exe', '') === stashclean.linkKey('c:\\a\\x.exe', ''),
        '★ 同一个目标（斜杠方向/大小写不同）算同一个快捷方式');
      ok(stashclean.linkKey('C:\\a\\x.exe', '--a') !== stashclean.linkKey('C:\\a\\x.exe', '--b'),
        '★ 参数不同就不是同一个（同一个 exe 的不同启动参数是两件事）');

      // ⑨ 失效判据：三条同时满足才算 —— 宁可漏判，不可错删
      const mkStat = (alive) => {
        const set = new Set(alive.map(s => String(s).toLowerCase().replace(/\//g, '\\')));
        return (p) => {
          const k = String(p).toLowerCase().replace(/\//g, '\\');
          if (/^[a-z]:\\$/.test(k)) return {};        // 盘符在线
          if (set.has(k)) return {};
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        };
      };
      const st1 = mkStat(['C:\\Program Files\\火绒\\hr.exe']);
      ok(stashclean.isGone('C:\\Program Files\\火绒\\hr.exe', st1) === false,
        '目标还在 → 不算失效');
      ok(stashclean.isGone('C:\\Program Files\\已卸载\\x.exe', st1) === true,
        '★ 绝对路径 + ENOENT → 判失效（软件卸载了，快捷方式成了死链）');
      ok(stashclean.isGone('Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', st1) === false,
        '★★ UWP 的 AppUserModelID 不是路径，绝不判失效（判错就把「计算器」删了）');
      ok(stashclean.isGone('', st1) === false && stashclean.isGone('notepad.exe', st1) === false,
        '★★ 空目标 / 裸命令名不判失效（shell 命名空间与 PATH 命令解析不出路径）');
      ok(stashclean.isGone('\\\\server\\share\\x.exe', st1) === false,
        '★★ 网络位置连不上 ≠ 没了（拔了网线不该把快捷方式清掉）');
      const stDenied = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
      ok(stashclean.isGone('C:\\x\\y.exe', stDenied) === false,
        '★★ 只有 ENOENT/ENOTDIR 才算失效（EACCES 是没权限看，文件可能好好的）');
      const stNoDrive = (p) => {
        const k = String(p).toLowerCase().replace(/\//g, '\\');
        if (/^[a-z]:\\$/.test(k)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      };
      ok(stashclean.isGone('E:\\备份\\a.exe', stNoDrive) === false,
        '★★ 盘没接入（U 盘拔了）不判失效 —— 否则一拔盘就把整批快捷方式清光');

      // ⑩ 扫一遍：失效 + 重复，留哪份有讲究
      const st2 = mkStat(['C:\\App\\火绒.exe', 'C:\\App\\星布谷地.exe', 'C:\\App\\Chrome.exe']);
      const r10 = stashclean.scan([
        { name: '火绒安全软件.lnk', target: 'C:\\App\\火绒.exe', args: '' },
        { name: '火绒安全软件 (2).lnk', target: 'C:\\App\\火绒.exe', args: '' },
        { name: '火绒安全软件 (3).lnk', target: 'C:\\App\\火绒.exe', args: '' },
        { name: 'PiuLink.lnk', target: 'C:\\App\\PiuLink.exe', args: '' },
        { name: '星布谷地 (2).lnk', target: 'C:\\App\\星布谷地.exe', args: '' },
        { name: '控制面板 (2).lnk', target: '', args: '' },
        { name: '笔记.txt', target: 'C:\\App\\没了.txt', args: '' },
      ], { statSync: st2 });
      ok(r10.dead.length === 1 && r10.dead[0].name === 'PiuLink.lnk',
        `★ 只清「目标明确已删」的（实际 ${r10.dead.map(x => x.name).join(' / ')}）`);
      ok(r10.dup.length === 2 && r10.keep.includes('火绒安全软件.lnk')
        && r10.dup.every(x => x.keep === '火绒安全软件.lnk'),
        '★★ 同目标多份只留一份，且优先留**不带编号**的那份');
      ok(!r10.dup.some(x => x.name === '星布谷地 (2).lnk'),
        '★★ 只有一份的就算带编号也不删（名字难看≠该删，目标还在就留着）');
      // ★ v2.0.32：它没被删，只是被**去掉编号改了个名**（keep 里报的是改名后的名字）
      ok(!r10.dead.some(x => x.name === '控制面板 (2).lnk')
        && !r10.dup.some(x => x.name === '控制面板 (2).lnk')
        && r10.keep.includes('控制面板.lnk'),
        '★★ 解析不出目标的一律不判失效、不判重复（shell 命名空间，追目标必误判）；最多只去掉编号改名');
      ok(!r10.dead.some(x => x.name === '笔记.txt') && !r10.dup.some(x => x.name === '笔记.txt'),
        '★ 非快捷方式连"失效"都不判（传进来了也忽略）');

      const rows10 = stashclean.toRows(r10);
      ok(rows10.every(x => x.level === 'certain'),
        '清单里每一条都是「确定」级 —— 界面上才敢默认全选');
      ok(rows10.find(x => x.name === 'PiuLink.lnk').reason.includes('已不存在')
        && rows10.find(x => x.name === '火绒安全软件 (2).lnk').reason.includes('火绒安全软件.lnk'),
        '★ 每条都写清理由（点「确定失效」时人得看得懂为什么）');

      // ⑩b v2.0.31（用户给的判据）：**保证还剩一个不带编号的**，才清带编号的
      const r11 = stashclean.scan([
        { name: '星布谷地 (3).lnk', target: 'G:\\miHoYo Launcher\\launcher.exe', args: '' },
        { name: '星布谷地 (4).lnk', target: 'G:\\miHoYo Launcher\\launcher.exe', args: '' },
      ], { statSync: mkStat(['G:\\miHoYo Launcher\\launcher.exe']) });
      ok(r11.dup.length === 0 && r11.keep.length === 2,
        '★★ 整组都带编号（原件早已失效/被删）→ 一条都不动：删下去只剩一个带编号的，既没变干净又少一个入口');
      ok(stashclean.scan([
        { name: '搞机工具箱 (2).lnk', target: 'D:\\app\\gj.exe', args: '' },
      ], { statSync: mkStat(['D:\\app\\gj.exe']) }).keep.length === 1,
        '★ 带编号但目标还活着、且只有这一份 → 保留（那是这个程序在文件夹里唯一的入口）');
      const r12 = stashclean.scan([
        { name: 'WizTree.lnk', target: 'C:\\App\\WizTree.exe', args: '' },
        { name: 'WizTree64.exe.lnk', target: 'C:\\App\\WizTree.exe', args: '' },
      ], { statSync: mkStat(['C:\\App\\WizTree.exe']) });
      ok(r12.dup.length === 1 && r12.keep[0] === 'WizTree.lnk',
        '★ 干净名字之间仍有多份（同一个 exe 的两个开始菜单项）→ 留名字短的，其余仍算重复');
      ok(stashclean.scan([
        { name: '火绒安全软件.lnk', target: 'C:\\App\\hr.exe', args: '' },
        { name: '火绒安全软件 (2).lnk', target: 'C:\\App\\hr.exe', args: '' },
      ], { statSync: mkStat(['C:\\App\\hr.exe']) }).dup[0].keep === '火绒安全软件.lnk',
        '★★ 组里有干净名字 → 清带编号的，且 keep 必须指向那个干净名字');

      // ⑩c v2.0.32：去编号改名（只改不删）
      ok(stashclean.copyNo('星布谷地 (3).lnk') === 3 && stashclean.copyNo('星布谷地（12）.lnk') === 12
        && stashclean.copyNo('星布谷地.lnk') === 0,
        '认得出副本编号（全角半角都行），没有编号算 0');

      const NEWH = 'G:\\Program Files\\miHoYo Launcher\\launcher.exe';
      const OLDH = 'G:\\Program Files\\HoYoPlay\\launcher.exe';
      const GJTOOL = 'D:\\233\\第三方工具\\搞机工具箱11.0.0\\搞机工具箱v11.exe';
      const stR = mkStat([NEWH, GJTOOL]);
      const r13 = stashclean.scan([
        { name: '星布谷地.lnk', target: OLDH, args: '' },
        { name: '星布谷地 (2).lnk', target: OLDH, args: '' },
        { name: '星布谷地 (3).lnk', target: NEWH, args: '' },
        { name: '星布谷地 (4).lnk', target: NEWH, args: '' },
        { name: '搞机工具箱v11.exe - 快捷方式 (2).lnk', target: GJTOOL, args: '' },
        { name: '控制面板 (2).lnk', target: '', args: '' },
        { name: '控制面板.lnk', target: '', args: '' },
      ], { statSync: stR });
      ok(r13.rename.some(x => x.name === '星布谷地 (3).lnk' && x.to === '星布谷地.lnk'),
        `★★ 原件失效被删掉之后，剩下那份带编号的**改回干净名字**（实际 ${r13.rename.map(x => x.name + '→' + x.to).join(', ') || '空'}）`);
      ok(!r13.rename.some(x => x.name === '星布谷地 (4).lnk'),
        '★★ 同一个干净名字只给一份（编号小的先拿）：(4) 保留原编号，不能两份都叫星布谷地.lnk');
      ok(r13.rename.some(x => x.name.startsWith('搞机工具箱v11.exe - 快捷方式')),
        '★ 唯一入口那份也去掉编号（改名不动文件，所以比删掉安全）');
      ok(!r13.rename.some(x => x.name === '控制面板 (2).lnk'),
        '★★ 干净名字被一份"留住"的项占着就不改（控制面板.lnk 还在 → 让路）');
      ok(r13.keep.includes('星布谷地.lnk') && !r13.keep.includes('星布谷地 (3).lnk'),
        '★ keep 里报的是改名后的名字（界面照着它显示才不会前后不一致）');

      ok(stashclean.scan([
        { name: '笔记 (2).lnk', target: 'C:\\App\\x.exe', args: '' },
        { name: '笔记.lnk', target: 'C:\\App\\x.exe', args: '' },
      ], { statSync: mkStat(['C:\\App\\x.exe']) }).rename.length === 0,
        '★ 干净名字本来就在、带编号的又该删 → 不列改名（删掉就完事了）');

      const rows13 = stashclean.toRows(r13);
      ok(rows13.some(x => x.kind === 'rename' && x.to && x.reason.includes('改名为')),
        '清单里有「改名」这一档，且写明改成什么');

      // 主进程：先删后改、只 renameSync、目标被占就记失败
      const applyAt2 = mainSrcC.indexOf("ipcMain.handle('ql:stash:clean-apply'");
      const applySrc2 = mainSrcC.slice(applyAt2, applyAt2 + 3600);
      ok(applySrc2.indexOf("for (const row of dels)") < applySrc2.indexOf("for (const row of rens)"),
        '★★ 先删后改：`星布谷地.lnk` 那份删掉之后，(3) 才腾得出干净名字');
      ok(/fs\.renameSync\(from, to\)/.test(applySrc2) && /已被占用/.test(applySrc2),
        '★ 改名走 renameSync，目标名字被占就记失败（不硬覆盖）');
      ok(/renamed\.push\(\{ from: row\.name, to: row\.to \}\)/.test(applySrc2),
        '★ 改名结果带回来（界面要说清"改名 N 个"）');
      ok(/kind === 'dead' \|\| x\.kind === 'dup'/.test(applySrc2),
        '★ 删除只取 dead/dup，改名那档**绝不进删除循环**');

      // 界面
      const htmlR = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
      const cssR = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
      const appR = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      ok(/\.gsrc\.ren/.test(cssR), '「改名」标记有独立配色（不能跟"失效"一样红，那会让人以为要删东西）');
      ok(/kind === 'rename'/.test(appR) && /改名/.test(appR),
        '渲染层认得出「改名」这一档');
      ok(/pickRen/.test(appR) && /只去掉编号改名/.test(appR),
        '★ 确认框写清"多少个只改名、一个都不会少"（别让人以为全都要删）');
      ok(/id="btnScGo">整理选中项</.test(htmlR),
        '按钮文案从"清理"改成"整理"（这一档不再只是删；★「清理无效项」那个弹窗的按钮不受影响）');
      ok(/id="btnStashClean">整理…</.test(htmlR),
        '设置里的入口也叫「整理…」（跟弹窗里的动作一致）');

      // ⑪ 两个 IPC：扫 / 执行，且执行前重扫、先备份、走回收站
      const htmlSm = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
      const cssSm = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
      const preloadSm = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
      const appSm = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      ok(/'ql:stash:clean-scan'/.test(mainSrcC) && /'ql:stash:clean-apply'/.test(mainSrcC),
        '主进程两个 IPC：clean-scan / clean-apply');
      const applyAt = mainSrcC.indexOf("ipcMain.handle('ql:stash:clean-apply'");
      const applySrc = mainSrcC.slice(applyAt, applyAt + 3000);
      ok(applySrc.indexOf('collectStashEntries(') < applySrc.indexOf('writeConfigBackup(cfg'),
        '★★ 执行时重新扫一遍再重判（渲染层拿的是几十秒前的清单，也可能被伪造）');
      ok(applySrc.indexOf('writeConfigBackup(cfg') < applySrc.indexOf('shell.trashItem('),
        '★ 先备份配置，再动文件');
      ok(/shell\.trashItem\(full\)/.test(applySrc) && !/unlinkSync/.test(applySrc),
        '★★ 删文件走回收站（shell.trashItem），不是 unlink —— 误删能捞回来');
      ok(/备份没写成，已放弃这次整理/.test(applySrc),
        '★ 备份写不出来就整批放弃，一项都不删');
      ok(/stashclean\.toRows\(stashclean\.scan\(entries\)\)\.filter\(x => want\.has\(x\.name\)\)/.test(applySrc),
        '★★ 只删「重新扫出来的、且用户勾了的」交集 —— 渲染层传来的名字不能直接当删单');
      ok(/stashCleanScan: \(\) => ipcRenderer\.invoke\('ql:stash:clean-scan'\)/.test(preloadSm)
        && /stashCleanApply: names => ipcRenderer\.invoke\('ql:stash:clean-apply', names\)/.test(preloadSm),
        'preload 暴露 stashCleanScan / stashCleanApply');

      // ⑫ 界面接线
      ok(/id="btnStashClean"/.test(htmlSm) && /id="stashCleanOverlay"/.test(htmlSm),
        '设置里「整理收纳目录」入口 + 独立弹窗');
      ok(/id="btnScAll"/.test(htmlSm) && /id="btnScNone"/.test(htmlSm) && /id="btnScGo"/.test(htmlSm),
        '弹窗有 全选 / 全不选 / 确定 三个按钮');
      ok(/async function openStashClean/.test(appSm) && /function renderScList/.test(appSm)
        && /async function doStashClean/.test(appSm),
        '渲染层三段：检查 → 画清单 → 执行');
      ok(/API\.stashCleanScan\(\)/.test(appSm) && /API\.stashCleanApply\(/.test(appSm),
        '渲染层两个调用都接线了');
      ok(/\.gsrc\.bad/.test(cssSm),
        '★ 「失效」标记有独立配色（与「重复」区分开）');
    }

    // —— v2.0.23：同步收纳文件夹 + 公共桌面（%PUBLIC%\Desktop）——
    {
      const stashsync = require('../src/lib/stashsync');
      const importerX = require('../src/lib/importer');
      const preloadX = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
      const htmlX = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
      const appSrcX = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');

      // ① 差集口径必须与导入侧逐字一致 —— 否则「说缺 12 个 → 勾了 → 全被当重复跳过 → 已添加 0 项」
      ok(stashsync.keyOf('app', 'C:\\A\\X.exe') === importerX.keyOf({ type: 'app', path: 'C:/a/x.EXE' }),
        '★★ 差集口径与 importer.keyOf 逐字一致（大小写/斜杠方向不同也算同一个）');

      // ② `.lnk` / `.url` 要先折算成真实身份再比，否则同一样东西会被当成"缺的"再导一遍
      const lnk = 'C:\\stash\\Flix.lnk';
      const urlf = 'C:\\stash\\Game.url';
      const dirA = 'C:\\stash\\某项目';
      const exe = 'C:\\stash\\tool.exe';
      const groupsA = [
        { id: 'a', items: [{ type: 'app', path: 'C:/stash/TOOL.exe' }] },        // 已有（写法不同）
        { id: 'b', items: [{ type: 'app', path: 'D:\\Apps\\flix.exe' }] },       // .lnk 的目标
        { id: 'c', items: [{ type: 'url', path: 'steam://rungameid/1' }] },      // .url 的目标
      ];
      const rA = stashsync.findMissing([exe, lnk, urlf, dirA], groupsA, {
        resolveLnk: s => (s === lnk ? { target: 'D:\\Apps\\flix.exe', args: '' } : null),
        readUrl: f => (f === urlf ? 'steam://rungameid/1' : ''),
        isDir: f => f === dirA,
      });
      ok(rA.total === 4 && rA.inApp === 3 && rA.missing.length === 1 && rA.missing[0].src === dirA,
        `★★ 4 项里只有真缺的那 1 项被列出（.lnk/.url 按解析后的目标认，实得 ${rA.inApp}/${rA.total}）`);
      ok(rA.missing[0].type === 'folder', '目录按 folder 类型算（别导成"程序"）');

      // ③ 解析不到时的退路要跟 importer 一样：按快捷方式本身算 app
      const rB = stashsync.findMissing(['C:\\stash\\坏.lnk'], [], { resolveLnk: () => null });
      ok(rB.missing.length === 1 && rB.missing[0].path === 'C:\\stash\\坏.lnk' && rB.missing[0].type === 'app',
        '★ .lnk 解析不到目标时按快捷方式本身算（与 importer 的退路一致）');
      const rC = stashsync.findMissing(['C:\\stash\\空.url'], [], { readUrl: () => '' });
      ok(rC.missing[0].type === 'app' && rC.missing[0].path === 'C:\\stash\\空.url',
        '★ 读不到 URL= 的 .url 也算 app（绝不凭空造网址）');

      // ★★ 真机探针抓到的 bug：以前非目录一律算 `app`，而导入侧 `.txt` 存的是 `file`
      //    → 那两个 .txt 永远"缺"，补进去下一轮扫描还是"缺"，怎么点都补不完。
      const shTxt = stashsync.shapeOf('C:\\stash\\报告.txt', {});
      ok(shTxt.type === importerX.classifyBasic('C:\\stash\\报告.txt').type,
        `★★ 普通文件的类型与导入侧同源（.txt → ${shTxt.type}，不是硬写的 app）`);
      ok(stashsync.shapeOf('C:\\stash\\x.ps1', {}).type === 'script', '.ps1 算 script（与导入侧一致）');
      ok(stashsync.shapeOf('C:\\stash\\a.bat', {}).type === 'script', '.bat 算 script（与导入侧一致）');
      // `.url` 的地址要过 normalizeUrl（导入侧存的就是规整后的形态）
      const shUrl = stashsync.shapeOf('C:\\stash\\a.url', { readUrl: () => 'example.com' });
      ok(shUrl.type === 'url' && shUrl.path === 'http://example.com',
        '★ .url 的地址走 normalizeUrl（跟导入侧存的一致，否则永远认不出是同一个网址）');

      // ④ 桌面是两个目录合并显示的：只盯 app.getPath('desktop') 会漏掉公共桌面
      ok(/function sharedDesktopDir\(\)[\s\S]{0,600}process\.env\.PUBLIC/.test(mainSrcC),
        '★★ 认出公共桌面 %PUBLIC%\\Desktop（用户往桌面放的东西可能落在这儿）');
      const wdAt = mainSrcC.indexOf('function desktopWatchDirs');
      const wdSrc = wdAt >= 0 ? mainSrcC.slice(wdAt, wdAt + 500) : '';
      ok(wdSrc.includes('sharedDesktopDir()') && wdSrc.indexOf("app.getPath('desktop')") >= 0,
        '★★ 桌面监控同时盯用户桌面与公共桌面（前者由 app.getPath 拿、后者单独算）');
      ok(/deskWatchBase = new Map\(dirs\.map/.test(mainSrcC) && /deskWatchBase\.set\(dir, cur\)/.test(mainSrcC),
        '★ 基线按目录各存一份（Map<dir, Set<name>>），逐目录 diff 才不会张冠李戴');
      // ★★ v2.0.25：公共桌面**能删**（ACL 给了 Delete，只是不能新建文件）→ 不再分 movable/readonly
      ok(!/const movable = pass\.filter/.test(mainSrcC) && !/const readonly = pass\.filter/.test(mainSrcC),
        '★★ 公共桌面也一起搬（"不能新建文件" ≠ "不能删"；搬走 = 复制 + 删源，两步都不需要写权限）');

      // ⑤ 收纳搬两个桌面、还原只回用户桌面
      const runAtX = mainSrcC.indexOf("ipcMain.handle('ql:stash:run'");
      const runSrcX = runAtX >= 0 ? mainSrcC.slice(runAtX, runAtX + 900) : '';
      ok(runSrcX.includes('stashTargets()'),
        '★★ 收纳时用户桌面与公共桌面一起搬（以前只搬用户桌面，公共桌面那份永远留在桌上）');
      const backAtX = mainSrcC.indexOf("ipcMain.handle('ql:stash:restore'");
      const backSrcX = backAtX >= 0 ? mainSrcC.slice(backAtX, backAtX + 600) : '';
      ok(backSrcX.includes('userDesktopDir()') && backSrcX.indexOf('desktopDirOf()') < 0,
        '★ 还原只往用户桌面搬（公共桌面往里放东西要管理员权限，且那是全机器共享的位置）');
      ok(/sharedCount: pub\.length/.test(mainSrcC) && /ownCount: all\.length - pub\.length/.test(mainSrcC),
        '「桌面还剩几项」拆出公共桌面占几项（数得清，用户才知道为什么还有）');

      // ⑥ 补全是「补索引」，不是搬文件：只读磁盘 + 只加启动项；且**三个来源**都要扫
      ok(/ipcMain\.handle\('ql:stash:sync-scan', \(\) => scanUnrecognized\(\)\)/.test(mainSrcC)
        && /ipcMain\.handle\('ql:stash:sync-apply'/.test(mainSrcC),
        '主进程提供 补全扫描 / 补全导入 两个口（扫描只有一份实现 scanUnrecognized）');
      const scanAtX = mainSrcC.indexOf('async function scanUnrecognized');
      const scanSrcX = scanAtX >= 0 ? mainSrcC.slice(scanAtX, scanAtX + 2600) : '';
      ok(scanSrcX.includes("addRoot(userDesktopDir(), 'desktop')")
        && scanSrcX.includes("addRoot(sharedDesktopDir(), 'shared')")
        && scanSrcX.includes("addRoot(sdir, 'stash')"),
        '★★ 对账三个来源：用户桌面 + 公共桌面 + 收纳目录（漏一个就还会有"桌面上有、启动器没有"）');
      ok(scanSrcX.includes('desktopwatch.isJunk') && scanSrcX.includes('stash.shouldStash'),
        '★ 桌面用 isJunk、收纳用 shouldStash 过滤（否则 desktop.ini 会被列成"未识别"）');
      ok(/const bases = \[userDesktopDir\(\), sharedDesktopDir\(\), stashDirOf\(cfg\)\]/.test(mainSrcC),
        '★ sync-apply 只认这三个来源目录下面一层（渲染层传来的路径不当信任凭据）');
      ok(/const fromStash = inside\.filter\(s => underBase\(s\) === sdir\)/.test(mainSrcC)
        && /const fromDesk = inside\.filter\(s => underBase\(s\) !== sdir\)/.test(mainSrcC),
        '★★ 桌面来的项和收纳目录来的项分开处理（一个记 stashIds、一个不记）');
      ok(/async function importStashed\(cfg, paths, emit, \{ recordIds = true \} = \{\}\)/.test(mainSrcC)
        && /if \(recordIds\) cfg\.settings\.stashIds/.test(mainSrcC),
        '★★ 只有真的从收纳目录搬进来的才记 stashIds —— 桌面项记进去会被「还原」误删');
      ok(/groupId: null,\s*\n?\s*emit: p => \{ if \(p\.phase !== 'done'\) stashProgress\(p\); \}/.test(mainSrcC),
        '★ 桌面来的项走智能分类（跟拖入一致），不塞进「桌面收纳」组');
      ok(/writeConfigBackup\(cfg, 'stashsync'\)/.test(mainSrcC),
        '同步前整份备份（快照里能看到，可撤回）');
      ok(/importer\.resolveShortcuts\(lnks\)/.test(mainSrcC),
        '★ .lnk 复用 importer 的分块解析（别在扫描里另写一份，32767 上限栽过一次）');

      // ⑦ 桥与界面
      ok(preloadX.includes("ipcRenderer.invoke('ql:stash:sync-scan')")
        && preloadX.includes("ipcRenderer.invoke('ql:stash:sync-apply'"),
        'preload 暴露 stashSyncScan / stashSyncApply');
      ok(htmlX.includes('id="btnStashSync"') && htmlX.includes('id="syncOverlay"')
        && htmlX.includes('id="syncList"') && htmlX.includes('id="btnSyncGo"')
        && htmlX.includes('补全未识别的项'),
        '设置里一行「补全未识别的项」+ 逐项勾选的独立弹窗');
      const ovAt = s => htmlX.indexOf(`id="${s}"`);
      ok(ovAt('syncOverlay') > ovAt('setOverlay'),
        '★ #syncOverlay 在 DOM 里排在 #setOverlay 之后（同层级靠 DOM 顺序压在上面，才不用藏设置面板）');
      ok(ovAt('syncOverlay') > ovAt('confirmOverlay'),
        '★ 更要排在 #confirmOverlay 之后 —— 但确认框靠 z-index:70 压住它，这里只是说明层级谁也别再往前挪');
      ok(/\$\('#btnStashSync'\)\.addEventListener\('click', openStashSync\)/.test(appSrcX),
        '按钮接上去了');
      ok(/function doStashSync[\s\S]{0,700}API\.stashSyncApply\(srcs\)/.test(appSrcX),
        '★ 导入走主进程（不搬文件、只加启动项）');
      // ★ 打开设置时后台扫一次，把「还有 N 项没识别」写进那一行 —— 漏网的东西要看得见
      ok(/refreshStashInfo\(\);[\s\S]{0,200}refreshSyncInfo\(\)/.test(appSrcX),
        '★★ 打开设置就后台对账一次（那一行直接显示"还有 N 项没识别"，不点进去也知道有漏的）');
      ok(/async function refreshSyncInfo[\s\S]{0,400}state\.probeMode\) return/.test(appSrcX),
        '★ 探针模式跳过自动对账（要起 PowerShell 解析 .lnk，探针必须离线可重复）');
      ok(/WHERE_TXT = \{ desktop: '桌面', shared: '公共桌面', stash: '收纳' \}/.test(appSrcX),
        '★ 列表里标出每项来自哪儿（桌面 / 公共桌面 / 收纳）');
    }

    // —— v2.0.17：启动项去重 + .lnk 批量解析分块 ——
    {
      const dedup = require('../src/lib/dedup');
      const scanSrcQ = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'scan.js'), 'utf8');
      const impSrcQ = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'importer.js'), 'utf8');
      const appSrcQ = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      const preloadQ = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
      const htmlQ = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
      const cssQ = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');

      // ① 身份 = 类型 + 目标 + 参数
      const npA = { id: 'a', name: 'Notepad', path: 'C:\\Windows\\notepad.exe', type: 'app' };
      const npB = { id: 'b', name: '记事本', path: 'c:/windows/NOTEPAD.exe', type: 'app' };
      ok(dedup.identityOf(npA, null) === dedup.identityOf(npB, null),
        '★ 同一条路径换个大小写/斜杠方向仍算同一个（归一后再比）');
      const cmd1 = { id: 'c', name: '命令提示符', path: 'cmd.exe', type: 'app' };
      const cmd2 = { id: 'd', name: 'Developer Command Prompt', path: 'cmd.exe', type: 'app', args: '/k "C:\\VsDevCmd.bat"' };
      ok(dedup.identityOf(cmd1, null) !== dedup.identityOf(cmd2, null),
        '★★ 参数不同不算重复（cmd.exe 与带 /k 的开发人员命令行是两回事，误删就是灾难）');
      ok(dedup.identityOf({ id: 'e', path: 'C:\\x.exe', type: 'app', args: '  -N   foo ' }, null)
        === dedup.identityOf({ id: 'f', path: 'C:\\x.exe', type: 'app', args: '-n foo' }, null),
        '参数也做归一（多余空白、大小写不影响判重）');
      ok(dedup.identityOf({ id: 'g', path: 'C:\\x.lnk', type: 'app' }, { target: 'C:\\x.exe', args: '' })
        === dedup.identityOf({ id: 'h', path: 'C:\\x.exe', type: 'app' }, null),
        '★ 给了 .lnk 解析结果就按目标判身份（.lnk 与 .exe 才认得出是同一个程序）');
      ok(dedup.identityOf({ id: 'i', name: 'D', path: 'C:\\d', type: 'folder' }, null)
        !== dedup.identityOf({ id: 'j', name: 'D', path: 'C:\\d', type: 'app' }, null),
        '不同类型（文件夹 / 程序）永不互相判重');

      // ①-b v2.0.20：裸命令名 ≡ %SystemRoot%\System32\同名
      //   ★ 系统工具在配置里有两种存法：自建项写 `calc.exe`，开始菜单导入的是 .lnk → 解析到完整路径。
      //     裸名按 resolve.js 的顺序本来就先找 System32，所以确实是同一个程序。
      const same = (a, b) => dedup.identityOf({ id: 'x', path: a, type: 'app' }, null)
        === dedup.identityOf({ id: 'y', path: b, type: 'app' }, null);
      ok(same('calc.exe', 'C:\\Windows\\System32\\calc.exe'),
        '★ 裸命令名与 System32 下的完整路径算同一个（自建「计算器」与开始菜单那条是同一样东西）');
      ok(same('services.msc', 'C:\\Windows\\System32\\services.msc'), '.msc 的裸名同理');
      ok(same('regedit.exe', 'C:\\Windows\\regedit.exe'),
        '★ regedit 住在 Windows 根下（不在 System32），只认 System32 会漏掉它');
      ok(!same('calc.exe', 'C:\\Windows\\System32\\win32calc.exe'),
        '★★ 裸名 calc.exe 与 win32calc.exe 是**两个程序**（calc.exe 只是跳转壳）—— 绝不能因为名字像就合并');
      ok(!same('python.exe', 'C:\\Python311\\python.exe'),
        '★ 非 System32 目录里的同名 exe 不算同一个（否则全机搜到的 python.exe 会被合成一个）');
      ok(!same('foo.exe', 'C:\\Windows\\SysWOW64\\foo.exe'),
        '★★ SysWOW64 里的是 32 位版本，是另一个文件，刻意不归并');
      ok(!same('bar.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\bar.exe'),
        '只认 Windows / System32 的正下方一层，更深的子目录不算');
      ok(!same('D:\\a\\app.exe', 'D:\\b\\app.exe'), '两个不同目录里的同名程序当然不是同一个');

      // ② 留哪条：收藏 > 用过 > 直接指向 exe > 建得早
      const lnkI = { id: 'k', path: 'C:\\a.lnk', type: 'app' };
      const exeI = { id: 'l', path: 'C:\\a.exe', type: 'app' };
      ok(dedup.better(lnkI, exeI) === exeI, '★ 直接指向 exe 的那条留下（.lnk 图标还得再解析一次）');
      ok(dedup.better({ id: 'm', path: 'C:\\a.lnk', favorite: true }, exeI).id === 'm',
        '收藏优先于「直接指向 exe」');
      ok(dedup.better({ id: 'n', path: 'C:\\a.exe', useCount: 9 }, { id: 'o', path: 'C:\\a.exe' }).id === 'n',
        '都没收藏时，用得多的留下');

      // ②-b v2.0.25：名字结尾的 (2)/(3) 是**副本**，优先淘汰带副本后缀的那条
      ok(dedup.copySuffix('Gopeed (2)') === 2, '★ 认全角/半角括号 + 结尾数字');
      ok(dedup.copySuffix('QQ（3）') === 3, '全角括号也认');
      ok(dedup.copySuffix('  X ( 12 )  ') === 12, '首尾空格、括号内空格都不影响');
      ok(dedup.copySuffix('百度网盘') === 0, '普通中文名不算副本');
      ok(dedup.copySuffix('Intel(R) Graphics') === 0,
        '★★ 括号在中间、后面还有字的**不是**副本（按"结尾括号数字"判，别误伤 Intel(R) / 7-Zip (x64)）');
      ok(dedup.copySuffix('7-Zip (x64)') === 0, '7-Zip (x64) 同理，不是副本');
      ok(dedup.copySuffix('') === 0 && dedup.copySuffix(null) === 0, '空名/缺名不炸');
      ok(dedup.better(
        { id: 'p', name: 'Gopeed (2)', path: 'C:\\a.exe', icon: 'data:image/png;base64,AA' },
        { id: 'q', name: 'Gopeed', path: 'C:\\a.exe', icon: '📦' },
      ).id === 'q',
        '★★ 副本 + 有真图标  打不过  原件 + emoji —— 用户要的是「优先清理 (2) 的」');
      ok(dedup.better(
        { id: 'r', name: 'Gopeed (2)', path: 'C:\\a.exe', favorite: true },
        { id: 's', name: 'Gopeed', path: 'C:\\a.exe' },
      ).id === 'r',
        '收藏还是最优先（用户手动钉住的副本不动它）');

      // ③ 分组结果：一条留下、其余全进 removeIds；干净项一个都不动
      const found = dedup.findDuplicates([
        { id: '1', groupId: 'g1', groupName: '软件', name: 'QQ', path: 'C:\\QQ.exe', type: 'app', useCount: 3 },
        { id: '2', groupId: 'g2', groupName: '社交', name: 'QQ', path: 'C:\\qq.lnk', type: 'app' },
        { id: '3', groupId: 'g1', groupName: '软件', name: 'A', path: 'C:\\a.exe', type: 'app' },
      ], new Map([['C:\\qq.lnk', { target: 'C:\\QQ.exe', args: '' }]]));
      ok(found.groups.length === 1 && found.total === 1 && found.removeIds[0] === '2',
        `★ .lnk 解析到同一个 exe → 判为重复，只删快捷方式那条（实收 ${found.total} 项）`);
      ok(found.groups[0].keep.id === '1', '留下的那条是「用过 + 直接指向 exe」的');
      const three = dedup.findDuplicates([
        { id: 'x1', name: 'X', path: 'C:\\x.exe', type: 'app' },
        { id: 'x2', name: 'X', path: 'C:\\x.exe', type: 'app' },
        { id: 'x3', name: 'X 副本', path: 'C:\\x.exe', type: 'app' },
      ], null);
      ok(three.groups.length === 1 && three.groups[0].dups.length === 2 && three.total === 2,
        '同一个程序三份 → 留一份、删两份');
      ok(dedup.findDuplicates([], null).total === 0 && dedup.findDuplicates(null, null).total === 0,
        '空配置不报错');

      // ④ 摊平 + 只挑 .lnk 去解析
      const flat = dedup.collectItems([
        { id: 'g1', name: '软件', items: [{ id: 'p', name: 'A', path: 'C:\\a.lnk', type: 'app' }, { id: 'q', name: 'B', path: 'C:\\b.exe', type: 'app' }] },
      ]);
      ok(flat.length === 2 && flat[0].groupId === 'g1' && flat[0].groupName === '软件',
        '摊平后每项都带分组信息（界面要显示「在哪一组」）');
      ok(dedup.shortcutsToResolve(flat).length === 1 && dedup.shortcutsToResolve(flat)[0] === 'C:\\a.lnk',
        '★ 只拿 .lnk 去问 PowerShell（几百个 exe 不必解析）');

      // ⑤ 导入时就去重：开始菜单按「目标 + 参数」，注册表跳过已出现的 exe
      ok(/const menu = scanStartMenu\(\)/.test(scanSrcQ) && /importer\.resolveShortcuts\(lnks\)/.test(scanSrcQ),
        '★ 开始菜单的 .lnk 先解析成真实目标再参与判重（否则 .lnk 与 .exe 永远认不出是同一个）');
      const keyLine = (scanSrcQ.match(/const key = .*/) || [''])[0];
      ok(/out\.path/.test(keyLine) && /out\.args/.test(keyLine) && /toLowerCase/.test(keyLine),
        `开始菜单内部按「目标 + 参数」判重（当前：${keyLine.trim()}）`);
      ok(!/seen\.has\(it\.name\)|seen\.has\(name\)|seen\.has\(base\)/.test(scanSrcQ),
        '★ 旧的「按名字判重」已删（同名不同程序会被误杀）');
      ok(/if \(exeSeen\.has\(exe\)\) continue;/.test(scanSrcQ),
        '★ 注册表里同一个 exe 已在开始菜单出现就跳过（那条只是安装信息，没参数、图标也常常不是主程序）');

      // ⑥ .lnk 批量解析必须分块：一条 PowerShell 命令装不下几百条
      const chunkN = Number((impSrcQ.match(/const LNK_CHUNK = (\d+)/) || [])[1]);
      ok(chunkN > 0 && chunkN <= 60, `★ 每批 ${chunkN} 条（几百条一次 base64 会撑爆命令行上限）`);
      ok(/enc\.length > 30000/.test(impSrcQ),
        '★★ 编码后超 30000 字符就整块放弃（PowerShell 命令上限 32767，超了 spawn 报 ENAMETOOLONG 还静默返回空 —— 所有 .lnk 会退回快捷方式路径、图标空白、与注册表项重复）');
      ok(/function resolveShortcutsChunked/.test(impSrcQ) && /resolveShortcutsChunked\(list\)/.test(impSrcQ),
        'resolveShortcuts 走分块实现（函数名留着，调用方不用改）');
      ok(/running < LNK_PARALLEL/.test(impSrcQ) && /catch\(\(\) => \{ \/\* 单块失败/.test(impSrcQ),
        '几块并行跑，单块失败只少几条、不拖垮整批');

      // ⑦ 主进程两个口：找重复 / 删重复（删前备份，可撤销）
      ok(/ipcMain\.handle\('ql:dup:scan'/.test(mainSrcC) && /ipcMain\.handle\('ql:dup:apply'/.test(mainSrcC),
        '主进程两个 IPC：找重复 / 删重复');
      const dupAt = mainSrcC.indexOf("ipcMain.handle('ql:dup:apply'");
      const dupSrc = mainSrcC.slice(dupAt, dupAt + 1500);
      ok(dupSrc.indexOf("writeConfigBackup(cfg, 'dedup')") < dupSrc.indexOf('store.save(cfg)'),
        '★ 删之前先备份整份配置（快照里能恢复）');
      ok(/备份没写成，已放弃这次清理/.test(dupSrc), '备份写不出来就整批放弃，一项都不删');
      ok(/const items = dedup\.collectItems\(cfg\.groups\)/.test(mainSrcC)
        && /dedup\.findDuplicates\(items, map\)/.test(mainSrcC),
        '扫描口先摊平配置、再交给纯函数找重复');
      ok(/\/\^\(classify\|stash\|dedup\)-/.test(mainSrcC), '★ 撤销白名单认 dedup- 快照（否则删完撤销不了）');
      ok(/const kind = f\.startsWith\('stash-'\) \? 'stash' : \(f\.startsWith\('dedup-'\)/.test(mainSrcC),
        '快照列表带 dedup 类型（界面上看得到「去重」标签）');

      // ⑧ 界面接线
      ok(/btnDupScan'\)\.addEventListener\('click', openDupScan\)/.test(appSrcQ)
        && /btnDupGo'\)\.addEventListener\('click', doDupApply\)/.test(appSrcQ),
        '「检查…」按钮与弹窗「删除」都接线了');
      ok(/function doDupApply[\s\S]{0,900}confirmDialog\(/.test(appSrcQ), '★ 删之前再确认一次');
      ok(/dupPreview = \{ groups: r\.groups, picked: new Set\(r\.groups\.flatMap\(/.test(appSrcQ),
        '默认全选（每组推荐的删除项已由 better() 挑过，用户还能自己勾掉）');
      ok(/dupScan: \(\) => ipcRenderer\.invoke\('ql:dup:scan'\)/.test(preloadQ)
        && /dupApply: ids => ipcRenderer\.invoke\('ql:dup:apply', ids\)/.test(preloadQ),
        'preload 暴露 dupScan / dupApply');
      ok(htmlQ.includes('id="btnDupScan"') && htmlQ.includes('id="dupOverlay"') && htmlQ.includes('id="dupList"'),
        '设置里有「清理重复项」入口，弹窗独立');
      ok(/snap-tag\.dedup/.test(cssQ) && /class="snap-tag dedup">去重/.test(appSrcQ),
        '快照列表的「去重」标签有独立配色');
      ok(/function renderDupList[\s\S]{0,700}第 \$\{gi \+ 1\} 组 · 保留/.test(appSrcQ),
        '★ 每组明写「保留哪条」—— 不能让人猜删的是哪一条');
      ok(/scan-item[\s\S]{0,80}data-id=/.test(appSrcQ) && /dupCount/.test(appSrcQ),
        '逐项勾选 + 实时显示已选数量');

      // ⑨ ★ 确认框必须盖在弹窗之上：全是一个 z-index，层级只看 DOM 顺序，
      //    而 #confirmOverlay 排得比 #dupOverlay / #snapOverlay / #classifyOverlay 早
      //    → 用户在「清理重复项」里点删除，确认框被压在下面，得先关弹窗才点得到（v2.0.18 修）。
      const zOf = sel => {
        const i = cssQ.indexOf(sel);
        if (i < 0) return NaN;
        const m = cssQ.slice(i, i + 160).match(/z-index:\s*(\d+)/);
        return m ? Number(m[1]) : NaN;
      };
      const zBase = zOf('.overlay {\n  position: fixed; inset: 0;');
      const zConfirm = zOf('#confirmOverlay, #promptOverlay');
      ok(Number.isFinite(zConfirm) && zConfirm > zBase,
        `★ 确认框/输入框的 z-index 必须高于普通弹窗（实为 ${zConfirm} > ${zBase}）`);
      const iConfirm = htmlQ.indexOf('id="confirmOverlay"');
      const iDup = htmlQ.indexOf('id="dupOverlay"');
      ok(iConfirm > 0 && iDup > iConfirm,
        '★ #dupOverlay 在 DOM 里排在 #confirmOverlay 之后 —— 这正是必须靠 z-index 抬一手的原因（别再按 DOM 顺序指望它）');
    }

    // —— v2.0.0：网站真实 favicon ——
    ok(/bufferToIconDataUrl/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'icon.js'), 'utf8'))
      && /bufferToIconDataUrl/.test(mainSrcC),
      '★ 图标字节 → dataURL 有统一入口（favicon 抓取用）');
    ok(/function fetchFaviconDataUrl/.test(mainSrcC) && /net\.fetch\(src/.test(mainSrcC),
      '★ 主进程抓 favicon（net.fetch 逐个源试）');
    ok(/function migrateFavicons/.test(mainSrcC) && /faviconRev/.test(mainSrcC),
      '★ 存量网站项一次性补 favicon（rev 开关，只跑一次）');

    // —— 渲染层 / 预加载接线 ——
    const htmlC = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    ok(htmlC.includes('sSmartClassify') && htmlC.includes('btnClassifyAll'),
      '设置面板有智能分类开关 + 一键整理按钮');
    const appSrcC = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    ok((appSrcC.match(/smartClassify:\s*\$\('#sSmartClassify'\)\.checked/g) || []).length >= 2,
      'smartClassify 字段贯通 settingsFromDom 与 saveSettings');
    ok(/function runClassifyAll/.test(appSrcC) && /function undoClassify/.test(appSrcC),
      '渲染层有一键整理（先预览后确认）与撤销');
    ok(/\$\('#btnClassifyAll'\)\.addEventListener\('click', runClassifyAll\)/.test(appSrcC),
      '一键整理按钮已接线');
    const preloadC = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
    ok(/classifyAll/.test(preloadC) && /classifyUndo/.test(preloadC) && /classifyList/.test(preloadC),
      '预加载暴露 classifyAll / classifyUndo / classifyList');
    ok(/bgPick/.test(preloadC) && /ql:bg:pick/.test(preloadC),
      '预加载暴露 bgPick（选背景图）');
    // —— 个性化（v2.0.6）：自定义背景图 + 模糊度 ——
    ok(/id="bgImg"/.test(htmlC) && /data-sec="personal"/.test(htmlC) && /id="sBgBlur"/.test(htmlC),
      '设置面板有「个性化」分区：背景图层 + 模糊度滑杆');
    ok(/function applyBackground/.test(appSrcC) && /function renderBgUI/.test(appSrcC),
      '渲染层有 applyBackground / renderBgUI（背景图与模糊度应用 + 文案）');
    ok(/bg:\s*state\.bgDraft/.test(appSrcC) && /bgBlur:\s*Number\(\$\('#sBgBlur'\)\.value\)/.test(appSrcC),
      '★ bg/bgBlur 贯通 settingsFromDom 与 saveSettings（和 patch 一一对应）');
    // —— 个性化（v2.0.7）：有自定义背景时，侧栏 + 卡片改成毛玻璃透出背景图 ——
    const cssBg = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
    ok(/body\.has-bg \.rail[\s\S]*?backdrop-filter/.test(cssBg) && /body\.has-bg \.card[\s\S]*?backdrop-filter/.test(cssBg),
      '★ 有背景时侧栏与卡片加 backdrop-filter 毛玻璃（透出一部分背景图）');
    ok(/body\.has-bg \.nav-new/.test(cssBg) && /color-mix\(in srgb, var\(--panel\)/.test(cssBg),
      '★ 侧栏/卡片/新建分组用半透明 --panel（color-mix）保证文字可读');
  }

  /* ==================================================================
     v2.0.33：「桌面收纳」从"装项的组"改成**镜像视图** + 启动自动对账
    用户报的三件事，根子都在这里：
       ① 新游戏被收进「桌面收纳」了，可游戏分组里没有它（分类被 groupId 短路）
       ② 整理收纳目录把文件改名了，界面上的名字还是带 (3) 的（配置没跟着改）
       ③ 收纳文件夹 210 个、收纳里只显示 104 个（stashIds 漏记 + 只看得见"变化"）
     ================================================================== */
  section('v2.0.33 桌面收纳 = 镜像视图 + 启动自动对账');
  {
    const mainR = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const appR = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const htmlR = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    const preR = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
    const storeR = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'store.js'), 'utf8');
    const syncR = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'stashsync.js'), 'utf8');
    const menusR = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'menus.js'), 'utf8');
    const classifyR = require('../src/lib/classify');
    const stashsyncR = require('../src/lib/stashsync');

    // ① 收纳来的项要**按分类归组**：以前 importStashed 传 groupId:'stash'，
    //    finalizeImport 的 `smartClassify && !groupId` 直接短路 → 游戏永远不进「游戏」组
    ok(/async function finalizeImport\(cfg, r, \{ groupId = null, emit = null, smart: forceSmart = null \}/.test(mainR)
      && /const smart = forceSmart === null \? \(cfg\.settings\.smartClassify !== false && !groupId\) : !!forceSmart;/.test(mainR),
      '★★ finalizeImport 支持强制 smart（收纳项也要分类，不受「智能分类」总开关与 groupId 影响）');
    ok(/async function importStashed[\s\S]{0,1400}smart: true/.test(mainR) && !/groupId: 'stash'/.test(mainR),
      '★★ importStashed 不再把项塞进 stash 组，而是 smart:true 走分类（同一份数据两个入口）');

    // ② 存量迁移：收纳组里的项按分类归位，组变空壳，stashIds 补全，只跑一次
    const mkStashCfg = () => ({
      settings: {},
      groups: [
        {
          id: 'stash', name: '桌面收纳', icon: '🗃️', items: [
            store.newItem('星布谷地', '🎮', 'app', 'G:\\Program Files\\miHoYo Launcher\\launcher.exe'),
            store.newItem('记事', '📄', 'file', 'C:\\Users\\T\\桌面收纳\\记事.txt'),
            store.newItem('某个工具', '🧰', 'app', 'C:\\Users\\T\\桌面收纳\\tool.exe'),
          ],
        },
        { id: 'dev', name: '开发', icon: '💻', items: [] },
      ],
    });
    const sc = mkStashCfg();
    const sv = store.migrateStashGroup(sc, classifyR.builtinRules());
    const stashG = sc.groups.find(g => g.id === 'stash');
    ok(sv.changed === true && sv.moved === 3 && stashG.items.length === 0,
      `★ 迁移把 ${sv.moved} 个收纳项挪走、原组清空（实际 moved=${sv.moved} 剩 ${stashG.items.length}）`);
    ok(sc.groups.some(g => g.name === '游戏' && g.items.some(i => i.name === '星布谷地')),
      '★★ 米哈游启动器（miHoYo Launcher）归「游戏」—— 星布谷地这类要真的进游戏分组');
    ok(sc.groups.some(g => g.name === '文本文档' && g.items.some(i => i.name === '记事')),
      '.txt → 「文本文档」（按扩展名的硬规则）');
    ok(sc.groups.some(g => g.name === '软件' && g.items.some(i => i.name === '某个工具')),
      '普通 .exe → 「软件」（拿不准就落桶，不猜）');
    ok(sc.settings.stashIds.length === 3, '★ 迁移同时补记 stashIds（否则镜像视图里看不到它们）');
    ok(store.migrateStashGroup(sc, classifyR.builtinRules()).changed === false,
      '★ 只跑一次（stashViewRev 开关，幂等）');
    ok(/const STASH_VIEW_REV = 1;/.test(storeR) && /stashViewRev/.test(storeR),
      '迁移版本号在 store.js 里唯一定义');
    ok(/const sv = store\.migrateStashGroup\(c, classifyRules\);/.test(mainR)
      && /sv\.changed/.test(mainR) && /收纳视图/.test(mainR),
      '主进程启动迁移链里接上了「收纳视图」这一步（并打日志）');

    // ③ 镜像视图：成员由 stashIds 跨组收集，不是那个组的 items
    ok(/function stashPairs\(\)/.test(appR)
      && /settings\) \|\| \{\}\)\.stashIds/.test(appR)
      && /for \(const g of state\.config\.groups\)[\s\S]{0,200}ids\.has\(i\.id\)/.test(appR),
      '★★ 镜像视图成员 = stashIds 里记着的项（跨所有分组收集）');
    ok(/if \(state\.active === 'stash'\) \{[\s\S]{0,200}return \[\{ id: '_stash'/.test(appR),
      '★ 切到「桌面收纳」时主区成员来自 stashPairs()，不是 group.items');
    ok(/const stashView = stashPairs\(\);[\s\S]{0,120}navRow\('stash', '🗃️', '桌面收纳', stashView\.length\)/.test(appR)
      && /if \(g\.id === 'stash'\) return;/.test(appR),
      '★ 侧栏计数看视图成员；那个空壳分组不再画第二遍');
    ok(/state\.active === 'all'\) \{[\s\S]{0,300}filter\(g => !\(g\.id === 'stash' && !\(g\.items \|\| \[\]\)\.length\)\)/.test(appR),
      '★ 「全部」里排掉空的 stash 组（否则多一个空 section，和侧栏不一致）');
    ok(/v === 'all' \|\| v === 'recent' \|\| v === 'fav' \|\| v === 'stash'/.test(appR),
      'isViewId 放行 stash（否则「记住上次打开的分组」回落到全部）');
    ok(/收纳文件夹里还没有东西/.test(appR), '桌面收纳视图有自己的空态文案（不是通用的"这里还没有内容"）');

    // ④ 视图内不许删 / 不许移（原件在收纳文件夹里，删项就是丢了入口）
    ok(/function deleteItem\([\s\S]{0,1800}if \(isStashSourced\(f\.i\.id\) \|\| f\.g\.id === 'stash'\)/.test(appR),
      '★★ 删除被拦：来自收纳的项不给删（文案指路"去收纳文件夹里动"）');
    ok(/function trashItem\([\s\S]{0,700}isStashSourced\(f\.i\.id\)/.test(appR),
      '★★ 拖到回收站也被拦（同一个理由）');
    ok(/const pairs = all\.filter\(p => !isStashSourced\(p\.i\.id\)\);/.test(appR),
      '★ 批量删除只删非收纳来源的（并提示跳过了几项）');
    ok(/const blocked = found\.filter\(p => isStashSourced\(p\.i\.id\)\);/.test(appR)
      && /const allowed = found\.filter\(p => !isStashSourced\(p\.i\.id\)\);/.test(appR),
      '★★ 移到分组被拦：收纳来源的项不许改归属（改了也还是镜像成员，纯添乱）');
    ok(/const stashOwned = isStashSourced\(item\.id\) \|\| isStashView\(\);/.test(appR)
      && /const delBtn = \(stashOwned && !inRecent\)/.test(appR),
      '★ 卡片上直接不给删除按钮（不是"点了才说不行"）');
    ok(/const inStash = !!\(item && \(item\.inStash \|\| item\.groupId === 'stash'\)\);/.test(menusR)
      && /if \(!\(inStash && !inRecent\)\) \{/.test(menusR),
      '★ 右键菜单也去掉「删除」（`inRecent` 例外：从最近使用移除只是摘标记）');

    // ⑤ 改名要同步配置里的项名（v2.0.32 只改了文件，界面还显示 (3)）
    ok(new RegExp('const oldStem = stemOf\\(r\\.from\\);[\\s\\S]{0,40}const newStem = stemOf\\(r\\.to\\);').test(mainR)
      && /if \(String\(it\.name\) !== oldStem\) continue;/.test(mainR)
      && /it\.name = newStem;[\s\S]{0,40}renamedItems\+\+;/.test(mainR),
      '★★ 整理收纳目录的「改名」要同步启动项名字（只改 owned.has(it.id) 的那几条）');
    ok(/return \{ ok: true, removed, renamed, renamedItems, failed, backup, dropped \}/.test(mainR)
      && /同步启动器名字/.test(appR),
      '★ 结果里带 renamedItems，界面提示"同步启动器名字 N 条"');

    // ⑥ 补记 stashIds（镜像视图的另一半：配置认得、但没记 id）
    {
      const groups = [{ id: 'g', name: '软件', items: [{ id: 'i1', name: 'A', type: 'app', path: 'C:\\A\\a.exe' }] }];
      const deps = { resolveLnk: () => ({ target: 'C:\\A\\a.exe', args: '' }) };
      const u1 = stashsyncR.findUnlinked(['C:\\st\\A.lnk'], groups, [], deps);
      ok(u1.length === 1 && u1[0].id === 'i1',
        '★★ findUnlinked 找出「收纳夹里有、配置也认得、但 stashIds 没记」的项');
      const u2 = stashsyncR.findUnlinked(['C:\\st\\A.lnk'], groups, ['i1'], deps);
      ok(u2.length === 0, '★ 已记过的不会重复算（幂等）');
      const u3 = stashsyncR.findUnlinked(['C:\\st\\B.lnk'], groups, [], { resolveLnk: () => null });
      ok(u3.length === 0, '★ 配置不认识的归 findMissing 管，这里不掺和（两个口径不重叠）');
      ok(/unlinkedCount/.test(mainR) && /stashsync\.findUnlinked\(/.test(mainR),
        '对账结果里带 unlinkedCount / unlinked');
      ok(/module\.exports = \{ findMissing, shapeOf, keyOf, typeOf, findUnlinked \}/.test(syncR),
        'findUnlinked 已导出（供主进程与测试共用）');
    }

    // ⑦ 启动自动对账
    ok(/async function autoReconcile\(\)/.test(mainR)
      && /scanUnrecognized\(\{ full: true \}\)/.test(mainR),
      '★ 自动对账复用同一份 scanUnrecognized（不另写一套规则），并要**全量**结果');
    ok(/missing: full \? missing : missing\.slice\(0, CAP\)/.test(mainR),
      '★★ 对账要一个不漏（截断 500 会让第 501 个以后永远补不上，每次启动都重算"缺"）');
    ok(/importStashed\(cfg, fromStash, null, \{ recordIds: true \}\)/.test(mainR)
      && /importStashed\(cfg, fromDesk, null, \{ recordIds: false \}\)/.test(mainR),
      '★★ 收纳目录来的记 stashIds；桌面/公共桌面来的不记（文件没搬过，记了会被「还原」误删）');
    ok(/writeConfigBackup\(cfg, 'autosync'\)/.test(mainR)
      && /备份没写成，已放弃启动对账/.test(mainR),
      '★ 写盘前先备份；备份失败就整批放弃（与清理无效项 / 一键整理同一套规矩）');
    ok(/cfg\.settings\.stashAutoSync !== false && !ANY_PROBE/.test(mainR),
      '★ 启动对账默认开、任何探针一律跳过（探针必须离线可重复、不改真实配置）');
    ok(/ql:autosync/.test(preR) && /API\.on\('ql:autosync'/.test(appR)
      && /只补了索引，文件一个都没动/.test(appR),
      '★ 补完之后给一句说明（"只补了索引、文件没动"），事件在 preload 白名单里');
    ok(/stashAutoSync: true/.test(storeR), '设置默认值 stashAutoSync = true');
    ok(/id="sStashAutoSync"/.test(htmlR)
      && (appR.match(/stashAutoSync: \$\('#sStashAutoSync'\)\.checked/g) || []).length >= 2
      && /\$\('#sStashAutoSync'\)\.checked = s\.stashAutoSync !== false/.test(appR),
      '★ 设置里能关（读 / 写 / 回填三处都接上）');

    // ⑧ 轮询也要看收纳目录（手动拖进去的、运行期也要被发现）
    ok(/function watchDirsOf\(cfg\)/.test(mainR)
      && /add\(sdir, 'stash'\)/.test(mainR)
      && /for \(const d of desktopWatchDirs\(\)\)/.test(mainR),
      '★★ 监控目录 = 桌面两处 + 收纳目录（QL_DESKTOP_DIR 覆盖仍只由 desktopWatchDirs 一处算）');
    ok(/x\.where === 'stash'\s*\n\s*\? stash\.shouldStash\(x\.name\)/.test(mainR)
      && /desktopwatch\.shouldSync\(x\.name, \{ all, stash: stashNew, isDir: x\.isDir \}\)/.test(mainR),
      '★★ 按目录分规则：收纳目录走 shouldStash（全格式含文件夹），桌面走 shouldSync');
    ok(/fromStash\.length[\s\S]{0,400}importStashed\(cfg, paths, null, \{ recordIds: true \}\)/.test(mainR),
      '★ 轮询发现收纳目录新增 → 只补索引并记 stashIds（文件本来就在那儿，不搬）');
    ok(/const passDesk = pass\.filter\(x => x\.where !== 'stash'\)/.test(mainR),
      '★★ 桌面那两条路只用 passDesk —— 拿整份 pass 去 stashTasks 会把收纳目录里的文件再"搬"一次');

    // ⑨ 米哈游系归「游戏」（内置表与云端表必须一字不差，深度比对在上一节）
    const clsMain = classifyR.builtinRules();
    const gameRule = (clsMain.rules || []).find(r => r.group === '游戏');
    ok(!!gameRule && gameRule.match.includes('mihoyo') && gameRule.match.includes('hoyoplay'),
      '★ 「游戏」关键词表加上 mihoyo / hoyoverse / hoyoplay（星布谷地这类米哈游启动器快捷方式）');
    const hit = classifyR.classifyItem({ name: '星布谷地', type: 'app', path: 'G:\\Program Files\\miHoYo Launcher\\launcher.exe' }, clsMain);
    ok(!!hit && hit.name === '游戏', `米哈游启动器 → 「游戏」（实际 ${(hit && hit.name) || 'null'}）`);
    const hit2 = classifyR.classifyItem({ name: 'x', type: 'app', path: 'D:\\MyTools\\note.exe' }, clsMain);
    ok(!!hit2 && hit2.name === '软件', '不相关的 .exe 仍落「软件」（没被新关键词误伤）');
  }

  section('v2.0.34 分类规则表（多表 / 第三方 / 网络与本地）');
  {
    const rs = require('../src/lib/rulesets');
    const clsR = require('../src/lib/classify');
    const storeR2 = require('../src/lib/store');
    const mainRulesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const preRulesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
    const appRulesSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const htmlRulesSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    const OFF_URL = 'https://raw.githubusercontent.com/qzrsa/QuickLaunch/main/classify.json';

    // ① 归一化：官方表永远存在、永远排第一；第三方只收 url/file，非法项直接丢掉
    const n0 = rs.normalizeTables([], OFF_URL);
    ok(n0.length === 1 && n0[0].id === 'official' && n0[0].kind === 'github'
      && n0[0].source === OFF_URL && n0[0].enabled === true && n0[0].name === rs.OFFICIAL_NAME,
      '★ 空列表 → 官方 GitHub 表默认启用（排第一）');
    const n1 = rs.normalizeTables([
      { id: 't-a', name: '第三方 A', kind: 'url', source: 'https://example.com/rules.json' },
      { id: 't-b', name: '本地 B', kind: 'file', source: 'D:\\rules\\b.json', enabled: false },
      { id: 'bad1', name: 'x', kind: 'github', source: 'https://x' },
      { id: 'bad2', name: 'y', kind: 'url', source: 'ftp://x/rules.json' },
      { id: 'bad3', name: 'z', kind: 'file', source: '   ' },
      { id: 't-a', name: '重复 id', kind: 'url', source: 'https://dup.example/rules.json' },
      { id: 'bad4', name: 'w', kind: 'weird', source: 'D:\\x.json' },
    ], OFF_URL);
    ok(n1.length === 3 && n1[0].id === 'official' && n1[1].id === 't-a' && n1[2].id === 't-b',
      `★ 官方表强制在首位 + 第三方按添加顺序保留（实际 ${n1.map(t => t.id).join(',')}）`);
    ok(n1[1].enabled === true && n1[2].enabled === false,
      'enabled 缺省为开、显式 false 保留');
    ok(n1[2].name === '本地 B' && n1[2].kind === 'file', '本地表路径与名称原样保留');
    ok(!n1.some(t => /^bad/.test(t.id)), '★ 非法第三方项（github 类型 / 非 http 地址 / 空来源 / 未知类型 / 重复 id）全部丢弃');
    const n2 = rs.normalizeTables([
      { id: 'official', name: '我的官方表', kind: 'github', source: 'https://mirror.example/classify.json', enabled: false },
      { id: 't-x', name: 'X', kind: 'url', source: 'https://x/rules.json' },
    ], OFF_URL);
    ok(n2[0].name === '我的官方表' && n2[0].enabled === false && n2[0].source === 'https://mirror.example/classify.json',
      '★ 官方表被用户改名 / 关闭 / 改镜像地址都保留（不重置）');
    ok(n2.length === 2 && n2[1].id === 't-x', '其余表顺序不变');

    // ② 默认名 / 校验 / id
    ok(rs.tableNameFromSource('url', 'https://example.com/rules/my-rules.json') === 'my-rules',
      '网络表默认名取 JSON 文件名');
    ok(rs.tableNameFromSource('url', 'https://example.com/') === 'example.com', '路径没有文件名时用域名');
    ok(rs.tableNameFromSource('file', 'D:\\Rules\\公司规则.JSON') === '公司规则', '本地表默认名取文件名（去 .json 不分大小写）');
    ok(rs.cleanName('  ' + 'x'.repeat(100) + '  ').length === rs.MAX_NAME, `名称截断到 ${rs.MAX_NAME} 字`);
    ok(rs.validateSource('url', 'https://a.b/c.json').ok === true
      && rs.validateSource('url', 'http://a.b/c.json').ok === true, '网络表只认 http/https');
    ok(rs.validateSource('url', 'ftp://a.b/c.json').ok === false
      && rs.validateSource('url', 'not a url').ok === false
      && rs.validateSource('url', '').ok === false, '非法网络地址拒绝');
    ok(rs.validateSource('file', 'D:\\x\\rules.json').ok === true
      && rs.validateSource('file', '').ok === false, '本地路径非空即可（存在性由添加时实际读取校验）');
    const id1 = rs.makeTableId([{ id: 'official' }], 1700000000000);
    ok(/^t-[a-z0-9]+$/.test(id1), '表 id 只含小写字母数字与连字符');
    const id2 = rs.makeTableId([{ id: 'official' }, { id: id1 }], 1700000000000);
    ok(id2 !== id1 && id2.startsWith(id1), '同一毫秒内重复添加会自动加后缀，不撞 id');

    // ③ 合并：启用的表按顺序拼；命中第一个即停（排前面的表优先）；坏表跳过
    const pA = rs.parseTable(JSON.stringify({ version: 3, rules: [
      { group: '游戏', icon: '🎮', match: ['sharedword'] },
    ] }));
    const pB = rs.parseTable(JSON.stringify({ version: 7, rules: [
      { group: '工具', icon: '🧰', match: ['sharedword', 'onlyb'] },
    ] }));
    ok(!!pA && !!pB, '规则表 JSON 能解析（复用 classify.parseRules）');
    ok(rs.parseTable('not json') === null && rs.parseTable('{"rules":[]}') === null,
      '不合法 / 空规则表返回 null');
    const mergedAB = rs.mergeRules([pA, pB]);
    ok(mergedAB.version === 7 && mergedAB.rules.length === 2
      && mergedAB.rules[0].group === '游戏' && mergedAB.rules[1].group === '工具',
      '合并保留表顺序（A 在前、B 在后）并取最大 version');
    const fakePath = { type: 'app', path: 'D:\\Apps\\sharedword.exe' };
    ok(clsR.classifyItem(fakePath, mergedAB).name === '游戏',
      '★★ 排前面的表先命中（A 的 sharedword → 游戏，不会被 B 抢走）');
    const mergedBA = rs.mergeRules([pB, pA]);
    ok(clsR.classifyItem(fakePath, mergedBA).name === '工具',
      '★★ 调换表顺序后同一个词归 B 的目标组（表顺序就是优先级）');
    ok(clsR.classifyItem({ type: 'app', path: 'D:\\Apps\\onlyb.exe' }, mergedAB).name === '工具',
      'A 没命中的词落到 B');
    const mergedNone = rs.mergeRules([pB]);
    ok(clsR.classifyItem(fakePath, rs.mergeRules([pA])).name === '游戏'
      && clsR.classifyItem(fakePath, mergedNone).name === '工具',
      '★ 只传启用的表：关掉 A 后同一个词改由 B 命中（被关掉的表不参与匹配）');
    ok(rs.mergeRules([null, { rules: 'x' }, pA]).rules.length === 1, '合并时跳过坏数据');
    const mergedEmpty = rs.mergeRules([]);
    ok(Array.isArray(mergedEmpty.rules) && mergedEmpty.rules.length === 0,
      '全部表关闭 → 空规则表（只剩确定性规则，不报错）');
    ok(clsR.classifyItem({ type: 'app', path: 'D:\\Steam\\steam.exe' }, mergedEmpty).name === '软件'
      && clsR.classifyItem({ type: 'folder', path: 'D:\\x' }, mergedEmpty).name === '文件与目录',
      '★ 空规则表时类型/扩展名等确定性规则照常工作');
    const st = rs.statsOf(mergedAB);
    ok(st.groupCount === 2 && st.termCount === 3, '统计：去重组数 + 关键词总数');

    // ④ 迁移：补官方表条目（只跑一次；已有官方条目时保留用户的开关与名字）
    const c0 = { settings: {} };
    const e1 = storeR2.ensureRuleTables(c0, OFF_URL);
    ok(e1.changed === true && e1.added === 1 && Array.isArray(c0.settings.ruleTables)
      && c0.settings.ruleTables.length === 1
      && c0.settings.ruleTables[0].id === 'official'
      && c0.settings.ruleTables[0].source === OFF_URL
      && c0.settings.ruleTables[0].enabled === true,
      '★★ 老配置一次性补上官方 GitHub 规则表（默认启用）');
    ok(c0.settings.ruleTablesRev === storeR2.RULE_TABLES_REV, '迁移版本号落在 settings.ruleTablesRev');
    ok(storeR2.ensureRuleTables(c0, 'https://other.example/x.json').changed === false
      && c0.settings.ruleTables.length === 1 && c0.settings.ruleTables[0].source === OFF_URL,
      '★★ 只跑一次（幂等，不会把用户改过的表重置）');
    const c1 = { settings: { ruleTables: [
      { id: 'official', name: '我的官方表', kind: 'github', source: 'https://mirror.example/c.json', enabled: false },
      { id: 't-1', name: '第三方', kind: 'url', source: 'https://x/rules.json', enabled: true },
    ] } };
    ok(storeR2.ensureRuleTables(c1, OFF_URL).changed === false
      && c1.settings.ruleTables.length === 2 && c1.settings.ruleTables[0].enabled === false
      && c1.settings.ruleTables[0].name === '我的官方表',
      '★ 已有官方表条目的配置不覆盖（开关 / 名字 / 来源都保留）');
    ok(Array.isArray(storeR2.defaultConfig().settings.ruleTables),
      'defaultConfig 带 ruleTables 数组（默认空，由迁移补官方表）');
    ok(!('ruleTablesRev' in storeR2.defaultConfig().settings),
      '★ 默认设置不能带 rev 字段（否则老配置会被标已修正、迁移永不跑）');

    // ⑤ 主进程接线：多表加载 / 缓存 / 合并 / IPC
    ok(/const rulesets = require\('\.\/lib\/rulesets'\)/.test(mainRulesSrc),
      'main.js 引入 lib/rulesets');
    ok(/function rulesDir\(\)[\s\S]{0,120}path\.join\(dataLocation\.dir, 'rules'\)/.test(mainRulesSrc),
      '★ 规则表缓存放 data/rules/（随配置走）');
    ok(/function readTableContent\(t\)[\s\S]{0,1400}classify\.builtinRules\(\)/.test(mainRulesSrc),
      '★ 官方表没有缓存时退回内置兜底表（离线永远可用）');
    ok(/function readTableContent\(t\)[\s\S]{0,1400}legacyClassifyCachePath\(\)/.test(mainRulesSrc)
      && /dataLocation\.dir, 'classify\.json'/.test(mainRulesSrc),
      '★ 兼容旧版 data/classify.json 缓存（升级后不用重新联网也认得规则）');
    ok(/function rebuildClassifyRules\(cfg\)[\s\S]{0,2200}if \(!t\.enabled\) \{[\s\S]{0,500}continue;[\s\S]{0,1400}if \(r\.parsed\) parts\.push\(r\.parsed\)/.test(mainRulesSrc),
      '★★ 只把「启用」的表合并进 classifyRules（关闭 = 整张表不读盘不参与匹配）');
    ok(/async function refreshClassifyRules\(onlyId, opts = \{\}\)[\s\S]{0,1800}Promise\.all/.test(mainRulesSrc)
      && /fetchTable\(t\)/.test(mainRulesSrc),
      '★ 刷新：传 id 只刷一张，不传刷所有已启用的表（并行，失败保留旧缓存）');
    ['ql:rules:list', 'ql:rules:pick', 'ql:rules:add', 'ql:rules:set', 'ql:rules:remove', 'ql:rules:refresh']
      .forEach(ch => ok(mainRulesSrc.includes(`ipcMain.handle('${ch}'`), `主进程有 ${ch} 处理器`));
    ok(/ipcMain\.handle\('ql:rules:remove'[\s\S]{0,400}官方规则表不能移除/.test(mainRulesSrc),
      '★ 官方表不可移除（只能关闭）');
    ok(/ipcMain\.handle\('ql:rules:add'[\s\S]{0,2200}这张规则表已经在列表里了/.test(mainRulesSrc)
      && /最多添加/.test(mainRulesSrc),
      '★ 添加时判重 + 上限 20 张');
    ok(/handle\('ql:rules:add'[\s\S]{0,1800}fetchTable\(\{ id, kind, source \}\)/.test(mainRulesSrc)
      && /文件内容不是合法的规则表 JSON/.test(mainRulesSrc),
      '★ 添加时先实际读取/拉取校验，坏表不写进配置');
    ok(/const rt = store\.ensureRuleTables\(c, CLASSIFY_URL, \{ games: STEAM_GAMES_URL, apps: STEAM_APPS_URL \}\);/.test(mainRulesSrc)
      && /rt\.changed/.test(mainRulesSrc) && /规则表：/.test(mainRulesSrc),
      '★ 启动迁移链里接上「规则表」这一步（排在 createWindow 之前并打日志）');
    ok(/setTimeout\(\(\) => refreshClassifyRules\(\), 4000\)/.test(mainRulesSrc),
      '★ 启动 4 秒后仍后台刷新已启用的网络表（老行为保留）');

    // ⑥ 渲染层：独立窗口 + 入口 + 操作都走主进程
    ok(/id="rulesOverlay"/.test(htmlRulesSrc) && /class="modal wide"/.test(htmlRulesSrc),
      '★ 分类规则表用独立弹窗（.overlay + .modal.wide）');
    ok(/id="btnRules"/.test(htmlRulesSrc) && /id="rulesList"/.test(htmlRulesSrc)
      && /id="btnRuleAddNet"/.test(htmlRulesSrc) && /id="btnRuleAddFile"/.test(htmlRulesSrc)
      && /id="btnRuleRefreshAll"/.test(htmlRulesSrc) && /id="ruleAddBox"/.test(htmlRulesSrc),
      '★ 设置里有入口按钮；窗口里有列表、加网络/本地表、刷新');
    ok(/function openRules\(\)[\s\S]{0,260}\$\('#setOverlay'\)\.hidden = true/.test(appRulesSrc)
      && /\$\('#rulesOverlay'\)\.hidden = false/.test(appRulesSrc),
      '★ 从设置打开时先关设置面板（与其它弹窗层级规矩一致）');
    ok(/await API\.rulesSet\(\{ id, enabled: cb\.checked \}\)/.test(appRulesSrc)
      && /await API\.rulesAdd\(\{ kind: ruleAddMode, source, name \}\)/.test(appRulesSrc)
      && /await API\.rulesRemove\(id\)/.test(appRulesSrc)
      && /await API\.rulesRefresh\(id\)/.test(appRulesSrc)
      && /await API\.rulesRefresh\(\)/.test(appRulesSrc)
      && /await API\.rulesPick\(\)/.test(appRulesSrc),
      '★ 启停 / 添加 / 移除 / 单刷 / 全刷 / 选文件全走主进程（渲染层不碰 fs）');
    ok(/confirmDialog\(\{[\s\S]{0,260}移除/.test(appRulesSrc) && /只从规则表列表里去掉，不删来源文件/.test(appRulesSrc),
      '★ 移除前先确认（说明不删来源文件）');
    ok(/rulesList: async \(\) => \(\{[\s\S]{0,600}official: true/.test(appRulesSrc)
      && /rulesAdd: async \(\) => \(\{ ok: false/.test(appRulesSrc),
      '预览模式 mock 桥也补了规则表方法（不点开桥就少方法会 TypeError）');
    ok(!/rulesRefresh[\s\S]{0,80}window\.ql|window\.ql[\s\S]{0,80}rulesRefresh/.test(appRulesSrc),
      '渲染层没有绕过 API 去直接调 window.ql（预览/桌面统一走 API）');
  }

  section('v2.0.35 Steam 游戏库表（appid + 名字精确匹配）');
  {
    const rsS = require('../src/lib/rulesets');
    const clsS = require('../src/lib/classify');
    const mainS = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const appS = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const htmlS = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    const cssS = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');

    // ① 名字归一化
    ok(clsS.normGameName('Counter-Strike 2') === 'counterstrike2'
      && clsS.normGameName('CounterStrike 2') === 'counterstrike2'
      && clsS.normGameName('  DOTA 2  ') === 'dota2',
      '★ 归一化：转小写 + 去空白/连字符（Counter-Strike 2 = CounterStrike 2）');
    ok(clsS.normGameName("Tom Clancy's Rainbow Six® Siege") === 'tomclancysrainbowsixsiege',
      '★ 去撇号 / ® 商标符');
    ok(clsS.normGameName('黑神话：悟空') === '黑神话悟空', '★ 中文标点去掉、中文字保留');
    ok(clsS.normGameName('Ｄｏｔａ　２') === 'dota2', '★ NFKC 全角 → 半角');
    ok(clsS.normGameName('') === '' && clsS.normGameName(null) === '', '空值安全');

    // ② 解析 Steam 游戏库
    const sample = JSON.stringify({
      format: 'steam-games', version: 3, updated: '2026-12-16', total: 5,
      games: { '570': 'Dota 2', '730': 'Counter-Strike 2', '10': 'Counter-Strike', '140': '140', '1': 'V', '2': '' },
    });
    const steamP = rsS.parseTable(sample);
    ok(steamP && steamP.format === 'steam' && steamP.version === 3 && steamP.updated === '2026-12-16',
      '★ 识别 Steam 游戏库并带 format / version / updated');
    ok(steamP.count === 5, `有效条目计数（跳过空名，实际 ${steamP && steamP.count}）`);
    ok(steamP.appids.has('570') && steamP.appids.has('140') && steamP.appids.has('1') && !steamP.appids.has('2'),
      'appid 索引（空名那条不进）');
    ok(steamP.names.has('dota2') && steamP.names.has('counterstrike2') && steamP.names.has('counterstrike'),
      '名字索引归一化后入 Set');
    ok(!steamP.names.has('140') && !steamP.names.has('v'),
      '★★ 归一化后 < 4 个字符的短名（140 / V）不参与名字匹配（防误伤路径片段）');
    // ★★ 名字索引只收「有辨识度」的名字：通用单词（Games / Data / Notes / Chrome / G.A.M.E.S…）不进
    ok(clsS.usableGameName('Dota 2') === true
      && clsS.usableGameName('Counter-Strike 2') === true
      && clsS.usableGameName('Black Myth: Wukong') === true,
      '★ 多词游戏名（Dota 2 / Counter-Strike 2 / Black Myth: Wukong）有辨识度，进名字索引');
    ok(clsS.usableGameName('黑神话：悟空') === true && clsS.usableGameName('戴森球计划') === true,
      '★ 中文游戏名（≥3 字）有辨识度');
    ok(clsS.usableGameName('Games') === false && clsS.usableGameName('Data') === false
      && clsS.usableGameName('Notes') === false && clsS.usableGameName('Chrome') === false
      && clsS.usableGameName('Steam') === false && clsS.usableGameName('Terraria') === false
      && clsS.usableGameName('G.A.M.E.S') === false && clsS.usableGameName('T.E.S.T') === false
      && clsS.usableGameName('Foo®') === false,
      '★★ 单个通用英文词 / 逐字母点分名（Games、G.A.M.E.S、Chrome…）不进名字索引 —— 只留 appid');
    ok(clsS.usableGameName('140') === false && clsS.usableGameName('V') === false && clsS.usableGameName('') === false,
      '★ 短名 / 空名不进名字索引');
    const noTag = rsS.parseTable(JSON.stringify({ games: { '570': 'Dota 2' } }));
    ok(noTag && noTag.format === 'steam' && noTag.count === 1, '没有 format 字段时按 games 对象自动识别');
    ok(rsS.parseTable(JSON.stringify({ format: 'steam-games', games: {} })) === null, '空 games 不合法');
    ok(rsS.parseTable(JSON.stringify({ format: 'steam-games', games: [] })) === null, 'games 是数组不合法');
    ok(rsS.parseTable(JSON.stringify({ games: { 'abc': 'Dota 2', '570': '' } })) === null, '没有一条有效 entry 不合法');
    ok(rsS.parseTable(JSON.stringify({ version: 1, rules: [{ group: '游戏', icon: '🎮', match: ['x'] }] })).format === 'rules',
      '★ 关键词表仍识别为 format=rules（两种格式并存）');

    // ③ 统计 / 合并 / 归一化列表保留 Steam 标记
    const stS = rsS.statsOf(steamP);
    ok(stS.steamCount === 5 && stS.termCount === 0 && stS.groupCount === 0, 'Steam 表统计只算游戏数');
    const kwP = rsS.parseTable(JSON.stringify({ version: 1, rules: [{ group: '工具', icon: '🧰', match: ['mytool'] }] }));
    const mergedS = rsS.mergeRules([kwP, steamP]);
    ok(mergedS.rules.length === 1 && mergedS.rules[0].group === '工具'
      && mergedS.steam && mergedS.steam.appids.has('570') && mergedS.steam.names.has('dota2') && mergedS.steam.count === 5,
      '★★ mergeRules 同时保留关键词表与 Steam 索引（两套并存）');
    const steam2 = rsS.parseTable(JSON.stringify({ games: { '570': 'Dota 2', '999': 'Other Game' } }));
    const mergedTwo = rsS.mergeRules([steamP, steam2]);
    ok(mergedTwo.steam.appids.has('999') && mergedTwo.steam.appids.has('730') && mergedTwo.steam.count === 7,
      '★ 多张 Steam 表合并索引（Set 取并集，count 累加）');
    ok(rsS.mergeRules([kwP]).steam === undefined, '没有 Steam 表时不产生 steam 字段（老引擎行为不变）');
    ok(rsS.mergeRules([steamP]).rules.length === 0, '只有 Steam 表时 rules 为空数组也不报错');
    ok(rsS.normalizeTables([
      { id: 't-s', name: 'S', kind: 'file', source: 'D:\\steam.json', format: 'steam', enabled: true },
    ], 'https://x/classify.json')[1].format === 'steam', 'normalizeTables 保留 Steam 标记（缺省为 rules）');
    ok(rsS.normalizeTables([], 'https://x/classify.json')[0].format === 'rules', '官方表 format=rules');

    // ④ classifyItem：appid 匹配 + 名字精确匹配（不子串；确定性规则仍优先）
    const game = '游戏';
    ok(clsS.classifyItem({ type: 'app', path: 'C:\\Steam\\steam.exe', args: '-applaunch 570 -silent' }, mergedS).name === game,
      '★★ 启动参数 -applaunch 570 → 游戏（Steam 游戏库 appid）');
    ok(clsS.classifyItem({ type: 'app', path: 'C:\\Steam\\steam.exe', args: '--applaunch 570' }, mergedS).name === '软件',
      '参数不是精确 -applaunch 570 → 不命中');
    ok(clsS.classifyItem({ type: 'app', path: 'C:\\Steam\\steam.exe', args: '-applaunch 999999' }, mergedS).name === '软件',
      '★ 表里没有的 appid 不命中');
    ok(clsS.classifyItem({ type: 'url', path: 'steam://rungameid/570' }, mergedS).name === game,
      'steam://rungameid/570 → 游戏');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Dota 2\\dota2.exe' }, mergedS).name === game,
      '★★ 路径目录名 Dota 2 与游戏名精确相等 → 游戏');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\CounterStrike2\\bin\\cs2.exe' }, mergedS).name === game,
      '★ 归一化后相等也命中（CounterStrike2 = Counter-Strike 2）');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Misc\\Dota 2.exe' }, mergedS).name === game,
      '★ 文件名去掉扩展名后精确相等 → 游戏');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Misc\\unknown.exe', name: 'Dota 2' }, mergedS).name === game,
      '★ 启动项显示名精确相等 → 游戏（改名快捷方式 / 未解析路径）');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Dota\\dota.exe' }, mergedS).name === '软件',
      '★★ 只做精确匹配不做子串：Dota 不是 Dota 2 → 不命中');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Dota 2 Arena\\x.exe' }, mergedS).name === '软件',
      '★★ 目录包含游戏名但不等 → 不命中（防 "Dota 2 Arena" 误伤）');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\140\\app.exe' }, mergedS).name === '软件',
      '★★ 短名 140 被过滤：普通路径片段不会误判成游戏');
    // ★★ 通用单词碰撞防护：Steam 名单里的 Games / Notes / Chrome / G.A.M.E.S 等不能把普通软件/文件夹判成游戏
    const genericSteam = rsS.parseTable(JSON.stringify({
      games: { '1': 'Games', '2': 'G.A.M.E.S', '3': 'Notes', '4': 'Chrome', '5': 'Data', '6': 'Test', '7': 'Dota 2' },
    }));
    ok(genericSteam.names.size === 1 && genericSteam.names.has('dota2') && genericSteam.appids.size === 7,
      '★★ 通用单词名字不进 names 索引（只保留 Dota 2），appid 索引照常全收');
    const genericRules = rsS.mergeRules([genericSteam]);
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\MyTools\\notes.exe' }, genericRules).name === '软件'
      && clsS.classifyItem({ type: 'app', path: 'D:\\Data\\test\\file.exe' }, genericRules).name === '软件'
      && clsS.classifyItem({ type: 'app', path: 'D:\\Games\\140\\app.exe' }, genericRules).name === '软件',
      '★★ D:\\MyTools\\notes.exe、D:\\Data\\test\\file.exe 不会再被同名 Steam 游戏误判成游戏');
    ok(clsS.classifyItem({ type: 'app', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' }, genericRules).name === '软件'
      && clsS.classifyItem({ type: 'app', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' }, genericRules).name === '软件',
      '★★ Chrome / Edge 等常见软件目录名不会撞 Steam 游戏名（名单里真有 Chrome/Edge 这款游戏）');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Dota 2\\dota2.exe' }, genericRules).name === '游戏'
      && clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Terraria\\Terraria.exe' }, genericRules).name === '软件',
      '★ 有辨识度的多词名照常命中；单英文词（Terraria）不靠名字认（交给关键词表 / appid）');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Random\\app.exe' }, mergedS).name === '软件', '无关路径 → 软件');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Dota 2\\dota2.exe' }, kwP).name === '软件',
      '没有 Steam 表时名字匹配不生效（只走关键词表）');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\mytool\\Dota 2.exe' }, mergedS).name === game,
      '★ Steam 库比关键词表更确定：Steam 命中优先（即使路径有关键词 mytool）');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\mytool\\app.exe' }, mergedS).name === '工具',
      '关键词表照常工作（Steam 没命中时落关键词表）');
    ok(clsS.classifyItem({ type: 'file', path: 'D:\\Games\\Dota 2\\notes.txt' }, mergedS).name === '文本文档',
      '★ 确定性规则（文档扩展名）仍然优先于 Steam 名字匹配');
    ok(clsS.classifyItem({ type: 'folder', path: 'D:\\Games\\Dota 2' }, mergedS).name === '文件与目录',
      '★ 类型规则（文件夹）仍然最优先');
    ok(clsS.classifyItem({ type: 'app', path: 'D:\\Games\\Dota 2\\dota2.exe', args: '-applaunch 570' }, mergedS).name === game,
      '两种匹配可同时存在，结果都是游戏');

    // ⑤ 主进程接线
    ok(/const STEAM_MAX_BYTES = 16 \* 1024 \* 1024;/.test(mainS)
      && /const STEAM_REFRESH_TTL = 24 \* 60 \* 60 \* 1000;/.test(mainS),
      '★★ Steam 表单独 16 MB 上限 + 24 小时自动刷新 TTL');
    ok(/function parseTableText\(text\)[\s\S]{0,700}parsed\.format === 'rules' && bytes > CLASSIFY_MAX_BYTES/.test(mainS),
      '★ 大小上限按格式区分：关键词表 256 KB、Steam 游戏库 16 MB');
    ok(/function readParsedFile\(id, file, opts = \{\}\)[\s\S]{0,800}const stamp = `\$\{file\}\|\$\{st\.mtimeMs\}\|\$\{st\.size\}`/.test(mainS)
      && /tableContentCache\.get\(id\)/.test(mainS),
      '★★ 解析结果按 文件|mtime|size 缓存（Steam 6 MB 表不会每次重建都重读重解析）');
    ok(/if \(!t\.enabled\) \{[\s\S]{0,500}continue;/.test(mainS)
      && /tableContentCache\.delete\(rid\)/.test(mainS),
      '★ 关闭的表不读盘不解析；移除时清掉解析缓存');
    ok(/maxBytes: STEAM_MAX_BYTES, timeout: 30000/.test(mainS),
      '★ 网络拉取放宽到 16 MB / 30 秒（6 MB Steam 表 8 秒可能拉不完）');
    ok(/if \(parsed\.format === 'steam' && \/\^steam\[-_ \]\?games\?\$\/i\.test\(autoName\)\) autoName = 'Steam 游戏库';/.test(mainS)
      && /isSteamFormat\(parsed\.format\) \? parsed\.format : 'rules'/.test(mainS),
      '★ 添加时自动识别格式并落进表条目（默认名 Steam 游戏库）');
    ok(/isSteamFormat\(t\.format\) && t\.kind === 'file'\) return false;[\s\S]{0,400}now - st\.mtimeMs >= STEAM_REFRESH_TTL/.test(mainS),
      '★★ 启动自动刷新跳过本地 Steam 表 & 24 小时内拉过的网络 Steam 表（避免每次启动拉/复制 6 MB）');
    ok(/refreshClassifyRules\(id \? String\(id\) : '', \{ force: true \}\)/.test(mainS),
      '★ 手动「刷新 / 全部刷新」强制刷新（不受 TTL 限制）');
    ok(/steamCount: st\.steamCount \|\| 0,[\s\S]{0,320}dataUpdated: st\.dataUpdated \|\| ''/.test(mainS)
      && /summary: \{ total: list\.length, active, groups: groups\.size, terms, steamCount: steamGames, appCount: steamApps \}/.test(mainS),
      '★ 列表 / 汇总把 Steam 条数、数据日期一起给渲染层');

    // ⑥ 渲染层展示
    ok(/const isSteam = t\.format === 'steam'/.test(appS)
      && /rule-tag steam">Steam 游戏库/.test(appS)
      && /个 Steam 游戏/.test(appS),
      '★ 规则表窗口给 Steam 表打「Steam 游戏库」标签 + 汇总里分开显示游戏数');
    ok(/if \(steamCount\) bits\.push\(`\$\{steamCount\.toLocaleString\(\)\} 个\$\{isSteamApps \? '应用' : '游戏'\}`\)/.test(appS)
      && /if \(t\.dataUpdated\) bits\.push\(`数据 \$\{t\.dataUpdated\}`\)/.test(appS),
      '★ 每行显示游戏条数与数据日期（而不是关键词统计）');
    ok(/id="btnRuleAddNet"/.test(htmlS) && /Steam 游戏库/.test(htmlS) && /\.rule-tag\.steam/.test(cssS),
      '★ 入口 / 弹窗说明提到 Steam 游戏库，标签样式已加');
  }

  section('v2.0.36 Steam 应用库（预置 GitHub 表，默认关闭，命中归软件）');
  {
    const rsA = require('../src/lib/rulesets');
    const clsA = require('../src/lib/classify');
    const storeA = require('../src/lib/store');
    const mainA = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const appA = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const htmlA = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    const G_URL = 'https://raw.githubusercontent.com/qzrsa/QuickLaunch/main/steam-games.json';
    const A_URL = 'https://raw.githubusercontent.com/qzrsa/QuickLaunch/main/steam-apps.json';
    const OFF_URL = 'https://raw.githubusercontent.com/qzrsa/QuickLaunch/main/classify.json';

    // ① 解析 steam-apps（{ apps: { appid: { name, type } } }，兼容直接给字符串）
    const appsP = rsA.parseTable(JSON.stringify({
      format: 'steam-apps', version: 2, updated: '2026-12-16', total: 7,
      apps: {
        '431960': { name: 'Wallpaper Engine', type: 'application' },
        '365670': { name: 'Blender', type: 'application' },
        '228980': { name: 'Steamworks Common Redistributables', type: 'tool' },
        '70': 'Half-Life',
        '2': { name: '', type: 'config' },
        'x': { name: 'Bad Key', type: 'game' },
        '3': '140',
      },
    }));
    ok(appsP && appsP.format === 'steam-apps' && appsP.version === 2 && appsP.updated === '2026-12-16',
      '★★ 识别 Steam 应用库（format=steam-apps）并带版本 / 数据日期');
    ok(appsP.count === 5 && appsP.appids.size === 5 && appsP.appids.has('431960') && appsP.appids.has('70')
      && !appsP.appids.has('2') && !appsP.appids.has('x'),
      '★ 有效条目计数：跳过空名 / 非数字 appid，字符串名称也收');
    ok(appsP.names.has('wallpaperengine') && appsP.names.has('steamworkscommonredistributables')
      && !appsP.names.has('blender') && !appsP.names.has('140'),
      '★ 应用名索引同样过辨识度过滤（单英文词 Blender / 短名 140 只留 appid）');
    const noTagApps = rsA.parseTable(JSON.stringify({ apps: { '431960': { name: 'Wallpaper Engine' } } }));
    ok(noTagApps && noTagApps.format === 'steam-apps' && noTagApps.count === 1,
      '★ 没有 format 字段时按 apps 对象自动识别');
    ok(rsA.parseTable(JSON.stringify({ format: 'steam-apps', apps: {} })) === null
      && rsA.parseTable(JSON.stringify({ format: 'steam-apps', apps: [] })) === null
      && rsA.parseTable(JSON.stringify({ apps: { '431960': { name: '' }, 'x': 'Bad' } })) === null,
      '空 apps / 数组 / 全无效 → 不合法');
    ok(rsA.parseTable(JSON.stringify({ format: 'steam-games', games: { '570': 'Dota 2' } })).format === 'steam'
      && rsA.parseTable(JSON.stringify({ format: 'steam-apps', apps: { '431960': 'Wallpaper Engine' } })).format === 'steam-apps',
      '两种 Steam 库各自识别，不串格式');
    const stA = rsA.statsOf(appsP);
    ok(stA.appCount === 5 && stA.steamCount === 0 && stA.termCount === 0 && stA.groupCount === 0,
      '★ 应用库统计只算 appCount（与游戏库的 steamCount 分开）');

    // ② 合并：steam（游戏）与 steamApps（应用）两个独立索引
    const gamesP = rsA.parseTable(JSON.stringify({ format: 'steam-games', games: { '570': 'Dota 2', '730': 'Counter-Strike 2' } }));
    const merged = rsA.mergeRules([gamesP, appsP]);
    ok(merged.steam && merged.steam.appids.has('570') && merged.steamApps && merged.steamApps.appids.has('431960')
      && merged.steamApps.names.has('wallpaperengine') && merged.steamApps.count === 5 && merged.steam.count === 2,
      '★★ mergeRules 同时产出 steam（游戏）与 steamApps（应用）两个索引');
    ok(rsA.mergeRules([gamesP]).steamApps === undefined && rsA.mergeRules([appsP]).steam === undefined,
      '没启用的那类表不产生对应索引字段（老引擎行为不变）');
    const appsP2 = rsA.parseTable(JSON.stringify({ apps: { '431960': { name: 'Wallpaper Engine' }, '365670': { name: 'Blender' } } }));
    const mergedTwo = rsA.mergeRules([appsP, appsP2]);
    ok(mergedTwo.steamApps.count === 7 && mergedTwo.steamApps.appids.has('365670'), '多张应用库表合并（Set 并集）');
    ok(rsA.normalizeTables([
      { id: 't-sa', name: 'SA', kind: 'url', source: 'https://x/steam-apps.json', format: 'steam-apps', enabled: false },
    ], OFF_URL)[1].format === 'steam-apps', 'normalizeTables 保留 steam-apps 格式');

    // ③ classifyItem：apps 命中归「软件」，包括 steam:// 里其实是应用的（不再一律当游戏）
    const gameN = '游戏';
    const softN = '软件';
    ok(clsA.classifyItem({ type: 'url', path: 'steam://rungameid/431960' }, merged).name === softN,
      '★★ steam://rungameid/431960（Wallpaper Engine，在应用库里）→ 软件，不再当游戏');
    ok(clsA.classifyItem({ type: 'url', path: 'steam://run/365670' }, merged).name === softN,
      '★ steam://run/365670（Blender）→ 软件');
    ok(clsA.classifyItem({ type: 'url', path: 'steam://rungameid/570' }, merged).name === gameN,
      '★★ 游戏库里的 steam://rungameid/570（Dota 2）仍归游戏');
    ok(clsA.classifyItem({ type: 'url', path: 'steam://rungameid/999999999' }, merged).name === gameN,
      '不在应用库里的 steam:// 链接维持原行为（游戏）');
    ok(clsA.classifyItem({ type: 'url', path: 'https://example.com' }, merged).name === '网站',
      '普通网址仍归网站');
    ok(clsA.classifyItem({ type: 'app', path: 'C:\\Program Files\\Steam\\steam.exe', args: '-applaunch 431960' }, merged).name === softN
      && clsA.classifyItem({ type: 'app', path: 'C:\\Program Files\\Steam\\steam.exe', args: '-applaunch 570' }, merged).name === gameN,
      '★★ 启动参数 -applaunch：应用库 appid → 软件；游戏库 appid → 游戏');
    ok(clsA.classifyItem({ type: 'app', path: 'D:\\Software\\Wallpaper Engine\\wallpaper32.exe' }, merged).name === softN
      && clsA.classifyItem({ type: 'app', path: 'D:\\Software\\Steamworks Common Redistributables\\x.exe' }, merged).name === softN,
      '★ 目录/文件名命中应用库多词名字（Wallpaper Engine / Steamworks Common Redistributables）→ 软件');
    ok(clsA.matchSteam({ path: 'D:\\Software\\Blender 4.2\\blender.exe' }, merged.steamApps) === false
      && clsA.classifyItem({ type: 'app', path: 'D:\\Software\\Blender 4.2\\blender.exe' }, merged).name === softN,
      '★ 单英文词 Blender 不进名字索引（靠 appid / 兜底落软件，不按名字乱匹配）');
    ok(clsA.classifyItem({ type: 'app', path: 'D:\\Games\\Dota 2\\dota2.exe' }, merged).name === gameN,
      '游戏库名字匹配不受影响');
    ok(clsA.classifyItem({ type: 'app', path: 'D:\\MyTools\\notes.exe' }, merged).name === softN,
      '通用词碰撞防护仍生效（notes 不在任何名字索引）');
    ok(clsA.classifyItem({ type: 'url', path: 'steam://rungameid/431960' }, rsA.mergeRules([gamesP])).name === gameN,
      '没有启用应用库时 steam:// 链接照旧归游戏（兼容）');
    ok(clsA.classifyItem({ type: 'app', path: 'C:\\Program Files\\Steam\\steam.exe', args: '-applaunch 431960' }, rsA.mergeRules([appsP])).name === softN
      && clsA.classifyItem({ type: 'url', path: 'steam://rungameid/431960' }, rsA.mergeRules([appsP])).name === softN,
      '只启用应用库时 appid 也能命中 → 软件');

    // ④ store.ensureRuleTables：预置两张 GitHub 表，默认关闭（rev 2，只跑一次）
    ok(storeA.RULE_TABLES_REV === 2, '★ 迁移版本升到 2（老配置也会补上两张 Steam 预设表）');
    const cA = { settings: {} };
    const eA = storeA.ensureRuleTables(cA, OFF_URL, { games: G_URL, apps: A_URL });
    const tsA = cA.settings.ruleTables || [];
    ok(eA.changed === true && eA.added === 3 && tsA.length === 3
      && tsA[0].id === 'official' && tsA[0].enabled === true && tsA[0].format === 'rules',
      '★★ 老配置一次性补：官方表（启用）+ Steam 游戏库 + Steam 应用库');
    const gT = tsA.find(t => t.id === 'steam-games');
    const aT = tsA.find(t => t.id === 'steam-apps');
    ok(gT && gT.kind === 'url' && gT.source === G_URL && gT.enabled === false && gT.format === 'steam'
      && gT.name === 'Steam 游戏库（GitHub）',
      '★★ Steam 游戏库预设：网络表、GitHub raw 地址、默认关闭、format=steam');
    ok(aT && aT.kind === 'url' && aT.source === A_URL && aT.enabled === false && aT.format === 'steam-apps'
      && aT.name === 'Steam 应用库（GitHub）',
      '★★ Steam 应用库预设：网络表、GitHub raw 地址、默认关闭、format=steam-apps');
    ok(cA.settings.ruleTablesRev === 2
      && storeA.ensureRuleTables(cA, OFF_URL, { games: G_URL, apps: A_URL }).changed === false
      && cA.settings.ruleTables.length === 3,
      '★★ 幂等：只补一次，之后不会重复添加或重置开关');
    const cOld = { settings: { ruleTablesRev: 1, ruleTables: [
      { id: 'official', name: '我的官方表', kind: 'github', source: OFF_URL, enabled: true, format: 'rules' },
      { id: 't-1', name: '第三方', kind: 'url', source: 'https://x/rules.json', enabled: false, format: 'rules' },
    ] } };
    storeA.ensureRuleTables(cOld, OFF_URL, { games: G_URL, apps: A_URL });
    ok(cOld.settings.ruleTables.length === 4 && cOld.settings.ruleTables[0].name === '我的官方表'
      && cOld.settings.ruleTables[1].id === 't-1'
      && cOld.settings.ruleTables.some(t => t.id === 'steam-games' && t.enabled === false),
      '★ rev 1 配置升级：保留用户已有表 / 名字 / 开关，只追加两张默认关闭的 Steam 表');
    const cDup = { settings: { ruleTables: [
      { id: 'official', name: '官方', kind: 'github', source: OFF_URL, enabled: true },
      { id: 't-x', name: '手加的', kind: 'url', source: G_URL, enabled: true },
    ] } };
    storeA.ensureRuleTables(cDup, OFF_URL, { games: G_URL, apps: A_URL });
    ok(cDup.settings.ruleTables.filter(t => String(t.source).includes('steam-games.json')).length === 1
      && cDup.settings.ruleTables.some(t => t.id === 'steam-apps' && t.enabled === false),
      '已有同源地址的表不重复预置（只补缺的那张）');
    const cRemoved = { settings: { ruleTablesRev: 2, ruleTables: [{ id: 'official', name: '官方', kind: 'github', source: OFF_URL, enabled: true }] } };
    ok(storeA.ensureRuleTables(cRemoved, OFF_URL, { games: G_URL, apps: A_URL }).changed === false
      && cRemoved.settings.ruleTables.length === 1,
      '已迁过的配置（rev 2）不再补回用户移除过的预置表');
    const cNoSteam = { settings: {} };
    storeA.ensureRuleTables(cNoSteam, OFF_URL);
    ok(cNoSteam.settings.ruleTables.length === 1 && cNoSteam.settings.ruleTables[0].id === 'official',
      '不传 Steam 地址时只补官方表（旧调用/旧测试兼容）');

    // ⑤ 主进程：预设地址、格式识别、启用时拉最新覆盖、列表/汇总计数
    ok(/const STEAM_GAMES_URL = 'https:\/\/raw\.githubusercontent\.com\/qzrsa\/QuickLaunch\/main\/steam-games\.json';/.test(mainA)
      && /const STEAM_APPS_URL = 'https:\/\/raw\.githubusercontent\.com\/qzrsa\/QuickLaunch\/main\/steam-apps\.json';/.test(mainA),
      '★★ main.js 内置两张 GitHub raw 预设地址（steam-games / steam-apps）');
    ok(/function isSteamFormat\(f\) \{\s*return f === 'steam' \|\| f === 'steam-apps';/.test(mainA)
      && /store\.ensureRuleTables\(c, CLASSIFY_URL, \{ games: STEAM_GAMES_URL, apps: STEAM_APPS_URL \}\)/.test(mainA),
      '★ 启动迁移把预设地址传给 store（ran 在 createWindow 之前）');
    ok(/if \(parsed\.format === 'steam-apps' && \/\^steam\[-_ \]\?apps\?\$\/i\.test\(autoName\)\) autoName = 'Steam 应用库';/.test(mainA)
      && /isSteamFormat\(parsed\.format\) \? parsed\.format : 'rules'/.test(mainA),
      '★ 添加 Steam 应用库时落 format=steam-apps（来源名 steam-apps.json 默认叫「Steam 应用库」）');
    ok(/ipcMain\.handle\('ql:rules:set', async[\s\S]{0,1600}if \(justEnabled && t\.kind === 'url' && isSteamFormat\(t\.format\)\)[\s\S]{0,400}await refreshClassifyRules\(t\.id, \{ force: true \}\)/.test(mainA),
      '★★ 手动启用 Steam 网络表且没缓存/缓存过期 → 立刻从 GitHub 拉最新并覆盖缓存');
    ok(/function rebuildClassifyRules[\s\S]{0,1600}appCount: st\.appCount \|\| 0/.test(mainA)
      && /function rulesListPayload[\s\S]{0,900}steamApps \+= st\.appCount \|\| 0/.test(mainA)
      && /summary: \{ total: list\.length, active, groups: groups\.size, terms, steamCount: steamGames, appCount: steamApps \}/.test(mainA),
      '★ 应用库条数单独记 appCount，随列表/汇总给渲染层');
    ok(/function refreshClassifyRules[\s\S]{0,1400}isSteamFormat\(t\.format\) && t\.kind === 'file'[\s\S]{0,400}isSteamFormat\(t\.format\)/.test(mainA),
      '★ 自动刷新 TTL 同样覆盖应用库（本地跳过、网络 24 小时最多拉一次）');
    ok(/内容不是合法的规则表、Steam 游戏库或 Steam 应用库 JSON/.test(mainA)
      && /Steam 游戏库\/应用库上限 16 MB/.test(mainA),
      '错误文案覆盖两种 Steam 库');

    // ⑥ 渲染层：Steam 应用库标签 / 条数 / 汇总，预览 mock 也带两张预置表
    ok(/const isSteamApps = t\.format === 'steam-apps'/.test(appA)
      && /rule-tag steam apps">Steam 应用库/.test(appA)
      && /个\$\{isSteamApps \? '应用' : '游戏'\}/.test(appA),
      '★★ 规则表窗口给 Steam 应用库打标签、条数显示「N 个应用」');
    ok(/个 Steam 应用/.test(appA) && /appCount/.test(appA),
      '★ 汇总分开显示 Steam 游戏 / Steam 应用数量');
    ok(/steam-games', name: 'Steam 游戏库（GitHub）'/.test(appA)
      && /steam-apps', name: 'Steam 应用库（GitHub）'/.test(appA)
      && /summary: \{ total: 3, active: 1, groups: 9, terms: 0, steamCount: 0, appCount: 0 \}/.test(appA),
      '预览 mock 桥补上两张 Steam 预置表（含 Steam 应用库示例）');
    ok(/Steam 应用库/.test(htmlA) && /默认关闭|默认关闭，手动启用/.test(htmlA)
      && /以拉最新|拉最新覆盖缓存|从 GitHub 拉最新/.test(htmlA),
      '设置说明 / 弹窗文案提到 Steam 应用库与 GitHub 预设（默认关闭、启用/刷新拉最新）');
  }

  section('结果');
  console.log(`  \x1b[32m通过 ${pass}\x1b[0m${fail ? ` / \x1b[31m失败 ${fail}\x1b[0m` : ''}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('测试异常:', e);
  // ★ 崩溃路径也必须清 TMP。不清的话，残留的 mig/data/config.json 会让**下一次**
  //   运行在一条看似无关的断言上报红（"新位置没有配置时会把旧的搬过来"），
  //   排查时会怀疑到刚改的代码上，白费半天。
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 清不掉也不能盖住原始异常 */ }
  process.exit(1);
});
