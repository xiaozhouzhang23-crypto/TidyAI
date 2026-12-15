// AI 设置页 UI 测试：用 Node vm + DOM stub 加载真实 app-preview.html 的内联脚本，
// 验证设置页渲染、预置切换、保存配置、状态栏徽标等交互，无需浏览器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadApp() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'demo', 'app-preview.html'), 'utf8');
  const m = html.match(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/i);
  assert.ok(m, '应存在内联脚本');
  return m[1];
}

function makeContext() {
  const elements = {};
  const store = {};
  const localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  };
  const doc = {
    getElementById: (id) => (elements[id] || (elements[id] = {
      id, value: '', textContent: '', innerHTML: '', style: {}, checked: false,
      disabled: false, classList: { add() {}, remove() {}, toggle() {} },
      focus() {}, scrollHeight: 0, scrollTop: 0
    })),
    querySelectorAll: () => [],
    addEventListener: () => {},
    documentElement: { classList: { add() {}, remove() {}, toggle() {} } }
  };
  const sandbox = {
    document: doc, localStorage, console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    clearTimeout() {}, setInterval() { return 1; }, clearInterval() {},
    matchMedia: () => ({ matches: false, addListener() {} }),
    navigator: { platform: 'MacIntel' }, location: { href: '' },
    alert() {}, AbortController: class { constructor() { this.signal = {}; } abort() {} },
    fetch: async () => { throw new Error('no network in test'); },
    Date, JSON, Math, Object, Array, String, Number, Promise, Map, Set, RegExp, Error, Boolean
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  return { sandbox, elements, store, doc };
}

function main() {
  const code = loadApp();
  const ctx = makeContext();
  vm.createContext(ctx.sandbox);
  vm.runInContext(code, ctx.sandbox, { timeout: 10000 });
  const s = ctx.sandbox;

  // ---- 1. 设置视图渲染出关键字段 ----
  // aiCfg 是 let 词法绑定，需通过 vm 内部赋值才能改变函数闭包看到的值
  vm.runInContext("aiCfg={preset:'deepseek',endpoint:'https://api.deepseek.com/v1/chat/completions',model:'deepseek-chat',enabled:false,hasKey:false,keyMasked:'',help:'测试提示'}", ctx.sandbox);
  const html = s.renderSettingsView();
  assert.ok(html.includes('AI 设置'));
  assert.ok(html.includes('aiEndpoint') && html.includes('aiModel') && html.includes('aiKey'));
  assert.ok(html.includes('aiEnabled') && html.includes('保存配置') && html.includes('测试连接'));
  assert.ok(html.includes('AI 决定') && html.includes('代码决定'), '应说明 AI 与代码分工');
  assert.ok(html.includes('当前为离线基础整理'));
  console.log('✓ 1. 设置页渲染：服务商/地址/模型/Key/启用/分工说明齐全');

  // ---- 2. 启用状态徽标 ----
  vm.runInContext("aiCfg.enabled=true;aiCfg.hasKey=true;aiCfg.keyMasked='****abcd'", ctx.sandbox);
  const html2 = s.renderSettingsView();
  assert.ok(html2.includes('AI 已启用'));
  console.log('✓ 2. 已启用状态正确显示');

  // ---- 3. 预置切换更新地址与模型 ----
  const presetSel = ctx.doc.getElementById('aiPreset');
  presetSel.value = 'qwen';
  s.onPresetChange(presetSel);
  assert.equal(ctx.doc.getElementById('aiEndpoint').value.includes('dashscope'), true);
  assert.equal(ctx.doc.getElementById('aiModel').value, 'qwen-plus');
  console.log('✓ 3. 服务商切换联动地址与模型');

  // ---- 4. 保存配置到本地（演示态）----
  ctx.doc.getElementById('aiEndpoint').value = 'https://example.com/v1/chat/completions';
  ctx.doc.getElementById('aiModel').value = 'my-model';
  ctx.doc.getElementById('aiKey').value = 'sk-12345678';
  ctx.doc.getElementById('aiEnabled').checked = true;
  s.applyAIConfig();
  const saved = JSON.parse(ctx.store['tidyai_ai_config']);
  assert.equal(saved.endpoint, 'https://example.com/v1/chat/completions');
  assert.equal(saved.apiKey, 'sk-12345678');
  assert.equal(saved.enabled, true);
  console.log('✓ 4. 配置保存本机（含 Key）');

  console.log('\nAI 设置页 UI 测试全部通过（4 项）');
}

main();
