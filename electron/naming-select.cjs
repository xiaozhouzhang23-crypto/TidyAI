const path = require('node:path');

// ---------------------------------------------------------------
// 命名选择解析：用户在整理方案里为某个命名步骤挑选候选名后，
// 把计划中所有引用旧名的路径同步替换，保证后续 move 不会断链。
// 支持两类步骤：
//   rename     —— 改变文件名（src 不变，dst 与后续引用同步换名）
//   create_dir —— 改变文件夹名（path 及后续所有指向该目录的 dst 同步换名）
// ---------------------------------------------------------------

function replaceBasename(p, newBase) {
  if (!p) return p;
  return path.join(path.dirname(p), newBase);
}

/**
 * @param {Array} plan 原始计划
 * @param {Object} selections { [步骤索引]: 选项序号 | 自定义名称字符串 }
 *   传数字/数字字符串表示选第几个候选；传普通字符串表示用户自定义的完整名称。
 * @returns {{plan:Array, applied:Array}} 应用选择后的新计划与变更明细
 */
function applyNameSelections(plan, selections = {}) {
  const steps = plan.map((s) => ({ ...s }));
  const applied = [];

  for (const key of Object.keys(selections)) {
    const index = Number(key);
    const step = steps[index];
    if (!step) continue;
    const opts = Array.isArray(step.options) ? step.options : [];
    const raw = selections[key];
    const isCustom = typeof raw === 'string' && !/^\d+$/.test(raw);
    // 本地归档/去重生成的 create_dir 步骤不带 options，但前端仍提供「推荐 + 自定义输入」。
    // 此时自定义名必须直接生效，不能因 options 缺失被静默忽略（否则界面改了名、执行却用旧名）。
    if (!opts.length && !isCustom) continue;
    const choice = isCustom ? null : opts[Number(raw)];
    const newName = isCustom ? raw.trim() : (choice && choice.name);
    // 自定义名只允许纯文件名/文件夹名，拒绝路径分隔符与 .. 防止越出沙箱
    if (!newName || path.basename(newName) !== newName || newName === '.' || newName === '..') continue;
    const selected = isCustom ? 'custom' : Number(raw);

    if (step.action === 'rename') {
      const oldBase = path.basename(step.dst);
      const newBase = newName;
      if (oldBase === newBase) continue;
      step.dst = replaceBasename(step.dst, newBase);
      // 后续步骤凡是引用旧文件名的 src/dst 一律换成新名
      for (const later of steps) {
        if (later === step) continue;
        for (const field of ['src', 'dst']) {
          if (later[field] && path.basename(later[field]) === oldBase) {
            later[field] = replaceBasename(later[field], newBase);
          }
        }
      }
      step.selected = selected;
      applied.push({ step: index, kind: 'file', from: oldBase, to: newBase, custom: isCustom });
    } else if (step.action === 'create_dir') {
      const oldDir = step.path;
      const newDir = path.join(path.dirname(oldDir), newName);
      if (oldDir === newDir) continue;
      step.path = newDir;
      // 后续 move 的目标若位于旧目录下，改到新目录下
      for (const later of steps) {
        if (later === step) continue;
        for (const field of ['src', 'dst']) {
          if (later[field] && later[field].startsWith(oldDir + path.sep)) {
            later[field] = path.join(newDir, path.relative(oldDir, later[field]));
          }
        }
      }
      step.selected = selected;
      applied.push({ step: index, kind: 'folder', from: path.basename(oldDir), to: newName, custom: isCustom });
    }
  }

  return { plan: steps, applied };
}

module.exports = { applyNameSelections };
