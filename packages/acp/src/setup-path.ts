/**
 * @atlas
 * @kind helper
 * @partOf feature:acp
 */
/**
 * PATH without the `node_modules/.bin` folders bunx puts first, its own cache's and those of the
 * folder it runs in: a `claude` there is some package's copy, not the one this Mac runs.
 */
export const withoutPackageBins = (path = '') =>
  path
    .split(':')
    .filter((directory) => !directory.endsWith('/node_modules/.bin'))
    .join(':');
