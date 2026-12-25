/**
 * @atlas
 * @kind helper
 * @partOf feature:acp
 */
/**
 * PATH without the folders bunx puts first: `node_modules/.bin` of its cache and of the folder it
 * runs in, where a `claude` is some package's copy, and its own temporary one for `bun`, which is
 * gone after a restart.
 */
export const withoutBunxFolders = (path = '') =>
  path
    .split(':')
    .filter((directory) => !/\/(node_modules\/\.bin|bun-node-[^/]+)$/.test(directory))
    .join(':');
