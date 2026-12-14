const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const security = require('./security.cjs');

// ---------------------------------------------------------------
// 图片内容分类：调用 macOS 内置 Vision 框架的本地识别工具，
// 把图片按画面内容归入「动物 / 珠宝玉石 / 其他图片」三个文件夹。
// 纯本地运行，不联网、不上传任何图片；只生成 create_dir + move，
// 绝不改名、绝不删除，全部步骤可一键撤销。
// ---------------------------------------------------------------

const FOLDERS = { animal: '动物', gem: '珠宝玉石', other: '其他图片' };
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif', '.heic', '.heif']);

// Vision 标签 → 类别。用边界匹配，避免 ring 误伤 string 之类。
const ANIMAL_RE = /\b(cat|dog|kitten|puppy|canine|feline|animal|mammal|pet|wildlife|bird|fish|reptile|lion|tiger|bear|fox|wolf|horse|cow|sheep|goat|pig|rabbit|monkey|elephant|deer|squirrel|mouse|rat|snake|frog|turtle|duck|eagle|owl|parrot|chicken|rooster|猫|狗|动物)\b/i;
const GEM_RE = /\b(jewelry|jewellery|jewel|necklace|ring|bracelet|earring|pendant|brooch|gemstone|gem|diamond|pearl|ruby|sapphire|emerald|topaz|opal|crystal|bead|ornament|accessory|gold|silver|platinum|treasure|首饰|珠宝|宝石|玉石|项链|戒指|手镯)\b/i;
const MIN_SCORE = 0.12; // 低于此置信度不作为分类依据，避免低分标签误判

// 把一组 Vision 标签映射到一个类别；同时返回命中的依据与置信度
function classifyLabels(labels) {
  const list = Array.isArray(labels) ? labels : [];
  let animal = null, gem = null;
  for (const l of list) {
    const id = String(l.id || '');
    const score = Number(l.score) || 0;
    if (score < MIN_SCORE) continue;
    if (!animal && ANIMAL_RE.test(id)) animal = { id, score };
    if (!gem && GEM_RE.test(id)) gem = { id, score };
  }
  if (animal && gem) {
    // 两类都命中时取置信度更高者
    return animal.score >= gem.score
      ? { key: 'animal', label: animal.id, score: animal.score }
      : { key: 'gem', label: gem.id, score: gem.score };
  }
  if (animal) return { key: 'animal', label: animal.id, score: animal.score };
  if (gem) return { key: 'gem', label: gem.id, score: gem.score };
  const top = list[0];
  return { key: 'other', label: top ? top.id : null, score: top ? Number(top.score) || 0 : 0 };
}

// 定位打包/开发态的 Swift 识别工具
function classifierBin() {
  const candidates = [
    path.join(__dirname, '..', 'resources', 'image-classify'),       // 开发态
    path.join(process.resourcesPath || '', 'image-classify'),          // 打包态（extraResources 放到 resources 根）
    path.join(__dirname, '..', 'resources', 'image-classify.exe')      // 预留
  ];
  return candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || candidates[0];
}

// 调用本地识别工具；paths 为绝对路径数组。返回 [{file, labels|error}]
function runClassifier(absPaths) {
  if (!absPaths.length) return [];
  const bin = classifierBin();
  if (!fs.existsSync(bin)) throw new Error('未找到本地图片识别组件');
  const res = spawnSync(bin, ['--stdin'], {
    input: absPaths.join('\n') + '\n',
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 20 * 1024 * 1024
  });
  if (res.error) throw res.error;
  if (res.status !== 0 && !res.stdout) throw new Error('图片识别组件执行失败');
  return String(res.stdout || '').split('\n').map((line) => {
    line = line.trim();
    if (!line) return null;
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

// 供测试注入识别函数，避免依赖 Swift 二进制
function buildImageClassifyPlan(instruction, rootDir, options = {}) {
  const safeRoot = security.assertSafe(rootDir, { allowRootItself: true });
  const entries = fs.readdirSync(safeRoot, { withFileTypes: true });
  const images = entries.filter((e) => e.isFile() && IMAGE_EXT.has(path.extname(e.name).toLowerCase()))
    .map((e) => e.name);

  const results = [];
  if (images.length) {
    const abs = images.map((n) => path.join(safeRoot, n));
    const recognized = options.classifyFn
      ? images.map((n, i) => options.classifyFn(n))
      : runClassifier(abs);
    // 按文件名对应回绝对路径
    const byName = new Map(recognized.map((r) => [r.file, r]));
    for (const name of images) {
      const r = byName.get(name) || { file: name, labels: [], error: '未识别' };
      const cls = classifyLabels(r.labels);
      results.push({ name, src: path.join(safeRoot, name), cls, error: r.error || null, labels: r.labels || [] });
    }
  }

  const groups = { animal: [], gem: [], other: [] };
  for (const r of results) groups[r.cls.key].push(r);

  const plan = [];
  const reasons = [];
  const namedGroups = [];

  for (const key of ['animal', 'gem', 'other']) {
    const items = groups[key];
    if (!items.length) continue;
    const folderName = FOLDERS[key];
    const dir = path.join(safeRoot, folderName);
    security.assertSafe(dir, { allowRootItself: true });
    if (!fs.existsSync(dir)) {
      plan.push({ action: 'create_dir', path: dir, reason: `按图片内容分类：新建「${folderName}」文件夹` });
      reasons.push(`识别到 ${items.length} 张图片属于「${folderName}」，建立对应文件夹`);
    }
    for (const it of items) {
      const dst = path.join(dir, it.name);
      security.assertSafe(dst, { allowRootItself: true });
      plan.push({ action: 'move', src: it.src, dst, reason: `画面识别为「${folderName}」（依据 ${it.cls.label || '无明确标签'}），归入对应文件夹，文件名保持不变` });
    }
    namedGroups.push({ name: folderName, key, count: items.length, files: items.map((x) => x.name) });
  }

  const summary = results.length
    ? `本地识别 ${results.length} 张图片，按画面内容分为 ${namedGroups.length} 类：${namedGroups.map((g) => `「${g.name}」${g.count} 张`).join('、')}；文件名保持原样，可一键撤销`
    : '沙箱内没有可识别的图片，计划为空';

  const decisions = {
    codeDecides: [
      '调用 macOS 内置 Vision 框架在本地识别图片画面内容，不联网、不上传',
      '按动物 / 珠宝玉石 / 其他图片三类归纳识别标签',
      '只生成 create_dir 与 move，文件名一律保持原样，不删除任何文件'
    ],
    modelDecides: [
      '图片识别由系统本地视觉模型完成，全程离线，数据不出本机'
    ],
    stopWhen: [
      '所有分类与移动步骤执行完毕即结束，可一键撤销放回原位'
    ]
  };

  return {
    plan, summary, reasons, decisions,
    parsed: { text: String(instruction || ''), imageClassify: true, target: null, filter: null, renameByContent: false, deleteRequested: false },
    imageClassify: { groups: namedGroups, total: results.length, details: results.map((r) => ({ name: r.name, folder: FOLDERS[r.cls.key], label: r.cls.label, score: r.cls.score, error: r.error })) }
  };
}

module.exports = { buildImageClassifyPlan, classifyLabels, runClassifier, classifierBin, FOLDERS, IMAGE_EXT };
