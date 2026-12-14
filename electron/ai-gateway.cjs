const fs = require('node:fs');
const { buildPlan, wantsArchive, wantsAutoNaming, wantsImageClassify } = require('./rules.cjs');

// ---------------------------------------------------------------
// AI 网关：默认离线（本地规则）；若配置了兼容 OpenAI 的接口则尝试调用。
// 断网时绝不崩溃——捕获网络异常，降级为离线基础整理并给出优雅提示。
// ---------------------------------------------------------------

const OFFLINE_NOTICE = '无法连接 AI 大脑，请检查网络，或使用离线基础整理功能';

class NetworkError extends Error {
  constructor(message = OFFLINE_NOTICE) {
    super(message);
    this.name = 'NetworkError';
    this.code = 'AI_NETWORK_ERROR';
  }
}

async function callLLM(instruction, context, options = {}) {
  const endpoint = process.env.TIDYAI_LLM_URL;
  if (!endpoint) throw new NetworkError('未配置 AI 接口，已使用离线基础整理');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.TIDYAI_LLM_KEY ? { Authorization: `Bearer ${process.env.TIDYAI_LLM_KEY}` } : {})
      },
      body: JSON.stringify({
        model: process.env.TIDYAI_LLM_MODEL || 'gpt-4o-mini',
        messages: [
          { role: 'system', content: '把用户的文件整理指令转成 JSON 步骤数组，只允许 create_dir/move/rename。' },
          { role: 'user', content: JSON.stringify({ instruction, files: context.files, root: context.rootDir }) }
        ],
        response_format: { type: 'json_object' }
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;
    const parsed = JSON.parse(typeof content === 'string' ? content : JSON.stringify(content));
    const plan = Array.isArray(parsed) ? parsed : parsed.plan;
    if (!Array.isArray(plan)) throw new Error('模型返回格式不符合预期');
    return plan;
  } catch (err) {
    if (err.name === 'AbortError') throw new NetworkError(OFFLINE_NOTICE);
    throw new NetworkError(OFFLINE_NOTICE);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 统一入口：优先在线，失败自动降级为本地规则。
 * @returns {{plan:Array, source:'online'|'offline'|'fallback', notice:string|null,
 *            summary:string, reasons:string[], decisions:object}}
 */
async function planWithFallback(instruction, rootDir, options = {}) {
  // 图片画面分类：走跨平台纯 JS 识别（异步加载本地模型），强制离线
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
      source: 'offline', notice: null
    };
  }

  const local = buildPlan(instruction, rootDir, options);
  const base = {
    summary: local.summary,
    reasons: local.reasons,
    decisions: local.decisions,
    parsed: local.parsed,
    // 归档分组明细透传给界面，用于展示「课程 / 保留版 / 旧版」结构
    ...(local.archive ? { archive: local.archive } : {}),
    ...(local.autoNaming ? { autoNaming: local.autoNaming } : {}),
    ...(local.imageClassify ? { imageClassify: local.imageClassify } : {})
  };

  // 归档涉及版本取舍、自动命名、图片画面识别都属于专用能力：强制本地完成，不让模型参与（防幻觉、保隐私）
  if (wantsArchive(instruction) || wantsAutoNaming(instruction) || wantsImageClassify(instruction)) {
    return { ...base, plan: local.plan, source: 'offline', notice: null };
  }

  if (options.forceNetworkError) {
    return { ...base, plan: local.plan, source: 'fallback', notice: OFFLINE_NOTICE };
  }

  if (!process.env.TIDYAI_LLM_URL) {
    return { ...base, plan: local.plan, source: 'offline', notice: null };
  }

  try {
    const files = fs.readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => e.name);
    const plan = await callLLM(instruction, { files, rootDir }, options);
    return { ...base, plan, source: 'online', notice: null };
  } catch (err) {
    return {
      ...base,
      plan: local.plan,
      source: 'fallback',
      notice: err instanceof NetworkError ? err.message : OFFLINE_NOTICE
    };
  }
}

module.exports = { planWithFallback, callLLM, NetworkError, OFFLINE_NOTICE };
