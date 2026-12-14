const path = require('node:path');
const fs = require('node:fs');
const security = require('./security.cjs');

// 「待清理」是归档去重时暂存旧版本/重复项的中转文件夹。
// 本模块只做两件事：统计其中文件数、永久清空其中文件。
// 安全约束：所有路径都要过 realpath 白名单校验，且只能操作 rootDir 下的「待清理」目录本身，
// 绝不触碰授权目录里的其它文件。

const PENDING_DIR = '待清理';

function pendingDirOf(rootDir) {
  const safeRoot = security.assertSafe(rootDir, { allowRootItself: true });
  return path.join(safeRoot, PENDING_DIR);
}

// 统计「待清理」里的文件数（只数普通文件，目录本身不算）
function countPending(rootDir) {
  const pending = pendingDirOf(rootDir);
  if (!fs.existsSync(pending)) return 0;
  const safe = security.assertSafe(pending, { allowRootItself: true });
  return fs.readdirSync(safe, { withFileTypes: true }).filter((e) => e.isFile()).length;
}

// 永久删除整个「待清理」文件夹（连同其中文件），用户无需再手动删空文件夹。
// 返回删除的文件数、明细，以及文件夹是否被删除。所有路径先过白名单。
function clearPending(rootDir) {
  const pending = pendingDirOf(rootDir);
  if (!fs.existsSync(pending)) return { removed: 0, names: [], folderRemoved: false };
  const safe = security.assertSafe(pending, { allowRootItself: true });
  const removed = [];
  for (const entry of fs.readdirSync(safe, { withFileTypes: true })) {
    const full = path.join(safe, entry.name);
    // 逐个校验，防止目录内出现指向沙箱外的符号链接
    security.assertSafe(full);
    if (entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()) {
      removed.push(entry.name);
    }
  }
  // 整目录删除：每个子路径已在上面校验过，不会跟随指向沙箱外的符号链接逃逸
  fs.rmSync(safe, { recursive: true, force: true });
  return { removed: removed.length, names: removed, folderRemoved: true };
}

module.exports = { PENDING_DIR, countPending, clearPending };
