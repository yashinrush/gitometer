import mermaid from 'mermaid';

let initialized = false;
let renderCounter = 0;

export function ensureMermaid(): void {
  if (initialized) return;
  mermaid.initialize({
    startOnLoad: false,
    theme: 'dark',
    themeVariables: {
      darkMode: true,
      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
      fontSize: '13px',
      primaryColor: '#1a1338',
      primaryBorderColor: '#A855F7',
      primaryTextColor: '#F4F4F5',
      lineColor: '#C084FC',
      secondaryColor: '#261b4d',
      tertiaryColor: '#342468',
      background: '#070512',
      edgeLabelBackground: '#0e0b24',
      clusterBkg: '#120d2c',
      clusterBorder: '#6d28d9',
      titleColor: '#e2d9f3',
      nodeBorder: '#7c3aed',
      mainBkg: '#1a1338',
    },
    flowchart: { curve: 'basis', htmlLabels: true, useMaxWidth: false },
    // Mermaid 12 already defaults to ELK; merging parallel edges into shared routes and
    // network-simplex placement measured ~60% less diagram area on dense graphs.
    layout: 'elk',
    elk: { mergeEdges: true, nodePlacementStrategy: 'NETWORK_SIMPLEX' },
    securityLevel: 'loose',
  });
  initialized = true;
}

/** Mermaid leaves temp containers in <body> when a render throws; remove them. */
function cleanup(id: string) {
  document.getElementById(id)?.remove();
  document.getElementById(`d${id}`)?.remove();
}

/** Parse first (no DOM side effects), then render. Throws with the parser message on failure. */
export async function renderMermaid(source: string): Promise<string> {
  ensureMermaid();
  const valid = await mermaid.parse(source, { suppressErrors: true });
  if (!valid) throw new Error('Mermaid syntax error');
  const id = `gm-mermaid-${Date.now().toString(36)}-${renderCounter++}`;
  try {
    const { svg } = await mermaid.render(id, source);
    return svg;
  } finally {
    cleanup(id);
  }
}

export interface ChainResult {
  svg: string;
  /** Index of the source that succeeded (0 = original). */
  level: number;
  errors: string[];
}

/** Try each source in order until one renders. Never resolves with an empty SVG. */
export async function renderMermaidChain(sources: string[]): Promise<ChainResult> {
  const errors: string[] = [];
  for (let level = 0; level < sources.length; level++) {
    const src = sources[level];
    if (!src?.trim()) continue;
    try {
      return { svg: await renderMermaid(src), level, errors };
    } catch (err) {
      errors.push((err as Error)?.message || String(err));
    }
  }
  throw new Error(errors.at(-1) || 'Diagram could not be rendered');
}

// System font for export: an SVG rendered as <img> cannot load web fonts, so text would fall
// back to a serif face and no longer match the measured label boxes.
const EXPORT_FONT = 'Arial, Helvetica, sans-serif';
const exportDirective = (layout?: string) =>
  `%%{init: {${layout ? `"layout": "${layout}", ` : ''}"htmlLabels": false, "fontFamily": "${EXPORT_FONT}", "flowchart": {"htmlLabels": false}, "themeVariables": {"fontFamily": "${EXPORT_FONT}"}}}%%\n`;

/**
 * Prepend an explicit layout-engine directive. Both engines must be named explicitly: Mermaid 12's
 * built-in default is ELK, so omitting the directive would silently render ELK for "dagre".
 */
export function withLayout(source: string, layout: 'elk' | 'dagre'): string {
  const directive =
    layout === 'elk'
      ? '{"layout": "elk", "elk": {"mergeEdges": true, "nodePlacementStrategy": "NETWORK_SIMPLEX"}}'
      : '{"layout": "dagre"}';
  return `%%{init: ${directive}}%%\n${source}`;
}

/**
 * Render a self-contained SVG for export. Uses SVG <text> labels instead of
 * <foreignObject> HTML so drawing it onto a canvas never taints the canvas.
 */
export async function renderExportSvg(source: string): Promise<string> {
  const layout = source.match(/%%\{init:[^\n]*"layout":\s*"([\w.-]+)"/)?.[1];
  const cleaned = source.replace(/^\s*%%\{init:[\s\S]*?\}%%\s*\n?/m, '');
  return toStandaloneSvg(await renderMermaid(exportDirective(layout) + cleaned));
}

/**
 * Mermaid's inline SVG relies on the HTML parser: clickable nodes use `xlink:href` without
 * declaring the xlink namespace, which makes the markup invalid as a standalone .svg file or
 * <img> source ("unbound prefix"). Declare the namespaces explicitly.
 */
export function toStandaloneSvg(svg: string): string {
  return svg.replace(/^<svg\b([^>]*)>/, (match, attrs: string) => {
    let extra = '';
    if (!/\sxmlns=/.test(attrs)) extra += ' xmlns="http://www.w3.org/2000/svg"';
    if (!/\sxmlns:xlink=/.test(attrs)) extra += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
    return extra ? `<svg${attrs}${extra}>` : match;
  });
}
