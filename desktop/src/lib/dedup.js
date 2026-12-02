'use strict';
/**
 * 启动项去重：找出「其实是同一个东西」的重复项。
 *
 * 为什么会重复（本机实测的原因）：
 *   ① 开始菜单导入的是 `.lnk`，注册表导入的是 `.exe` —— 同一条路径不同写法，
 *      导入时的「按 path 去重」根本认不出是同一个程序；
 *   ② 同一个 exe 在开始菜单里挂了好几个不同名字的快捷方式（`爱奇艺` / `爱奇艺PC客户端`）；
 *   ③ 同一项被导入过两次（旧版本的 `.lnk` 解析失败会退回落 `.lnk`，再导一次就多一份）。
 *
 * 判据（宁可不合并，也不合并错）：
 *   - 身份 = `类型 + 解析后的目标 + 参数`。**参数必须一起比** ——
 *     `cmd.exe` 既是「命令提示符」又是「Developer Command Prompt」（后者带 /k 一堆参数），
 *     只看 exe 会把它们当重复删掉，那是灾难。
 *   - 解析不到目标的 `.lnk` / `.url` 退回用原路径；其它项用路径；都空才用名字 + 类型。
 *   - 只比同类型（app 与 folder 永不互相判重）。
 *
 * 本文件是纯函数（目标解析结果由调用方注入），smoke 里直接测。
 */

/** 路径归一：统一反斜杠、小写、去首尾空白。 */
function normPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+/g, '\\').toLowerCase().trim();
}

/** 参数归一：合并空白、小写（同一命令的大小写不敏感）。 */
function normArgs(a) {
  return String(a || '').replace(/\s+/g, ' ').toLowerCase().trim();
}

/**
 * 判重用的**规范路径**：把「裸命令名」与 `%SystemRoot%\System32\<同名>` 视作同一目标。
 *
 * 为什么要这条：系统工具在配置里常有两种写法 ——
 *   自建的「计算器」存的是 `calc.exe`，从开始菜单导入的是 `Calculator.lnk`（目标 System32\calc.exe）。
 * 裸命令名本来就按 resolve.js 的顺序**先找 System32**，所以 `calc.exe` 与
 * `C:\Windows\System32\calc.exe` 确实是同一个程序，该判为重复。
 * ★ 只归并 `/system32/` 这一层：SysWOW64 里同名的是 32 位版本（不同文件），
 *   两个不同版本的 python.exe 之类也不会被合并。
 */
function canonPath(p0) {
  const raw = String(p0 || '').trim();
  const s = normPath(raw);
  if (!s) return s;

  // ① 裸命令名：`calc.exe` / `services.msc` —— 按 resolve.js 的顺序就是先找 System32
  if (!/[:\\/]/.test(raw) && /\.(exe|msc|cpl)$/.test(s)) return 'sys:' + s;

  // ② %SystemRoot% 下**直接一层**的文件：`C:\Windows\System32\calc.exe`、`C:\Windows\regedit.exe`
  //    （regedit 就住在 Windows 根下，不在 System32 里，只认 System32 会漏）
  //    ★ 刻意不认 SysWOW64 与更深的子目录：那里同名的是 32 位版本或另一套程序，不是同一个文件。
  const m = s.replace(/\\/g, '/').match(/\/windows\/(?:system32\/)?([^/]+)$/);
  if (m) return 'sys:' + m[1];
  return s;
}

/**
 * 一项的「身份」。resolved 是该 .lnk 解析出来的 { target, args }（没有就传 null）。
 * ★ 参数必须参与身份：`cmd.exe` 与「Developer Command Prompt」（cmd.exe /k ...）是两回事。
 */
function identityOf(it, resolved) {
  const type = String((it && it.type) || 'app');
  const target = resolved && resolved.target;
  const p = String(target || (it && it.path) || '').trim();
  if (p) {
    const args = (resolved && resolved.args) || (it && it.args) || '';
    return `${type}|p:${canonPath(p)}|a:${normArgs(args)}`;
  }
  return `${type}|n:${String((it && it.name) || '').toLowerCase().trim()}`;
}

