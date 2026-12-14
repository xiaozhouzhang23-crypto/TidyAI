// 验证「待清理」计数与清空：只删待清理文件夹内的文件，不碰其它文件，越界路径被拒
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const security = require('../electron/security.cjs');
const { countPending, clearPending, PENDING_DIR } = require('../electron/pending.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai_pending_'));
security.setAllowedRoots([root]);

// 构造文件：待清理里 2 个旧版 + 1 个子目录；根目录里正常文件与其它文件夹
const pending = path.join(root, PENDING_DIR);
fs.mkdirSync(pending);
fs.writeFileSync(path.join(pending, '旧版_v1.docx'), 'old1');
fs.writeFileSync(path.join(pending, '重复_副本.pdf'), 'dup');
fs.mkdirSync(path.join(pending, '子目录'));
fs.writeFileSync(path.join(pending, '子目录', '旧文件.txt'), 'nested');
fs.writeFileSync(path.join(root, '最新版_定稿.docx'), 'keep-this');
fs.mkdirSync(path.join(root, '课程资料'));
fs.writeFileSync(path.join(root, '课程资料', '课件.pdf'), 'keep-too');

// 1) 计数：只数普通文件（2 个），子目录不算
assert.equal(countPending(root), 2, '待清理计数应为 2 个普通文件');

// 2) 清空：返回删除数，实际文件删除，且整个「待清理」文件夹本身被删除
const res = clearPending(root);
assert.equal(res.removed, 3, '应删除 2 个文件 + 1 个子目录');
assert.equal(res.folderRemoved, true, '应标记整个文件夹已删除');
assert.equal(fs.existsSync(pending), false, '「待清理」文件夹本身应被删除，无需用户手动再删');
assert.equal(fs.existsSync(path.join(pending, '旧版_v1.docx')), false, '旧版应被删除');
assert.equal(fs.existsSync(path.join(pending, '子目录')), false, '子目录应被删除');
assert.equal(countPending(root), 0, '清空后计数应为 0');

// 3) 关键：其它文件完全不受影响
assert.equal(fs.readFileSync(path.join(root, '最新版_定稿.docx'), 'utf8'), 'keep-this', '根目录正常文件不能被删');
assert.equal(fs.readFileSync(path.join(root, '课程资料', '课件.pdf'), 'utf8'), 'keep-too', '其它文件夹内容不能被删');
assert.equal(fs.existsSync(path.join(root, '课程资料')), true, '其它文件夹不能被删');

// 4) 越界：沙箱外目录被拒绝
let rejected = false;
try { clearPending(os.tmpdir()); } catch (e) { rejected = true; }
assert.equal(rejected, true, '沙箱外路径必须被拒绝');

// 5) 待清理不存在时返回 0，不报错
const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyai_empty_'));
security.setAllowedRoots([emptyRoot]);
assert.equal(countPending(emptyRoot), 0, '无待清理文件夹时计数为 0');
assert.equal(clearPending(emptyRoot).removed, 0, '无待清理文件夹时清空返回 0');

console.log('pending-clear: 全部通过 ✓（计数/清空/隔离其它文件/越界拒绝/空目录）');
fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(emptyRoot, { recursive: true, force: true });
