import { actions, area, box, button, chosenFiles, copyButton, el, field, fileInput, input, isPro, makeStatus, proPanel, proValue, resultText, row, saveBlob, select, task } from '../ui.js';


export function canvasAt(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > 16384 || height > 16384 || width * height > 64_000_000) {
    throw new Error('图片长边不能超过 16384 像素，总面积不能超过 6400 万像素。');
  }
  return el('canvas', { width, height });
}

export function canvasBlob(canvas, type = 'image/png', quality) {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (blob?.type === type) resolve(blob);
    else reject(new Error('无法按所选格式生成图片。'));
  }, type, quality));
}

export async function zipBlobs(files) {
  const { zip } = await import('fflate');
  const entries = await Promise.all(files.map(async ([name, blob]) => [name, new Uint8Array(await blob.arrayBuffer())]));
  return new Promise((resolve, reject) => zip(Object.fromEntries(entries), { level: 0 }, (error, data) => {
    if (error) reject(error);
    else resolve(new Blob([data], { type: 'application/zip' }));
  }));
}

function number(control, minimum, maximum, label, integer = false) {
  const value = Number(control.value);
  if (!control.value || !Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value))) {
    throw new Error(`${label}应为 ${minimum} 到 ${maximum} 之间的${integer ? '整数' : '数值'}。`);
  }
  return value;
}

