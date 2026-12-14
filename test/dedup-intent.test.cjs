// 回归测试：口语化「删掉重复/保留最新版」指令必须走归档去重通道，
// 且只处理重复文件，绝不碰无关文件；全流程可撤销。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const rules = require('../electron/rules.cjs');
const security = require('../electron/security.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-intent-'));
const root = path.join(tmp, '资料');
fs.mkdirSync(root, { recursive: true });
const db = openDb(path.join(tmp, 't.db'));
useDb(db);
security.setAllowedRoots([root]);

const BASE = '基于证据理论的新产品投资决策分析';
fs.writeFileSync(path.join(root, `${BASE} (1).docx`), '旧版 v1') ;
fs.writeFileSync(path.join(root, `${BASE} (2).docx`), '旧版 v2');
fs.writeFileSync(path.join(root, `${BASE}.docx`), '最终定稿');
// 两张与文档毫无关系的图片：绝不应被归档流程触碰
fs.writeFileSync(path.join(root, 'IMG_2026.jpg'), Buffer.from('89504e470d0a1a0a1111', 'hex'));
fs.writeFileSync(path.join(root, '截图.png'), Buffer.from('89504e470d0a1a0a2222', 'hex'));

// ---------- 1. 口语指令必须识别为归档 ----------
const instructions = [
  '把文件夹里重复的文件删掉保留最新版',
  '把重复的文件删掉，保留最新的版本',
  '删除重复文件保留最新版',
  '同一份留一个就行',
];
for (const inst of instructions) {
  assert.equal(rules.wantsArchive(inst), true, `未识别为归档: ${inst}`);
}
console.log('✓ 1. 口语化去重指令全部识别为归档');

// ---------- 2. 普通删除/改名不被误判 ----------
assert.equal(rules.wantsArchive('删除下载文件夹里的截图'), false);
assert.equal(rules.wantsArchive('把这些文件都删掉'), false);
assert.equal(rules.wantsArchive('按内容重命名这些文件'), false);
console.log('✓ 2. 普通删除与改名未被误判为归档');

// ---------- 3. 用户真实指令生成计划：只留最新版，图片不动 ----------
const inst = '把文件夹里重复的文件删掉保留最新版';
const built = rules.buildPlan(inst, root);
assert.equal(built.archive.movedToPending, 2, '应把 2 个旧版移入待清理');
assert.equal(built.archive.kept, 1, '应保留 1 个最新版');
const moveSteps = built.plan.filter((p) => p.action === 'move');
assert.equal(moveSteps.length, 2, '只应移动 2 个旧版');
for (const s of moveSteps) {
  assert.ok(path.basename(s.src).includes(BASE), `移动了无关文件: ${s.src}`);
  assert.equal(path.basename(s.dst), path.basename(s.src), '文件名应保持原样');
}
const movedNames = new Set(moveSteps.map((s) => path.basename(s.src)));
assert.ok(movedNames.has(`${BASE} (1).docx`));
assert.ok(movedNames.has(`${BASE} (2).docx`));
assert.ok(![...movedNames].some((n) => /IMG|截图/.test(n)), '图片不应进入计划');
console.log('✓ 3. 计划只含 2 个旧版移动，最新版保留，无关图片未纳入');

// ---------- 4. 执行：旧版进待清理，图片原地不动 ----------
const before = fs.readdirSync(root).sort();
const taskId = Number(db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?,?,?)')
  .run(inst, JSON.stringify(built.plan), 'running').lastInsertRowid);
const results = executePlan(taskId, built.plan);
assert.ok(results.every((r) => r.ok), '所有步骤应成功：' + JSON.stringify(results.filter((r) => !r.ok)));
assert.ok(fs.existsSync(path.join(root, '待清理')));
assert.ok(fs.existsSync(path.join(root, '待清理', `${BASE} (1).docx`)));
assert.ok(fs.existsSync(path.join(root, '待清理', `${BASE} (2).docx`)));
assert.ok(fs.existsSync(path.join(root, `${BASE}.docx`)), '最新版应留在原位');
assert.ok(fs.existsSync(path.join(root, 'IMG_2026.jpg')), '图片应留在原位');
assert.ok(fs.existsSync(path.join(root, '截图.png')), '图片应留在原位');
const after = fs.readdirSync(root).sort();
assert.ok(after.includes('IMG_2026.jpg') && after.includes('截图.png'));
console.log('✓ 4. 执行后仅旧版进待清理，最新版与两张图片均原位');

// ---------- 5. 撤销：完全恢复 ----------
rollbackTask(taskId);
const restored = fs.readdirSync(root).sort();
assert.deepEqual(restored, before, '撤销后目录应恢复原状');
assert.ok(!fs.existsSync(path.join(root, '待清理', `${BASE} (1).docx`)));
console.log('✓ 5. 撤销后目录完全恢复原状');

console.log('\n全部通过：口语去重指令 → 正确归档 → 图片隔离 → 可撤销');
