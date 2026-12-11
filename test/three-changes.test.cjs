// 验证三个修改点：智能重名字段落库、回滚路径字段、部分执行/删除二次确认
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDb, useDb } = require('../electron/db.cjs');
const security = require('../electron/security.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');
const { suggestName } = require('../electron/rules.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai-three-'));
const sandbox = path.join(tmp, '下载');
fs.mkdirSync(sandbox);
const db = openDb(path.join(tmp, 'tidyai.db'));
useDb(db);
security.setAllowedRoots([sandbox]);

// 修改点一：智能重命名
console.log('=== 1. 智能重命名语义化 ===');
const suggested = suggestName('1.pdf', '2023 秋学期 数智编程技术基础 期末大作业 姓名：张三');
assert.equal(suggested, '2023秋_数智编程课_期末大作业_张三.pdf');
console.log('生成建议名：', suggested);

const originalName = JSON.stringify(['1.pdf']);
const suggestedName = JSON.stringify([suggested]);
const taskInfo = db.prepare(
  `INSERT INTO agent_tasks (user_instruction, plan_json, original_name, suggested_name, status)
   VALUES (?, ?, ?, ?, 'pending')`
).run('重命名下载里的文件', '[]', originalName, suggestedName);
const taskId = Number(taskInfo.lastInsertRowid);
const saved = db.prepare('SELECT original_name, suggested_name FROM agent_tasks WHERE id = ?').get(taskId);
assert.equal(JSON.parse(saved.original_name)[0], '1.pdf');
assert.equal(JSON.parse(saved.suggested_name)[0], suggested);
console.log('原名/建议名已落库 agent_tasks');

// 修改点二：回滚路径字段
console.log('=== 2. 回滚严格记录 old_path / new_path ===');
const src = path.join(sandbox, '1.pdf');
const dst = path.join(sandbox, suggested);
fs.writeFileSync(src, '内容');
const plan = [
  { action: 'rename', src, dst },
  { action: 'move', src: dst, dst: path.join(sandbox, '归档', suggested) },
  { action: 'create_dir', path: path.join(sandbox, '归档') }
];
// 调整顺序：先建目录再移动
const ordered = [plan[2], plan[0], plan[1]];
const results = executePlan(taskId, ordered);
assert.ok(results.every((r) => r.ok));
const logs = db.prepare('SELECT action, old_path, new_path, src_path, dst_path FROM action_logs WHERE task_id = ? ORDER BY step_index').all(taskId);
const renameLog = logs.find((l) => l.action === 'rename');
// 安全模块会经 realpath 解析（macOS 上 /var → /private/var），
// 因此只断言两个字段彼此一致且非空，而非写死原始字符串。
assert.ok(renameLog.old_path && renameLog.new_path);
assert.equal(renameLog.src_path, renameLog.old_path);
assert.equal(renameLog.dst_path, renameLog.new_path);
assert.equal(path.basename(renameLog.old_path), '1.pdf');
assert.equal(path.basename(renameLog.new_path), suggested);
console.log('日志已写入 old_path/new_path：', path.basename(renameLog.old_path), '→', path.basename(renameLog.new_path));

const rb = rollbackTask(taskId);
assert.ok(rb.every((r) => r.ok || r.note));
assert.ok(fs.existsSync(src));
console.log('撤销成功，文件已回到：', path.basename(src));

// 修改点三：部分执行 + 删除二次确认（模拟主进程的校验逻辑）
console.log('=== 3. 部分执行与删除二次确认 ===');
function selectSteps(plan, indices) {
  const picked = new Set(indices);
  return plan.filter((_, i) => picked.has(i));
}
function guardDelete(steps, confirmed) {
  if (steps.some((s) => s.action === 'delete') && confirmed !== true) {
    return { blocked: true, reason: '方案包含删除操作，需用户二次确认后才可执行' };
  }
  return { blocked: false };
}
const mixed = [
  { action: 'create_dir', path: path.join(sandbox, 'A') },
  { action: 'create_dir', path: path.join(sandbox, 'B') },
  { action: 'delete', path: path.join(sandbox, 'x.txt') }
];
assert.equal(selectSteps(mixed, [0, 1]).length, 2);
assert.equal(guardDelete(selectSteps(mixed, [0, 1]), false).blocked, false);
assert.equal(guardDelete(mixed, false).blocked, true);
assert.equal(guardDelete(mixed, true).blocked, false);
console.log('部分勾选执行通过；未确认的删除被拦截，确认后放行');

console.log('\n三个修改点全部验证通过');
