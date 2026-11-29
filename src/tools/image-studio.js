import {
  actions, box, button, check, chosenFiles, el, field, fileInput, input, makeStatus, note, readableSize, row, saveBlob, select, task,
} from '../ui.js';
import { canvasAt, canvasBlob, processGif, zipBlobs } from './media.js';

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const formatOptions = [['keep', '保持原格式'], ['image/jpeg', 'JPEG'], ['image/webp', 'WebP'], ['image/png', 'PNG']];
const previewLimit = 1400;
const baseName = (file) => file.name.replace(/\.[^.]+$/u, '');
const sourceType = (file) => extensions[file?.type] ? file.type : 'image/png';

// ---------- 编码 ----------

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function pngChunk(type, data) {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) crc = crcTable[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return chunk;
}

/** 减色量化后以 8 位索引色 PNG 输出，类似 TinyPNG 的有损压缩。 */
async function quantizedPng(canvas, colors) {
  const { width, height } = canvas;
  const { data } = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height);
  let transparent = false;
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) { transparent = true; break; }
  const { quantize, applyPalette } = await import('gifenc');
  const format = transparent ? 'rgba4444' : 'rgb565';
  const palette = quantize(data, colors, { format, clearAlpha: false });
  const indices = applyPalette(data, palette, format);
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) raw.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  const { zlibSync } = await import('fflate');
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 3, 0, 0, 0], 8);
  const plte = new Uint8Array(palette.length * 3);
  palette.forEach(([r, g, b], index) => plte.set([r, g, b], index * 3));
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header), pngChunk('PLTE', plte)];
  if (transparent) {
    const alpha = palette.map((entry) => entry[3] ?? 255);
    while (alpha.length && alpha.at(-1) === 255) alpha.pop();
    if (alpha.length) parts.push(pngChunk('tRNS', Uint8Array.from(alpha)));
  }
  parts.push(pngChunk('IDAT', zlibSync(raw, { level: 9 })), pngChunk('IEND', new Uint8Array()));
  return new Blob(parts, { type: 'image/png' });
}

export async function encodeCanvas(canvas, mime, quality = .85, colors = 0) {
  if (mime === 'image/png') return colors ? quantizedPng(canvas, colors) : canvasBlob(canvas, 'image/png');
  let source = canvas;
  if (mime === 'image/jpeg') {
    source = canvasAt(canvas.width, canvas.height);
    const context = source.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, source.width, source.height);
    context.drawImage(canvas, 0, 0);
  }
  return canvasBlob(source, mime, quality);
}

// ---------- 通用控件 ----------

function slider(min, max, value, step = 1, unit = '') {
  const range = input({ type: 'range', min, max, step, value });
  const output = el('output', { class: 'range-value' });
  const paint = () => { output.textContent = `${range.value}${unit}`; };
  range.addEventListener('input', paint);
  paint();
  return {
    node: el('div', { class: 'range-field' }, range, output), input: range,
    get value() { return Number(range.value); },
    set value(next) { range.value = String(next); paint(); },
  };
}

function outputControls(initial = 'keep', pngColors = '0') {
  const format = select(formatOptions);
  format.value = initial;
  const quality = slider(10, 100, 82, 1, '%');
  const colors = select([['0', '无损（不减色）'], ['256', '有损 · 256 色'], ['128', '有损 · 128 色'], ['64', '有损 · 64 色'], ['32', '有损 · 32 色'], ['16', '有损 · 16 色']]);
  colors.value = pngColors;
  const qualityField = field('压缩质量', quality.node, '数值越低，文件越小，画质越差。');
  const colorsField = field('PNG 压缩方式', colors, '减少颜色数量可让 PNG 缩小 50%–80%，透明背景会保留。');
  let source = 'image/png';
  const mime = () => format.value === 'keep' ? source : format.value;
  const refresh = () => {
    qualityField.hidden = mime() === 'image/png';
    colorsField.hidden = mime() !== 'image/png';
  };
  format.addEventListener('change', refresh);
  refresh();
  return {
    node: [field('输出格式', format), qualityField, colorsField],
    mime, quality, colors, format,
    setSource(file) { source = sourceType(file); refresh(); },
    encode: (canvas, mimeType = mime(), q = quality.value) => encodeCanvas(canvas, mimeType, q / 100, Number(colors.value)),
    extension: (mimeType = mime()) => extensions[mimeType],
  };
}

async function loadBitmaps(files) {
  const full = [];
  try {
    for (const file of files) full.push(await createImageBitmap(file));
  } catch (error) {
    full.forEach((bitmap) => bitmap.close());
    throw new Error('无法读取图片，请确认文件是 JPG、PNG、WebP、GIF、BMP 等常见格式。', { cause: error });
  }
  const largest = Math.max(...full.map((bitmap) => Math.max(bitmap.width, bitmap.height)));
  const scale = Math.min(1, previewLimit / largest);
  const preview = scale < 1 ? await Promise.all(full.map((bitmap) => createImageBitmap(bitmap, {
    resizeWidth: Math.max(1, Math.round(bitmap.width * scale)), resizeHeight: Math.max(1, Math.round(bitmap.height * scale)), resizeQuality: 'high',
  }))) : full;
  return { full, preview, scale, release() { new Set([...full, ...preview]).forEach((bitmap) => bitmap.close()); } };
}

