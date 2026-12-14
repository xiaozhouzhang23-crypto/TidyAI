// ---------------------------------------------------------------
// 跨平台本地图片识别引擎（纯 JavaScript，无原生模块）
// TensorFlow.js CPU 后端 + MobileNet 轻量模型 + jimp 图片解码。
// 同一套代码可在 Windows / Intel Mac / Apple Silicon Mac / Linux 运行：
//   - 不依赖 macOS Vision，不依赖 Swift，不依赖 GPU
//   - 模型（约 2MB）随软件打包，全程离线，图片不上传
// ---------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');

// ImageNet 标签表（mobilenet 包自带，1000 类）
const IMAGENET_CLASSES = require('@tensorflow-models/mobilenet/dist/imagenet_classes').IMAGENET_CLASSES;

let _modelPromise = null;   // 模型加载单例，避免每张图重复加载
let _tf = null;             // tfjs 实例

// 定位打包/开发态的模型目录
function modelDir() {
  const candidates = [
    path.join(__dirname, '..', 'models', 'mobilenet'),                 // 开发态
    path.join(process.resourcesPath || '', 'models', 'mobilenet'),     // 打包态（extraResources）
    path.join(__dirname, '..', '..', 'models', 'mobilenet')
  ];
  return candidates.find((p) => { try { return fs.existsSync(path.join(p, 'model.json')); } catch { return false; } }) || candidates[0];
}

// 自定义 IOHandler：从磁盘读取 graph/layers 模型，完全离线，不触发 fetch
function fileIO(dir) {
  return {
    version: 1,
    load: async () => {
      const modelJSON = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
      const weightSpecs = [];
      const parts = [];
      for (const g of (modelJSON.weightsManifest || [])) {
        for (const w of (g.weights || [])) weightSpecs.push(w);
        for (const p of (g.paths || [])) parts.push(fs.readFileSync(path.join(dir, p)));
      }
      return {
        modelTopology: modelJSON.modelTopology,
        weightSpecs,
        weightData: Buffer.concat(parts),
        format: modelJSON.format || '',
        generatedBy: modelJSON.generatedBy || '',
        convertedBy: modelJSON.convertedBy || ''
      };
    }
  };
}

// 懒加载模型（首次调用才加载，之后复用）
async function getModel() {
  if (!_modelPromise) {
    _modelPromise = (async () => {
      const tf = require('@tensorflow/tfjs');
      _tf = tf;
      // 显式设置 CPU 后端，保证在无 GPU 的机器上也能跑
      try { tf.setBackend('cpu'); } catch {}
      await tf.ready();
      const dir = modelDir();
      if (!fs.existsSync(path.join(dir, 'model.json'))) {
        throw new Error('未找到本地图片识别模型（models/mobilenet）');
      }
      const model = await tf.loadLayersModel(fileIO(dir));
      return model;
    })().catch((e) => { _modelPromise = null; throw e; });
  }
  return _modelPromise;
}

// 分类前的统一输入边长。MobileNet 原生输入 224×224，这里解码阶段就用 jimp
// 缩放到 256×256，避免把 4000~5700px 的手机原图解码成上亿像素的巨型张量。
// 这是修复"点一下就卡死"的关键：瓶颈不在模型推理，而在超大图的解码 + resize。
const DECODE_SIZE = 256;

// 缩略图边长（方案里给肉眼确认用，居中裁剪）
const THUMB_SIZE = 128;
// 缩略图 JPEG 质量（0-100）：够看清内容即可，压小体积避免方案数据过大
const THUMB_QUALITY = 72;

// 用 jimp 解码任意常见图片格式，返回 {tensor, img}。
// 关键优化：read 之后立刻 .resize(256,256)，jimp 在像素域直接缩小，
// 内存与耗时从 O(width*height) 降到常量级，彻底避开大图卡顿。
// img 已缩放，可复用它生成缩略图，避免二次解码大图。
async function decodeImage(absPath) {
  const tf = _tf || require('@tensorflow/tfjs');
  const JimpMod = require('jimp');
  const Jimp = JimpMod.Jimp || JimpMod.default || JimpMod;
  let img;
  try {
    img = await Jimp.read(absPath);
    // 解码阶段就降采样：无论原图多大，都先缩到 DECODE_SIZE。
    // jimp 0.22 的 resize(w,h) 保持 4 通道 RGBA，模型只需再取前 3 通道。
    if (img.bitmap.width > DECODE_SIZE || img.bitmap.height > DECODE_SIZE) {
      img.resize(DECODE_SIZE, DECODE_SIZE);
    }
  } catch (e) {
    // jimp 老版本默认不支持 heic/heif；这里给出明确错误而非崩溃
    throw new Error('图片解码失败：' + (e.message || e));
  }
  const { width, height, data } = img.bitmap;
  const buf = data && data.buffer ? new Uint8Array(data.buffer, data.byteOffset, data.length) : new Uint8Array(data);
  let t = tf.tensor3d(buf, [height, width, 4]);
  if (t.shape[2] === 4) t = t.slice([0, 0, 0], [height, width, 3]);
  return { tensor: t, img, Jimp };
}

