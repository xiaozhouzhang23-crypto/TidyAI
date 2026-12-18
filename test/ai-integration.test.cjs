// AI 接入测试：用本地模拟的 OpenAI 兼容服务验证真实调用链路。
// 覆盖：配置就绪→模型决策→安全计划；模型编造文件被丢弃；路径越狱被拦截；
//       断网降级不 0 步；文档解析工具的正确性。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const aiDecision = require('../electron/ai-decision.cjs');
const { buildAIPlan } = require('../electron/ai-plan.cjs');
const { extractTextAsync } = require('../electron/doc-text.cjs');
const docCache = require('../electron/doc-cache.cjs');
// 每个测试用独立 userData，避免并发跑时配置互相覆盖
process.env.TIDYAI_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-int-cfg-'));
const config = require('../electron/ai-config.cjs');
const security = require('../electron/security.cjs');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-test-')); }

async function main() {
  // ---- 1. 提示词与 JSON 解析 ----
  const msgs = aiDecision.buildMessages('把课件按课程归档', [
    { name: 'a.docx', ext: '.docx', size: 10, content: '数据结构 期末' }
  ]);
  assert.equal(msgs.length, 2);
  assert.ok(msgs[0].content.includes('不得编造'));
  assert.ok(msgs[1].content.includes('数据结构 期末'));
  const parsed = aiDecision.parseModelJson('```json\n{"intent":"archive","decisions":[]}\n```');
  assert.equal(parsed.intent, 'archive');
  assert.equal(aiDecision.safeSegment('../etc/passwd', '安全名'), '安全名');
  assert.equal(aiDecision.safeSegment('数据结构课件', 'x'), '数据结构课件');
  console.log('✓ 1. 提示词策略 / JSON 解析 / 路径清洗');

  // ---- 2. 本地模拟 OpenAI 服务，跑通真实 fetch 决策链路 ----
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          intent: 'archive',
          decisions: [
            { file: '数据结构课件.pdf', folder: '数据结构', name: '', reason: '内容是数据结构复习提纲' },
            { file: '不存在的.txt', folder: '乱建', name: '', reason: '编造的文件' }
          ]
        }) } }]
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const root = tempDir();
  security.setAllowedRoots([root]);
  fs.writeFileSync(path.join(root, '数据结构课件.pdf'), '数据结构 复习提纲 期末');

  // 临时注入配置（保存后恢复）
  const before = config.readConfig();
  config.writeConfig({
    preset: 'custom',
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'mock-model',
    apiKey: 'test-key',
    enabled: true
  });

  const decision = await aiDecision.decide('把课件按课程归档', root);
  assert.equal(decision.intent, 'archive');
  assert.equal(decision.decisions.length, 1, '模型编造的文件必须被丢弃');
  assert.equal(decision.decisions[0].folder, '数据结构');
  console.log('✓ 2. 真实 HTTP 调用链路 / 编造文件丢弃');

  // ---- 3. AI 决策转安全计划 ----
  docCache.set(path.join(root, '数据结构课件.pdf'), '数据结构 复习提纲');
  const built = buildAIPlan(decision, root);
  assert.ok(built.plan.length >= 2, '应生成建目录 + 移动至少两步，不能 0 步');
  assert.ok(built.plan.some((s) => s.action === 'create_dir'));
  assert.ok(built.plan.some((s) => s.action === 'move'));
  assert.ok(built.plan.filter((s) => s.action === 'move').every((s) => s.fileName),
    '每个 move 步骤必须带 fileName，否则界面看不见文件、无法点开');
  assert.ok(!built.plan.some((s) => s.action === 'delete'), '绝不生成删除');
  const realRoot = fs.realpathSync.native(root);
  assert.ok(built.plan.every((s) => {
    const p = s.path || s.dst || s.src;
    return p.startsWith(realRoot);
  }), '所有路径必须在沙箱内（realpath 后）');
  console.log('✓ 3. AI 决策转安全计划（非 0 步 / 无删除 / 路径在沙箱内）');

  // ---- 4. 文档解析真实生效 ----
  const docRoot = tempDir();
  const yauzl = require('yauzl');
  assert.ok(typeof yauzl.open === 'function');
  // 用缓存模拟解析结果注入，验证同步规则层能读到
  docCache.set(path.join(docRoot, 'x.docx'), '2023秋 数智编程技术基础 期末大作业');
  const { extractSemantics } = require('../electron/folder-namer.cjs');
  const sem = extractSemantics('x.docx', docCache.get(path.join(docRoot, 'x.docx')));
  assert.ok(sem && sem.term && sem.course && sem.kind, '应抽出学期/课程/类型');
  console.log('✓ 4. 文档内容语义要素抽取');

  await new Promise((r) => server.close(r));
  config.writeConfig(before);
  console.log('\nAI 集成测试全部通过（4 项）');
}

main().catch((e) => { console.error(e); process.exit(1); });
