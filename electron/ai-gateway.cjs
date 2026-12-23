const fs = require('node:fs');
const path = require('node:path');
const { buildPlan, wantsArchive, wantsAutoNaming, wantsImageClassify, wantsRename, wantsRenameOnly } = require('./rules.cjs');
const docCache = require('./doc-cache.cjs');
const aiConfig = require('./ai-config.cjs');

// ---------------------------------------------------------------
// AI 网关（核心能力入口）
// 默认路径：异步预读真实文档内容 → 调用用户配置的大模型做语义决策 → 本地重建安全计划。
// 图片画面分类：走跨平台本地视觉模型（MobileNet），这是文档认可的「图像识别」AI 能力点，
//   全程离线、不上传，保持原有实现不动。
// 异常处理：AI 未配置 / 断网 / 格式错误 → 返回明确 notice 并降级到本地基础规则，
//   保证不出现 0 步卡死（对应文档「断网不崩溃」）。
// ---------------------------------------------------------------

const OFFLINE_NOTICE = 'AI 服务不可用，已切换到离线基础整理；配置 AI 后可获得内容语义理解能力';

class NetworkError extends Error {
  constructor(message = OFFLINE_NOTICE) {
    super(message);
    this.name = 'NetworkError';
    this.code = 'AI_NETWORK_ERROR';
  }
}

// 兼容旧接口：真实调用统一走 ai-decision
async function callLLM() {
  throw new NetworkError(OFFLINE_NOTICE);
}

async function planWithFallback(instruction, rootDir, options = {}) {
  // ---- 分支 1：图片画面分类 —— 本地视觉模型，保持原实现，绝不动 ----
  if (wantsImageClassify(instruction)) {
    const { buildImageClassifyPlanAsync } = require('./image-classifier.cjs');
    const result = await buildImageClassifyPlanAsync(instruction, rootDir, {
      ...options,
      onProgress: options.onProgress
    });
    return {
      plan: result.plan, summary: result.summary, reasons: result.reasons,
      decisions: result.decisions, parsed: result.parsed,
      ...(result.imageClassify ? { imageClassify: result.imageClassify } : {}),
      source: 'offline-vision', notice: null
    };
  }

  // ---- 异步预读真实文档内容（docx/pptx/pdf），注入缓存供同步规则层与 AI 层共用 ----
  try {
    docCache.clear();
    await docCache.prefetch(rootDir, fs, path);
  } catch {}

  // ---- 分支 1.5：归档 / 去重 —— 强制走本地 archive 逻辑，绝不进 AI ----
  // 原因：SHA-256 判重、版本号判新旧、旧版移入「待清理」都是确定性计算，
  // 模型提示词里没有「去重」语义，若交给 AI 会把所有文件误归入同一个文件夹，
  // 且可能把 .DS_Store 等隐藏文件纳入方案。这与 archive.cjs「归档场景强制本地规则」
  // 的设计一致，也符合「AI 做语义决策、代码做安全执行」的边界。
  if (wantsArchive(instruction)) {
    const local = safeLocalPlan(instruction, rootDir, options);
    return { ...local, source: 'offline', notice: null };
  }

  // ---- 分支 2：AI 已就绪 → 调用真实模型做语义决策 ----
  const status = aiConfig.getStatus();
  if (status.ready && !options.forceNetworkError) {
    try {
      const { decide } = require('./ai-decision.cjs');
      const { buildAIPlan } = require('./ai-plan.cjs');
      const decision = await decide(instruction, rootDir);
      const renameOnly = wantsRenameOnly(instruction);
      const built = buildAIPlan(decision, rootDir, wantsRename(instruction), { renameOnly });
      if (!built.plan.length && !renameOnly) throw new Error('AI 未生成任何步骤');
      return {
        plan: built.plan,
        summary: built.plan.length ? built.summary : 'AI 未从文件内容中识别出可改名的有效信息，未改动任何文件名或文件夹',
        reasons: built.reasons,
        decisions: built.decisions, parsed: built.parsed,
        aiMeta: built.aiMeta,
        source: 'ai',
        notice: (!built.plan.length && renameOnly) ? '内容不足以生成规范文件名，已保持原名与位置不变' : null
      };
    } catch (err) {
      // AI 调用失败：明确提示 + 降级到本地规则，不静默成功
      const notice = err && err.message
        ? `${err.message}；已切换到离线基础整理`
        : OFFLINE_NOTICE;
      const local = safeLocalPlan(instruction, rootDir, options);
      return { ...local, source: 'fallback', notice };
    }
  }

  // ---- 分支 3：AI 未配置 / 强制降级 → 本地基础规则 ----
  const local = safeLocalPlan(instruction, rootDir, options);
  if (options.forceNetworkError) {
    return { ...local, source: 'fallback', notice: OFFLINE_NOTICE };
  }
  // 未配置是正常状态，不弹异常提示；界面有常驻的 AI 状态条引导配置。
  return { ...local, source: 'offline', notice: null };
}

function safeLocalPlan(instruction, rootDir, options) {
  const local = buildPlan(instruction, rootDir, options);
  return {
    plan: local.plan,
    summary: local.summary,
    reasons: local.reasons,
    decisions: local.decisions,
    parsed: local.parsed,
    ...(local.archive ? { archive: local.archive } : {}),
    ...(local.autoNaming ? { autoNaming: local.autoNaming } : {}),
    ...(local.imageClassify ? { imageClassify: local.imageClassify } : {})
  };
}

module.exports = {
  planWithFallback, callLLM, NetworkError, OFFLINE_NOTICE,
  wantsArchive, wantsAutoNaming, wantsImageClassify
};
