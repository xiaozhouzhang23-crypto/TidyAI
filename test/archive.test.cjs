const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const archive = require('../electron/archive.cjs');
const security = require('../electron/security.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-'));
const root = path.join(tmp, '课件下载');
fs.mkdirSync(root, { recursive: true });

const db = openDb(path.join(tmp, 't.db'));
useDb(db);
security.setAllowedRoots([root]);

// ---------- 1. 课程识别 ----------
assert.equal(archive.courseOf('数智编程_课件.pptx'), '数智编程');
assert.equal(archive.courseOf('数据结构_实验报告.docx'), '数据结构');
assert.equal(archive.courseOf('random.jpg', '高数 复习资料'), '高等数学');
assert.equal(archive.courseOf('note.txt', '无课程关键词'), null);
console.log('✓ 1. 课程识别（文件名 + 内容）');

// ---------- 2. 版本打分与归一化 ----------
assert.ok(archive.versionScore('大作业_final.pdf', 0) > archive.versionScore('大作业_v3.pdf', 0));
assert.ok(archive.versionScore('大作业_v3.pdf', 0) > archive.versionScore('大作业_v1.pdf', 0));
assert.ok(archive.versionScore('大作业_2024秋.pptx', 0) > archive.versionScore('大作业_2023秋.pptx', 0));
assert.equal(archive.canonicalKey('数智编程_大作业_v1.pdf').key, archive.canonicalKey('数智编程_大作业_final.pdf').key);
console.log('✓ 2. 版本新旧判定（final > 版本号 > 学期）');

// ---------- 3. SHA-256 真重复 ----------
const contentA = '数智编程 课程课件 第一章';
fs.writeFileSync(path.join(root, '数智编程_课件_最终版.pdf'), contentA);
fs.writeFileSync(path.join(root, '数智编程_课件_最终版_副本.pdf'), contentA);
assert.equal(archive.sha256(path.join(root, '数智编程_课件_最终版.pdf')), archive.sha256(path.join(root, '数智编程_课件_最终版_副本.pdf')));
console.log('✓ 3. SHA-256 内容哈希判定真重复');

// ---------- 4. 构造多课程多版本场景并生成计划 ----------
// 数智编程：同一课件三个版本（内容不同），保留 final
fs.writeFileSync(path.join(root, '数智编程_期末大作业_v1.pdf'), '数智编程 期末大作业 初稿');
fs.writeFileSync(path.join(root, '数智编程_期末大作业_v2.pdf'), '数智编程 期末大作业 修改稿');
fs.writeFileSync(path.join(root, '数智编程_期末大作业_final.pdf'), '数智编程 期末大作业 定稿');
// 数据结构：两个学期版本，保留 2024 秋
fs.writeFileSync(path.join(root, '数据结构_复习提纲_2023秋.pdf'), '数据结构 复习提纲 旧版');
fs.writeFileSync(path.join(root, '数据结构_复习提纲_2024秋.pdf'), '数据结构 复习提纲 新版');
// 无关文件：不应被移动
fs.writeFileSync(path.join(root, '便签.txt'), '随机便签');

const result = archive.buildArchivePlan('把课件按课程归档，重复的只留最新版', root);
assert.equal(result.plan.some((s) => s.action === 'delete'), false, '归档计划绝不能包含 delete');
assert.ok(result.plan.some((s) => s.action === 'create_dir' && s.path.endsWith('数智编程')));
assert.ok(result.plan.some((s) => s.action === 'create_dir' && s.path.endsWith('数据结构')));
assert.ok(result.plan.some((s) => s.action === 'create_dir' && s.path.endsWith('待清理')));
assert.equal(result.archive.courseCount, 2);
assert.equal(result.archive.movedToPending, 4, 'v1/v2、副本、2023秋 共 4 个旧版应移入待清理');
console.log('✓ 4. 课程分组 + 生成计划（无 delete，旧版进待清理）');

// ---------- 5. 执行后：最新版在课程文件夹，旧版在待清理，无关文件不动 ----------
const taskId = Number(db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?,?,?)')
  .run('归档', JSON.stringify(result.plan), 'pending').lastInsertRowid);
const execResults = executePlan(taskId, result.plan);
assert.ok(execResults.every((r) => r.ok), '所有步骤应成功：' + JSON.stringify(execResults.filter((r) => !r.ok)));

const finalInCourse = fs.readdirSync(path.join(root, '数智编程'));
const pending = fs.readdirSync(path.join(root, '待清理'));
assert.ok(finalInCourse.includes('数智编程_期末大作业_final.pdf'), 'final 版应归入课程文件夹');
assert.ok(!finalInCourse.includes('数智编程_期末大作业_v1.pdf'), 'v1 不应在课程文件夹');
assert.ok(pending.includes('数智编程_期末大作业_v1.pdf'), 'v1 应在待清理');
assert.ok(pending.includes('数智编程_期末大作业_v2.pdf'), 'v2 应在待清理');
assert.ok(pending.includes('数据结构_复习提纲_2023秋.pdf'), '2023秋 应在待清理');
assert.ok(fs.existsSync(path.join(root, '便签.txt')), '无关文件不应被移动');
console.log('✓ 5. 执行结果：最新版归档、旧版进待清理、无关文件保留');

// ---------- 6. 完整撤销：所有文件回到原位置 ----------
const rb = rollbackTask(taskId);
assert.ok(rb.every((r) => r.ok || r.note), '撤销不应有硬失败');
assert.ok(fs.existsSync(path.join(root, '数智编程_期末大作业_v1.pdf')));
assert.ok(fs.existsSync(path.join(root, '数智编程_期末大作业_final.pdf')));
assert.ok(fs.existsSync(path.join(root, '数据结构_复习提纲_2024秋.pdf')));
assert.ok(fs.existsSync(path.join(root, '数智编程_课件_最终版_副本.pdf')));
console.log('✓ 6. 一键撤销：全部文件恢复原位置');

