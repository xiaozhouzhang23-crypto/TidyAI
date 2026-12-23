// 回归测试：「把这些文件按内容重命名」只改文件名，不新建文件夹、不移动文件。
// 复现用户 2026-12-23 19:01 的录屏问题：AI 启用时按内容重命名却生成了
// create_dir + rename + move，把文件塞进以新文件名命名的文件夹。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const security = require('../electron/security.cjs');
const { planWithFallback } = require('../electron/ai-gateway.cjs');
const { buildPlan, wantsRenameOnly } = require('../electron/rules.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const { executePlan } = require('../electron/executor.cjs');
process.env.TIDYAI_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-only-cfg-'));
const config = require('../electron/ai-config.cjs');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-only-'));
  security.setAllowedRoots([root]);

  fs.writeFileSync(path.join(root, '未命名文件1pdf.pdf'), '武汉理工大学市政工程系 污水生物处理中的微生物实验指导书');
  fs.writeFileSync(path.join(root, '未命名文件2.docx'), '毛泽东思想和中国特色社会主义理论体系概论实践教学报告书 张筱周');
  fs.writeFileSync(path.join(root, '未命名文件3.doc'), '');
  fs.writeFileSync(path.join(root, '.DS_Store'), 'macos junk');

  const instruction = '把这些文件按内容重命名';
  assert.equal(wantsRenameOnly(instruction), true, '纯重命名意图应被识别');
  assert.equal(wantsRenameOnly('把课件按课程归档'), false, '归档不算纯重命名');
  assert.equal(wantsRenameOnly('按内容重命名并整理到学习资料文件夹'), false, '要求移动不算纯重命名');

  // 模拟真实线上 AI 返回的「带 folder」决策（正是造成新建文件夹的原因）
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const files = JSON.parse(JSON.parse(body).messages[1].content).files;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        intent: 'rename', folderHint: '',
        decisions: [
          { file: '未命名文件1pdf.pdf', folder: '污水生物处理中的微生物', name: '污水生物处理中的微生物实验指导书.pdf', reason: '内容为微生物实验指导书' },
          { file: '未命名文件2.docx', folder: '毛泽东思想和中国特色社会主义理论体系概论', name: '毛泽东思想和中国特色社会主义理论体系概论实践教学报告书-张筱周.docx', reason: '内容为毛概实践教学报告书' },
          { file: '未命名文件3.doc', folder: '整理结果', name: '', reason: '内容为空，无法判断主题' }
        ]
      }) } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  config.writeConfig({
    preset: 'custom', endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
    model: 'mock-model', apiKey: 'test-key', enabled: true
  });

  const result = await planWithFallback(instruction, root);
  assert.equal(result.source, 'ai', 'AI 通道仍承担语义命名');
  assert.equal(result.plan.length, 2, '只有 2 个文件能按内容起名');
  assert.ok(result.plan.every((s) => s.action === 'rename'), '计划里只能有 rename 步骤');
  assert.ok(!result.plan.some((s) => s.action === 'create_dir' || s.action === 'move'), '绝不新建文件夹或移动文件');
  const realRoot = fs.realpathSync(root);
  assert.ok(result.plan.every((s) => path.dirname(s.src) === realRoot && path.dirname(s.dst) === realRoot), '改名前后必须在同一目录');

  // 真正执行一遍，确认磁盘上目录数不变、无子文件夹、文件都在原位
  const db = openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rename-only-db-')), 't.db'));
  useDb(db);
  const taskId = Number(db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?,?,?)')
    .run(instruction, JSON.stringify(result.plan), 'pending').lastInsertRowid);
  const results = executePlan(taskId, result.plan);
  assert.ok(results.every((r) => r.ok), '重命名步骤应全部执行成功');
  const after = fs.readdirSync(root, { withFileTypes: true });
  assert.ok(after.every((e) => e.isFile() || e.name === '.DS_Store'), '根目录不应多出任何子文件夹');
  assert.ok(fs.existsSync(path.join(root, '污水生物处理中的微生物实验指导书.pdf')));
  assert.ok(fs.existsSync(path.join(root, '毛泽东思想和中国特色社会主义理论体系概论实践教学报告书-张筱周.docx')));
  assert.ok(fs.existsSync(path.join(root, '未命名文件3.doc')), '无法起名的文件保持原名');

  // 离线降级路径同样不能建文件夹或移动
  const offlineRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-only-offline-'));
  security.setAllowedRoots([offlineRoot]);
  fs.writeFileSync(path.join(offlineRoot, '高等数学_期末复习.docx'), '2023秋 高等数学 期末复习提纲 张三');
  const local = buildPlan(instruction, offlineRoot);
  assert.ok(!local.plan.some((s) => s.action === 'create_dir' || s.action === 'move'), '离线纯重命名也不能建目录或移动');

  await new Promise((r) => server.close(r));
  console.log('✓ 纯重命名只改文件名，不新建文件夹、不移动文件（AI 通道与离线通道均通过）');
}

main().catch((e) => { console.error(e); process.exit(1); });
