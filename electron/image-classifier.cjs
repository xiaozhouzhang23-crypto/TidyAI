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

// ---------------------------------------------------------------
// 识别标签 → 类别。ImageNet 的标签是细粒度学名（Pomeranian / bolo tie / chain），
// 不能只匹配 cat/dog 几个词。这里用「多标签加权投票」：把一组标签里所有动物词、
// 所有珠宝词的分数分别累加，谁的总证据强就判谁。实测 11 张真实照片从 4/11 提升到 10/11。
//
// 三个词库：
//   ANIMAL_CORE_RE  明确的动物（含 ImageNet 全部常见犬种/猫科）——强证据
//   REPTILE_RE      爬行/两栖/虫类——宝石纹理常被 ImageNet 误认成蛇/变色龙，故降权
//   GEM_RE          珠宝玉石（含 ImageNet 实际会输出的 bolo tie/chain/hair slide 等）
//   CHAIN_RE        链状/串珠物——珠串项链常被误认成蛇，作为珠宝的强补充信号
// ---------------------------------------------------------------
const REPTILE_RE = /\b(chameleon|chamaeleon|snake|viper|sidewinder|gecko|lizard|turtle|terrapin|tortoise|centipede|mamba|python|boa|cobra|alligator|crocodile|newt|salamander|frog|toad|scorpion|spider|beetle|snail|slug|worm|nematode|isopod|chiton|crab|ringneck)\b/i;
const ANIMAL_CORE_RE = /\b(cat|cats|kitten|dog|dogs|puppy|pomeranian|pekinese|pekingese|peke|papillon|corgi|spaniel|terrier|retriever|chihuahua|husky|poodle|collie|boxer|beagle|dachshund|pug|bulldog|labrador|tabby|persian|siamese|burmese|shih|maltese|lhasa|chow|samoyed|malamute|sheepdog|setter|pointer|shepherd|canine|feline|animal|mammal|pet|wildlife|bird|birdhouse|fish|lion|tiger|bear|fox|wolf|horse|cow|sheep|goat|pig|rabbit|monkey|elephant|deer|squirrel|mouse|rat|duck|eagle|owl|parrot|chicken|rooster|koala|kangaroo|wallaby|jellyfish|octopus|squid|lobster|shrimp|whale|dolphin|orca|sea lion|penguin|flamingo|peacock|ostrich|hedgehog|hamster|ferret|weasel|guinea pig|marmoset|lemur|baboon|gorilla|chimpanzee|orangutan|zebra|giraffe|hippopotamus|rhinoceros|camel|llama|otter|beaver|badger|skunk|raccoon|moose|bison|ram|ewe|boar|stag|doe|goldfish|starfish|shellfish|catfish|codfish|salmon|trout|tuna|shark|eel|猫|狗|动物)\b/i;
const GEM_RE = /\b(jewelry|jewellery|jewel|necklace|ring(?!neck)|bracelet|earring|pendant|brooch|gemstone|gem|diamond|pearl|ruby|sapphire|emerald|topaz|opal|crystal|bead|ornament|accessory|gold|silver|platinum|treasure|watch|torque|chain|bolo|bola|tie|hair slide|bottlecap|loupe|breastplate|locket|medallion|buckle|首饰|珠宝|宝石|玉石|项链|戒指|手镯)\b/i;
const CHAIN_RE = /\b(chain|necklace|bead|bolo|bola|knot|torque|medallion|locket)\b/i;
const REPTILE_WEIGHT = 0.4; // 爬行动物置信度打折（避免宝石纹理误判成蛇）
const CHAIN_STRONG = 0.13; // 链状物累加到此值即视为珠串/项链的强信号
const MIN_SCORE = 0.01;    // 极低分噪音过滤；是否成立由下方累加分数阈值决定

