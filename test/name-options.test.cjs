const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { suggestNameOptions, buildPlan } = require('../electron/rules.cjs');
const { nameOptions } = require('../electron/folder-namer.cjs');
const { applyNameSelections } = require('../electron/naming-select.cjs');
const security = require('../electron/security.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');

// ---------- 1. 文件重命名多候选 ----------
const content = '2023 秋学期 数智编程技术基础 期末大作业 姓名：张三';
const opts = suggestNameOptions('1.pdf', content);
assert.ok(opts.length >= 2, '应给出多个候选名');
assert.equal(opts[0].style, '推荐');
assert.ok(opts[0].name.endsWith('.pdf'));
assert.ok(opts.every((o) => o.reason && o.name));
assert.ok(new Set(opts.map((o) => o.name)).size === opts.length, '候选名应互不相同');
console.log('✓ 1. 文件重命名候选：', opts.map((o) => o.style).join(' / '));

// ---------- 2. 文件夹命名多候选 ----------
const semantics = [
  { term: '2023秋', course: '数智编程课', kind: '期末复习', file: 'a.pdf' },
  { term: '2023秋', course: '数智编程课', kind: '期末复习', file: 'b.pdf' }
];
const folderOpts = nameOptions(semantics);
assert.ok(folderOpts.length >= 2);
assert.equal(folderOpts[0].name, '2023秋_数智编程课_期末复习');
console.log('✓ 2. 文件夹命名候选：', folderOpts.map((o) => o.name).join(' / '));

// ---------- 3. 选择候选后路径联动（文件） ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nameopt-'));
const root = path.join(tmp, '下载');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, '1.pdf'), content);
security.setAllowedRoots([root]);

const built = buildPlan('把文件按内容重命名，整理到学习资料文件夹', root);
const renameStep = built.plan.find((s) => s.action === 'rename');
assert.ok(renameStep && renameStep.options.length >= 2, 'rename 步骤应带候选');
const chosen = renameStep.options[1].name;
const { plan: resolved, applied } = applyNameSelections(built.plan, { [built.plan.indexOf(renameStep)]: 1 });
const resolvedRename = resolved.find((s) => s.action === 'rename');
assert.equal(path.basename(resolvedRename.dst), chosen, 'rename 目标应为选中名');
const resolvedMove = resolved.find((s) => s.action === 'move' && path.basename(s.src) === chosen);
assert.ok(resolvedMove, '后续 move 的 src 应同步换成选中名');
assert.equal(applied[0].kind, 'file');
console.log('✓ 3. 文件改名选择联动：', applied[0].from, '→', applied[0].to);

// ---------- 4. 选择候选后路径联动（文件夹） ----------
const dirStep = { action: 'create_dir', path: path.join(root, '旧名'), options: [
  { style: '推荐', name: '旧名' }, { style: '简洁', name: '新名' }
], selected: 0 };
const moveStep = { action: 'move', src: path.join(root, 'a.pdf'), dst: path.join(root, '旧名', 'a.pdf') };
const r2 = applyNameSelections([dirStep, moveStep], { 0: 1 });
assert.equal(path.basename(r2.plan[0].path), '新名');
assert.ok(r2.plan[1].dst.startsWith(path.join(root, '新名')), 'move 目标目录应同步改到新文件夹');
assert.equal(r2.applied[0].kind, 'folder');
console.log('✓ 4. 文件夹改名选择联动：旧名 → 新名');

// ---------- 5. 按选中名执行并落库，可完整撤销 ----------
const db = openDb(path.join(tmp, 't.db'));
useDb(db);
const taskId = Number(db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?,?,?)')
  .run('按内容重命名', JSON.stringify(resolved), 'pending').lastInsertRowid);
const results = executePlan(taskId, resolved);
assert.ok(results.every((r) => r.ok), '执行应全部成功');
const logs = db.prepare('SELECT action, old_name, new_name FROM action_logs WHERE task_id=?').all(taskId);
const renameLog = logs.find((l) => l.action === 'rename');
assert.equal(renameLog.new_name, chosen, '日志应记录选中的名字');
const moveLog = logs.find((l) => l.action === 'move');
assert.equal(path.basename(moveLog.new_name || ''), '', 'move 日志的原名路径另记于 old_path');
const movedPath = db.prepare('SELECT dst_path FROM action_logs WHERE task_id=? AND action=?').get(taskId, 'move');
assert.equal(path.basename(movedPath.dst_path), chosen, '磁盘上目标文件应是选中的名字');
assert.equal(fs.existsSync(movedPath.dst_path), true);
rollbackTask(taskId);
assert.equal(fs.existsSync(path.join(root, '1.pdf')), true, '撤销后恢复原名');
console.log('✓ 5. 按选中名执行/落库/撤销均正确');

// ---------- 6. 自定义命名（字符串选择）----------
const idxRename = built.plan.indexOf(renameStep);
const customName = '我的自定义_期末作业.pdf';
const r3 = applyNameSelections(built.plan, { [idxRename]: customName });
assert.equal(path.basename(r3.plan.find((s) => s.action === 'rename').dst), customName);
assert.equal(r3.plan.find((s) => s.action === 'rename').selected, 'custom');
assert.equal(r3.applied[0].custom, true);
assert.ok(r3.plan.some((s) => s.action === 'move' && path.basename(s.src) === customName), '后续 move 应同步换成自定义名');
const rejected = applyNameSelections(built.plan, { [idxRename]: '../逃逸.pdf' });
assert.equal(path.basename(rejected.plan.find((s) => s.action === 'rename').dst), path.basename(renameStep.dst), '带路径分隔符的自定义名应被拒绝');
const r4 = applyNameSelections([dirStep, moveStep], { 0: '我的复习资料' });
assert.equal(path.basename(r4.plan[0].path), '我的复习资料');
assert.ok(r4.plan[1].dst.startsWith(path.join(root, '我的复习资料')), '自定义文件夹名应联动 move 目标');
assert.equal(r4.applied[0].custom, true);
console.log('✓ 6. 自定义命名与路径防护：', customName);

console.log('\n命名多选项测试全部通过（6 项）');
