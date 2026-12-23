// ---------------------------------------------------------------
// AI 语义决策层：这是本产品「AI 是核心能力」的落点。
// 模型负责判断：用户真实意图、每个文件属于什么课程/类型、贴切的文件夹名与文件名。
// 本地代码负责：路径重建与沙箱校验、SHA-256 去重、执行顺序、撤销——模型绝不碰路径。
//
// 数据流：
//   指令 + 文件清单（含真实内容摘要） → 模型 → { intent, decisions:[{file, folder, name, reason}] }
//   → 本地把 decisions 转成 create_dir / move / rename 计划（逐一 assertSafe）
// 失败处理：未配置/断网/格式错误 → 抛 AIUnavailable，由上层给出明确提示并降级。
// ---------------------------------------------------------------
const fs = require('node:fs');
const path = require('node:path');
const config = require('./ai-config.cjs');
const docCache = require('./doc-cache.cjs');

class AIUnavailable extends Error {
  constructor(message) { super(message); this.name = 'AIUnavailable'; this.code = 'AI_UNAVAILABLE'; }
}

// 提示词策略：system 规定角色与边界，user 给结构化上下文；强制 JSON 输出，便于稳定解析。
// 关键点：只让模型产出「文件名 → 语义决策」，绝不让它产出绝对路径或执行动作。
function buildMessages(instruction, files) {
  const system = [
    '你是本地文件整理助手 TidyAI 的语义决策引擎。',
    '用户会用自然语言描述整理需求。你要阅读文件清单与内容摘要，判断意图，并为每个文件给出语义决策。',
    '意图 intent 只能是: classify(按类别归档) / archive(按课程归档) / rename(按内容重命名) / folder(读内容建文件夹) / other。',
    '只输出 JSON，不要任何解释文字。格式：',
    '{"intent":"...", "folderHint":"整体文件夹名(可选)", "decisions":[{"file":"原文件名","folder":"归入的文件夹名","name":"建议的新文件名(含扩展名,不需要改名则留空)","course":"课程名(可选)","reason":"一句中文依据"}]}',
    '严格要求：decisions 中的 file 必须原样取自输入清单，不得编造文件或路径；folder/name 不得包含 / 或 \\ 或 ..；理由用中文且简短。',
    '当 intent 为 rename（用户只要求按内容重命名文件）时：只输出 name（建议的新文件名，含原扩展名），folder 与 course 必须留空字符串，绝不新建文件夹、绝不移动文件；内容不足以起名的文件不要放进 decisions。'
  ].join('\n');
  const user = JSON.stringify({
    instruction: String(instruction || ''),
    files: files.map((f) => ({
      name: f.name,
      ext: f.ext,
      size: f.size,
      content: String(f.content || '').slice(0, 600)
    }))
  });
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

// 收集文件清单 + 真实内容摘要（从缓存取，缓存由上层预读注入）
function collectFiles(rootDir) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  // 隐藏文件（.DS_Store / ._*) 不参与语义整理，避免被 AI 纳入方案后点击打开报错。
  return entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => {
    const full = path.join(rootDir, e.name);
    const content = docCache.get(full);
    let size = 0;
    try { size = fs.statSync(full).size; } catch {}
    return {
      name: e.name,
      full,
      ext: path.extname(e.name).toLowerCase(),
      size,
      content: content === null ? '' : content
    };
  });
}

// 解析模型返回，抽取 JSON（兼容 ```json 包裹与前后多余文字）
function parseModelJson(text) {
  let s = String(text || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < 0) throw new AIUnavailable('AI 返回内容不是有效的 JSON');
  return JSON.parse(s.slice(start, end + 1));
}

// 清洗模型给的文件夹名/文件名：拒绝路径分隔符与 ..，防止越狱
function safeSegment(value, fallback) {
  const v = String(value || '').trim();
  if (!v || /[\/\\]/.test(v) || v === '.' || v === '..' || v.includes('..')) return fallback;
  return v.replace(/[\x00-\x1f]/g, '').slice(0, 120);
}

async function decide(instruction, rootDir) {
  const cfg = config.getStatus();
  if (!cfg.ready) throw new AIUnavailable('尚未配置 AI 服务，请到设置页填写服务商与 API Key');
  const call = config.resolveForCall();
  if (!call.endpoint || !call.apiKey) throw new AIUnavailable('AI 服务地址或 Key 为空');

  const files = collectFiles(rootDir);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let raw;
  try {
    const response = await fetch(call.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${call.apiKey}`
      },
      body: JSON.stringify({
        model: call.model,
        messages: buildMessages(instruction, files),
        temperature: 0.2,
        response_format: { type: 'json_object' }
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new AIUnavailable(`AI 服务返回错误 HTTP ${response.status}`);
    const data = await response.json();
    raw = data.choices?.[0]?.message?.content;
    if (!raw) throw new AIUnavailable('AI 服务未返回内容');
  } catch (err) {
    if (err instanceof AIUnavailable) throw err;
    if (err.name === 'AbortError') throw new AIUnavailable('AI 服务响应超时，请稍后重试');
    throw new AIUnavailable(`无法连接 AI 服务：${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const parsed = parseModelJson(raw);
  const byName = new Map(files.map((f) => [f.name, f]));
  const decisions = [];
  for (const d of (Array.isArray(parsed.decisions) ? parsed.decisions : [])) {
    const src = byName.get(String(d.file || ''));
    if (!src) continue; // 模型编造的文件直接丢弃，绝不执行
    decisions.push({
      src,
      folder: safeSegment(d.folder, '整理结果'),
      name: safeSegment(d.name, ''),
      course: safeSegment(d.course, ''),
      reason: String(d.reason || 'AI 语义判断').slice(0, 80)
    });
  }
  return {
    intent: String(parsed.intent || 'other'),
    folderHint: safeSegment(parsed.folderHint, ''),
    decisions,
    model: call.model,
    provider: cfg.label
  };
}

module.exports = { decide, AIUnavailable, buildMessages, parseModelJson, safeSegment };
