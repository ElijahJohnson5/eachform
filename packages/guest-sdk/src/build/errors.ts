/** A guard could not be built: rejected source, failed or over-limit compiler, bad toolchain. */
export class GuardBuildError extends Error {
  override readonly name = 'GuardBuildError';
}
