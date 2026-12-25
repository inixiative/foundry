/**
 * @atlas
 * @kind helper
 * @partOf integration:kingdom
 */
/** A message safe to show: our own errors as written, anything else generic. */
export const shownError = (error: unknown, fallback: string) =>
  error instanceof Error && error.name === 'Error' ? error.message : fallback;