/**
 * 名字末尾的「副本后缀」：`Gopeed (2)` / `快捷方式(2)` / `新建文本文档 （3）` → 返回那个数字，没有就是 0。
 *
 * ★ 为什么要认它（v2.0.25 用户明确要求：「清理重复项 优先清理 快捷方式(2) 带 (2) 的这种」）：
 *   「清理重复项」以前只看身份，同身份两条里谁的图标好、谁建得早，就留谁 ——
 *   于是经常**把 `xxx (2)` 留下、把 `xxx` 删掉**，用户清完一看：名字全带 (2)。
 *   `(n)` 后缀本身就是"这是复制品"的标记，除了被收藏，一律优先删它。
 * ★ 只认**结尾**的括号数字：`Intel(R) Graphics`、`7-Zip (x64)`、`Notepad++ (7.9)`
 *   都不会命中（数字后面必须紧跟右括号）。
 */
const COPY_SUFFIX_RE = /[\s]*[(（]\s*(\d{1,3})\s*[)）]\s*$/;

function copySuffix(name) {
  const m = String(name || '').trim().match(COPY_SUFFIX_RE);
  return m ? Number(m[1]) || 0 : 0;
}

/**
 * 挑一个"留着更合适"的：收藏 > **不是副本** > 用过 > 直接指向 exe（不是 .lnk）> 图标已提好 > 建得早。
 * ★ 图标那条是 v2.0.21 补的：`.url` 项的 type 修好之后，它和原来的 `steam://` 项
 *   变成同一个身份（能判重了），但其中一条可能只有 🌐 emoji、另一条已经提好了真实图标。
 *   不留好图标那条，用户点完「清理重复项」会觉得图标"变差了"。
 * ★★ 副本后缀是 v2.0.25 补的，权重 **-3000 - n**：
 *   - 比「用过 300 次」（+3000）还重 → 名字带 `(n)` 的一律当被删的那条，除非它被收藏；
 *   - 远小于收藏的 1e6 → 收藏项绝不因为名字难看被删；
 *   - 两条都带后缀（`A (2)` 与 `A (3)`）时数字小的优先留（2 留、3 删）。
 */
function better(a, b) {
  const hasImg = x => String((x && x.icon) || '').startsWith('data:image/');
  const score = x => {
    const n = copySuffix(x && x.name);
    return (x.favorite ? 1e6 : 0)
      + (n ? -3000 - n : 0)
      + (x.useCount || 0) * 10
      + (/\.(lnk|url)$/i.test(x.path || '') ? 0 : 100)
      + (hasImg(x) ? 60 : 0)
      + (x.createdAt ? -x.createdAt / 1e9 : 0);
  };
  return score(a) >= score(b) ? a : b;
}

/**
 * @param {Array<{id,groupId,groupName,name,path,type,favorite,useCount,createdAt}>} items
 * @param {Map<string,{target:string,args:string}>} resolveMap  按 item.path 索引的解析结果
 * @returns {{ groups: {keep:object, dups:object[]}[], removeIds: string[], total:number }}
 */
function findDuplicates(items, resolveMap) {
  const map = new Map();
  for (const it of items || []) {
    if (!it || !it.id) continue;
    const r = resolveMap && resolveMap.get(it.path);
    const key = identityOf(it, r);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(it);
  }

  const groups = [];
  const removeIds = [];
  for (const arr of map.values()) {
    if (arr.length < 2) continue;
    // 两两挑出「最该留的」
    let keep = arr[0];
    for (const it of arr.slice(1)) keep = better(keep, it);
    const dups = arr.filter(it => it !== keep);
    groups.push({ keep, dups });
    for (const d of dups) removeIds.push(d.id);
  }
  // 组按「要删的项数」降序，界面上一眼看到最脏的那堆
  groups.sort((a, b) => b.dups.length - a.dups.length);
  return { groups, removeIds, total: removeIds.length };
}

/** 从配置里摊平所有项（带上它所在的分组信息）。 */
function collectItems(groups) {
  const out = [];
  for (const g of groups || []) {
    for (const it of (g && g.items) || []) {
      if (!it || !it.id) continue;
      out.push({
        id: it.id, groupId: g.id, groupName: g.name,
        name: it.name, path: it.path, type: it.type, icon: it.icon,
        favorite: !!it.favorite, useCount: it.useCount || 0, createdAt: it.createdAt || 0,
      });
    }
  }
  return out;
}

/** 哪些项需要解析 .lnk 目标（只挑快捷方式，别拿几百个 exe 去问）。 */
function shortcutsToResolve(items) {
  return (items || [])
    .filter(it => /\.lnk$/i.test(String(it.path || '')))
    .map(it => it.path);
}

module.exports = { findDuplicates, collectItems, shortcutsToResolve, identityOf, better, copySuffix, canonPath, normPath, normArgs };