function previewPane(empty = '选择图片后，这里会实时显示处理效果。') {
  const holder = el('div', { class: 'studio-preview' }, el('p', { class: 'studio-empty' }, empty));
  const info = el('p', { class: 'hint studio-info' });
  return {
    node: el('section', { class: 'studio-stage' }, holder, info), holder, info,
    show(canvas) { canvas.classList.add('studio-canvas'); holder.replaceChildren(canvas); },
    clear() { holder.replaceChildren(el('p', { class: 'studio-empty' }, empty)); info.textContent = ''; },
  };
}

function layout(settings, stage) {
  return el('div', { class: 'studio-layout' }, el('div', { class: 'studio-settings' }, settings), stage);
}

/**
 * 统一的“选择图片 → 实时预览 → 导出原图分辨率”工作台。
 * render(images, scale) 返回画布；scale 是预览缩放比例，像素类参数需要乘以它。
 */
function studio({ multiple = false, minFiles = 1, controls, render, output, suffix, describe }) {
  const files = fileInput('image', multiple);
  const status = makeStatus();
  const stage = previewPane();
  let images;
  let picked = [];
  let frame = 0;
  const refresh = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!images) return;
      try {
        const canvas = render(images.preview, images.scale);
        stage.show(canvas);
        const width = Math.round(canvas.width / images.scale);
        const height = Math.round(canvas.height / images.scale);
        stage.info.textContent = `${describe?.(images.full) ?? `原图 ${images.full[0].width} × ${images.full[0].height}`} · 输出 ${width} × ${height} 像素`;
        status.set();
      } catch (error) {
        status.set(error.message, 'error');
      }
    });
  };
  files.node.addEventListener('change', task(status, async () => {
    images?.release();
    images = null;
    stage.clear();
    picked = await files.readFiles();
    if (!picked.length) return;
    if (picked.length < minFiles) throw new Error(`请至少选择 ${minFiles} 张图片。`);
    images = await loadBitmaps(picked);
    output.setSource(picked[0]);
    refresh();
    status.set();
  }, '正在读取图片…'));
  const panel = box(layout([
    field(multiple ? '选择图片（可多选）' : '选择图片', files.node), ...controls, ...output.node,
    actions(button('导出并保存', task(status, async () => {
      if (!images) await chosenFiles(files);
      if (picked.length < minFiles) throw new Error(`请至少选择 ${minFiles} 张图片。`);
      const canvas = render(images.full, 1);
      const blob = await output.encode(canvas);
      await saveBlob(blob, `${baseName(picked[0])}-${suffix}.${output.extension()}`, status);
      status.set(`${status.node.textContent} · ${canvas.width} × ${canvas.height} · ${readableSize(blob.size)}`.replace(/^ · /u, ''), 'success');
    }, '正在生成原图分辨率结果…'), 'primary', 'Download')), status.node,
  ], stage.node));
  panel.addEventListener('input', refresh);
  panel.addEventListener('change', (event) => { if (!files.node.contains(event.target)) refresh(); });
  return { panel, refresh };
}

// ---------- 压缩 / 转格式 ----------

