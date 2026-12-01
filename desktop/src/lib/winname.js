'use strict';
/**
 * Windows 自带工具的**中文显示名**（纯函数，无 electron 依赖）。
 *
 * 为什么需要这个：开始菜单里的系统工具是 `.lnk`，我们导入时用的是**文件名**，
 * 于是「计算器」变成了 `Calculator`、「任务管理器」变成 `Task Manager` ——
 * 系统是中文的，名字反而是英文，一眼看不懂。
 *
 * 只做**精确名字**映射（不子串、不猜）：
 *   - 表里没有的名字一律原样返回，绝不改名（用户自己的快捷方式叫什么都别动）
 *   - 专有名词保留原文：`Windows PowerShell` / `Windows Media Player` / `Internet Explorer`
 *   - 只在「看起来确实是 Windows 自带工具」时才用（见 isSystemToolPath），
 *     免得把第三方软件里一个叫 Notepad 的东西改成「记事本」。
 */

const path = require('path');
const { SYS_MENU_DIR } = require('./classify');

/** 英文名（小写）→ 简体中文名。键一律小写，值给中文 Windows 上的实际叫法。 */
const ZH = {
  'accessibility': '轻松使用',
  'accessories': '附件',
  'administrative tools': '管理工具',
  'calculator': '计算器',
  'character map': '字符映射表',
  'command prompt': '命令提示符',
  'component services': '组件服务',
  'computer': '此电脑',
  'computer management': '计算机管理',
  'control panel': '控制面板',
  'dfrgui': '碎片整理和优化驱动器',
  'disk cleanup': '磁盘清理',
  'event viewer': '事件查看器',
  'file explorer': '文件资源管理器',
  'iscsi initiator': 'iSCSI 发起程序',
  'magnify': '放大镜',
  'math input panel': '数学输入面板',
  'memory diagnostics tool': 'Windows 内存诊断',
  'narrator': '讲述人',
  'notepad': '记事本',
  'odbc data sources (32-bit)': 'ODBC 数据源 (32 位)',
  'odbc data sources (64-bit)': 'ODBC 数据源 (64 位)',
  'on-screen keyboard': '屏幕键盘',
  'paint': '画图',
  'performance monitor': '性能监视器',
  'print management': '打印管理',
  'quick assist': '快速助手',
  'recoverydrive': '恢复驱动器',
  'registry editor': '注册表编辑器',
  'remote desktop connection': '远程桌面连接',
  'resource monitor': '资源监视器',
  'run': '运行',
  'security configuration management': '本地安全策略',
  'services': '服务',
  'snipping tool': '截图工具',
  'speech recognition': 'Windows 语音识别',
  'steps recorder': '步骤记录器',
  'system configuration': '系统配置',
  'system information': '系统信息',
  'system tools': '系统工具',
  'task manager': '任务管理器',
  'task scheduler': '任务计划程序',
  'windows administrative tools': 'Windows 管理工具',
  'windows defender firewall with advanced security': '高级安全 Windows Defender 防火墙',
  'windows fax and scan': 'Windows 传真和扫描',
  'windows powershell': 'Windows PowerShell',
  'windows powershell (x86)': 'Windows PowerShell (x86)',
  'windows powershell ise': 'Windows PowerShell ISE',
  'windows powershell ise (x86)': 'Windows PowerShell ISE (x86)',
  'windows media player': 'Windows Media Player',
  'internet explorer': 'Internet Explorer',
  'wordpad': '写字板',
};

/** 名字 → 中文；表里没有（或本来就是中文）返回 null。 */
function zhName(name) {
  const k = String(name || '').trim().toLowerCase();
  if (!k) return null;
  return ZH[k] || null;
}

/**
 * 这条路径看着是不是「Windows 自带的工具」——只给改名用的一道安全闸。
 * 认：裸命令名（calc.exe / services.msc）、System32 / SystemApps、Windows 根下的单层文件、
 *     .msc/.cpl（MMC 控制台，任何位置都是系统管理单元）、开始菜单的系统文件夹。
 * ★★ 绝不按 basename 命中 SYS_EXE 就放行 —— 用户装在 `D:\MyTools\Notepad.exe` 的
 *    第三方记事本会被顺手改名，那是数据损坏级别的事故。路径必须是系统位置。
 */
function isSystemToolPath(p0) {
  const raw = String(p0 || '').trim();
  if (!raw) return false;
  const p = raw.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(p);

  // ① 裸命令名（calc.exe / services.msc / desk.cpl）：按 resolve.js 的顺序就是先找 System32
  if (!p.includes('/')) return /\.(exe|msc|cpl)$/.test(base);

  // ② Windows 自己的目录
  if (p.includes('/system32/') || p.includes('/windows/systemapps/')) return true;
  //    Windows 根下直接一层的文件（regedit.exe 就住这里，不在 System32）
  if (/^[a-z]:\/windows\/(system32\/)?[^/]+$/.test(p)) return /\.(exe|msc|cpl)$/.test(base);

  // ③ .msc / .cpl 是 MMC 管理单元与控制面板扩展，放哪都是系统的
  if (/\.(msc|cpl)$/.test(base)) return true;

  // ④ 开始菜单里的「附件 / 管理工具 / 系统工具 / 轻松使用 / PowerShell」文件夹
  return SYS_MENU_DIR.test(p);
}

/** 该不该把这一项显示名改成中文（名字命中 + 路径确实像系统工具）。 */
function shouldRename(item) {
  if (!item || !item.name) return false;
  const zh = zhName(item.name);
  if (!zh || zh === item.name) return false;
  return isSystemToolPath(item.path);
}

module.exports = { ZH, zhName, isSystemToolPath, shouldRename };
