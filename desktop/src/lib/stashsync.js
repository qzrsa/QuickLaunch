'use strict';
/**
 * 「同步收纳文件夹」：找出收纳目录里**启动器还不知道**的条目。
 *
 * 为什么需要它（本机实测的真实数据）：
 *   收纳文件夹里有 230 个条目，但「桌面收纳」组只有 94 项，`settings.stashIds` 也是 96 个。
 *   也就是说只有走 `stashInto()` 那条路的才既搬文件又建启动项 ——
 *   用户手动往文件夹里丢的、或者更早版本搬的，就只在磁盘上，启动器完全不知道。
 *   这个模块负责把差集算出来，让用户勾选补齐。
 *
 * ★★ 比对口径必须和导入侧**逐字一致**，否则会出现最难受的那种 bug：
 *   这里说"缺这 12 个"，用户勾了、点导入，`buildItems` 却按它自己的口径判成重复、
 *   静默跳过 → 界面显示"已添加 0 项"。
 *   ★ 所以本文件**直接复用 importer 的实现**，不另写一份规则：
 *     - 身份 = `importer.keyOf`（`类型|小写、斜杠归一后的路径`，不带参数）
 *     - 类型 = `importer.classifyBasic` / `SCRIPT_EXT`（`.txt` 是 `file`、`.ps1` 是 `script`，
 *       自己猜会得到 `app`，然后"补进去"的项在下一轮扫描里仍然算"缺的"，永远补不完）
 *     - `.url` 的地址要过 `urlshortcut.normalizeUrl`（导入侧就是这么存的）
 *   ★ 这条是 v2.0.23 开发时用真机探针抓到的：探针里有 2 个 `.txt` 一直被当成"缺的"，
 *     因为之前这里把非目录一律算 `app`，而 importer 算 `file`。
 *
 * 纯逻辑（不碰真磁盘），smoke 里直接测。
 */

const path = require('path');
const importer = require('./importer');
const urlsc = require('./urlshortcut');

/** 身份 = importer.keyOf，一字不差地转发（别在这儿重写一份）。 */
function keyOf(type, p) {
  return importer.keyOf({ type, path: p });
}

/** 一条本地文件是什么类型 —— 与导入侧同一份实现。 */
function typeOf(full, deps) {
  if (deps && typeof deps.classify === 'function') {
    const it = deps.classify(full);
    if (it && it.type) return it.type;
  }
  // 调用方能直接判目录就信它（纯逻辑测试里没有真磁盘可 stat）
  if (deps && typeof deps.isDir === 'function' && deps.isDir(full)) return 'folder';
  const it = importer.classifyBasic(full);
  return (it && it.type) || 'app';
}

/**
 * 一条收纳目录里的条目，按"它会被导入成什么样"折算成身份。
 * 规则与 `importer.buildItems` 的 `.lnk` / `.url` / 普通文件三个分支一一对应。
 *
 * @param {string} full  完整路径
 * @param {object} deps  { resolveLnk(src)->{target,args}|null, readUrl(full)->string, isDir(full)->bool }
 * @returns {{type:string, path:string, args:string}}
 */
function shapeOf(full, deps = {}) {
  const ext = path.extname(full).toLowerCase();

  if (ext === '.lnk') {
    const r = deps.resolveLnk ? deps.resolveLnk(full) : null;
    if (r && r.target) {
      // 与 importer 的 .lnk 分支一致：目标目录 → folder；脚本 → script；其余一律 app
      // （★ 这里刻意**不**用 classifyBasic：它会把无扩展名的目标算成 file，而导入侧算 app）
      const isDir = deps.isDir ? deps.isDir(r.target) : false;
      const t = isDir ? 'folder'
        : (importer.SCRIPT_EXT.includes(path.extname(r.target).toLowerCase()) ? 'script' : 'app');
      return { type: t, path: r.target, args: r.args || '' };
    }
    // 解析不到目标就按快捷方式本身算（导入时也是这样退的）
    return { type: 'app', path: full, args: '' };
  }

  if (ext === '.url') {
    const raw = deps.readUrl ? deps.readUrl(full) : '';
    const u = raw ? urlsc.normalizeUrl(raw) : '';
    // 网址在导入侧存的是 type:'url' + 规整后的地址；读不到 URL= 就按普通文件走
    if (u) return { type: 'url', path: u, args: '' };
    return { type: typeOf(full, deps), path: full, args: '' };
  }

  return { type: typeOf(full, deps), path: full, args: '' };
}

/**
 * 算出「收纳目录里有、启动器里没有」的条目。
 *
 * @param {string[]} entries   收纳目录下的完整路径
 * @param {object[]} groups    配置里的 groups（摊平后比对）
 * @param {object}   deps      见 shapeOf
 * @returns {{missing: {name,src,path,type,args}[], total:number, inApp:number}}
 */
function findMissing(entries, groups, deps = {}) {
  const have = new Set();
  for (const g of groups || []) {
    for (const it of (g && g.items) || []) {
      if (!it) continue;
      have.add(keyOf(it.type, it.path));
    }
  }

  const missing = [];
  for (const full of entries || []) {
    const s = shapeOf(full, deps);
    if (have.has(keyOf(s.type, s.path))) continue;
    // ★ 执行时按 `src` 导（不是按解析后的 path）—— 让 importer 自己再解一遍，
    //   两条路各算各的才不会漂；`path`/`type` 只用来在界面上展示。
    missing.push({
      name: path.basename(full, path.extname(full)),
      src: full,
      path: s.path,
      type: s.type,
      args: s.args,
    });
  }
  return { missing, total: (entries || []).length, inApp: (entries || []).length - missing.length };
}

module.exports = { findMissing, shapeOf, keyOf, typeOf };
