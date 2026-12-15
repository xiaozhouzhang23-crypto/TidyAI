// AI 端到端：模拟 LLM → planWithFallback 生成方案 → 落库 → 执行 → 文件到位 → 撤销。
// 验证：不 0 步、无删除、文件真正移动、可完整撤销、未授权改名时不擅改文件名。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const db = require('../electron/db.cjs');
const security = require('../electron/security.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');
const { planWithFallback } = require('../electron/ai-gateway.cjs');
process.env.TIDYAI_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-e2e-cfg-'));
const config = require('../electron/ai-config.cjs');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-e2e-')); }

async function main() {
  const root = tempDir();
  security.setAllowedRoots([root]);
  const dataDir = tempDir();
  db.initDb(dataDir);

  fs.writeFileSync(path.join(root, '数据结构复习.pdf'), '数据结构 复习提纲');
  fs.writeFileSync(path.join(root, '高等数学作业.docx'), '高等数学 课后习题');

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // 智能命名类指令：模型给出文件夹归属 + 改名建议（但用户没授权改名，应被忽略）
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        intent: 'folder',
        decisions: [
          { file: '数据结构复习.pdf', folder: '数据结构', name: '数据结构_新版.pdf', reason: '内容是数据结构复习' },
          { file: '高等数学作业.docx', folder: '高等数学', name: '高数作业_整理.docx', reason: '内容是高数习题' }
        ]
      }) } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const before = config.readConfig();
  config.writeConfig({
    preset: 'custom', endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'mock-model', apiKey: 'test-key', enabled: true
  });

  // ---- 1. AI 生成方案 ----
  const result = await planWithFallback('按内容把这些课件分好类', root);
  assert.equal(result.source, 'ai');
  assert.ok(result.plan.length >= 4, '应生成建目录+移动，不能 0 步');
  assert.ok(!result.plan.some((s) => s.action === 'delete'));
  assert.ok(!result.plan.some((s) => s.action === 'rename'), '未授权改名时 AI 不应生成 rename');
  console.log('✓ 1. AI 方案：非 0 步、无删除、未授权不改名');

  // ---- 2. 落库 + 执行 ----
  const info = db.getDb().prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?,?,?)')
    .run('按内容把这些课件分好类', JSON.stringify(result.plan), 'pending');
  const taskId = Number(info.lastInsertRowid);
  executePlan(taskId, result.plan);
  assert.ok(fs.existsSync(path.join(root, '数据结构', '数据结构复习.pdf')), '文件应进入数据结构文件夹且文件名不变');
  assert.ok(fs.existsSync(path.join(root, '高等数学', '高等数学作业.docx')), '文件应进入高等数学文件夹且文件名不变');
  console.log('✓ 2. 执行到位：文件进入对应文件夹，文件名保持原样');

  // ---- 3. 撤销 ----
  const undone = rollbackTask(taskId);
  assert.ok(fs.existsSync(path.join(root, '数据结构复习.pdf')), '撤销后文件应回到原位');
  assert.ok(fs.existsSync(path.join(root, '高等数学作业.docx')), '撤销后文件应回到原位');
  console.log('✓ 3. 撤销：文件全部回到原位');

  await new Promise((r) => server.close(r));
  config.writeConfig(before);
  console.log('\nAI 端到端测试全部通过（3 项）');
}

main().catch((e) => { console.error(e); process.exit(1); });
