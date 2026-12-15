// ---------------------------------------------------------------
// 文档文本提取：真正解析 docx / pptx / xlsx / pdf 的内容，供「按内容重命名、
// 按内容理解课程、读内容建文件夹」等 AI 语义能力使用。
// 旧实现是 readSync + utf8，读到的是 docx/pptx 的 zip 二进制头，语义识别全部失效。
//
// 依赖：yauzl（项目已有，用于解压 Office 的 zip 容器）、pdf-parse（本轮新增）。
// 全部本地解析，不联网、不上传，符合隐私声明。
// ---------------------------------------------------------------
const fs = require('node:fs');
const path = require('node:path');
const yauzl = require('yauzl');

const MAX_BYTES = 64 * 1024; // 只取开头一段即可覆盖标题/署名/学期等语义要素

function stripXml(xml) {
  return String(xml || '')
    .replace(/<w:tab[^>]*\/>/g, ' ')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// 从 zip 容器中读取匹配的成员文本（Office 2007+ 的 docx/pptx/xlsx 都是 zip）
function readZipText(file, patterns) {
  return new Promise((resolve) => {
    let out = '';
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err || !zip) return resolve('');
      zip.on('error', () => resolve(''));
      zip.on('end', () => resolve(out.slice(0, MAX_BYTES)));
      zip.readEntry();
      zip.on('entry', (entry) => {
        const matched = patterns.some((re) => re.test(entry.fileName));
        if (!matched || /\/_rels\//.test(entry.fileName) || entry.fileName.endsWith('/')) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (e2, rs) => {
          if (e2 || !rs) { zip.readEntry(); return; }
          const chunks = [];
          let size = 0;
          rs.on('data', (d) => {
            if (size < MAX_BYTES) { chunks.push(d); size += d.length; }
          });
          rs.on('error', () => zip.readEntry());
          rs.on('end', () => {
            out += stripXml(Buffer.concat(chunks).toString('utf8')) + '\n';
            zip.readEntry();
          });
        });
      });
    });
  });
}

async function readPdfText(file) {
  try {
    const pdf = require('pdf-parse');
    const data = await pdf(fs.readFileSync(file));
    return String(data.text || '').slice(0, MAX_BYTES);
  } catch {
    return '';
  }
}

// 统一入口：ASCII 文本直接读，Office 走 zip 解析，PDF 走 pdf-parse。
// 任何失败都返回空串——语义能力会退化为「仅凭文件名」，但绝不让主流程崩溃。
async function extractTextAsync(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  try {
    if (ext === '.docx') return await readZipText(file, [/^word\/document\.xml$/]);
    if (ext === '.pptx') return await readZipText(file, [/^ppt\/slides\/slide\d+\.xml$/]);
    if (ext === '.xlsx') return await readZipText(file, [/^xl\/sharedStrings\.xml$/]);
    if (ext === '.pdf') return await readPdfText(file);
    // txt/md/csv/html 等纯文本
    if (['.txt', '.md', '.csv', '.log', '.json', '.html', '.htm', '.xml'].includes(ext)) {
      return fs.readFileSync(file, 'utf8').slice(0, MAX_BYTES);
    }
    return '';
  } catch {
    return '';
  }
}

module.exports = { extractTextAsync, stripXml };
