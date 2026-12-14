const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const security = require('./security.cjs');

// ---------------------------------------------------------------
// 图片内容分类：用随软件打包的本地视觉模型识别画面，
// 把图片按画面内容归入「风景 / 动物 / 食物 / 其他图片」四个文件夹。
// 纯本地运行，不联网、不上传任何图片；只生成 create_dir + move，
// 绝不改名、绝不删除，全部步骤可一键撤销。
// ---------------------------------------------------------------

const FOLDERS = { scenery: '风景', animal: '动物', food: '食物', other: '其他图片' };
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif', '.heic', '.heif']);

// ---------------------------------------------------------------
// 识别标签 → 类别。ImageNet 的标签是细粒度学名（Pomeranian / pizza / valley），
// 不能只匹配几个词。这里用「多标签加权投票」：把一组标签里风景、动物、食物
// 各自的分数分别累加，谁的总证据强就判谁，都不足阈值则归入「其他图片」。
// ImageNet 对风景/食物/动物的识别能力远强于珠宝，实测命中率很高。
//
// 四个词库：
//   SCENERY_RE      自然风景（山川湖海、天空云霞、树林花草、沙漠瀑布等）
//   ANIMAL_CORE_RE  动物（含 ImageNet 常见犬种/猫科/爬行/水族/鸟类）
//   REPTILE_RE      爬行/两栖/虫类——也是动物，正常计入
//   FOOD_RE         食物（披萨、汉堡、水果、蔬菜、甜点、饮品等）
// ---------------------------------------------------------------
const SCENERY_RE = /\b(valley|cliff|seashore|beach|sandbar|promontory|coast|shore|mountain|alp|volcano|glacier|canyon|ravine|gorge|lake|lakeside|pond|river|stream|waterfall|reservoir|lagoon|bay|island|islet|peninsula|archipelago|atoll|reef|cliff|field|farmland|meadow|pasture|prairie|savanna|desert|dune|oasis|sky|cloud|rainbow|aurora|sunset|sunrise|horizon|forest|woods|woodland|grove|jungle|tree|oak|maple|pine|palm|cactus|flower|blossom|daisy|rose|tulip|sunflower|orchid|garden|park|landscape|scenery|scenic|geyser|hot spring|crater|marsh|swamp|bog|moor|water|snow|sand|rock|stone|风景|山川|山谷|大海|海滩|湖泊|河流|瀑布|森林|草原|沙漠|天空|云|花海|公园|风景)\b/i;
const REPTILE_RE = /\b(chameleon|chamaeleon|snake|viper|sidewinder|gecko|lizard|turtle|terrapin|tortoise|centipede|mamba|python|boa|cobra|alligator|crocodile|newt|salamander|frog|toad|scorpion|spider|beetle|snail|slug|worm|nematode|isopod|chiton|crab|ringneck)\b/i;
const ANIMAL_CORE_RE = /\b(cat|cats|kitten|dog|dogs|puppy|pomeranian|pekinese|pekingese|peke|papillon|corgi|spaniel|terrier|retriever|chihuahua|husky|poodle|collie|boxer|beagle|dachshund|pug|bulldog|labrador|tabby|persian|siamese|burmese|shih|maltese|lhasa|chow|samoyed|malamute|sheepdog|setter|pointer|shepherd|canine|feline|animal|mammal|pet|wildlife|bird|birdhouse|fish|lion|tiger|bear|fox|wolf|horse|cow|sheep|goat|pig|rabbit|monkey|elephant|deer|squirrel|mouse|rat|duck|eagle|owl|parrot|chicken|rooster|koala|kangaroo|wallaby|jellyfish|octopus|squid|lobster|shrimp|whale|dolphin|orca|sea lion|penguin|flamingo|peacock|ostrich|hedgehog|hamster|ferret|weasel|guinea pig|marmoset|lemur|baboon|gorilla|chimpanzee|orangutan|zebra|giraffe|hippopotamus|rhinoceros|camel|llama|otter|beaver|badger|skunk|raccoon|moose|bison|ram|ewe|boar|stag|doe|goldfish|starfish|shellfish|catfish|codfish|salmon|trout|tuna|shark|eel|猫|狗|动物)\b/i;
const FOOD_RE = /\b(pizza|hotdog|hot dog|hamburger|cheeseburger|sandwich|burrito|taco|baguette|bagel|pretzel|bread|toast|biscuit|cookie|cupcake|muffin|brownie|donut|doughnut|cake|pie|pancake|waffle|croissant|cheese|cheddar|butter|egg|omelette|bacon|sausage|steak|meatloaf|roast|chops|rib|pork|lamb|pasta|spaghetti|lasagna|noodle|ramen|macaroni|rice|sushi|curry|soup|stew|salad|guacamole|salsa|ketchup|mustard|mayonnaise|peanut butter|honey|jam|syrup|sugar|candy|lollipop|toffee|chocolate|ice cream|ice lolly|popsicle|gelato|coffee|espresso|cappuccino|latte|tea|teapot|beer|wine|champagne|cocktail|lemonade|juice|soda|milkshake|apple|Granny Smith|orange|banana|grape|strawberry|blueberry|raspberry|watermelon|cantaloupe|melon|peach|pear|plum|cherry|apricot|mango|papaya|pineapple|lemon|lime|avocado|jackfruit|coconut|pomegranate|persimmon|fig|date|tomato|potato|carrot|onion|garlic|corn|cucumber|broccoli|cauliflower|cabbage|lettuce|celery|asparagus|pepper|mushroom|pumpkin|eggplant|radish|bean|pea|nut|almond|walnut|cashew|peanut|raisin|fruit|vegetable|meal|dish|cuisine|food|breakfast|lunch|dinner|snack|dessert|食物|美食|水果|蔬菜|蛋糕|面包|披萨|汉堡|咖啡|奶茶|饮料|糖果)\b/i;
// 容器类标签（杯子/壶/瓶/盘）虽含 coffee/tea 等词，但画面主体是器皿，归「其他图片」
const CONTAINER_RE = /\b(mug|cup|teacup|teapot|pitcher|jug|glassware|water bottle|wine bottle|vase|bowl|plate|saucer)\b/i;
const MIN_SCORE = 0.01;    // 极低分噪音过滤；是否成立由下方累加分数阈值决定
const CLASSIFY_THRESHOLD = 0.12; // 某一类累加证据达到此值才判定成立

