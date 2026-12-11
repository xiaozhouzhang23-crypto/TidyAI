// 验证异步慢动作执行：逐步回调、延迟生效、结果正确、撤销正常
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDb, useDb } = require('../electron/db.cjs');
const security = require('../electron/security.cjs');
const { executePlanAsync, rollbackTask } = require('../electron/executor.cjs');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai-slow-'));
  const sandbox = path.join(tmp, '下载');
  fs.mkdirSync(sandbox);
  ['a.docx', 'b.docx', 'c.docx'].forEach((n) => fs.writeFileSync(path.join(sandbox, n), 'x'));
  const db = openDb(path.join(tmp, 'tidyai.db'));
  useDb(db);
  security.setAllowedRoots([sandbox]);

  const target = path.join(sandbox, '学习资料');
  const plan = [
    { action: 'create_dir', path: target },
    { action: 'move', src: path.join(sandbox, 'a.docx'), dst: path.join(target, 'a.docx') },
    { action: 'move', src: path.join(sandbox, 'b.docx'), dst: path.join(target, 'b.docx') },
    { action: 'move', src: path.join(sandbox, 'c.docx'), dst: path.join(target, 'c.docx') }
  ];
  const taskId = Number(db.prepare('INSERT INTO agent_tasks (user_instruction) VALUES (?)').run('慢动作整理').lastInsertRowid);

  console.log('=== 1. 异步逐步执行 + 进度回调 ===');
  const events = [];
  const started = Date.now();
  const results = await executePlanAsync(taskId, plan, {
    stepDelayMs: 50,
    onStep: (r, i, total) => events.push({ step: i, total, ok: r.ok })
  });
  const elapsed = Date.now() - started;
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.ok));
  assert.equal(events.length, 4);
  assert.deepEqual(events.map((e) => e.step), [0, 1, 2, 3]);
  assert.ok(events.every((e) => e.total === 4));
  // 3 个间隔 × 50ms ≈ 150ms，允许调度误差
  assert.ok(elapsed >= 120, `延迟未生效，仅耗时 ${elapsed}ms`);
  console.log(`4 步全部成功；进度回调 ${events.length} 次；耗时 ${elapsed}ms（延迟生效）`);

  console.log('=== 2. 文件逐个移动到位 ===');
  assert.equal(fs.readdirSync(target).length, 3);
  assert.equal(fs.readdirSync(sandbox).filter((n) => n.endsWith('.docx')).length, 0);
  console.log('3 个文件已移入目标文件夹');

  console.log('=== 3. 慢动作执行后仍可撤销 ===');
  const rb = rollbackTask(taskId);
  assert.ok(rb.every((r) => r.ok || r.note));
  assert.equal(fs.readdirSync(sandbox).filter((n) => n.endsWith('.docx')).length, 3);
  console.log('撤销成功，3 个文件已回到原位');

  console.log('\n慢动作执行全部验证通过');
})().catch((e) => { console.error(e); process.exit(1); });
