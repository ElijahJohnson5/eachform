import { SITE_URL } from './site-url.ts';

/**
 * Build-time site configuration. Everything an owner must decide before launch comes from
 * `PUBLIC_*` environment variables (see README.md); nothing here is a secret, because the whole
 * site ships as static files. Unset values switch the affected copy to a truthful fallback
 * rather than inventing a destination.
 */

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

function httpsUrl(name: string, value: string | undefined): string | undefined {
  const url = optional(value);
  if (url === undefined) return undefined;
  if (!/^https:\/\/[^\s"'<>]+$/.test(url)) {
    throw new Error(`${name} must be an https:// URL, got "${url}"`);
  }
  return url;
}

function email(name: string, value: string | undefined): string | undefined {
  const address = optional(value);
  if (address === undefined) return undefined;
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(address)) {
    throw new Error(`${name} must be an email address, got "${address}"`);
  }
  return address;
}

const env = import.meta.env;

export interface LeadCapture {
  /** Hosted form endpoint that accepts a POST of the early-access fields. */
  readonly endpoint: string;
  /** The processor's name, as the privacy page discloses it. */
  readonly processor: string;
  /** Link to the processor's own privacy policy. */
  readonly processorPrivacyUrl: string | undefined;
  /** How long applications are kept, as the privacy page states it. */
  readonly retention: string;
  /** Where applicants send questions and data requests. */
  readonly contactEmail: string;
}

function leadCapture(): LeadCapture | undefined {
  const endpoint = httpsUrl('PUBLIC_EARLY_ACCESS_ENDPOINT', env.PUBLIC_EARLY_ACCESS_ENDPOINT);
  if (endpoint === undefined) return undefined;
  // The privacy page must say who receives applications, how long they are kept and whom to ask:
  // a form without those disclosures does not build.
  const processor = optional(env.PUBLIC_EARLY_ACCESS_PROCESSOR);
  const retention = optional(env.PUBLIC_EARLY_ACCESS_RETENTION);
  const contactEmail = email('PUBLIC_CONTACT_EMAIL', env.PUBLIC_CONTACT_EMAIL);
  const missing = [
    processor === undefined && 'PUBLIC_EARLY_ACCESS_PROCESSOR',
    retention === undefined && 'PUBLIC_EARLY_ACCESS_RETENTION',
    contactEmail === undefined && 'PUBLIC_CONTACT_EMAIL',
  ].filter((name) => name !== false);
  if (processor === undefined || retention === undefined || contactEmail === undefined) {
    throw new Error(`PUBLIC_EARLY_ACCESS_ENDPOINT is set; also set ${missing.join(', ')}`);
  }
  return {
    endpoint,
    processor,
    processorPrivacyUrl: httpsUrl(
      'PUBLIC_EARLY_ACCESS_PROCESSOR_PRIVACY_URL',
      env.PUBLIC_EARLY_ACCESS_PROCESSOR_PRIVACY_URL,
    ),
    retention,
    contactEmail,
  };
}

function formStub(): boolean {
  if (env.PUBLIC_EARLY_ACCESS_STUB !== 'true') return false;
  if (env.PUBLIC_SITE_INDEXABLE === 'true') {
    throw new Error('PUBLIC_EARLY_ACCESS_STUB is for local development, not production builds');
  }
  return true;
}

export const site = {
  name: 'Eachform',
  url: SITE_URL,
  description:
    'Eachform is infrastructure for adaptive software: your customers build the features they need inside your SaaS product, within the capabilities and permissions you expose.',
  /** Only a production deploy sets this; every other build tells crawlers to stay out. */
  indexable: env.PUBLIC_SITE_INDEXABLE === 'true',
  contactEmail: email('PUBLIC_CONTACT_EMAIL', env.PUBLIC_CONTACT_EMAIL),
  /** Who operates the site, as the privacy page names them. */
  operator: optional(env.PUBLIC_SITE_OPERATOR),
  /** Who serves the pages (and so sees request logs), as the privacy page names them. */
  hostingProvider: optional(env.PUBLIC_HOSTING_PROVIDER),
  leadCapture: leadCapture(),
  /**
   * `pnpm run dev` sets PUBLIC_EARLY_ACCESS_STUB=true: the form then shows its states without
   * sending anything anywhere. Never in a production build (see formStub below).
   */
  formStub: formStub(),
} as const;

export const nav = [
  { href: '/product/', label: 'Product' },
  { href: '/developers/', label: 'Developers' },
] as const;
