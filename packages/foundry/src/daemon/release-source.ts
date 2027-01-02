/**
 * @atlas
 * @kind service
 * @partOf feature:daemon
 */
/**
 * Where daemon releases come from: either a git checkout (`origin/<branch>`) or the npm registry
 * (`@inixiative/foundry-acp@latest`) for global `foundry-acp setup` installs. Both materialize into
 * `<config>/releases/<id>` and share the same trial boot, rollback, hold, and spin-down machinery.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { blessedVersionFor, fetchBlessedVersions } from '@inixiative/daemon';
import { $ } from 'bun';

export type ReleaseEntry = 'start' | 'watch';

/** Makes an exported git commit runnable. */
export type PrepareRelease = (dir: string) => Promise<void>;

export interface ReleaseSource {
  readonly kind: 'git' | 'npm';
  /** Human-readable upstream label for logs. */
  readonly label: string;
  /** Release id of the currently installed code before any staged update. */
  readonly currentId: () => Promise<string>;
  /** Latest available release id upstream. */
  readonly latestId: () => Promise<string>;
  /** Populates `stagingDir` with a runnable copy of `id`. */
  readonly materialize: (id: string, stagingDir: string) => Promise<void>;
  /** Entrypoint path inside a materialized release directory (or installed fallback). */
  readonly entryPath: (releaseDir: string, entry: ReleaseEntry) => string;
  /** Already-installed copy used when `stable` matches `id` and no release directory was copied yet. */
  readonly installedFallback?: { readonly id: string; readonly dir: string };
}

const SAFE_RELEASE_ID = /^[a-zA-Z0-9._-]+$/;

/** Rejects path traversal or malformed release ids before using one as a directory name. */
export const assertSafeReleaseId = (id: string): string => {
  if (!id || id === '.' || id === '..' || !SAFE_RELEASE_ID.test(id))
    throw new Error(`invalid release id: ${id}`);
  return id;
};

export const installGitRelease: PrepareRelease = async (dir) => {
  await $`bun install --frozen-lockfile`.cwd(dir).quiet();
  await $`bunx prisma generate`.cwd(dir).quiet();
};

export const gitReleaseSource = (
  repoRoot: string,
  branch = 'main',
  prepare: PrepareRelease = installGitRelease,
): ReleaseSource => ({
  kind: 'git',
  label: `origin/${branch}`,
  currentId: async () =>
    assertSafeReleaseId((await $`git -C ${repoRoot} rev-parse HEAD`.quiet().text()).trim()),
  latestId: async () => {
    try {
      // why: repo is public; fetch over HTTPS so a LaunchAgent without an SSH agent can update
      await $`git -c url.https://github.com/.insteadOf=git@github.com: -C ${repoRoot} fetch --quiet origin ${branch}`
        .env({ ...process.env, GIT_TERMINAL_PROMPT: '0' })
        .quiet();
    } catch (error) {
      const stderr = (error as { stderr?: { toString(): string } }).stderr?.toString().trim();
      throw new Error(`fetch failed: ${stderr || String(error)}`);
    }
    return assertSafeReleaseId(
      (await $`git -C ${repoRoot} rev-parse origin/${branch}`.quiet().text()).trim(),
    );
  },
  materialize: async (sha, stagingDir) => {
    await $`git -C ${repoRoot} archive ${sha} | tar -x -C ${stagingDir}`.quiet();
    await prepare(stagingDir);
  },
  entryPath: (dir, entry) => {
    if (entry === 'start') return join(dir, 'packages', 'foundry', 'src', 'start.ts');
    const inPackage = join(dir, 'packages', 'foundry', 'src', 'daemon', 'watch.ts');
    return existsSync(inPackage) ? inPackage : join(dir, 'scripts', 'daemon', 'watch.ts');
  },
});

const SEMVER_VERSION = /^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/;

export interface NpmReleaseSourceOptions {
  readonly packageName?: string;
  readonly registryUrl?: string;
  /** Installed version + directory used as fallback before the first update is materialized. */
  readonly installedVersion?: string;
  readonly installedFoundryDir?: string;
  readonly installedAcpDir?: string;
  /** Override for tests; defaults to `fetch`. */
  readonly fetchLatest?: () => Promise<string>;
  /** Override for tests; defaults to `bun add --exact <pkg>@<version>` inside `stagingDir`. */
  readonly installPackage?: (packageSpec: string, stagingDir: string) => Promise<void>;
}