function compressTool() {
  const files = fileInput('image', true);
  const output = outputControls('keep', '256');
  const resize = select([['none', '保持原尺寸'], ['side', '限制最长边'], ['percent', '按比例缩放']]);
  const side = input({ type: 'number', min: 16, max: 16384, value: 1920 });
  const percent = slider(5, 100, 50, 5, '%');
  const target = input({ type: 'number', min: 0, max: 100000, value: 0 });
  const sideField = field('最长边（像素）', side);
  const percentField = field('缩放比例', percent.node);
  const targetField = field('目标大小上限（KB）', target, '0 表示不限制。设定后会自动降低质量直到不超过该大小（仅 JPEG / WebP）。');
  const status = makeStatus();
  const results = el('div', { class: 'compress-results' });
  const stage = previewPane('选择图片并点击“开始压缩”，这里会显示压缩结果。');
  let outputs = [];
  const refresh = () => {
    sideField.hidden = resize.value !== 'side';
    percentField.hidden = resize.value !== 'percent';
    targetField.hidden = output.mime() === 'image/png';
  };
  for (const control of [resize, output.format]) control.addEventListener('change', refresh);
  refresh();
  files.node.addEventListener('change', task(status, async () => {
    outputs = [];
    results.replaceChildren();
    stage.clear();
    save.hidden = true;
    const [first] = await files.readFiles();
    if (first) { output.setSource(first); refresh(); }
  }));

  async function compress(file) {
    const bitmap = await createImageBitmap(file);
    try {
      let scale = 1;
      if (resize.value === 'side') {
        const limit = Number(side.value);
        if (!Number.isInteger(limit) || limit < 16 || limit > 16384) throw new Error('最长边应为 16–16384 的整数。');
        scale = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
      } else if (resize.value === 'percent') scale = percent.value / 100;
      const canvas = canvasAt(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
      const context = canvas.getContext('2d');
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const realMime = output.format.value === 'keep' ? sourceType(file) : output.format.value;
      let blob = await output.encode(canvas, realMime);
      const limit = Number(target.value) * 1024;
      if (limit > 0 && realMime !== 'image/png' && blob.size > limit) {
        let low = 5;
        let high = output.quality.value;
        let best = null;
        for (let step = 0; step < 7 && low <= high; step++) {
          const middle = Math.floor((low + high) / 2);
          const attempt = await output.encode(canvas, realMime, middle);
          if (attempt.size <= limit) { best = attempt; low = middle + 1; } else { high = middle - 1; }
        }
        blob = best ?? await output.encode(canvas, realMime, 5);
      }
      let kept = false;
      if (blob.size >= file.size && scale === 1 && realMime === file.type) { blob = file; kept = true; }
      return { file, blob, kept, width: canvas.width, height: canvas.height, name: `${baseName(file)}-compressed.${extensions[realMime]}`, canvas };
    } finally {
      bitmap.close();
    }
  }

  const save = button('保存结果', task(status, async () => {
    if (!outputs.length) throw new Error('请先压缩图片。');
    if (outputs.length === 1) await saveBlob(outputs[0].blob, outputs[0].name, status);
    else await saveBlob(await zipBlobs(outputs.map((item) => [item.name, item.blob])), '图片压缩结果.zip', status);
  }), 'secondary', 'Download');
  save.hidden = true;

  const run = task(status, async () => {
    const picked = await chosenFiles(files);
    outputs = [];
    results.replaceChildren();
    save.hidden = true;
    for (const [index, file] of picked.entries()) {
      status.set(`正在压缩 ${index + 1} / ${picked.length}：${file.name}`);
      outputs.push(await compress(file));
    }
    const before = picked.reduce((sum, file) => sum + file.size, 0);
    const after = outputs.reduce((sum, item) => sum + item.blob.size, 0);
    results.replaceChildren(el('table', { class: 'compress-table' },
      el('thead', {}, el('tr', {}, el('th', {}, '文件'), el('th', {}, '尺寸'), el('th', {}, '原大小'), el('th', {}, '压缩后'), el('th', {}, '变化'))),
      el('tbody', {}, outputs.map((item) => {
        const change = Math.round((1 - item.blob.size / item.file.size) * 100);
        return el('tr', {}, el('td', {}, item.file.name), el('td', {}, `${item.width} × ${item.height}`),
          el('td', {}, readableSize(item.file.size)), el('td', {}, readableSize(item.blob.size)),
          el('td', { class: change > 0 ? 'good' : 'flat' }, item.kept ? '已是最优，保留原图' : `${change > 0 ? '−' : '+'}${Math.abs(change)}%`));
      }))));
    const [first] = outputs;
    const url = URL.createObjectURL(first.blob);
    const image = el('img', { class: 'studio-canvas', src: url, alt: '压缩结果预览' });
    image.addEventListener('load', () => URL.revokeObjectURL(url), { once: true });
    stage.holder.replaceChildren(image);
    stage.info.textContent = `${picked.length} 张图片 · 总计 ${readableSize(before)} → ${readableSize(after)}（节省 ${Math.max(0, Math.round((1 - after / before) * 100))}%）`;
    outputs.forEach((item) => { item.canvas = null; });
    save.hidden = false;
    status.set('压缩完成，点击“保存结果”导出。', 'success');
  }, '正在压缩…');

  return box(layout([
    field('选择图片（可多选）', files.node), ...output.node, field('尺寸调整', resize), sideField, percentField, targetField,
    actions(button('开始压缩', run, 'primary'), save), status.node,
  ], el('div', { class: 'studio-column' }, stage.node, results)));
}

// ---------- 裁剪 / 旋转 ----------

function cropTool() {
  const files = fileInput('image');
  const output = outputControls('keep');
  const ratio = select([['0', '自由比例'], ['1', '1 : 1 正方形'], ['1.333333', '4 : 3'], ['0.75', '3 : 4'], ['1.777778', '16 : 9'],
    ['0.5625', '9 : 16'], ['1.5', '3 : 2'], ['0.666667', '2 : 3']]);
  const numbers = ['X', 'Y', '宽', '高'].map(() => input({ type: 'number', min: 0, step: 1 }));
  const angle = select([['0', '不旋转'], ['90', '顺时针 90°'], ['180', '旋转 180°'], ['270', '逆时针 90°']]);
  const [flipHLabel, flipH] = check('水平翻转');
  const [flipVLabel, flipV] = check('垂直翻转');
  const status = makeStatus();
  const stage = previewPane('选择图片后，在图上拖动即可框选裁剪区域。');
  const view = el('canvas', { class: 'studio-canvas crop-canvas' });
  let image;
  let file;
  let crop = { x: 0, y: 0, w: 1, h: 1 };
  let drag = null;

  const bounds = () => ({ W: image.full[0].width, H: image.full[0].height });
  function paint() {
    if (!image) return;
    const [preview] = image.preview;
    const s = image.scale;
    view.width = preview.width;
    view.height = preview.height;
    const context = view.getContext('2d');
    context.drawImage(preview, 0, 0);
    const x = crop.x * s; const y = crop.y * s; const w = crop.w * s; const h = crop.h * s;
    context.fillStyle = 'rgba(10, 18, 32, .55)';
    context.fillRect(0, 0, view.width, y);
    context.fillRect(0, y + h, view.width, view.height - y - h);
    context.fillRect(0, y, x, h);
    context.fillRect(x + w, y, view.width - x - w, h);
    const line = Math.max(1, view.width / 600);
    context.strokeStyle = 'rgba(255,255,255,.55)';
    context.lineWidth = line;
    for (const part of [1, 2]) {
      context.beginPath();
      context.moveTo(x + w * part / 3, y); context.lineTo(x + w * part / 3, y + h);
      context.moveTo(x, y + h * part / 3); context.lineTo(x + w, y + h * part / 3);
      context.stroke();
    }
    context.strokeStyle = '#fff';
    context.lineWidth = line * 2;
    context.strokeRect(x, y, w, h);
    const handle = Math.max(6, view.width / 70);
    context.fillStyle = '#fff';
    for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) context.fillRect(hx - handle / 2, hy - handle / 2, handle, handle);
    [crop.x, crop.y, crop.w, crop.h].forEach((value, index) => { numbers[index].value = String(Math.round(value)); });
    stage.info.textContent = `原图 ${bounds().W} × ${bounds().H} · 裁剪 ${Math.round(crop.w)} × ${Math.round(crop.h)}，位置 (${Math.round(crop.x)}, ${Math.round(crop.y)})`;
  }
  function clampCrop() {
    const { W, H } = bounds();
    crop.w = Math.max(1, Math.min(W, crop.w));
    crop.h = Math.max(1, Math.min(H, crop.h));
    crop.x = Math.max(0, Math.min(W - crop.w, crop.x));
    crop.y = Math.max(0, Math.min(H - crop.h, crop.y));
  }
  function applyRatio() {
    if (!image) return;
    const { W, H } = bounds();
    const value = Number(ratio.value);
    if (!value) crop = { x: 0, y: 0, w: W, h: H };
    else {
      const w = Math.min(W, H * value);
      const h = w / value;
      crop = { x: (W - w) / 2, y: (H - h) / 2, w, h };
    }
    paint();
  }
  function point(event) {
    const rect = view.getBoundingClientRect();
    const { W, H } = bounds();
    return {
      x: Math.max(0, Math.min(W, (event.clientX - rect.left) / rect.width * W)),
      y: Math.max(0, Math.min(H, (event.clientY - rect.top) / rect.height * H)),
      tolerance: 14 / rect.width * W,
    };
  }
  function resizeFrom(anchor, p) {
    const { W, H } = bounds();
    const value = Number(ratio.value);
    const sx = p.x >= anchor.x ? 1 : -1;
    const sy = p.y >= anchor.y ? 1 : -1;
    let w = Math.min(Math.abs(p.x - anchor.x), sx > 0 ? W - anchor.x : anchor.x);
    let h = Math.min(Math.abs(p.y - anchor.y), sy > 0 ? H - anchor.y : anchor.y);
    if (value) {
      const maxW = sx > 0 ? W - anchor.x : anchor.x;
      const maxH = sy > 0 ? H - anchor.y : anchor.y;
      w = Math.max(w, h * value);
      w = Math.min(w, maxW, maxH * value);
      h = w / value;
    }
    w = Math.max(1, w);
    h = Math.max(1, h);
    crop = { x: sx > 0 ? anchor.x : anchor.x - w, y: sy > 0 ? anchor.y : anchor.y - h, w, h };
  }
  view.addEventListener('pointerdown', (event) => {
    if (!image) return;
    const p = point(event);
    view.setPointerCapture(event.pointerId);
    const corners = [[crop.x, crop.y], [crop.x + crop.w, crop.y], [crop.x, crop.y + crop.h], [crop.x + crop.w, crop.y + crop.h]];
    const corner = corners.findIndex(([cx, cy]) => Math.abs(cx - p.x) <= p.tolerance && Math.abs(cy - p.y) <= p.tolerance);
    if (corner >= 0) {
      const [ax, ay] = corners[3 - corner];
      drag = { type: 'resize', anchor: { x: ax, y: ay } };
    } else if (p.x > crop.x && p.x < crop.x + crop.w && p.y > crop.y && p.y < crop.y + crop.h) {
      drag = { type: 'move', dx: p.x - crop.x, dy: p.y - crop.y };
    } else {
      drag = { type: 'resize', anchor: { x: p.x, y: p.y } };
      crop = { x: p.x, y: p.y, w: 1, h: 1 };
    }
  });
  view.addEventListener('pointermove', (event) => {
    if (!image) return;
    const p = point(event);
    if (!drag) {
      const inside = p.x > crop.x && p.x < crop.x + crop.w && p.y > crop.y && p.y < crop.y + crop.h;
      view.style.cursor = inside ? 'move' : 'crosshair';
      return;
    }
    if (drag.type === 'move') { crop.x = p.x - drag.dx; crop.y = p.y - drag.dy; clampCrop(); }
    else resizeFrom(drag.anchor, p);
    paint();
  });
  const finish = () => {
    if (drag && (crop.w < 4 || crop.h < 4)) applyRatio();
    drag = null;
  };
  view.addEventListener('pointerup', finish);
  view.addEventListener('pointercancel', finish);
  numbers.forEach((control) => control.addEventListener('change', () => {
    if (!image) return;
    const [x, y, w, h] = numbers.map((item) => Number(item.value) || 0);
    crop = { x, y, w: Math.max(1, w), h: Math.max(1, h) };
    clampCrop();
    paint();
  }));
  ratio.addEventListener('change', applyRatio);
  files.node.addEventListener('change', task(status, async () => {
    image?.release();
    image = null;
    stage.clear();
    [file] = await files.readFiles();
    if (!file) return;
    image = await loadBitmaps([file]);
    output.setSource(file);
    stage.show(view);
    applyRatio();
    status.set();
  }, '正在读取图片…'));

  const exportCrop = task(status, async () => {
    if (!image) await chosenFiles(files);
    const [source] = image.full;
    const turn = Number(angle.value);
    const x = Math.round(crop.x); const y = Math.round(crop.y);
    const w = Math.max(1, Math.round(Math.min(crop.w, source.width - x)));
    const h = Math.max(1, Math.round(Math.min(crop.h, source.height - y)));
    const swap = turn % 180 !== 0;
    const canvas = canvasAt(swap ? h : w, swap ? w : h);
    const context = canvas.getContext('2d');
    context.translate(canvas.width / 2, canvas.height / 2);
    context.rotate(turn * Math.PI / 180);
    context.scale(flipH.checked ? -1 : 1, flipV.checked ? -1 : 1);
    context.drawImage(source, x, y, w, h, -w / 2, -h / 2, w, h);
    const blob = await output.encode(canvas);
    await saveBlob(blob, `${baseName(file)}-crop.${output.extension()}`, status);
  }, '正在裁剪…');

  return box(layout([
    field('选择图片', files.node), field('裁剪比例', ratio, '在预览图上拖动框选，拖动框内可移动，拖动四角可调整大小。'),
    row(field('左边距 X', numbers[0]), field('上边距 Y', numbers[1])), row(field('宽度', numbers[2]), field('高度', numbers[3])),
    field('旋转', angle), el('div', { class: 'check-row' }, flipHLabel, flipVLabel), ...output.node,
    actions(button('重置选区', applyRatio, 'quiet'), button('裁剪并保存', exportCrop, 'primary', 'Download')), status.node,
  ], stage.node));
}

