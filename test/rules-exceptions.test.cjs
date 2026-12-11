// 无头验证：① 本地规则引擎 ② 断网/文件占用异常分支
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildPlan, categoryOf, parseInstruction } = require('../electron/rules.cjs');
const { planWithFallback, OFFLINE_NOTICE } = require('../electron/ai-gateway.cjs');
const { describeError, executePlan, rollbackTask } = require('../electron/executor.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const security = require('../electron/security.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai-rules-'));
const sandbox = path.join(tmp, '下载');
fs.mkdirSync(sandbox);
const files = {
  '课程论文.docx': '数据结构 课程论文 期末 成绩评定',
  '复习提纲.pdf': '数据结构 期末 复习提纲 重点',
  'IMG_001.jpg': 'photo binary',
  '会议纪要.txt': '项目 周报 会议 纪要',
  '报销发票.png': '发票 报销 凭据'
};
for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(sandbox, name), content);

const db = openDb(path.join(tmp, 'tidyai.db'));
useDb(db);
security.setAllowedRoots([sandbox]);

console.log('=== 1. 分类规则 ===');
assert.equal(categoryOf('课程论文.docx'), 'Word 文档');
assert.equal(categoryOf('复习提纲.pdf'), 'PDF 文档');
assert.equal(categoryOf('IMG_001.jpg'), '图片');
console.log('扩展名分类通过');

console.log('=== 2. 意图解析 ===');
const parsed = parseInstruction("把下载文件夹里的 Word 文档挑出来，按内容重命名，并建个'学习资料'文件夹放进去");
assert.equal(parsed.target, '学习资料');
assert.equal(parsed.filter, 'Word 文档');
assert.equal(parsed.renameByContent, true);
console.log('目标文件夹/筛选类别/重命名意图全部识别：', parsed.target, parsed.filter);

console.log('=== 3. 生成执行计划 ===');
const built = buildPlan("把下载文件夹里的 Word 文档挑出来，按内容重命名，并建个'学习资料'文件夹放进去", sandbox);
assert.ok(built.plan.some((s) => s.action === 'create_dir'));
assert.ok(built.plan.some((s) => s.action === 'rename'));
assert.ok(built.plan.some((s) => s.action === 'move'));
assert.equal(built.plan.filter((s) => s.action === 'move').length, 1);
assert.equal(built.decisions.stopWhen.length, 2);
console.log(built.summary);
console.log('步骤：', built.plan.map((s) => s.action).join(' → '));
console.log('心路历程：');
built.reasons.forEach((r, i) => console.log('  ', i + 1 + '.', r));

console.log('=== 4. 断网降级 ===');
(async () => {
  const offline = await planWithFallback('按类型整理', sandbox);
  assert.equal(offline.source, 'offline');
  assert.equal(offline.notice, null);
  const degraded = await planWithFallback('按类型整理', sandbox, { forceNetworkError: true });
  assert.equal(degraded.source, 'fallback');
  assert.equal(degraded.notice, OFFLINE_NOTICE);
  assert.ok(degraded.plan.length > 0, '断网时仍能给出离线计划');
  console.log('断网提示：', degraded.notice);
  console.log('降级后仍生成', degraded.plan.length, '步计划');

  console.log('=== 5. 异常友好提示映射 ===');
  const eperm = describeError(Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }), 'move');
  assert.ok(eperm.message.includes('文件被占用'));
  assert.equal(eperm.highlight, true);
  const enoent = describeError(Object.assign(new Error('no such file'), { code: 'ENOENT' }), 'move');
  assert.equal(enoent.highlight, false);
  console.log(eperm.message, '| 高亮:', eperm.highlight);

  console.log('=== 6. 文件占用不中断后续 ===');
  const info = db.prepare('INSERT INTO agent_tasks (user_instruction, status) VALUES (?, ?)').run('异常测试', 'running');
  const taskId = Number(info.lastInsertRowid);
  const plan = [
    { action: 'move', src: path.join(sandbox, '复习提纲.pdf'), dst: path.join(sandbox, 'A.pdf') },
    { action: 'move', src: path.join(sandbox, 'IMG_001.jpg'), dst: path.join(sandbox, 'B.jpg') }
  ];
  const results = executePlan(taskId, plan, {
    beforeStep: (step) => {
      if (step.action === 'move' && step.src.endsWith('复习提纲.pdf')) {
        throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
      }
    }
  });
  assert.equal(results[0].ok, false);
  assert.ok(results[0].error.includes('文件被占用'));
  assert.equal(results[1].ok, true);
  assert.equal(fs.existsSync(path.join(sandbox, 'B.jpg')), true);
  console.log('失败步：', results[0].error);
  console.log('后续步成功：', results[1].ok);
  const failedLog = db.prepare("SELECT * FROM action_logs WHERE task_id=? AND status='failed'").get(taskId);
  assert.ok(failedLog.error_message.includes('文件被占用'));
  console.log('失败已高亮落库：', failedLog.error_message);

  console.log('=== 7. 撤销仍可用 ===');
  const rb = rollbackTask(taskId);
  assert.ok(rb.some((r) => r.ok));
  assert.equal(fs.existsSync(path.join(sandbox, 'IMG_001.jpg')), true);
  console.log('撤销成功，原文件恢复');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n规则引擎与异常分支全部测试通过');
})().catch((err) => {
  console.error('测试失败：', err);
  process.exitCode = 1;
});
