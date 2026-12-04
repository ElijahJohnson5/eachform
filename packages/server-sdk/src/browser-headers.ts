/** Header required by the same-origin SDK browser routes. */
export const CSRF_HEADER = 'x-eachform-request';
export const CSRF_HEADER_VALUE = '1';

/**
 * Optional header a Studio page sends with the instance id it was rendered for
 * (`studioInstanceFor`). Non-authoritative: the relay only ever refuses on a mismatch.
 */
export const STUDIO_INSTANCE_HEADER = 'x-eachform-studio-instance';
