interface ImportMetaEnv {
  readonly PUBLIC_SITE_INDEXABLE?: string;
  readonly PUBLIC_CONTACT_EMAIL?: string;
  readonly PUBLIC_EARLY_ACCESS_ENDPOINT?: string;
  readonly PUBLIC_EARLY_ACCESS_PROCESSOR?: string;
  readonly PUBLIC_EARLY_ACCESS_PROCESSOR_PRIVACY_URL?: string;
  readonly PUBLIC_EARLY_ACCESS_RETENTION?: string;
  readonly PUBLIC_EARLY_ACCESS_STUB?: string;
  readonly PUBLIC_SITE_OPERATOR?: string;
  readonly PUBLIC_HOSTING_PROVIDER?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
