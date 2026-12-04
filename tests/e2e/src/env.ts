/** How the tests reach the stack started by global-setup.ts (provided as `e2e`). */
export interface E2eEnv {
  /** The app (origin as the browser sees it), signing with the runtime's key. */
  readonly app: string;
  /** Same app build, signing with a secret the runtime doesn't know. */
  readonly badKeyApp: string;
  /** Same app build, pointed at a port nobody listens on (runtime down). */
  readonly downApp: string;
  readonly databaseUrl: string;
  readonly runtimeUrl: string;
  readonly deadRuntimeUrl: string;
  readonly runtimeKey: { readonly id: string; readonly secret: string };
  readonly runtimeControl: RuntimeControl;
  /** phase2.e2e.ts's own runtime (its test bundle); `null` without the runtime binary. */
  readonly phase2Runtime: {
    readonly url: string;
    readonly keyId: string;
    readonly secret: string;
  } | null;
}

/** How to pause and resume the runtime (to simulate a hung sidecar). */
export type RuntimeControl =
  | { readonly kind: 'process'; readonly pid: number }
  | { readonly kind: 'compose'; readonly env: Readonly<Record<string, string>> };

declare module 'vitest' {
  export interface ProvidedContext {
    e2e: E2eEnv;
  }
}