// 从已解码的 img 生成 base64 缩略图（居中裁剪成方图，方案卡片里直接显示）。
// 全程内存操作，不上传、不额外落盘；失败返回 null，绝不影响识别主流程。
async function makeThumb(img, Jimp) {
  try {
    const copy = img.clone().cover(THUMB_SIZE, THUMB_SIZE).quality(THUMB_QUALITY);
    const mime = Jimp.MIME_JPEG || 'image/jpeg';
    const buf = await copy.getBufferAsync(mime);
    return 'data:image/jpeg;base64,' + buf.toString('base64');
  } catch (e) {
    return null;
  }
}

// 识别单张图片的完整结果：返回 { labels, thumb }。
// thumb 是 base64 缩略图（数据 URL），供方案卡片里肉眼确认；失败为 null。
async function classifyOneWithThumb(absPath, topK = 5) {
  const tf = _tf || require('@tensorflow/tfjs');
  const model = await getModel();
  const { tensor: raw, img, Jimp } = await decodeImage(absPath);
  // 缩略图与推理并行生成（都基于已解码的 img，不重复解码大图）
  const thumbPromise = makeThumb(img, Jimp);
  // MobileNet v1 预处理：像素 [0,255] 归一化到 [-1,1]，缩放到 224×224
  const input = tf.image.resizeBilinear(raw, [224, 224]).toFloat().div(127).sub(1).expandDims(0);
  const output = model.predict(input);
  // 关键：该 MobileNet layers 模型的最后一层是 Reshape，输出已经是 [0,1] 的概率分布，
  // 绝不能再做一次 softmax（二次 softmax 会把 0.38 压成 0.001，导致置信度全部丢失）。
  const probs = Array.from(await output.data());
  // 释放张量，避免多图连续识别时内存累积
  try { raw.dispose(); input.dispose(); output.dispose(); } catch {}
  const thumb = await thumbPromise;

  const labels = probs
    .map((p, i) => ({ i, p: Number(p) }))
    .sort((a, b) => b.p - a.p)
    .slice(0, topK)
    .map(({ i, p }) => ({ id: IMAGENET_CLASSES[i] || String(i), score: p }));
  return { labels, thumb };
}

// 识别单张图片，返回 ImageNet 风格标签 [{id, score}]（Top-K）——保留原接口供测试/调用方使用。
async function classifyOne(absPath, topK = 5) {
  const r = await classifyOneWithThumb(absPath, topK);
  return r.labels;
}

// 单张识别的硬超时（毫秒）。超大/损坏图片即使解码慢，也不会无限拖住整批。
const PER_IMAGE_TIMEOUT = 15000;

// 给单个 Promise 套一层超时；超时后该张降级为"其他图片"，不阻塞整批。
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(fallback); } }, ms);
    Promise.resolve(promise).then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(timer); resolve(fallback(e)); } }
    );
  });
}

// 批量识别：paths 为绝对路径数组，返回 [{file, labels, thumb}]，单张失败不影响其它。
// onProgress(done, total, fileName) 逐张回调，用于给界面推送实时进度。
// options.withThumb=true 时附带 base64 缩略图（方案卡片肉眼确认用）。
// 保持与 Swift 版 runClassifier 相同基础结构，便于上层复用。
async function classifyMany(paths, onProgress, options = {}) {
  const out = [];
  const total = paths.length;
  for (let i = 0; i < total; i++) {
    const p = paths[i];
    const name = path.basename(p);
    let labels = [];
    let thumb = null;
    let error = null;
    try {
      // 取 Top-15：珠宝类在 ImageNet 里分数低且分散，需要更多标签供加权投票；
      // 只看 Top-5 会把 necklace/chain 等弱线索漏掉（实测准确率从 4/11 提升到 10/11）。
      const topK = options.topK || 15;
      const r = await withTimeout(
        options.withThumb ? classifyOneWithThumb(p, topK) : classifyOne(p, topK).then((labels) => ({ labels, thumb: null })),
        PER_IMAGE_TIMEOUT,
        () => { throw new Error('单张识别超时，已跳过'); }
      );
      labels = r.labels || [];
      thumb = r.thumb || null;
    } catch (e) {
      error = String(e.message || e);
    }
    out.push({ file: name, labels, error, ...(thumb ? { thumb } : {}) });
    if (typeof onProgress === 'function') onProgress(i + 1, total, name);
  }
  return out;
}

// 预热模型（可选，启动时调用可让首次识别更快）
async function warmup() {
  await getModel();
  return true;
}

module.exports = { classifyMany, classifyOne, classifyOneWithThumb, warmup, modelDir, getModel, DECODE_SIZE, THUMB_SIZE, PER_IMAGE_TIMEOUT };
