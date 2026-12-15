import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const icons = new URL('../extension/icons/', import.meta.url);
const source = await readFile(new URL('offview.svg', icons), 'utf8');
const browser = await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage();
  for (const size of [16, 32, 48, 128]) {
    for (const variant of ['icon', 'rec']) {
      const png = await page.evaluate(async ({ source, variant, size }) => {
        const svg = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
        if (variant === 'rec') {
          const light = document.createElementNS(svg.namespaceURI, 'circle');
          light.setAttribute('cx', '11.75');
          light.setAttribute('cy', '4.25');
          light.setAttribute('r', '3.25');
          light.setAttribute('fill', '#D92D20');
          svg.lastElementChild.replaceWith(light);
        }
        const outline = document.createElementNS(svg.namespaceURI, 'g');
        outline.setAttribute('stroke', '#FAF7F2');
        outline.setAttribute('stroke-width', Math.max(0.6, 28 / size));
        outline.setAttribute('stroke-linejoin', 'round');
        for (const part of svg.children) outline.append(part.cloneNode());
        svg.prepend(outline);
        svg.setAttribute('width', size * 4);
        svg.setAttribute('height', size * 4);
        const img = new Image();
        img.src = 'data:image/svg+xml,' + encodeURIComponent(svg.outerHTML);
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, size, size);
        return canvas.toDataURL().split(',')[1];
      }, { source, variant, size });
      await writeFile(new URL(`${variant}-${size}.png`, icons), Buffer.from(png, 'base64'));
    }
  }
} finally {
  await browser.close();
}
