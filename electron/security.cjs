const path = require('node:path');
const fs = require('node:fs');

// 安全核心：所有路径操作必须经过这里。
// 原则：渲染进程永远不能直接传路径给 fs，必须先过白名单校验。

let allowedRoots = [];

function setAllowedRoots(roots) {
  allowedRoots = roots.map((r) => path.resolve(r));
}

function getAllowedRoots() {
  return [...allowedRoots];
}

function isInsideRoot(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

// 解析真实路径（跟随符号链接）后再校验，防止软链逃逸出沙箱
function assertSafe(target, { allowRootItself = false } = {}) {
  const abs = path.resolve(target);
  let real;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    // 路径尚不存在（如待创建的文件夹）：逐级向上找到最深的已存在祖先，
    // 以其 realpath 为基准拼接剩余部分。这样 /var 与 /private/var 的软链差异
    // 被正确解析，既不会误判"不在授权目录内"，也仍防软链逃逸。
    let ancestor = abs;
    const tail = [];
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      tail.unshift(path.basename(ancestor));
      ancestor = parent;
    }
    real = path.join(fs.realpathSync.native(ancestor), ...tail);
  }
  const hit = allowedRoots.find((root) => {
    const realRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
    return isInsideRoot(real, realRoot);
  });
  if (!hit) {
    throw new Error(`路径不在授权目录内：${target}`);
  }
  if (!allowRootItself && allowedRoots.some((r) => path.resolve(r) === abs)) {
    throw new Error('不能对授权目录本身执行文件操作');
  }
  return real;
}

function assertSafePair(src, dst) {
  return { safeSrc: assertSafe(src), safeDst: assertSafe(dst) };
}

module.exports = { setAllowedRoots, getAllowedRoots, assertSafe, assertSafePair, isInsideRoot };
