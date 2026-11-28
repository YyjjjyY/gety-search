const { initializeCanvas, readPsd } = getyPsd;

initializeCanvas(() => { throw new Error('Canvas is only available in the preview window'); },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }));

function previewPixels(image) {
  const scale = Math.min(1, 3500 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const data = new Uint8ClampedArray(width * height * 4);
  const input = image.data;
  const highDepth = input instanceof Uint16Array;
  const linear = input instanceof Float32Array;
  for (let y = 0; y < height; y++) {
    const sy = y * image.height / height;
    const upper = Math.floor(sy);
    const lower = Math.min(image.height - 1, upper + 1);
    for (let x = 0; x < width; x++) {
      const sx = x * image.width / width;
      const left = Math.floor(sx);
      const right = Math.min(image.width - 1, left + 1);
      for (let channel = 0; channel < 4; channel++) {
        const top = input[(upper * image.width + left) * 4 + channel] * (1 - sx + left)
          + input[(upper * image.width + right) * 4 + channel] * (sx - left);
        const bottom = input[(lower * image.width + left) * 4 + channel] * (1 - sx + left)
          + input[(lower * image.width + right) * 4 + channel] * (sx - left);
        let value = top * (1 - sy + upper) + bottom * (sy - upper);
        if (highDepth) value /= 257;
        if (linear) value = 255 * (channel === 3 ? value : Math.pow(Math.max(0, value), 1 / 2.2));
        data[(y * width + x) * 4 + channel] = value;
      }
    }
  }
  return { width, height, data };
}

self.onmessage = ({ data: input }) => {
  try {
    const settings = {
      useImageData: true, skipLayerImageData: true, skipLinkedFilesData: true,
      useRawThumbnail: true, totalMemoryLimit: 640 * 1024 * 1024,
    };
    let parsed;
    try {
      parsed = readPsd(input, settings);
    } catch {
      parsed = readPsd(input, { ...settings, skipCompositeImageData: true });
    }
    if (parsed.imageData) {
      const image = previewPixels(parsed.imageData);
      self.postMessage(image, [image.data.buffer]);
    } else if (parsed.imageResources?.thumbnailRaw?.data) {
      const thumbnail = Uint8Array.from(parsed.imageResources.thumbnailRaw.data);
      self.postMessage({ thumbnail }, [thumbnail.buffer]);
    } else {
      self.postMessage({ error: 'PSD 中没有可读取的合成预览。' });
    }
  } catch {
    self.postMessage({ error: '无法读取此 PSD 的合成预览。' });
  }
};
