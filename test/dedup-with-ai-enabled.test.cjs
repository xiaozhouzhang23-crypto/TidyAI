// 回归测试：AI 已启用时，去重指令仍必须走本地 archive 逻辑（SHA-256 判重 + 旧版进待清理），
// 不能被 AI 通道误做成「全部归入一个文件夹」，且必须忽略 .DS_Store 等隐藏文件。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const security = require('../electron/security.cjs');
const { planWithFallback } = require('../electron/ai-gateway.cjs');
process.env.TIDYAI_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-ai-cfg-'));
const config = require('../electron/ai-config.cjs');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-ai-')); }

async function main() {
  const root = tempDir();
  security.setAllowedRoots([root]);

  // 同一份课件的三个版本 + 一个不相干文件 + 一个 macOS 隐藏文件
  fs.writeFileSync(path.join(root, '社区药店系统.docx'), '社区药店 药品进销存 相同内容');
  fs.writeFileSync(path.join(root, '社区药店系统（1）.docx'), '社区药店 药品进销存 相同内容');
  fs.writeFileSync(path.join(root, '社区药店系统_（2）.docx'), '社区药店 药品进销存 相同内容');
  fs.writeFileSync(path.join(root, '高等数学.pdf'), '高等数学 复习题');
  fs.writeFileSync(path.join(root, '.DS_Store'), 'macos junk');

  // 一个"恶意" AI：无论什么指令都把每个文件塞进「整理结果」（正是线上 bug 的行为）
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const files = JSON.parse(parsed.messages[1].content).files;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        intent: 'classify', folderHint: '整理结果',
        decisions: files.map((f) => ({ file: f.name, folder: '整理结果', reason: '归类' }))
      }) } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  config.writeConfig({
    preset: 'custom', endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'mock-model', apiKey: 'test-key', enabled: true
  });

  const result = await planWithFallback('把重复的文件删掉，只保留最新版', root);

  // 关键断言：去重指令必须走本地归档，而不是 AI 通道
  assert.equal(result.source, 'offline', '去重指令必须走本地归档通道，不能进 AI');
  assert.ok(result.archive, '必须带有本地归档结果');
  assert.ok(!result.plan.some((s) => s.action === 'delete'), '绝不生成删除步骤');
  assert.ok(!result.plan.some((s) => /整理结果/.test(s.reason || '')), '不能出现 AI 造的「整理结果」文件夹');

  // 旧版进待清理，最新版保留
  const toPending = result.plan.filter((s) => s.toPending);
  assert.equal(toPending.length, 2, '两个旧版副本应进待清理');
  assert.ok(toPending.every((s) => !/\.DS_Store/.test(s.fileName || '')), '.DS_Store 不能被纳入整理');

  // 隐藏文件完全不出现在任何步骤里
  const allFiles = result.plan.map((s) => s.fileName || path.basename(s.src || '') || path.basename(s.dst || ''));
  assert.ok(!allFiles.some((n) => /^\./.test(n)), '隐藏文件不得出现在方案中');

  await new Promise((r) => server.close(r));
  console.log('✓ 去重指令即使在 AI 启用时也走本地归档，旧版进待清理，隐藏文件被忽略');
}

main().catch((e) => { console.error(e); process.exit(1); });