// ---------- 调色 ----------

const colorPresets = {
  原图: [100, 100, 100, 0, 0, 0, 0], 明亮: [115, 105, 108, 0, 0, 0, 0], 鲜艳: [102, 112, 145, 0, 0, 0, 0],
  柔和: [106, 88, 85, 0, 0, 0, 0], 黑白: [100, 110, 0, 0, 0, 100, 0], 复古: [104, 95, 80, 0, 0, 0, 45], 冷调: [100, 104, 95, 12, 0, 0, 0],
};

function colorTool() {
  const sliders = [
    ['亮度', slider(0, 200, 100, 1, '%')], ['对比度', slider(0, 200, 100, 1, '%')], ['饱和度', slider(0, 300, 100, 1, '%')],
    ['色相旋转', slider(-180, 180, 0, 1, '°')], ['模糊', slider(0, 20, 0, .5, 'px')], ['黑白', slider(0, 100, 0, 1, '%')], ['怀旧', slider(0, 100, 0, 1, '%')],
  ];
  const output = outputControls('keep');
  const presetsRow = el('div', { class: 'chip-row' }, Object.entries(colorPresets).map(([name, values]) => button(name, (event) => {
    values.forEach((value, index) => { sliders[index][1].value = value; });
    event.currentTarget.closest('.surface').dispatchEvent(new Event('input'));
  }, 'quiet')));
  const { panel } = studio({
    controls: [field('快速预设', presetsRow), ...sliders.map(([label, control]) => field(label, control.node))],
    output, suffix: 'color',
    render([image], scale) {
      const [b, c, s, hue, blur, gray, sepia] = sliders.map(([, control]) => control.value);
      const canvas = canvasAt(image.width, image.height);
      const context = canvas.getContext('2d');
      context.filter = `brightness(${b}%) contrast(${c}%) saturate(${s}%) hue-rotate(${hue}deg) blur(${blur * scale}px) grayscale(${gray}%) sepia(${sepia}%)`;
      context.drawImage(image, 0, 0);
      return canvas;
    },
  });
  return panel;
}

