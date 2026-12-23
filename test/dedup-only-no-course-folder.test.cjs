// 回归测试：纯去重指令（"删除重复保留最新"）只新建「待清理」并把旧版移入，
// 不新建课程文件夹、不移动最新版；而明确要求"按课程归档"时仍保留完整归档行为。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildArchivePlan } = require('../electron/archive.cjs');

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-only-'));
  const content = '社区药店 药品进销存 管理系统 完整内容';
  fs.writeFileSync(path.join(root, '社区药店药品进销存管理系统（1）docx.docx'), content);
  fs.writeFileSync(path.join(root, '社区药店药品进销存管理系统_（2）docx.docx'), content);
  fs.writeFileSync(path.join(root, '社区药店药品进销存管理系统.docx'), content);
  fs.writeFileSync(path.join(root, '.DS_Store'), 'junk');
  return root;
}

const root = makeWorkspace();

// 1) 纯去重：只建「待清理」，最新版留在原位
const dedup = buildArchivePlan('把重复的文件删掉，只保留最新版', root);
const dedupDirs = dedup.plan.filter((s) => s.action === 'create_dir');
const dedupMoves = dedup.plan.filter((s) => s.action === 'move');
assert.equal(dedupDirs.length, 1, '纯去重只应新建 1 个文件夹（待清理）');
assert.ok(/待清理$/.test(dedupDirs[0].path), '新建的文件夹必须是「待清理」，不能是课程文件夹');
assert.equal(dedupMoves.length, 2, '只应移动 2 个旧版副本');
assert.ok(dedupMoves.every((s) => s.toPending), '所有移动都必须指向「待清理」');
assert.ok(dedup.plan.some((s) => s.action === 'keep' && /位置都不变/.test(s.reason)), '保留结论应写明位置不变');
assert.ok(!dedup.plan.some((s) => /归入「/.test(s.reason || '')), '不能出现「归入课程文件夹」步骤');
assert.equal(dedup.archive.courseCount, 0, '纯去重不建任何课程目录');

// 2) 按课程归档：仍应新建课程文件夹并把最新版归入
const archive = buildArchivePlan('把课件按课程归档，重复的只留最新版', root);
const archiveDirs = archive.plan.filter((s) => s.action === 'create_dir');
assert.ok(archiveDirs.some((s) => /社区药店药品进销存管理系统$/.test(s.path)), '按课程归档时仍应新建课程文件夹');
assert.ok(archive.plan.some((s) => s.action === 'move' && !s.toPending && /归入/.test(s.reason || '')), '按课程归档时仍应移动最新版归入课程文件夹');

console.log('✓ 纯去重只建「待清理」、最新版留原位；按课程归档行为保持不变');
