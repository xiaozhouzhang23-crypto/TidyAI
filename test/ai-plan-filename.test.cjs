// 回归测试：AI 计划的 move 步骤必须带 fileName，界面才能显示文件并支持点击打开。
// 背景：AI 路径的方案只显示 reason（判断理由），被移动的文件名消失、无法点开，
// 用户反馈“又变得看不见文件了”。根因是 ai-plan 没往 move 步骤塞 fileName。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const security = require('../electron/security.cjs');
const { buildAIPlan } = require('../electron/ai-plan.cjs');

function mkRoot() {
  const r = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-plan-name-')));
  security.setAllowedRoots([r]);
  return r;
}

function decisionFor(root, extra = {}) {
  const f = '课件_v1.pdf';
  fs.writeFileSync(path.join(root, f), 'x');
  const full = fs.realpathSync.native(path.join(root, f));
  return {
    intent: 'archive', model: 'test-model', provider: '测试', folderHint: '',
    decisions: [{ src: { name: f, full, ext: '.pdf', size: 1, content: '' },
      folder: '数据结构', course: '数据结构', name: '', reason: '复习资料', ...extra }]
  };
}

async function main() {
  // 1. 不改名：fileName 应为原文件名
  const root1 = mkRoot();
  const plan1 = buildAIPlan(decisionFor(root1), root1, false).plan;
  const move1 = plan1.find((s) => s.action === 'move');
  assert.ok(move1, '应生成 move 步骤');
  assert.equal(move1.fileName, '课件_v1.pdf', '不改名时 fileName 应为原名');
  console.log('✓ 1. 不改名：move 带原文件名');

  // 2. 改名：fileName 应为改名后的名字（与 dst 一致），且仍可展示
  const root2 = mkRoot();
  const dec2 = decisionFor(root2, { name: '数据结构_复习提纲_最终版.pdf' });
  const plan2 = buildAIPlan(dec2, root2, true).plan;
  const ren2 = plan2.find((s) => s.action === 'rename');
  const move2 = plan2.find((s) => s.action === 'move');
  assert.ok(ren2 && move2);
  assert.equal(move2.fileName, path.basename(move2.dst), '改名后 fileName 应与实际移动的名字一致');
  console.log('✓ 2. 改名：move 带改名后的文件名');

  // 3. 多个文件：每个 move 都带 fileName
  const root3 = mkRoot();
  const d3 = decisionFor(root3);
  ['a.pdf', 'b.pdf'].forEach((n) => fs.writeFileSync(path.join(root3, n), 'x'));
  d3.decisions.push(...['a.pdf', 'b.pdf'].map((n) => ({
    src: { name: n, full: fs.realpathSync.native(path.join(root3, n)), ext: '.pdf', size: 1, content: '' },
    folder: '数据结构', course: '数据结构', name: '', reason: '课程资料'
  })));
  const moves3 = buildAIPlan(d3, root3, false).plan.filter((s) => s.action === 'move');
  assert.equal(moves3.length, 3);
  assert.ok(moves3.every((s) => s.fileName && !path.isAbsolute(s.fileName)), '每个 move 都带纯文件名');
  console.log('✓ 3. 多文件：每个 move 都带 fileName');

  console.log('\n✓ ai-plan fileName 全部通过');
}

main().catch((e) => { console.error(e); process.exit(1); });
