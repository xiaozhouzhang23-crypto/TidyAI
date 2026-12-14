// 验证：手动把图片改到别的分类文件夹时，即使该分类文件夹还不存在，move 也能自动建目录并成功
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDb, useDb } = require('../electron/db.cjs');
const security = require('../electron/security.cjs');
const { executePlan } = require('../electron/executor.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai-move-'));
const sandbox = path.join(tmp, '展示');
fs.mkdirSync(sandbox);
const img = path.join(sandbox, 'IMG_0730.jpeg');
fs.writeFileSync(img, 'fake-image-bytes');

const db = openDb(path.join(tmp, 'tidyai.db'));
useDb(db);
security.setAllowedRoots([sandbox]);

// 方案里没有 create_dir「风景」这一步，直接 move 到尚不存在的「风景」文件夹
// （对应真实场景：用户把误判为「其他图片」的风景照，点「移动」手动改到「风景」）
const newDir = path.join(sandbox, '风景');
assert.equal(fs.existsSync(newDir), false, '前置：风景文件夹不存在');

const plan = [
  { action: 'move', src: img, dst: path.join(newDir, 'IMG_0730.jpeg') }
];
const info = db.prepare('INSERT INTO agent_tasks (user_instruction, plan_json, status) VALUES (?, ?, ?)')
  .run('识别文件中的图片并分类', JSON.stringify(plan), 'pending');
const taskId = Number(info.lastInsertRowid);

const results = executePlan(taskId, plan);
assert.ok(results.every(r => r.ok), 'move 应全部成功');
assert.equal(fs.existsSync(path.join(newDir, 'IMG_0730.jpeg')), true, '图片应被移入新建的「风景」文件夹');
assert.equal(fs.existsSync(img), false, '原位置应已无该文件');

console.log('move-autodir: 全部通过 ✓（手动改分类到不存在的文件夹也能自动建目录并成功移动）');
