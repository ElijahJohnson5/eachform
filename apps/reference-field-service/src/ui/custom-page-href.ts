// Our URL of a feature page (ADR-0039): /custom/ and the page's path (its parents' slugs, then
// its own), each segment encoded, with the route context as query parameters. Pure, so the page
// route (a redirect from an old flat URL) and the browser (links, breadcrumbs) build it the same.

export type CustomPageContext = Readonly<Record<string, string | number | boolean>>;

export function customPageHref(path: readonly string[], context: CustomPageContext): string {
  const query = new URLSearchParams(
    Object.entries(context).map(([key, value]) => [key, String(value)]),
  ).toString();
  return `/custom/${path.map(encodeURIComponent).join('/')}${query === '' ? '' : `?${query}`}`;
}
