/**
 * Diagram Export utilities ported from GitDiagram
 * Supports high-resolution 4x canvas PNG export, SVG download, and README Markdown generation.
 */

const PNG_EXPORT_SCALE = 4;
const MAX_PNG_EXPORT_DIMENSION = 16_000;
const MAX_PNG_EXPORT_PIXELS = 120_000_000;
const SVG_NS = 'http://www.w3.org/2000/svg';

function loadSvgImage(sourceUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Unable to decode diagram SVG.'));
    image.src = sourceUrl;
  });
}

function encodeCanvasAsPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('Unable to encode diagram PNG.'));
      }
    }, 'image/png');
  });
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.download = filename;
  anchor.href = url;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function downloadSvg(svgHtml: string, filename = 'diagram.svg'): void {
  const blob = new Blob([svgHtml], { type: 'image/svg+xml;charset=utf-8' });
  downloadBlob(blob, filename);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    console.error('Clipboard copy failed:', err);
    return false;
  }
}

function standaloneSvg(
  svgElement: SVGSVGElement,
  width: number,
  height: number,
  scale: number
) {
  const clone = svgElement.cloneNode(true) as SVGSVGElement;
  for (const property of ['width', 'height', 'max-width', 'transform']) {
    clone.style.removeProperty(property);
  }
  if (!clone.getAttribute('viewBox')) {
    clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
  }
  clone.setAttribute('xmlns', SVG_NS);
  clone.setAttribute('width', String(Math.ceil(width * scale)));
  clone.setAttribute('height', String(Math.ceil(height * scale)));
  return new XMLSerializer().serializeToString(clone);
}

export async function exportMermaidSvgAsPng(
  svgElement: SVGSVGElement,
  isDark = true,
  repository = 'repository'
): Promise<void> {
  const bbox = svgElement.getBBox();
  const viewBox = svgElement.viewBox.baseVal;
  const width = viewBox?.width > 0 ? viewBox.width : bbox.width;
  const height = viewBox?.height > 0 ? viewBox.height : bbox.height;

  if (width <= 0 || height <= 0) {
    throw new Error('Diagram has no exportable dimensions.');
  }

  const scale = Math.min(
    PNG_EXPORT_SCALE,
    MAX_PNG_EXPORT_DIMENSION / width,
    MAX_PNG_EXPORT_DIMENSION / height,
    Math.sqrt(MAX_PNG_EXPORT_PIXELS / (width * height))
  );

  const backgroundColor = isDark ? '#070512' : '#ffffff';
  const footerHeight = 44;
  const footerText = `Gitometer • CodeMap: ${repository}`;

  const svgBlob = new Blob([standaloneSvg(svgElement, width, height, scale)], {
    type: 'image/svg+xml;charset=utf-8',
  });
  const svgUrl = URL.createObjectURL(svgBlob);

  try {
    const image = await loadSvgImage(svgUrl);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(width * scale));
    canvas.height = Math.max(1, Math.floor((height + footerHeight) * scale));

    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Unable to create image export canvas.');
    }

    context.fillStyle = backgroundColor;
    context.fillRect(0, 0, canvas.width, canvas.height);

    context.scale(scale, scale);
    context.drawImage(image, 0, 0, width, height);

    context.fillStyle = isDark ? 'rgba(255, 255, 255, 0.65)' : 'rgba(0, 0, 0, 0.65)';
    context.font = '600 13px ui-sans-serif, system-ui, -apple-system, sans-serif';
    context.textAlign = 'right';
    context.textBaseline = 'middle';
    context.fillText(footerText, width - 16, height + footerHeight / 2);

    const blob = await encodeCanvasAsPng(canvas);
    downloadBlob(blob, `${repository.replace(/[/\\?%*:|"<>]/g, '_')}_architecture.png`);
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

/**
 * High-resolution PNG from standalone SVG markup (e.g. from `renderExportSvg`).
 * Uses a data: URL so the browser treats the image as same-origin.
 */
export async function exportSvgMarkupAsPng(
  svgMarkup: string,
  options: { isDark?: boolean; repository?: string; filename?: string; scale?: number } = {}
): Promise<void> {
  const { isDark = true, repository = 'repository' } = options;
  const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
  const svg = doc.documentElement as unknown as SVGSVGElement;
  if (!svg || svg.nodeName.toLowerCase() !== 'svg') throw new Error('Invalid SVG markup.');

  const vb = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
  const width = vb.length === 4 && vb[2] > 0 ? vb[2] : parseFloat(svg.getAttribute('width') || '0');
  const height = vb.length === 4 && vb[3] > 0 ? vb[3] : parseFloat(svg.getAttribute('height') || '0');
  if (!(width > 0 && height > 0)) throw new Error('Diagram has no exportable dimensions.');

  const scale = Math.min(
    options.scale ?? PNG_EXPORT_SCALE,
    MAX_PNG_EXPORT_DIMENSION / width,
    MAX_PNG_EXPORT_DIMENSION / height,
    Math.sqrt(MAX_PNG_EXPORT_PIXELS / (width * height))
  );

  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('width', String(Math.ceil(width * scale)));
  svg.setAttribute('height', String(Math.ceil(height * scale)));
  svg.style.removeProperty('max-width');
  const serialized = new XMLSerializer().serializeToString(svg);
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;

  const image = await loadSvgImage(dataUrl);
  const footerHeight = 44;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor((height + footerHeight) * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Unable to create image export canvas.');

  ctx.fillStyle = isDark ? '#070512' : '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  ctx.drawImage(image, 0, 0, width, height);
  ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.65)' : 'rgba(0, 0, 0, 0.65)';
  ctx.font = '600 13px Arial, Helvetica, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(`Gitometer • CodeMap: ${repository}`, width - 16, height + footerHeight / 2);

  const blob = await encodeCanvasAsPng(canvas);
  downloadBlob(blob, options.filename ?? `${repository.replace(/[/\\?%*:|"<>]/g, '_')}_architecture.png`);
}

export function getReadmePictureMarkdown(repository: string): string {
  const parts = repository.split('/');
  const owner = parts[0] || 'owner';
  const repo = parts[1] || 'repo';
  return `<!-- Architecture Diagram generated by Gitometer CodeMap (GitDiagram Engine) -->\n[![Architecture Diagram](https://img.shields.io/badge/Architecture-Interactive%20CodeMap-7c3aed?style=for-the-badge&logo=git&logoColor=white)](https://github.com/${owner}/${repo})\n`;
}

export function getReadmeBadgeMarkdown(repository: string): string {
  const parts = repository.split('/');
  const owner = parts[0] || 'owner';
  const repo = parts[1] || 'repo';
  return `[![CodeMap Architecture](https://img.shields.io/badge/CodeMap-Architecture-9333ea?logo=mermaid&style=flat-square)](https://github.com/${owner}/${repo})`;
}
