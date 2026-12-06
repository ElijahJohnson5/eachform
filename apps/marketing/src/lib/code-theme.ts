/**
 * Dark Shiki theme on the Console's code panel. Every token colour clears 4.5:1 on the code
 * background (#161b2e), which stays dark in both site themes.
 */
export const codeTheme = {
  name: 'eachform-code',
  type: 'dark' as const,
  colors: {
    'editor.background': '#161b2e',
    'editor.foreground': '#dfe3ee',
  },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment'],
      settings: { foreground: '#959db2', fontStyle: 'italic' },
    },
    {
      scope: ['keyword', 'storage', 'storage.type', 'keyword.operator.new'],
      settings: { foreground: '#c3b6ff' },
    },
    {
      scope: ['string', 'string.quoted', 'string.template'],
      settings: { foreground: '#f3d27e' },
    },
    {
      scope: ['constant.numeric', 'constant.language'],
      settings: { foreground: '#7fd3a7' },
    },
    {
      scope: ['entity.name.function', 'support.function', 'meta.function-call'],
      settings: { foreground: '#ffffff', fontStyle: 'bold' },
    },
    {
      scope: ['entity.name.tag', 'support.class.component'],
      settings: { foreground: '#c3b6ff', fontStyle: 'bold' },
    },
    {
      scope: ['entity.other.attribute-name'],
      settings: { foreground: '#a9b0c4' },
    },
    {
      scope: ['variable.other.property', 'meta.object-literal.key'],
      settings: { foreground: '#dfe3ee' },
    },
  ],
};

interface HastElement {
  properties: Record<string, unknown>;
}

interface TransformerContext {
  addClassToHast(node: HastElement, className: string | string[]): HastElement;
}

/**
 * Shiki writes colours as inline `style` attributes, which the site's Content-Security-Policy
 * refuses. This transformer moves them to classes (`tok-<hex>`, `tok-i`, `tok-b`) that
 * global.css defines for every colour in `codeTheme`.
 */
export const cspSafeHighlighting = {
  name: 'eachform:style-to-class',
  pre(this: TransformerContext, node: HastElement) {
    delete node.properties['style'];
  },
  span(this: TransformerContext, node: HastElement) {
    const style = node.properties['style'];
    if (typeof style !== 'string') return;
    delete node.properties['style'];
    const classes: string[] = [];
    const color = /(?:^|;)\s*color:\s*#([0-9a-f]{6})/i.exec(style)?.[1];
    if (color !== undefined) classes.push(`tok-${color.toLowerCase()}`);
    if (/font-style:\s*italic/.test(style)) classes.push('tok-i');
    if (/font-weight:\s*bold/.test(style)) classes.push('tok-b');
    this.addClassToHast(node, classes);
  },
};
