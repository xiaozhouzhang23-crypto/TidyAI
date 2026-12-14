// 图片内容分类：标签映射 + 计划生成（风景/动物/食物/其他图片），不改文件名、不删除、沙箱隔离
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const security = require('../electron/security.cjs');
const { classifyLabels, buildImageClassifyPlan, FOLDERS } = require('../electron/image-classifier.cjs');
const rules = require('../electron/rules.cjs');

// 1) 标签映射
assert.equal(classifyLabels([{ id: 'dog', score: 0.92 }]).key, 'animal', '狗→动物');
assert.equal(classifyLabels([{ id: 'cat', score: 0.88 }]).key, 'animal', '猫→动物');
assert.equal(classifyLabels([{ id: 'valley', score: 0.8 }]).key, 'scenery', '山谷→风景');
assert.equal(classifyLabels([{ id: 'seashore', score: 0.75 }, { id: 'beach', score: 0.6 }]).key, 'scenery', '海滩→风景');
assert.equal(classifyLabels([{ id: 'pizza', score: 0.8 }]).key, 'food', '披萨→食物');
assert.equal(classifyLabels([{ id: 'apple', score: 0.75 }, { id: 'fruit', score: 0.6 }]).key, 'food', '苹果→食物');
assert.equal(classifyLabels([{ id: 'hotdog', score: 0.6 }]).key, 'food', '热狗→食物（含dog但不判动物）');
assert.equal(classifyLabels([{ id: 'cup', score: 0.5 }]).key, 'other', '无明显特征→其他');
assert.equal(classifyLabels([{ id: 'dog', score: 0.05 }]).key, 'other', '低置信度不作为依据');
assert.equal(classifyLabels([{ id: 'dog', score: 0.6 }, { id: 'pizza', score: 0.8 }]).key, 'food', '双命中取高分');

// 2) 指令识别：内容分类 vs 按类型汇总，必须分开
const wantYes = ['把图片分类', '把这些图片按内容分类', '识别图片内容并归类', '按画面内容给照片分类', '把照片分成风景动物食物三类'];
const wantNo = ['把图片和截图放进「照片」文件夹', '把图片放进「照片」文件夹', '把重复的文件删掉只保留最新版', '把这些文件按内容重命名', '读内容自动命名文件夹'];
for (const p of wantYes) assert.equal(rules.wantsImageClassify(p), true, '应识别为图片分类: ' + p);
for (const p of wantNo) assert.equal(rules.wantsImageClassify(p), false, '不应识别为图片分类: ' + p);

// 3) 计划生成：注入识别函数，构造真实图片文件
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai_imgcls_'));
security.setAllowedRoots([root]);
const images = {
  'dog.jpg': [{ id: 'dog', score: 0.9 }],
  'cat.jpg': [{ id: 'cat', score: 0.86 }],
  'valley.jpg': [{ id: 'valley', score: 0.8 }],
  'pizza.jpg': [{ id: 'pizza', score: 0.78 }],
  'random.jpg': [{ id: 'cup', score: 0.4 }]
};
for (const name of Object.keys(images)) fs.writeFileSync(path.join(root, name), 'fake-image-bytes');
fs.writeFileSync(path.join(root, 'note.pdf'), 'keep-this'); // 非图片，不应被碰

const classifyFn = (name) => ({ file: name, labels: images[name] || [] });
const built = buildImageClassifyPlan('把图片分类', root, { classifyFn });

// 四组文件夹都建立
const dirs = built.plan.filter((s) => s.action === 'create_dir').map((s) => path.basename(s.path));
assert.deepEqual(dirs.sort(), [FOLDERS.scenery, FOLDERS.animal, FOLDERS.food, FOLDERS.other].sort(), '应建立四个分类文件夹');
// 5 张图片各有一条 move
const moves = built.plan.filter((s) => s.action === 'move');
assert.equal(moves.length, 5, '5 张图片都应生成移动步骤');
// 文件名保持原样
for (const s of moves) assert.equal(path.basename(s.src), path.basename(s.dst), '文件名必须保持原样');
// 分组正确
const byFolder = {};
for (const s of moves) {
  const f = path.basename(path.dirname(s.dst));
  (byFolder[f] = byFolder[f] || []).push(path.basename(s.src));
}
assert.deepEqual(byFolder[FOLDERS.animal].sort(), ['cat.jpg', 'dog.jpg'], '动物分类正确');
assert.deepEqual(byFolder[FOLDERS.scenery].sort(), ['valley.jpg'], '风景分类正确');
assert.deepEqual(byFolder[FOLDERS.food].sort(), ['pizza.jpg'], '食物分类正确');
assert.deepEqual(byFolder[FOLDERS.other], ['random.jpg'], '其他图片分类正确');
// 无 rename、无 delete
assert.equal(built.plan.filter((s) => s.action === 'rename').length, 0, '不应改文件名');
assert.equal(built.plan.filter((s) => s.action === 'delete').length, 0, '不应删除文件');
// PDF 不在计划里
assert.equal(built.plan.some((s) => JSON.stringify(s).includes('note.pdf')), false, '非图片文件不应被碰');
// 结构化明细供界面展示
assert.equal(built.imageClassify.total, 5, '明细总数应为 5');
assert.equal(built.imageClassify.groups.length, 4, '应有 4 个分组');

// 4) 沙箱越界拒绝
let rejected = false;
try { buildImageClassifyPlan('把图片分类', os.tmpdir(), { classifyFn }); } catch (e) { rejected = true; }
assert.equal(rejected, true, '沙箱外路径必须被拒绝');

console.log('image-classify: 全部通过 ✓（标签映射/指令识别/四分类计划/不改文件名/不删除/非图片隔离/沙箱）');
fs.rmSync(root, { recursive: true, force: true });
