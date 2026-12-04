/**
 * Light Shiki theme in the site palette. Every token colour clears 4.5:1 on the code background
 * (#fbfbf8).
 */
export const codeTheme = {
  name: 'eachform-light',
  type: 'light' as const,
  colors: {
    'editor.background': '#fbfbf8',
    'editor.foreground': '#1f2823',
  },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment'],
      settings: { foreground: '#56645b', fontStyle: 'italic' },
    },
    {
      scope: ['keyword', 'storage', 'storage.type', 'keyword.operator.new'],
      settings: { foreground: '#2f5a45' },
    },
    {
      scope: ['string', 'string.quoted', 'string.template'],
      settings: { foreground: '#8a4b12' },
    },
    {
      scope: ['constant.numeric', 'constant.language'],
      settings: { foreground: '#7a3f63' },
    },
    {
      scope: ['entity.name.function', 'support.function', 'meta.function-call'],
      settings: { foreground: '#1b2d24', fontStyle: 'bold' },
    },
    {
      scope: ['entity.name.tag', 'support.class.component'],
      settings: { foreground: '#2f5a45', fontStyle: 'bold' },
    },
    {
      scope: ['entity.other.attribute-name'],
      settings: { foreground: '#4b5850' },
    },
    {
      scope: ['variable.other.property', 'meta.object-literal.key'],
      settings: { foreground: '#1f2823' },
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