const defaultInstallNpmPackage = async (packageSpec: string, stagingDir: string) => {
  await Bun.write(join(stagingDir, 'package.json'), JSON.stringify({ private: true }, null, 2));
  const result = await $`bun add --exact ${packageSpec}`.cwd(stagingDir).quiet().nothrow();
  if (result.exitCode !== 0) {
    const detail = result.stderr.toString().trim() || result.stdout.toString().trim();
    throw new Error(`bun add ${packageSpec} failed: ${detail}`);
  }
};

/** Finds the installed `@inixiative/foundry` and `@inixiative/foundry-acp` versions from disk. */
export const detectInstalledNpmPackage = (
  foundryPackageDir = resolve(import.meta.dir, '..', '..'),
): { version: string; foundryDir: string; acpDir?: string } => {
  const acpDir = join(dirname(foundryPackageDir), 'foundry-acp');
  const acpPkgFile = join(acpDir, 'package.json');
  if (existsSync(acpPkgFile)) {
    const version = (JSON.parse(readFileSync(acpPkgFile, 'utf8')) as { version?: string }).version;
    if (version && SEMVER_VERSION.test(version))
      return { version, foundryDir: foundryPackageDir, acpDir };
  }
  const foundryPkgFile = join(foundryPackageDir, 'package.json');
  const version = (JSON.parse(readFileSync(foundryPkgFile, 'utf8')) as { version?: string })
    .version;
  return {
    version: version && SEMVER_VERSION.test(version) ? version : '0.0.0',
    foundryDir: foundryPackageDir,
  };
};

export const npmReleaseSource = (options: NpmReleaseSourceOptions = {}): ReleaseSource => {
  const packageName = options.packageName ?? '@inixiative/foundry-acp';
  const registryUrl = (options.registryUrl ?? 'https://registry.npmjs.org').replace(/\/$/, '');
  const detected =
    options.installedVersion && options.installedFoundryDir
      ? {
          version: options.installedVersion,
          foundryDir: options.installedFoundryDir,
          acpDir: options.installedAcpDir,
        }
      : detectInstalledNpmPackage(options.installedFoundryDir);
  const install = options.installPackage ?? defaultInstallNpmPackage;

  return {
    kind: 'npm',
    label: packageName,
    installedFallback: { id: detected.version, dir: detected.foundryDir },
    currentId: async () => assertSafeReleaseId(detected.version),
    latestId: async () => {
      const version = options.fetchLatest
        ? await options.fetchLatest()
        : await (async () => {
            // Prefer the blessed version from @inixiative/config/versions.json; fall back to npm latest.
            const blessed = await fetchBlessedVersions()
              .then((manifest) => blessedVersionFor(manifest, packageName))
              .catch(() => null);
            if (blessed) return blessed;
            const response = await fetch(
              `${registryUrl}/${encodeURIComponent(packageName)}/latest`,
              {
                headers: { accept: 'application/json' },
                signal: AbortSignal.timeout(10_000),
              },
            );
            if (!response.ok) throw new Error(`registry returned HTTP ${response.status}`);
            const body = (await response.json()) as { version?: unknown };
            if (typeof body.version !== 'string') throw new Error('registry omitted version');
            return body.version;
          })();
      if (!SEMVER_VERSION.test(version)) throw new Error(`invalid npm version: ${version}`);
      return assertSafeReleaseId(version);
    },
    materialize: async (version, stagingDir) => {
      await install(`${packageName}@${version}`, stagingDir);
      const startFile = join(
        stagingDir,
        'node_modules',
        '@inixiative',
        'foundry',
        'src',
        'start.ts',
      );
      if (!existsSync(startFile))
        throw new Error(`installed ${packageName}@${version} is missing @inixiative/foundry`);
    },
    entryPath: (dir, entry) => {
      if (dir === detected.foundryDir) {
        return entry === 'start'
          ? join(detected.foundryDir, 'src', 'start.ts')
          : join(detected.foundryDir, 'src', 'daemon', 'watch.ts');
      }
      return entry === 'start'
        ? join(dir, 'node_modules', '@inixiative', 'foundry', 'src', 'start.ts')
        : join(dir, 'node_modules', '@inixiative', 'foundry', 'src', 'daemon', 'watch.ts');
    },
  };
};
