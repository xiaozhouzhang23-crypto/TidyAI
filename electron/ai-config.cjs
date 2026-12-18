// ---------------------------------------------------------------
// AI 服务配置：OpenAI 兼容协议，老师演示时填自己的 Key 即可。
// 配置存 userData/ai-config.json（不新增数据库表，保持作业三表结构）。
// 预置国内可直接访问的服务商模板，避免用户不知道 endpoint 怎么填。
// Key 只保存在本机，界面展示时打码，绝不随方案或日志外传。
// ---------------------------------------------------------------
const fs = require('node:fs');
const path = require('node:path');

// 预置模板：endpoint 均为 OpenAI 兼容的 chat/completions 路径
const PRESETS = {
  deepseek: {
    label: 'DeepSeek（深度求索）',
    endpoint: 'https://api.deepseek.com/v1/chat/completions',
    model: 'deepseek-chat',
    help: '在 platform.deepseek.com 注册后在「API Keys」创建 Key'
  },
  qwen: {
    label: '通义千问（阿里云）',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    model: 'qwen-plus',
    help: '在阿里云百炼控制台开通并创建 API Key'
  },
  glm: {
    label: '智谱 GLM（BigModel）',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    model: 'glm-4-flash',
    help: '在 open.bigmodel.cn 注册后复制 API Key'
  },
  openai: {
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini',
    help: '在 platform.openai.com 创建 API Key'
  },
  custom: {
    label: '自定义（OpenAI 兼容）',
    endpoint: '',
    model: '',
    help: '填写任意兼容 /v1/chat/completions 的服务地址与模型名'
  }
};

function configFile() {
  const dir = process.env.TIDYAI_USERDATA || path.join(process.cwd(), '.data');
  return path.join(dir, 'ai-config.json');
}

// 模型名/地址不允许含空白字符。用户手滑输入 "deepseek- flash" 这类值时，
// 服务端只返回 400，界面却显示笼统的“连接失败”，很难定位。读和写两端都清洗，
// 这样即使配置文件里已经存了带空格的旧值，下次读取也会自动纠正。
// apiKey 只去首尾空格，不动中间字符（避免破坏密钥）。
function cleanToken(v) {
  return String(v || '').replace(/\s+/g, '').trim();
}

function readConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    return {
      preset: c.preset || 'deepseek',
      endpoint: String(c.endpoint || '').trim(),
      apiKey: String(c.apiKey || '').trim(),
      model: cleanToken(c.model),
      enabled: !!c.enabled
    };
  } catch {
    return { preset: 'deepseek', endpoint: '', apiKey: '', model: '', enabled: false };
  }
}

function writeConfig(cfg) {
  const dir = path.dirname(configFile());
  fs.mkdirSync(dir, { recursive: true });
  // 约定：apiKey 留空=不修改（界面只显示打码值，保存时不会重发完整 Key）。
  // 若直接写空串会把用户已存的 Key 清掉，导致保存后反而变成未配置。
  const prev = readConfig();
  const nextKey = String(cfg.apiKey || '').trim();
  const safe = {
    preset: String(cfg.preset || 'custom'),
    endpoint: String(cfg.endpoint || '').trim(),
    apiKey: nextKey || prev.apiKey,
    model: cleanToken(cfg.model),
    enabled: !!cfg.enabled,
    at: new Date().toISOString()
  };
  fs.writeFileSync(configFile(), JSON.stringify(safe, null, 2));
  return getStatus();
}

// 供界面展示：Key 打码，只显示后 4 位
function getStatus() {
  const c = readConfig();
  const preset = PRESETS[c.preset] || PRESETS.custom;
  const endpoint = c.endpoint || preset.endpoint;
  const model = c.model || preset.model;
  return {
    preset: c.preset,
    label: preset.label,
    endpoint,
    model,
    help: preset.help,
    keyMasked: c.apiKey ? ('****' + c.apiKey.slice(-4)) : '',
    hasKey: !!c.apiKey,
    enabled: c.enabled,
    ready: c.enabled && !!c.apiKey && !!endpoint && !!model
  };
}

// 生成实际调用所需的参数（仅供主进程内部使用，不暴露给渲染层）
function resolveForCall() {
  const c = readConfig();
  const preset = PRESETS[c.preset] || PRESETS.custom;
  return {
    endpoint: c.endpoint || preset.endpoint,
    model: c.model || preset.model,
    apiKey: c.apiKey
  };
}

module.exports = { PRESETS, readConfig, writeConfig, getStatus, resolveForCall };
