const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const folderNamer = require('../electron/folder-namer.cjs');
const rules = require('../electron/rules.cjs');
const security = require('../electron/security.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autoname-'));
const root = path.join(tmp, '下载');
fs.mkdirSync(root, { recursive: true });
const db = openDb(path.join(tmp, 't.db'));
useDb(db);
security.setAllowedRoots([root]);

// ---------- 1. 语义抽取 ----------
const s = folderNamer.extractSemantics('1.pdf', '2023 秋学期 数智编程技术基础 期末大作业 姓名：张三');
assert.equal(s.term, '2023秋');
assert.equal(s.course, '数智编程课');
assert.equal(s.kind, '期末大作业');
assert.equal(folderNamer.extractSemantics('x.txt', '随便写点什么'), null);
console.log('✓ 1. 从文件内容抽取学期/课程/类型语义');

// ---------- 2. 聚类生成文件夹名 ----------
const grouped = [
  folderNamer.extractSemantics('a.pdf', '2023 秋 数智编程技术基础 期末复习'),
  folderNamer.extractSemantics('b.pdf', '2023 秋 数智编程技术基础 期末复习')
].filter(Boolean);
assert.equal(folderNamer.nameOf(grouped), '2023秋_数智编程课_期末');
console.log('✓ 2. 多数表决生成贴切文件夹名');

// ---------- 3. 自动命名计划：只建目录+移动，绝不改名 ----------
// A 组：两份同主题课件
fs.writeFileSync(path.join(root, '课件A.pdf'), '2023 秋学期 数智编程技术基础 期末复习提纲');
fs.writeFileSync(path.join(root, '课件B.pdf'), '2023 秋学期 数智编程技术基础 期末复习提纲');
// B 组：两份数据结构实验
fs.writeFileSync(path.join(root, '实验一.docx'), '2024 春 数据结构 实验报告');
fs.writeFileSync(path.join(root, '实验二.docx'), '2024 春 数据结构 实验报告');
// 无语义文件：不动
fs.writeFileSync(path.join(root, '随手记.txt'), '买牛奶');

const instruction = '读内容自动命名文件夹，帮我把这些文件分好类';
assert.equal(rules.wantsAutoNaming(instruction), true);
const result = rules.buildPlan(instruction, root);
assert.ok(result.autoNaming, '应走自动命名通道');
assert.equal(result.plan.some((step) => step.action === 'rename'), false, '自动命名绝不产出 rename');
assert.equal(result.plan.some((step) => step.action === 'delete'), false);
assert.ok(result.autoNaming.groups.length >= 2);
console.log('✓ 3. 自动命名计划：' + result.summary);

// ---------- 4. 执行后文件夹是自动命名的，文件名原样 ----------
const taskId = Number(db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?,?,?)')
  .run(instruction, JSON.stringify(result.plan), 'pending').lastInsertRowid);
const execResults = executePlan(taskId, result.plan);
assert.ok(execResults.every((r) => r.ok), '执行应全部成功');
const autoDirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
assert.ok(autoDirs.some((n) => n.includes('数智编程')), '应自动命名出数智编程文件夹');
assert.ok(autoDirs.some((n) => n.includes('数据结构')), '应自动命名出数据结构文件夹');
assert.ok(fs.existsSync(path.join(root, '随手记.txt')), '无语义文件保持原位');
let movedNames = [];
for (const d of autoDirs) movedNames = movedNames.concat(fs.readdirSync(path.join(root, d)));
assert.ok(movedNames.includes('课件A.pdf') && movedNames.includes('实验一.docx'), '文件名应保持原样');
console.log('✓ 4. 自动文件夹：' + autoDirs.join(' / ') + '；文件名未改');

// ---------- 5. 一键撤销 ----------
const rb = rollbackTask(taskId);
assert.ok(rb.every((r) => r.ok || r.note));
assert.ok(fs.existsSync(path.join(root, '课件A.pdf')));
assert.ok(fs.existsSync(path.join(root, '实验二.docx')));
console.log('✓ 5. 自动命名整理可完整撤销');

// ---------- 6. 改名显式授权：未授权不改名 ----------
assert.equal(rules.wantsRename('把下载里的文件按内容自动命名文件夹并分好类'), false, '按内容命名文件夹 ≠ 改名授权');
assert.equal(rules.wantsRename('把下载里的 PDF 整理到参考资料文件夹'), false);
assert.equal(rules.wantsRename('把文件按内容重命名规范一点'), true, '明确说重命名才授权');
assert.equal(rules.wantsRename('修改文件名，去掉前面的数字'), true);

// 常规整理指令未提改名时，计划里不应有 rename
const normalInstruction = '把 Word 文档放进学习资料文件夹';
const normalPlan = rules.buildPlan(normalInstruction, root);
assert.equal(normalPlan.plan.some((step) => step.action === 'rename'), false, '未授权时不得出现 rename');
console.log('✓ 6. 未选「修改文件名」时计划里没有 rename 步骤');

console.log('\n自动命名文件夹与改名授权测试全部通过（6 项）');