export async function processGif(file, operation, speed, stride = 1) {
  const { parseGIF, decompressFrame } = await import('gifuct-js');
  const gif = parseGIF(await file.arrayBuffer());
  const { width, height } = gif.lsd;
  const frames = gif.frames.filter((frame) => frame.image);
  if (!frames.length) throw new Error('无法读取 GIF 帧。');
  if (width * height * frames.length > 100_000_000) throw new Error('GIF 帧数量或尺寸过大。');
  const canvas = canvasAt(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const patch = canvasAt(1, 1);
  const patchContext = patch.getContext('2d');
  const zip = [];
  const encoder = operation === 'speed' ? await import('gifenc') : null;
  const writer = encoder?.GIFEncoder();
  const loopBlock = gif.frames.find((frame) => frame.application?.id === 'NETSCAPE2.0')?.application?.blocks;
  const repeat = loopBlock?.[0] === 1 ? (loopBlock[1] | (loopBlock[2] << 8)) : -1;
  for (const [index, frame] of frames.entries()) {
    const { left, top, width: patchWidth, height: patchHeight } = frame.image.descriptor;
    if (patchWidth <= 0 || patchHeight <= 0 || left + patchWidth > width || top + patchHeight > height) {
      throw new Error('GIF 帧尺寸超出画布。');
    }
    const { patch: pixels, disposalType, delay, transparentIndex } = decompressFrame(frame, gif.gct, true);
    const previous = disposalType === 3 ? context.getImageData(0, 0, width, height) : null;
    patch.width = patchWidth;
    patch.height = patchHeight;
    patchContext.putImageData(new ImageData(pixels, patchWidth, patchHeight), 0, 0);
    context.drawImage(patch, left, top);
    if (writer) {
      const rgba = context.getImageData(0, 0, width, height).data;
      const format = 'rgba4444';
      const palette = encoder.quantize(rgba, 256, { format, oneBitAlpha: true });
      const transparent = palette.findIndex((entry) => entry[3] === 0);
      writer.writeFrame(encoder.applyPalette(rgba, palette, format), width, height, {
        palette, delay: Math.max(20, Math.round((delay || 100) / speed)), repeat,
        dispose: 2, transparent: transparent >= 0, transparentIndex: Math.max(0, transparent),
      });
    } else if (index % stride === 0) {
      zip.push([`frame-${String(index + 1).padStart(4, '0')}.png`, await canvasBlob(canvas)]);
    }
    if (disposalType === 2) {
      context.clearRect(left, top, patchWidth, patchHeight);
      const background = gif.gct?.[gif.lsd.backgroundColorIndex];
      if (background && transparentIndex === undefined) {
        context.fillStyle = `rgb(${background.join(',')})`;
        context.fillRect(left, top, patchWidth, patchHeight);
      }
    }
    if (previous) context.putImageData(previous, 0, 0);
  }
  if (!writer) return zipBlobs(zip);
  writer.finish();
  return new Blob([writer.bytes()], { type: 'image/gif' });
}

function qrTool() {
  const content = area('输入文本或链接…', '小金工具箱');
  const file = fileInput('image');
  const status = makeStatus();
  const result = resultText();
  const preview = el('div', { class: 'qr-preview' });
  const dimension = input({ type: 'number', min: 120, max: 2048, value: 320 });
  const margin = input({ type: 'number', min: 0, max: 12, value: 4 });
  const errorLevel = select(['M', 'L', 'Q', 'H']);
  const dark = input({ type: 'color', value: '#101928' });
  const light = input({ type: 'color', value: '#ffffff' });
  let code;
  let decoded = '';
  const exportButton = button('保存 PNG', task(status, async () => {
    await saveBlob(await canvasBlob(code), 'jinkra-qrcode.png', status);
  }));
  exportButton.hidden = true;
  const encode = task(status, async () => {
    if (!content.value.trim()) throw new Error('请输入二维码内容。');
    const { default: QRCode } = await import('qrcode');
    code = await QRCode.toCanvas(content.value, { width: number(dimension, 120, 2048, '尺寸', true),
      margin: isPro() ? number(margin, 0, 12, '留白', true) : 4, errorCorrectionLevel: proValue(errorLevel, 'M'),
      color: { dark: dark.value, light: light.value } });
    code.setAttribute('aria-label', '生成的二维码');
    preview.replaceChildren(code);
    exportButton.hidden = false;
  });
  const decode = task(status, async () => {
    decoded = '';
    result.textContent = '';
    const [chosen] = await chosenFiles(file);
    const image = await createImageBitmap(chosen);
    try {
      const scale = Math.min(1, 2400 / Math.max(image.width, image.height));
      const canvas = canvasAt(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      const { default: jsQR } = await import('jsqr');
      const value = jsQR(data, canvas.width, canvas.height);
      if (!value) throw new Error('未识别到二维码。试试更清晰或已裁剪的图片。');
      decoded = value.data;
      result.textContent = decoded;
    } finally {
      image.close();
    }
  });
  return box(row(field('尺寸（像素）', dimension), field('前景颜色', dark), field('背景颜色', light)),
    proPanel(field('留白（模块）', margin), field('纠错等级', errorLevel)), el('div', { class: 'editor-grid' },
    el('div', { class: 'tool-column' }, field('二维码内容', content), actions(button('生成二维码', encode, 'primary'), exportButton), preview),
    el('div', { class: 'tool-column' }, field('二维码图片', file.node), actions(button('识别二维码', decode, 'primary'),
      copyButton(() => decoded, status)), result)), status.node);
}

function colorTool() {
  const source = input({ value: '#176c60', placeholder: '#176c60、rgb(23 108 96) 或 hsl(172 65% 26%)' });
  const picker = input({ type: 'color', value: source.value, 'aria-label': '颜色选择器' });
  const output = resultText();
  const status = makeStatus();
  const precision = select(['4', '2', '6', '8']);
  const space = select(['oklch', 'lab', 'lch', 'hwb', 'p3']);
  let values = '';
  const convert = task(status, async () => {
    const { default: Color } = await import('colorjs.io');
    let color;
    try { color = new Color(source.value.trim()).to('srgb').toGamut({ method: 'clip' }); }
    catch { throw new Error('无法识别色值。可输入 HEX、RGB、HSL 或 CSS 颜色名。'); }
    const colorHex = color.toString({ format: 'hex', collapse: false });
    picker.value = colorHex.slice(0, 7);
    const digits = Number(proValue(precision, '4'));
    values = `HEX    ${colorHex}\nRGB    ${color.toString({ format: 'rgb', precision: digits })}\nHSL    ${color.to('hsl').toString({ precision: digits })}`;
    if (isPro()) values += `\n${space.value.toUpperCase()}  ${color.to(space.value).toString({ precision: digits })}`;
    output.textContent = values;
  });
  picker.addEventListener('input', () => { source.value = picker.value; });
  return box(row(field('色值', source), field('取色', picker)), proPanel(field('显示精度', precision), field('额外色彩空间', space)), actions(button('转换色值', convert, 'primary'),
    copyButton(() => values, status)), output, status.node);
}

export const mediaTools = [
  { id: 'qr', name: '二维码', icon: 'QrCode', keywords: 'qrcode 二维码生成 解析 扫码', description: '生成二维码，或读取图片里的二维码。', render: qrTool },
  { id: 'color', name: '色值转换', icon: 'Palette', keywords: '颜色 取色器 hex rgb hsl', description: '在 HEX、RGB 和 HSL 色值之间转换。', render: colorTool },
];