// ---------- 水印 ----------

const positions = [['bottom-right', '右下角'], ['bottom-left', '左下角'], ['top-right', '右上角'], ['top-left', '左上角'],
  ['center', '居中'], ['top-center', '顶部居中'], ['bottom-center', '底部居中'], ['tile', '平铺（防盗图）']];

function watermarkTool() {
  const kind = select([['text', '文字水印'], ['image', '图片水印（Logo）']]);
  const text = input({ value: '© 小金工具箱', maxlength: 120 });
  const font = select([['"Microsoft YaHei UI", "Microsoft YaHei", sans-serif', '微软雅黑'], ['SimSun, serif', '宋体'], ['KaiTi, serif', '楷体'], ['Arial, sans-serif', 'Arial'], ['Georgia, serif', 'Georgia']]);
  const [boldLabel, bold] = check('粗体', true);
  const [strokeLabel, stroke] = check('文字描边（深色背景更清晰）', true);
  const color = input({ type: 'color', value: '#ffffff' });
  const logo = fileInput('image');
  const size = slider(1, 40, 5, .5, '%');
  const opacity = slider(5, 100, 60, 1, '%');
  const position = select(positions);
  const margin = slider(0, 20, 3, .5, '%');
  const rotation = slider(-90, 90, 0, 1, '°');
  const spacing = slider(20, 400, 120, 5, '%');
  let logoBitmap;
  const textFields = [field('水印文字', text), row(field('字体', font), field('文字颜色', color)), el('div', { class: 'check-row' }, boldLabel, strokeLabel)];
  const imageFields = [field('水印图片（建议透明 PNG）', logo.node)];
  const spacingField = field('平铺间距', spacing.node, '相对水印尺寸的间隔。');
  const marginField = field('边距', margin.node, '相对图片宽度。');
  const sizeField = field('水印大小', size.node, '相对图片宽度：文字为字号，图片为 Logo 宽度。');
  const syncFields = () => {
    textFields.forEach((node) => { node.hidden = kind.value !== 'text'; });
    imageFields.forEach((node) => { node.hidden = kind.value !== 'image'; });
    spacingField.hidden = position.value !== 'tile';
    marginField.hidden = position.value === 'tile' || position.value === 'center';
  };
  kind.addEventListener('change', () => {
    if (kind.value === 'image' && size.value < 8) size.value = 20;
    if (kind.value === 'text' && size.value > 15) size.value = 5;
    syncFields();
  });
  position.addEventListener('change', () => {
    if (position.value === 'tile' && rotation.value === 0) rotation.value = -30;
    syncFields();
  });
  syncFields();
  const output = outputControls('keep');
  const { panel, refresh } = studio({
    controls: [field('水印类型', kind), ...textFields, ...imageFields, sizeField, field('不透明度', opacity.node),
      field('位置', position), marginField, field('旋转角度', rotation.node), spacingField],
    output, suffix: 'watermark',
    render([image]) {
      const canvas = canvasAt(image.width, image.height);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const W = canvas.width; const H = canvas.height;
      let boxW; let boxH; let draw;
      if (kind.value === 'text') {
        const value = text.value.trim();
        if (!value) throw new Error('请输入水印文字。');
        const fontSize = Math.max(6, W * size.value / 100);
        context.font = `${bold.checked ? 'bold ' : ''}${fontSize}px ${font.value}`;
        boxW = context.measureText(value).width;
        boxH = fontSize;
        draw = () => {
          context.textAlign = 'center';
          context.textBaseline = 'middle';
          if (stroke.checked) {
            context.strokeStyle = 'rgba(0,0,0,.55)';
            context.lineWidth = Math.max(1, fontSize / 14);
            context.lineJoin = 'round';
            context.strokeText(value, 0, 0);
          }
          context.fillStyle = color.value;
          context.fillText(value, 0, 0);
        };
      } else {
        if (!logoBitmap) throw new Error('请选择作为水印的图片。');
        boxW = Math.max(4, W * size.value / 100);
        boxH = boxW * logoBitmap.height / logoBitmap.width;
        draw = () => context.drawImage(logoBitmap, -boxW / 2, -boxH / 2, boxW, boxH);
      }
      context.globalAlpha = opacity.value / 100;
      const angle = rotation.value * Math.PI / 180;
      if (position.value === 'tile') {
        const gap = spacing.value / 100;
        const stepX = boxW * (1 + gap); const stepY = boxH * (1 + gap) * 1.6;
        const diagonal = Math.hypot(W, H);
        context.translate(W / 2, H / 2);
        context.rotate(angle);
        for (let y = -diagonal / 2, line = 0; y <= diagonal / 2 + stepY; y += stepY, line++) {
          for (let x = -diagonal / 2 + (line % 2) * stepX / 2; x <= diagonal / 2 + stepX; x += stepX) {
            context.save(); context.translate(x, y); draw(); context.restore();
          }
        }
      } else {
        const m = W * margin.value / 100;
        const [vertical, horizontal = 'center'] = position.value === 'center' ? ['middle'] : position.value.split('-');
        const cx = horizontal === 'left' ? m + boxW / 2 : horizontal === 'right' ? W - m - boxW / 2 : W / 2;
        const cy = vertical === 'top' ? m + boxH / 2 : vertical === 'bottom' ? H - m - boxH / 2 : H / 2;
        context.translate(cx, cy);
        context.rotate(angle);
        draw();
      }
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.globalAlpha = 1;
      return canvas;
    },
  });
  logo.node.addEventListener('change', async () => {
    logoBitmap?.close();
    logoBitmap = null;
    const [chosen] = await logo.readFiles();
    if (chosen) logoBitmap = await createImageBitmap(chosen).catch(() => null);
    refresh();
  });
  return panel;
}