// ---------- 7. 接入规则引擎与 AI 网关 ----------
const { buildPlan, wantsArchive } = require('../electron/rules.cjs');
assert.equal(wantsArchive('把课件按课程归档，重复的只留最新版'), true);
const viaRules = buildPlan('把课件按课程归档，重复的只留最新版', root);
assert.ok(viaRules.archive, '规则引擎应走归档通道');
assert.equal(viaRules.plan.some((s) => s.action === 'delete'), false);
console.log('✓ 7. 规则引擎 / AI 网关归档通道接通');

// ---------- 8. macOS 中文文件名的全角序号副本（回归：曾因未识别全角括号导致 0 步方案） ----------
const rootQ = path.join(tmp, '全角副本');
fs.mkdirSync(rootQ, { recursive: true });
const BASEQ = '社区药店药品进销存管理系统';
for (const [i, n] of [`${BASEQ}.docx`, `${BASEQ}（1）.docx`, `${BASEQ}（2）.docx`].entries()) {
  fs.writeFileSync(path.join(rootQ, n), '不同版本内容 ' + i);
}
assert.equal(archive.canonicalKey(`${BASEQ}（1）.docx`).key, archive.canonicalKey(`${BASEQ}.docx`).key,
  '全角序号应与原名归一为同一 key');
const qResult = archive.buildArchivePlan('把重复的文件删掉，只保留最新版', rootQ);
assert.ok(qResult.plan.filter((s) => s.toPending).length === 2,
  '应把两份旧副本移入待清理');
assert.ok(!qResult.plan.some((s) => s.action === 'delete'), '归档绝不生成删除步骤');
console.log('✓ 8. 全角序号副本（1）（2）正确归一并去重（修复 0 步方案）');

// ---------- 9. 展示规则：保留结论在最前、待清理在最后、文件名可见且文案简短 ----------
assert.equal(qResult.plan[0].action, 'keep', '保留最新版应作为第一条展示步骤');
const lastMove = qResult.plan.filter((s) => s.action === 'move').at(-1);
assert.equal(lastMove.toPending, true, '最后一步应是移入待清理');
assert.ok(qResult.plan.filter((s) => s.action === 'keep').every((s) => s.fileName),
  '保留步骤应带文件名供点开查看');
assert.ok(qResult.plan.filter((s) => s.toPending).every((s) => s.fileName && s.reason.length < 20),
  '待清理步骤应显示被移走的文件名，且不再重复整句版本说明');
console.log('✓ 9. 展示规则：保留在前、待清理在后、文件名可见、文案简短');

// ---------- 10. 纯归档（无重复）也要按课程建文件夹并归类 ----------
const rootPure = path.join(tmp, '纯归档');
fs.mkdirSync(rootPure, { recursive: true });
for (const [n, c] of [
  ['数据结构_期末复习.pdf', '数据结构 树与二叉树'],
  ['高等数学课后习题答案.docx', '高数习题内容'],
  ['机器学习导论课件.pptx', '机器学习导论第一课']
]) fs.writeFileSync(path.join(rootPure, n), c);
const pure = archive.buildArchivePlan('把课件按课程归档', rootPure);
assert.ok(pure.plan.length > 0, '无重复文件时也必须生成归档步骤，不能是 0 步');
assert.equal(pure.archive.courseCount, 3, '三份不同课程课件应识别为 3 门课程');
const moves = pure.plan.filter((s) => s.action === 'move' && !s.toPending);
assert.equal(moves.length, 3, '三份课件都应归入各自课程文件夹');
assert.ok(moves.some((s) => /归入「机器学习」/.test(s.reason)));
assert.ok(!pure.plan.some((s) => s.action === 'delete'), '纯归档也不得删除文件');
console.log('✓ 10. 无重复的纯归档：按课程建文件夹并归类（修复 0 步）');

// ---------- 11. 词库外课程 + 泛化识别：截图里多种课程都能归档，普通文件不误判 ----------
const rootWide = path.join(tmp, '泛化识别');
fs.mkdirSync(rootWide, { recursive: true });
const wideNames = [
  '2023-2024-1 毛泽东思想概论.docx', '2025-2026-1概率论B复习课.pptx',
  '3区块链.pdf', '4云计算.pdf', '5大数据.pdf', '数字媒体技术_课件.pptx'
];
wideNames.forEach((n, i) => fs.writeFileSync(path.join(rootWide, n), '课件内容 ' + i));
fs.writeFileSync(path.join(rootWide, '便签.txt'), '随机便签');
const wide = archive.buildArchivePlan('把课件按课程归档', rootWide);
assert.ok(wide.archive.courseCount >= 6, '词库内+词库外课程都应识别为课程文件夹');
assert.ok(!wide.plan.some((s) => (s.fileName || '').includes('便签')), '普通便签不应被当成课程归档');
assert.equal(archive.courseOf('3区块链.pdf'), '区块链', '章节号前缀文件应提取出课程名');
assert.equal(archive.courseOf('数字媒体技术_课件.pptx'), '数字媒体技术', '词库外课程应智能提取');
assert.equal(archive.courseOf('我的简历.pdf'), null, '非课件文档不应误判为课程');
console.log('✓ 11. 泛化课程识别：词库外课件也能归档，普通文件不误判');

console.log('\n归档能力测试全部通过（11 项）');
