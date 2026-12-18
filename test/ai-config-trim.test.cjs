// 回归测试：AI 配置里的模型名/地址在读写两端都清洗空白字符。
// 背景：用户手滑把模型名填成 "deepseek- flash"（中间一个空格），
// DeepSeek 返回 HTTP 400，界面却只显示笼统的“连接失败”，难以定位。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.TIDYAI_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-trim-cfg-'));
const config = require('../electron/ai-config.cjs');

async function main() {
  // 1. 写入时清洗：模型名中的空格/制表符全部去掉
  config.writeConfig({
    preset: 'deepseek',
    endpoint: '  https://api.deepseek.com/v1/chat/completions  ',
    apiKey: ' sk-test-key-1234  ',
    model: '  deepseek- \t flash  ',
    enabled: true
  });
  let st = config.getStatus();
  assert.equal(st.model, 'deepseek-flash', '写入时模型名空格应被去掉');
  assert.equal(st.endpoint, 'https://api.deepseek.com/v1/chat/completions', '地址首尾空格去掉');
  assert.equal(st.hasKey, true);
  console.log('✓ 1. 写入时清洗模型名空格');

  // 2. 读取时清洗：配置文件里已有带空格的旧值，读取也纠正
  const raw = JSON.parse(fs.readFileSync(path.join(process.env.TIDYAI_USERDATA, 'ai-config.json'), 'utf8'));
  raw.model = 'deepseek- flash';
  raw.endpoint = ' https://api.deepseek.com/v1/chat/completions ';
  fs.writeFileSync(path.join(process.env.TIDYAI_USERDATA, 'ai-config.json'), JSON.stringify(raw));
  st = config.getStatus();
  assert.equal(st.model, 'deepseek-flash', '读取旧配置时也应纠正中间空格');
  assert.equal(config.resolveForCall().model, 'deepseek-flash', '实际调用参数也应是干净的');
  console.log('✓ 2. 读取旧配置时纠正空格');

  // 3. apiKey 中间字符不能被破坏
  config.writeConfig({
    preset: 'custom', endpoint: 'https://x/v1/chat/completions',
    apiKey: 'sk-ab cd-1234', model: 'my-model', enabled: true
  });
  assert.equal(config.readConfig().apiKey, 'sk-ab cd-1234', 'apiKey 中间空格必须保留');
  console.log('✓ 3. apiKey 不被破坏');

  console.log('\n✓ ai-config trim 全部通过');
}

main().catch((e) => { console.error(e); process.exit(1); });