// ---------- 拼接 ----------

function stitchTool() {
  const direction = select([['vertical', '上下拼接（长图）'], ['horizontal', '左右拼接'], ['grid', '宫格排列']]);
  const columns = input({ type: 'number', min: 2, max: 10, value: 3 });
  const [fitLabel, fit] = check('统一宽度 / 高度（推荐）', true);
  const gap = slider(0, 100, 0, 1, 'px');
  const padding = slider(0, 200, 0, 1, 'px');
  const background = input({ type: 'color', value: '#ffffff' });
  const columnsField = field('每行张数', columns);
  const syncFields = () => { columnsField.hidden = direction.value !== 'grid'; };
  direction.addEventListener('change', syncFields);
  syncFields();
  const output = outputControls('image/jpeg');
  const { panel } = studio({
    multiple: true, minFiles: 2, output, suffix: 'stitch',
    describe: (images) => `${images.length} 张图片`,
    controls: [field('拼接方式', direction, '按选择文件的顺序排列。'), columnsField, fitLabel, field('图片间距', gap.node),
      field('外边距', padding.node), field('背景颜色', background)],
    render(images, scale) {
      const g = gap.value * scale;
      const p = padding.value * scale;
      const mode = direction.value;
      let placed;
      let width;
      let height;
      if (mode === 'grid') {
        const count = Math.max(2, Math.min(10, Math.round(Number(columns.value) || 3)));
        const cell = Math.min(...images.map((image) => image.width));
        const sizes = images.map((image) => [cell, image.height * cell / image.width]);
        const rows = Math.ceil(images.length / count);
        const rowHeights = Array.from({ length: rows }, (_, r) => Math.max(...sizes.slice(r * count, r * count + count).map(([, h]) => h)));
        width = p * 2 + cell * Math.min(count, images.length) + g * (Math.min(count, images.length) - 1);
        height = p * 2 + rowHeights.reduce((a, b) => a + b, 0) + g * (rows - 1);
        let y = p;
        placed = [];
        rowHeights.forEach((rowHeight, r) => {
          sizes.slice(r * count, r * count + count).forEach(([w, h], c) => placed.push([p + c * (cell + g), y + (rowHeight - h) / 2, w, h]));
          y += rowHeight + g;
        });
      } else {
        const vertical = mode === 'vertical';
        const target = vertical ? Math.max(...images.map((image) => image.width)) : Math.max(...images.map((image) => image.height));
        const sizes = images.map((image) => {
          if (!fit.checked) return [image.width, image.height];
          return vertical ? [target, image.height * target / image.width] : [image.width * target / image.height, target];
        });
        const along = sizes.reduce((sum, [w, h]) => sum + (vertical ? h : w), 0) + g * (images.length - 1);
        const across = Math.max(...sizes.map(([w, h]) => vertical ? w : h));
        width = p * 2 + (vertical ? across : along);
        height = p * 2 + (vertical ? along : across);
        let offset = p;
        placed = sizes.map(([w, h]) => {
          const spot = vertical ? [p + (across - w) / 2, offset, w, h] : [offset, p + (across - h) / 2, w, h];
          offset += (vertical ? h : w) + g;
          return spot;
        });
      }
      const canvas = canvasAt(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
      const context = canvas.getContext('2d');
      context.fillStyle = background.value;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingQuality = 'high';
      images.forEach((image, index) => context.drawImage(image, ...placed[index]));
      return canvas;
    },
  });
  return panel;
}

// ---------- EXIF ----------

function exifTool() {
  const files = fileInput('image');
  const [allLabel, all] = check('同时读取 GPS、IPTC、XMP 信息', true);
  const status = makeStatus();
  const result = el('pre', { class: 'output' }, '选择图片后显示拍摄参数、相机型号、GPS 等元数据。');
  let file;
  const read = task(status, async () => {
    [file] = await chosenFiles(files);
    const { default: exifr } = await import('exifr');
    const data = await exifr.parse(file, { tiff: true, exif: true, gps: all.checked, iptc: all.checked, xmp: all.checked, icc: false }).catch(() => null);
    result.textContent = data ? JSON.stringify(data, (key, value) => value instanceof Uint8Array ? `[${value.length} 字节]` : value, 2)
      : '此图片没有可读取的元数据。';
  }, '正在读取元数据…');
  files.node.addEventListener('change', () => { void read(); });
  const strip = task(status, async () => {
    [file] = await chosenFiles(files);
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = canvasAt(bitmap.width, bitmap.height);
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      const mime = sourceType(file);
      await saveBlob(await encodeCanvas(canvas, mime, .95), `${baseName(file)}-clean.${extensions[mime]}`, status);
    } finally {
      bitmap.close();
    }
  }, '正在清除元数据…');
  return box(field('选择图片', files.node), allLabel,
    actions(button('读取元数据', read, 'primary'), button('清除元数据并另存', strip, 'secondary', 'ShieldCheck')),
    note('清除元数据会去掉拍摄时间、相机型号、GPS 定位等隐私信息，适合分享前使用。'), status.node, result);
}

