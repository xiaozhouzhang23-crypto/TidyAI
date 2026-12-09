// 无头验证：不依赖 Electron GUI，直接跑通内部功能闭环
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDb, useDb } = require('../electron/db.cjs');
const security = require('../electron/security.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai-test-'));
const sandbox = path.join(tmp, '下载');
fs.mkdirSync(sandbox);
fs.writeFileSync(path.join(sandbox, '课程论文.docx'), 'content-a');
fs.writeFileSync(path.join(sandbox, '复习提纲.pdf'), 'content-b');
fs.writeFileSync(path.join(sandbox, '笔记.txt'), 'content-c');

const db = openDb(path.join(tmp, 'tidyai.db'));
useDb(db);
security.setAllowedRoots([sandbox]);

console.log('=== 1. 建表 ===');
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
assert.deepEqual(tables, ['action_logs', 'agent_tasks', 'watch_directories']);
console.log('3 张表创建成功：', tables.join(', '));

console.log('=== 2. 目录授权入库 ===');
db.prepare('INSERT INTO watch_directories (path, alias) VALUES (?, ?)').run(sandbox, '下载');
const dirs = db.prepare('SELECT * FROM watch_directories').all();
assert.equal(dirs.length, 1);
console.log('授权目录：', dirs[0].alias, dirs[0].path);

console.log('=== 3. 任务落库 ===');
const plan = [
  { action: 'create_dir', path: path.join(sandbox, '学习资料') },
  { action: 'move', src: path.join(sandbox, '课程论文.docx'), dst: path.join(sandbox, '学习资料', '课程论文.docx') },
  { action: 'move', src: path.join(sandbox, '笔记.txt'), dst: path.join(sandbox, '学习资料', '课堂笔记.txt') }
];
const info = db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?, ?, ?)')
  .run('把文档放进学习资料', JSON.stringify(plan), 'pending');
const taskId = Number(info.lastInsertRowid);
console.log('任务 #' + taskId + ' 已创建，状态 pending');

console.log('=== 4. 执行计划 ===');
const results = executePlan(taskId, plan);
assert.ok(results.every((r) => r.ok), '全部步骤应成功');
assert.equal(fs.existsSync(path.join(sandbox, '学习资料', '课程论文.docx')), true);
assert.equal(fs.existsSync(path.join(sandbox, '学习资料', '课堂笔记.txt')), true);
console.log('执行成功：', results.map((r) => r.action).join(' → '));

console.log('=== 5. 日志落库 ===');
const logs = db.prepare('SELECT * FROM action_logs WHERE task_id = ? ORDER BY step_index').all(taskId);
assert.equal(logs.length, 3);
assert.ok(logs.every((l) => l.status === 'success'));
console.log('日志 ' + logs.length + ' 条，状态全部 success');

console.log('=== 6. 安全校验：拒绝越界路径 ===');
let rejected = false;
try { security.assertSafe(path.join(tmp, '机密.txt')); } catch { rejected = true; }
assert.equal(rejected, true);
console.log('未授权目录被正确拒绝');

console.log('=== 7. 单步失败不中断 ===');
const failPlan = [
  { action: 'move', src: path.join(sandbox, '不存在的文件.txt'), dst: path.join(sandbox, 'x.txt') },
  { action: 'create_dir', path: path.join(sandbox, '归档') }
];
const failResults = executePlan(taskId, failPlan);
assert.equal(failResults[0].ok, false);
assert.equal(failResults[1].ok, true);
console.log('失败步已跳过，后续步骤继续执行');

console.log('=== 8. 撤销 ===');
const rollback = rollbackTask(taskId);
assert.ok(rollback.some((r) => r.ok));
assert.equal(fs.existsSync(path.join(sandbox, '课程论文.docx')), true);
assert.equal(fs.existsSync(path.join(sandbox, '笔记.txt')), true);
assert.equal(fs.existsSync(path.join(sandbox, '学习资料')), false);
const rolledLogs = db.prepare("SELECT COUNT(*) n FROM action_logs WHERE status='rolled_back'").get();
console.log('撤销成功，已回滚日志 ' + rolledLogs.n + ' 条；原文件已恢复');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n全部内部功能测试通过');
