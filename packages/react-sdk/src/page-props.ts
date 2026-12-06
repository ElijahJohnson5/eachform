// Props of the page-level host components (ADR-0039): breadcrumbs above a feature page's title
// and the notice a page shows once after a form elsewhere saved and returned here.

/** One page of a breadcrumb trail, top first; the last is the current page. */
export interface BreadcrumbItem {
  /** The page's title, plain text. */
  readonly label: string;
  /** The host's URL of the page (absent for the current page, or without page routes). */
  readonly href?: string;
  /** The current page: render it as text with `aria-current="page"`. */
  readonly current: boolean;
}

/**
 * Where a page sits among its feature's pages. Render a `nav` labelled "Breadcrumb" holding an
 * ordered list, links for the pages above and the current page as text with
 * `aria-current="page"`. The default matches a plain "Jobs / job_123" trail.
 */
export interface BreadcrumbsProps {
  readonly items: readonly BreadcrumbItem[];
}

/**
 * What a save on another page did, shown once on the page it returned to (e.g. "Checked out
 * Torque wrench"). The SDK puts it inside a polite live region, so it is announced; render the
 * text and a way to dismiss it (`onDismiss`), and do not hide it on a timer.
 */
export interface NoticeProps {
  /** Plain text. */
  readonly children: string;
  readonly onDismiss: () => void;
}