// ---------- GIF ----------

function gifTool() {
  const files = fileInput('gif');
  const operation = select([['speed', '调整播放速度'], ['frames', '导出全部帧（PNG 打包 ZIP）']]);
  const speed = slider(.25, 4, 1.5, .25, '×');
  const stride = input({ type: 'number', min: 1, max: 60, value: 1 });
  const speedField = field('播放倍速', speed.node, '大于 1 加速，小于 1 减速。');
  const strideField = field('提帧间隔', stride, '1 = 每帧都导出，2 = 每隔一帧导出一张。');
  const sync = () => { speedField.hidden = operation.value !== 'speed'; strideField.hidden = operation.value !== 'frames'; };
  operation.addEventListener('change', sync);
  sync();
  const status = makeStatus();
  const stage = previewPane('选择 GIF 后显示原图，处理后显示结果。');
  let url;
  const show = (blob, label) => {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(blob);
    stage.holder.replaceChildren(el('img', { class: 'studio-canvas', src: url, alt: label }));
  };
  files.node.addEventListener('change', async () => {
    const [file] = await files.readFiles();
    if (file) { show(file, '原 GIF'); stage.info.textContent = `原文件 ${readableSize(file.size)}`; }
  });
  const run = task(status, async () => {
    const [file] = await chosenFiles(files);
    const base = baseName(file);
    const value = Math.max(1, Math.min(60, Math.round(Number(stride.value) || 1)));
    const blob = await processGif(file, operation.value, speed.value, value);
    if (operation.value === 'speed') { show(blob, '处理后的 GIF'); stage.info.textContent = `${readableSize(file.size)} → ${readableSize(blob.size)}`; }
    await saveBlob(blob, operation.value === 'speed' ? `${base}-${speed.value}x.gif` : `${base}-frames.zip`, status);
  }, '正在处理 GIF…');
  return box(layout([field('选择 GIF', files.node), field('处理方式', operation), speedField, strideField,
    actions(button('处理并保存', run, 'primary', 'Download')), status.node], stage.node));
}