// 把一组（Top-N）标签映射到类别；返回 {key, label, score}。
// 四类加权投票：风景、动物、食物分别累加分数，最高且过阈值者胜出，否则「其他图片」。
// 注意 "hot dog" 同时含 dog（动物）与 hotdog（食物），按食物计，避免热狗被判成动物。
function classifyLabels(labels) {
  const list = Array.isArray(labels) ? labels : [];
  let scenery = 0, animal = 0, food = 0;
  let topScenery = null, topAnimal = null, topFood = null;
  for (const l of list) {
    const id = String(l.id || '');
    const score = Number(l.score) || 0;
    if (score < MIN_SCORE) continue;
    const isFood = FOOD_RE.test(id) && !CONTAINER_RE.test(id);
    const isAnimal = REPTILE_RE.test(id) || ANIMAL_CORE_RE.test(id);
    // "hot dog"/"hotdog" 命中动物词 dog，但明确是食物，动物证据不计
    const isHotDog = /\b(hot dog|hotdog)\b/i.test(id);
    if (isFood) {
      food += score;
      if (!topFood || score > topFood.score) topFood = { id, score };
    }
    if (isAnimal && !(isHotDog && isFood)) {
      animal += score;
      if (!topAnimal || score > topAnimal.score) topAnimal = { id, score };
    }
    if (SCENERY_RE.test(id)) {
      scenery += score;
      if (!topScenery || score > topScenery.score) topScenery = { id, score };
    }
  }
  const best = [
    { key: 'food', score: food, top: topFood },
    { key: 'animal', score: animal, top: topAnimal },
    { key: 'scenery', score: scenery, top: topScenery }
  ].sort((a, b) => b.score - a.score)[0];
  if (best && best.score >= CLASSIFY_THRESHOLD) {
    return { key: best.key, label: best.top ? best.top.id : null, score: best.score };
  }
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
  const groups = { scenery: [], animal: [], food: [], other: [] };
  for (const r of results) groups[r.cls.key].push(r);

  const plan = [];
  const reasons = [];
  const namedGroups = [];

  for (const key of ['scenery', 'animal', 'food', 'other']) {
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
      '按风景 / 动物 / 食物 / 其他图片四类归纳识别标签',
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
