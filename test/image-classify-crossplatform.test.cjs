/**
 * 跨平台本地图片识别测试。
 * 验证：
 *  1. ImageNet 长标签（猫狗品种/风景/食物）能正确映射，兼顾短标签
 *  2. 跨平台 JS 引擎可离线加载本地模型并对真实图片推理（置信度尺度正确）
 *  3. buildImageClassifyPlanAsync 端到端：只建夹+移动、不改文件名、不删除、可撤销
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { classifyLabels, buildImageClassifyPlanAsync, FOLDERS } = require('../electron/image-classifier.cjs');
const tfjs = require('../electron/tfjs-classifier.cjs');
const { openDb, useDb } = require('../electron/db.cjs');
const { executePlan, rollbackTask } = require('../electron/executor.cjs');
const security = require('../electron/security.cjs');

// 1) 标签映射：ImageNet 长标签 + Vision 短标签
const mapping = [
  ['tabby, tabby cat', 'animal'], ['golden retriever', 'animal'],
  ['Labrador retriever', 'animal'], ['Persian cat', 'animal'],
  ['goldfish', 'animal'], ['ringneck snake, ring snake', 'animal'],
  ['valley', 'scenery'], ['seashore', 'scenery'], ['mountain', 'scenery'], ['pizza', 'food'],
  ['Granny Smith', 'food'], ['hamburger', 'food'], ['hotdog', 'food'],
  ['coffee mug', 'other'], ['cup', 'other'], ['hook, claw', 'other']
];
for (const [id, key] of mapping) {
  const got = classifyLabels([{ id, score: 0.8 }]).key;
  assert.equal(got, key, `标签映射错误: ${id} -> ${got}, 期望 ${key}`);
}
console.log(`映射测试通过 ${mapping.length} 项`);

// 2) 模型置信度尺度：真实图片 Top1 应在 [0,1] 且不为二次 softmax 的 ~0.001
const realImg = path.join(os.tmpdir(), 'tidyai-coffee-test.jpg');
// 若存在系统测试图则用之，否则跳过（CI 环境可能无图）
const seedImg = '/tmp/tidyai_imgtest/coffee.jpg';
if (fs.existsSync(seedImg)) {
  (async () => {
    const labels = await tfjs.classifyOne(seedImg, 3);
    assert.equal(labels.length, 3, '应返回 Top3 标签');
    assert.ok(labels[0].score > 0.05, `Top1 置信度应 >0.05（当前 ${labels[0].score}），二次 softmax bug 可能复现`);
    assert.ok(labels[0].score <= 1, '置信度应 <=1');
    for (let i = 1; i < labels.length; i++) {
      assert.ok(labels[i].score <= labels[i - 1].score, '标签应按分数降序');
    }
    console.log(`真实图片推理通过: Top1=${labels[0].id} score=${labels[0].score.toFixed(3)}`);

    // 3) 端到端计划：注入分类函数，验证跨平台计划结构
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xplat-'));
    fs.writeFileSync(path.join(root, 'cat.jpg'), 'fake');
    fs.writeFileSync(path.join(root, 'pizza.png'), 'fake');
    fs.writeFileSync(path.join(root, 'note.txt'), 'fake');
    const dbPath = path.join(root, 't.db');
    const db = openDb(dbPath); useDb(db);
    security.setAllowedRoots([root]);

    const built = await buildImageClassifyPlanAsync('把这些图片按内容分类', root, {
      classifyFn: (name) => ({
        file: name,
        labels: name.includes('cat')
          ? [{ id: 'tabby cat', score: 0.9 }]
          : [{ id: 'pizza', score: 0.85 }]
      })
    });
    assert.ok(built.plan.some(s => s.action === 'create_dir' && s.path.includes(FOLDERS.animal)), '应建动物文件夹');
    assert.ok(built.plan.some(s => s.action === 'create_dir' && s.path.includes(FOLDERS.food)), '应建食物文件夹');
    assert.equal(built.plan.filter(s => s.action === 'move').length, 2, '应移动 2 张图片');
    assert.ok(!built.plan.some(s => s.action === 'delete'), '绝不删除');
    assert.ok(!built.plan.some(s => s.src && s.src.endsWith('note.txt')), '非图片文件不应被移动');
    assert.ok(built.plan.every(s => s.action !== 'rename'), '不改文件名');
    console.log('端到端计划测试通过');

    // 执行 + 撤销
    const info = db.prepare('INSERT INTO agent_tasks (user_instruction, status) VALUES (?, ?)').run('xplat', 'pending');
    const taskId = Number(info.lastInsertRowid);
    executePlan(taskId, built.plan);
    assert.ok(fs.existsSync(path.join(root, FOLDERS.animal, 'cat.jpg')), '猫图应移入动物夹');
    rollbackTask(taskId);
    assert.ok(fs.existsSync(path.join(root, 'cat.jpg')), '撤销后猫图应回到原位');
    console.log('执行与撤销测试通过');
    console.log('\n跨平台图片识别测试全部通过 ✓');
  })().catch(e => { console.error(e.stack); process.exit(1); });
} else {
    console.log('（无系统测试图，跳过真实图片推理与端到端，仅标签映射已验证）');
}
