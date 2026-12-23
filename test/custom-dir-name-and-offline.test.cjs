// 回归测试：
// 1) 归档方案里用户把课程文件夹名改成自定义名（如「商务英语」）时，
//    即使后端 create_dir 步骤不带 options，自定义名也必须真正生效并联动后续 move。
// 2) 断网状态检测可用（驱动界面常驻断网提示）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildArchivePlan } = require('../electron/archive.cjs');
const { applyNameSelections } = require('../electron/naming-select.cjs');
const security = require('../electron/security.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');
const { isOnline } = require('../electron/net-status.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'customdir-'));
const root = path.join(tmp, '归档');
fs.mkdirSync(root, { recursive: true });
const file = '2023-2024-2-商务英语期末试卷【CWA】.pdf';
fs.writeFileSync(path.join(root, file), '商务英语期末试卷内容');
security.setAllowedRoots([root]);

const built = buildArchivePlan('把课件按课程归档', root);
const dirIdx = built.plan.findIndex((s) => s.action === 'create_dir');
assert.ok(dirIdx >= 0, '归档方案应包含新建课程文件夹');
const oldDir = path.basename(built.plan[dirIdx].path);
assert.equal(oldDir, '大学英语', '词库默认把含「英语」的课件归到「大学英语」');
assert.equal(built.plan[dirIdx].options, undefined, '本地归档步骤不带 options（历史 bug 触发条件）');

// 用户在前台选「自定义·输入名称」并输入「商务英语」
const { plan: resolved, applied } = applyNameSelections(built.plan, { [dirIdx]: '商务英语' });
assert.equal(applied.length, 1, '自定义文件夹名必须被后端应用，不能静默忽略');
assert.equal(path.basename(resolved[dirIdx].path), '商务英语');
const moves = resolved.filter((s) => s.action === 'move' && !s.toPending);
assert.ok(moves.length > 0 && moves.every((m) => m.dst.startsWith(path.join(root, '商务英语'))),
  '后续归档 move 的目标目录必须同步改成「商务英语」');

// 真实执行并验证磁盘结果
const db = openDb(path.join(tmp, 't.db'));
useDb(db);
const taskId = Number(db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?,?,?)')
  .run('把课件按课程归档', JSON.stringify(resolved), 'pending').lastInsertRowid);
const results = executePlan(taskId, resolved);
assert.ok(results.every((r) => r.ok), '执行应全部成功');
assert.equal(fs.existsSync(path.join(root, '商务英语', file)), true, '磁盘上应生成「商务英语」文件夹');
assert.equal(fs.existsSync(path.join(root, '大学英语')), false, '不应再生成旧的「大学英语」文件夹');
rollbackTask(taskId);
assert.equal(fs.existsSync(path.join(root, file)), true, '撤销后文件回到原位');

assert.equal(typeof isOnline(), 'boolean', '断网状态检测应返回布尔值');

console.log('✓ 自定义文件夹名真正生效并联动归档移动；断网检测可用');
