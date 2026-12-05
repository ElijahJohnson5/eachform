// The provider's review queue (ADR-0027), driven through the real CLI: a restore (or any request
// the publish policy sends to review) is approved by request id with `eachform reviews approve`,
// the way a provider would without the Console.

type JsonObject = Readonly<Record<string, unknown>>;

/** A stack's `eachform` runner (parses `--json`, throws on a non-zero exit). */
export type Eachform = (as: 'engineer' | 'publisher', ...args: string[]) => Promise<JsonObject>;

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

/** The waiting review of `kind` from `tenant`, if the queue has one. */
export async function waitingReview(
  eachform: Eachform,
  appEnv: readonly string[],
  tenant: string,
  kind: 'publish' | 'rollback',
): Promise<JsonObject | undefined> {
  const reviews = field(await eachform('publisher', 'reviews', 'list', ...appEnv), 'reviews');
  if (!Array.isArray(reviews)) return undefined;
  const found: unknown = reviews.find(
    (review) => field(review, 'tenant') === tenant && field(review, 'kind') === kind,
  );
  return typeof found === 'object' && found !== null
    ? Object.fromEntries(Object.entries(found))
    : undefined;
}

/**
 * Approves the waiting review of `kind` from `tenant` by id (`--yes`: the CLI runs without a
 * terminal) and returns the request id. Under Review everything, which every environment starts
 * with, a Studio restore waits for this like any publish: it has no exception.
 */
export async function approveWaiting(
  eachform: Eachform,
  appEnv: readonly string[],
  tenant: string,
  kind: 'publish' | 'rollback' = 'rollback',
): Promise<string> {
  const deadline = Date.now() + 60_000;
  let review = await waitingReview(eachform, appEnv, tenant, kind);
  while (review === undefined && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
    await new Promise((resolve) => setTimeout(resolve, 500));
    // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
    review = await waitingReview(eachform, appEnv, tenant, kind);
  }
  if (review === undefined) throw new Error(`no ${kind} from ${tenant} waits for review`);
  const id = String(review['id']);
  const approved = await eachform('publisher', 'reviews', 'approve', id, ...appEnv, '--yes');
  if (approved['state'] !== 'approved') {
    throw new Error(`reviews approve ${id} answered ${JSON.stringify(approved)}`);
  }
  return id;
}
