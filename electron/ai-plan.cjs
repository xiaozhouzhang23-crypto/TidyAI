// ---------------------------------------------------------------
// 把 AI 的语义决策转成执行计划。安全边界：
//  - 目标路径一律由本地基于「已授权 rootDir + 模型给的纯文件/文件夹名」重建；
//  - 模型给的名字经过 ai-decision.safeSegment 过滤，无 / \ ..；
//  - 只产出 create_dir / move / rename，绝不产出 delete；
//  - 用户仍可在界面勾选、微调、撤销（Human-in-the-loop 不变）。
// ---------------------------------------------------------------
const fs = require('node:fs');
const path = require('node:path');
const security = require('./security.cjs');

function uniqueDst(dir, name) {
  let candidate = path.join(dir, name);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}(${i})${ext}`);
    i += 1;
  }
  return candidate;
}

/**
 * @param {object} decision ai-decision.decide() 的返回
 * @param {string} rootDir 已授权沙箱根目录
 * @param {boolean} allowRename 用户是否显式授权改文件名；false 时一律保持文件名原样
 * @param {object} options { renameOnly: true 时只产出 rename，绝不新建文件夹或移动文件 }
 */
function buildAIPlan(decision, rootDir, allowRename = false, options = {}) {
  const safeRoot = security.assertSafe(rootDir, { allowRootItself: true });
  const renameOnly = Boolean(options && options.renameOnly);
  const plan = [];
  const reasons = [];
  const createdDirs = new Set();

  for (const d of decision.decisions) {
    const src = security.assertSafe(d.src.full); // 源文件必须在沙箱内
    // 纯重命名：只在原目录内改文件名，忽略模型给的 folder/course，不建目录也不移动
    const wantNameOnly = (allowRename && d.name && d.name !== path.basename(src)) ? d.name : null;
    if (renameOnly) {
      if (!wantNameOnly) continue;
      const renamed = uniqueDst(safeRoot, wantNameOnly);
      plan.push({
        action: 'rename', src, dst: renamed,
        reason: `AI 按内容建议命名为「${wantNameOnly}」`,
        options: [{ style: 'AI 推荐', name: path.basename(renamed), reason: d.reason }],
        selected: 0
      });
      reasons.push(`AI 将「${path.basename(src)}」按内容命名为「${path.basename(renamed)}」`);
      continue;
    }
    const dirName = d.course || d.folder;
    const targetDir = path.join(safeRoot, dirName);
    // 目标目录再校验一次（防 .. 之类逃逸），允许目录本身尚不存在
    security.assertSafe(targetDir, { allowRootItself: false });

    if (!createdDirs.has(targetDir) && !fs.existsSync(targetDir)) {
      plan.push({
        action: 'create_dir', path: targetDir,
        reason: `AI 判断归入「${dirName}」，新建该文件夹`
      });
      createdDirs.add(targetDir);
      reasons.push(`AI 根据内容语义建立文件夹「${dirName}」`);
    }

    // 是否改名：只有用户显式授权 + 模型给了不同 name 才生成 rename；
    // 否则一律保持文件名原样（对齐「未要求改名绝不擅改」的安全约定）
    const wantName = (allowRename && d.name && d.name !== path.basename(src)) ? d.name : null;
    let movingName = path.basename(src);
    if (wantName) {
      const renamed = uniqueDst(safeRoot, wantName);
      plan.push({
        action: 'rename', src, dst: renamed,
        reason: `AI 按内容建议命名为「${wantName}」`,
        options: [{ style: 'AI 推荐', name: path.basename(renamed), reason: d.reason }],
        selected: 0
      });
      movingName = path.basename(renamed);
      reasons.push(`AI 将「${path.basename(src)}」按内容命名为「${movingName}」`);
    }

    const dst = uniqueDst(targetDir, movingName);
    plan.push({
      action: 'move',
      src: wantName ? path.join(safeRoot, movingName) : src,
      dst,
      // 带上被移动的文件名：前端靠它显示具体文件并支持点击打开查看。
      // 缺失时界面只显示 reason（判断理由），用户会误以为“看不见文件”。
      fileName: movingName,
      reason: `AI 判断归入「${dirName}」：${d.reason}`
    });
  }

  const summary = decision.decisions.length
    ? `AI（${decision.model}）理解指令后，为 ${decision.decisions.length} 个文件生成 ${plan.length} 步整理方案`
    : 'AI 未找到需要整理的文件';

  const decisions = {
    codeDecides: [
      '路径白名单校验与符号链接逃逸拦截',
      renameOnly
        ? '把 AI 语义决策重建为安全的 rename 步骤（只改名，不建目录、不移动）'
        : '把 AI 语义决策重建为安全的 create_dir/move/rename 步骤',
      'SHA-256 去重、执行顺序、逐步落库与逆序撤销'
    ],
    modelDecides: [
      `由 ${decision.model} 判断真实意图、每个文件的课程/类型归属与贴切命名`,
      '模型只输出语义决策，不接触任何文件路径或执行动作'
    ],
    stopWhen: [
      '计划中所有步骤执行完毕（成功或失败均已记录）即结束',
      '用户可勾选步骤、微调命名，并可随时撤销本次整理'
    ]
  };

  return {
    plan,
    summary,
    reasons,
    decisions,
    parsed: {
      text: '', intent: decision.intent, renameByContent: decision.decisions.some((d) => d.name),
      target: decision.folderHint || null, filter: null, deleteRequested: false
    },
    aiMeta: { provider: decision.provider, model: decision.model, decisionCount: decision.decisions.length }
  };
}

module.exports = { buildAIPlan };