export const imageTools = [
  { id: 'image', name: '图片压缩', icon: 'Image', keywords: '压缩 转格式 缩小 体积 JPG PNG WEBP 批量 tinypng', description: '批量压缩 JPG / PNG / WebP，支持限制尺寸和目标大小。', render: compressTool },
  { id: 'image-crop', name: '图片裁剪旋转', icon: 'Image', keywords: '裁剪 旋转 翻转 比例 1:1 16:9 头像', description: '拖动框选裁剪区域，支持固定比例、旋转和翻转。', render: cropTool },
  { id: 'image-watermark', name: '图片加水印', icon: 'Image', keywords: '水印 文字水印 logo 平铺 防盗图', description: '添加文字或 Logo 水印，可调位置、大小、透明度和平铺。', render: watermarkTool },
  { id: 'image-color', name: '图片调色', icon: 'Palette', keywords: '调色 亮度 对比度 饱和度 黑白 滤镜', description: '实时调整亮度、对比度、饱和度，一键套用滤镜。', render: colorTool },
  { id: 'image-stitch', name: '图片拼接', icon: 'Layers3', keywords: '拼接 长图 拼图 宫格 合并图片', description: '多张图片拼成长图、横图或宫格图。', render: stitchTool },
  { id: 'image-exif', name: 'EXIF 查看与清除', icon: 'ShieldCheck', keywords: 'EXIF 元数据 GPS 隐私 清除 相机参数', description: '查看拍摄参数和定位，一键清除隐私元数据。', render: exifTool },
  { id: 'image-gif', name: 'GIF 处理', icon: 'Image', keywords: 'GIF 动图 变速 加速 拆帧 提取帧', description: '调整 GIF 播放速度，或把每一帧导出为 PNG。', render: gifTool },
];
