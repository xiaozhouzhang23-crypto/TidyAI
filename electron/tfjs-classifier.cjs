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

// 用 jimp 解码任意常见图片格式为 RGB 像素张量
async function decodeToTensor(absPath) {
  const tf = _tf || require('@tensorflow/tfjs');
  const JimpMod = require('jimp');
  const Jimp = JimpMod.Jimp || JimpMod.default || JimpMod;
  let img;
  try {
    img = await Jimp.read(absPath);
  } catch (e) {
    // jimp 老版本默认不支持 heic/heif；这里给出明确错误而非崩溃
    throw new Error('图片解码失败：' + (e.message || e));
  }
  const { width, height, data } = img.bitmap;
  const buf = data && data.buffer ? new Uint8Array(data.buffer, data.byteOffset, data.length) : new Uint8Array(data);
  let t = tf.tensor3d(buf, [height, width, 4]);
  if (t.shape[2] === 4) t = t.slice([0, 0, 0], [height, width, 3]);
  return t;
}

// 识别单张图片，返回 ImageNet 风格标签 [{id, score}]（Top-K）
async function classifyOne(absPath, topK = 5) {
  const tf = _tf || require('@tensorflow/tfjs');
  const model = await getModel();
  const raw = await decodeToTensor(absPath);
  // MobileNet v1 预处理：像素 [0,255] 归一化到 [-1,1]，缩放到 224×224
  const input = tf.image.resizeBilinear(raw, [224, 224]).toFloat().div(127).sub(1).expandDims(0);
  const output = model.predict(input);
  // 关键：该 MobileNet layers 模型的最后一层是 Reshape，输出已经是 [0,1] 的概率分布，
  // 绝不能再做一次 softmax（二次 softmax 会把 0.38 压成 0.001，导致置信度全部丢失）。
  const probs = Array.from(await output.data());
  // 释放张量，避免多图连续识别时内存累积
  try { raw.dispose(); input.dispose(); output.dispose(); } catch {}

  return probs
    .map((p, i) => ({ i, p: Number(p) }))
    .sort((a, b) => b.p - a.p)
    .slice(0, topK)
    .map(({ i, p }) => ({ id: IMAGENET_CLASSES[i] || String(i), score: p }));
}

// 批量识别：paths 为绝对路径数组，返回 [{file, labels}]，单张失败不影响其它
// 保持与 Swift 版 runClassifier 相同返回结构，便于上层复用
async function classifyMany(paths) {
  const out = [];
  for (const p of paths) {
    try {
      const labels = await classifyOne(p);
      out.push({ file: path.basename(p), labels, error: null });
    } catch (e) {
      out.push({ file: path.basename(p), labels: [], error: String(e.message || e) });
    }
  }
  return out;
}

// 预热模型（可选，启动时调用可让首次识别更快）
async function warmup() {
  await getModel();
  return true;
}

module.exports = { classifyMany, classifyOne, warmup, modelDir, getModel };