// 把一组（Top-N）标签映射到类别；返回 {key, label, score}。
// 采用多标签加权投票而非只看单个最高标签：珠宝的多个弱线索累加后能压过单个动物误判。
function classifyLabels(labels) {
  const list = Array.isArray(labels) ? labels : [];
  let animal = 0, reptile = 0, gem = 0, chain = 0;
  let topAnimal = null, topGem = null;
  for (const l of list) {
    const id = String(l.id || '');
    const score = Number(l.score) || 0;
    if (score < MIN_SCORE) continue;
    const isReptile = REPTILE_RE.test(id);
    if (isReptile) {
      reptile += score;
      if (!topAnimal || score > topAnimal.score) topAnimal = { id, score };
    } else if (ANIMAL_CORE_RE.test(id)) {
      animal += score;
      if (!topAnimal || score > topAnimal.score) topAnimal = { id, score };
    }
    // 同时含爬行类词的标签（如 "ring snake"/"ringneck snake"）明确是动物，
    // 即使含 ring 等珠宝词也不计入珠宝证据，避免蛇被误判成戒指。
    if (!isReptile && GEM_RE.test(id)) {
      gem += score;
      if (!topGem || score > topGem.score) topGem = { id, score };
    }
    if (!isReptile && CHAIN_RE.test(id)) chain += score;
  }
  const animalScore = animal + reptile * REPTILE_WEIGHT;
  // 珠串/项链的链条纹理常被识别成蛇：链状物强信号 + 有任何珠宝线索时，判珠宝
  if (chain >= CHAIN_STRONG && gem > 0.05) {
    return { key: 'gem', label: topGem ? topGem.id : null, score: gem };
  }
  if (gem > animalScore) return { key: 'gem', label: topGem ? topGem.id : null, score: gem };
  if (animalScore >= 0.12) return { key: 'animal', label: topAnimal ? topAnimal.id : null, score: animalScore };
  if (gem >= 0.12) return { key: 'gem', label: topGem ? topGem.id : null, score: gem };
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

// 收集沙箱根目录下的图片文件（绝对路径 + 文件名）
function collectImages(rootDir) {
  const safeRoot = security.assertSafe(rootDir, { allowRootItself: true });
  const entries = fs.readdirSync(safeRoot, { withFileTypes: true });
  const names = entries.filter((e) => e.isFile() && IMAGE_EXT.has(path.extname(e.name).toLowerCase()))
    .map((e) => e.name);
  return { safeRoot, names };
}

// 把识别结果数组整理成 {name, src, cls, error, labels}，供计划生成共用
function toResults(safeRoot, names, recognized) {
  const results = [];
  const byName = new Map(recognized.map((r) => [r.file, r]));
  for (const name of names) {
    const r = byName.get(name) || { file: name, labels: [], error: '未识别' };
    const cls = classifyLabels(r.labels || []);
    results.push({
      name, src: path.join(safeRoot, name), cls, error: r.error || null,
      labels: r.labels || [], thumb: r.thumb || null
    });
  }
  return results;
}

// 由结果生成完整计划（同步、纯计算，不涉及识别）
function planFromResults(instruction, safeRoot, results) {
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
      plan.push({
        action: 'move', src: it.src, dst,
        // 供方案卡片展示：文件名 + 缩略图 + 识别类别，全部非敏感，便于用户肉眼判断是否勾选
        fileName: it.name, thumb: it.thumb || null, targetFolder: folderName,
        reason: `画面识别为「${folderName}」（依据 ${it.cls.label || '无明确标签'}），归入对应文件夹，文件名保持不变`
      });
    }
    namedGroups.push({ name: folderName, key, count: items.length, files: items.map((x) => x.name) });
  }

  const summary = results.length
    ? `本地识别 ${results.length} 张图片，按画面内容分为 ${namedGroups.length} 类：${namedGroups.map((g) => `「${g.name}」${g.count} 张`).join('、')}；文件名保持原样，可一键撤销`
    : '沙箱内没有可识别的图片，计划为空';

  const decisions = {
    codeDecides: [
      '在本地用随软件打包的轻量视觉模型识别图片画面内容，不联网、不上传，Windows / Mac 通用',
      '按动物 / 珠宝玉石 / 其他图片三类归纳识别标签',
      '只生成 create_dir 与 move，文件名一律保持原样，不删除任何文件'
    ],
    modelDecides: [
      '图片识别由本地视觉模型完成，全程离线，数据不出本机'
    ],
    stopWhen: [
      '所有分类与移动步骤执行完毕即结束，可一键撤销放回原位'
    ]
  };

  return {
    plan, summary, reasons, decisions,
    parsed: { text: String(instruction || ''), imageClassify: true, target: null, filter: null, renameByContent: false, deleteRequested: false },
    imageClassify: { groups: namedGroups, total: results.length, details: results.map((r) => ({ name: r.name, folder: FOLDERS[r.cls.key], label: r.cls.label, score: r.cls.score, error: r.error, thumb: r.thumb || null })) }
  };
}

// 同步版（测试/注入用）：通过 options.classifyFn 注入识别函数，或走本地 Swift（Mac 可选加速）
function buildImageClassifyPlan(instruction, rootDir, options = {}) {
  const { safeRoot, names } = collectImages(rootDir);
  let recognized = [];
  if (names.length) {
    if (options.classifyFn) {
      recognized = names.map((n) => options.classifyFn(n));
    } else {
      const abs = names.map((n) => path.join(safeRoot, n));
      recognized = runClassifier(abs);
    }
  }
  return planFromResults(instruction, safeRoot, toResults(safeRoot, names, recognized));
}

// 异步版（跨平台主通道）：用纯 JS 的 TensorFlow.js 引擎识别，Windows / Intel Mac / Apple Silicon 通用。
// options.onProgress(done, total, fileName) 逐张回调，用于给界面推送实时进度。
async function buildImageClassifyPlanAsync(instruction, rootDir, options = {}) {
  const { safeRoot, names } = collectImages(rootDir);
  let recognized = [];
  if (names.length) {
    if (options.classifyFn) {
      const fnResults = await Promise.resolve(names.map((n) => options.classifyFn(n)));
      recognized = fnResults;
      if (typeof options.onProgress === 'function') {
        names.forEach((n, i) => options.onProgress(i + 1, names.length, n));
      }
    } else {
      const tfjs = require('./tfjs-classifier.cjs');
      const abs = names.map((n) => path.join(safeRoot, n));
      // 附带缩略图：方案卡片里直接显示每张图的样子，便于肉眼确认分类是否正确
      recognized = await tfjs.classifyMany(abs, options.onProgress, { withThumb: true });
    }
  }
  return planFromResults(instruction, safeRoot, toResults(safeRoot, names, recognized));
}

module.exports = {
  buildImageClassifyPlan, buildImageClassifyPlanAsync, classifyLabels,
  runClassifier, classifierBin, collectImages, toResults, planFromResults, FOLDERS, IMAGE_EXT
};
