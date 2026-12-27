import './helpers/isolate-archive';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { writePrivateJson } from '../src/client/private-file';
import { isFoundryLogin } from '../src/providers/default-profiles';
import type { SubscriptionRuntime } from '../src/providers/kingdom-client';
import {
  type KingdomInstallationConnections,
  kingdomIntegrationId,
} from '../src/providers/kingdom-installation-connection';
import { makeKingdomPairings } from '../src/providers/kingdom-pairings';
import {
  LoginSetup,
  removeLogin,
  type SignInProcess,
  updateLogin,
} from '../src/providers/login-setup';
import { readSetupToken } from '../src/providers/native-authentication';
import { ConfigStore, defaultConfig } from '../src/viewer/config';
import { registerKingdomRoutes } from '../src/viewer/routes/kingdom';
import { registerLoginRoutes } from '../src/viewer/routes/logins';

const connections = {
  all: () => [],
  connected: () => true,
  grants: () => [],
  remove: () => {},
} as unknown as KingdomInstallationConnections;

const TOKEN = `sk-ant-oat01-${'x'.repeat(40)}`;
let root: string;
let home: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'login-setup-'));
  home = process.env.HOME;
  process.env.HOME = join(root, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
});
afterEach(() => {
  process.env.HOME = home;
  rmSync(root, { recursive: true, force: true });
});

/** `claude setup-token` as it behaves: prints the sign-in page, asks for the code, prints the token. */
function fakeSetupToken() {
  const seen: { argv?: string[]; env?: Record<string, string | undefined>; typed: string[] } = {
    typed: [],
  };
  const spawn = (argv: string[], env: Record<string, string | undefined>) => {
    seen.argv = argv;
    seen.env = env;
    let out!: ReadableStreamDefaultController<Uint8Array>;
    let exit!: (code: number) => void;
    const say = (text: string) => out.enqueue(new TextEncoder().encode(text));
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        out = c;
        say(
          '\u001b[1mBrowser didn’t open? Use the url below\u001b[0m\nhttps://claude.ai/oauth/authorize?code=true&client_id=abc\nPaste code here if prompted > \n',
        );
      },
    });
    return {
      output: stdout,
      write(text: string) {
        seen.typed.push(text);
        say(`\nYour OAuth token (valid for 1 year):\n${TOKEN}\nStore this token securely.\n`);
        out.close();
        exit(0);
      },
      exited: new Promise<number>((resolve) => {
        exit = resolve;
      }),
      kill() {},
    };
  };
  return { seen, spawn };
}

async function settled(setup: LoginSetup, id: string) {
  for (let i = 0; i < 200; i++) {
    const view = setup.get(id)!;
    if (['done', 'failed', 'cancelled'].includes(view.state)) return view;
    await Bun.sleep(5);
  }
  throw Error('sign-in did not settle');
}

test('Add a Claude login: setup-token in its own home, the code typed in, the token kept private', async () => {
  const store = new ConfigStore(join(root, 'foundry'));
  await store.save(defaultConfig());
  const fake = fakeSetupToken();
  const setup = new LoginSetup({ foundryDir: join(root, 'foundry'), store, spawn: fake.spawn });
  const started = setup.start('claude', 'work');
  await Bun.sleep(10);
  const waiting = setup.get(started.id)!;
  expect(waiting.state).toBe('signing-in');
  expect(waiting.url).toBe('https://claude.ai/oauth/authorize?code=true&client_id=abc');
  expect(waiting.wantsCode).toBe(true);
  expect(fake.seen.argv).toEqual(['claude', 'setup-token']);
  expect(fake.seen.env!.CLAUDE_CONFIG_DIR).toBe(join(root, 'foundry', 'logins', started.id));

  setup.sendCode(started.id, ' the-code ');
  const done = await settled(setup, started.id);
  expect(done.state).toBe('done');
  expect(fake.seen.typed).toEqual(['the-code\r']);
  // The page never sees the token.
  expect(JSON.stringify(done)).not.toContain(TOKEN);
  expect(done.output).toContain('[token captured]');

  const saved = (await store.load()).nativeAuthentication!;
  // No login of this machine's own (~/.claude is absent here): the pool starts with the new one.
  expect(saved).toHaveLength(1);
  const login = saved[0]!;
  expect(login).toMatchObject({ id: started.id, runtime: 'claude', name: 'work' });
  if (login.mode !== 'native-profile') throw Error('expected a native profile');
  expect(statSync(login.tokenFile!).mode & 0o777).toBe(0o600);
  expect(readSetupToken(login)).toBe(TOKEN);
  // A home Foundry made: a main thread on it takes the user's own setup (isFoundryLogin).
  expect(isFoundryLogin(login.profileDirectory)).toBe(true);
  expect(isFoundryLogin(join(process.env.HOME!, '.claude'))).toBe(false);
  // Settings hold the path, never the token.
  expect(readFileSync(join(root, 'foundry', 'settings.json'), 'utf8')).not.toContain(TOKEN);
});

test("the first login added keeps this machine's own login in the pool; rename and remove", async () => {
  mkdirSync(join(process.env.HOME!, '.claude'), { mode: 0o700 });
  const store = new ConfigStore(join(root, 'foundry'));
  await store.save(defaultConfig());
  const setup = new LoginSetup({
    foundryDir: join(root, 'foundry'),
    store,
    spawn: fakeSetupToken().spawn,
  });
  const started = setup.start('claude', 'inixiative');
  await Bun.sleep(10);
  setup.sendCode(started.id, 'code');
  await settled(setup, started.id);
  const saved = (await store.load()).nativeAuthentication!;
  expect(saved.map((s) => s.name ?? 'own')).toEqual(['own', 'inixiative']);

  const own = saved[0]!.id;
  await store.update((draft) => updateLogin(draft, own, { name: 'personal', owner: 'personal' }));
  await store.update((draft) => {
    draft.subscriptionPools = { claude: { pinned: true, preferredLoginId: started.id } };
  });
  // Removing a login clears the settings that name it, and deletes only the home Foundry made.
  let remove: string | undefined;
  await store.update((draft) => {
    remove = removeLogin(draft, started.id, join(root, 'foundry')).remove;
  });
  expect(remove).toBe(
    join(root, 'foundry', 'logins', started.id).replace('/var/', '/private/var/'),
  );
  const after = await store.load();
  expect(after.nativeAuthentication!.map((s) => s.name)).toEqual(['personal']);
  expect(after.subscriptionPools?.claude).toEqual({});
  let ownRemoved: string | undefined;
  await store.update((draft) => {
    ownRemoved = removeLogin(draft, own, join(root, 'foundry')).remove;
  });
  expect(ownRemoved).toBeUndefined();
  expect(existsSync(join(process.env.HOME!, '.claude'))).toBe(true);
});

test('a sign-in that ends without a token fails and leaves nothing behind', async () => {
  const store = new ConfigStore(join(root, 'foundry'));
  await store.save(defaultConfig());
  const spawn = (() => ({
    output: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    write() {},
    exited: Promise.resolve(1),
    kill() {},
  })) satisfies (argv: string[], env: Record<string, string | undefined>) => SignInProcess;
  const setup = new LoginSetup({ foundryDir: join(root, 'foundry'), store, spawn });
  const started = setup.start('claude', 'work');
  const view = await settled(setup, started.id);
  expect(view.state).toBe('failed');
  expect(existsSync(join(root, 'foundry', 'logins', started.id))).toBe(false);
  expect((await store.load()).nativeAuthentication).toBeUndefined();
});

test('Kingdom upload sign-in streams PTY, uploads token straight to Kingdom, and keeps nothing on disk', async () => {
  const configDir = join(root, 'foundry');
  const store = new ConfigStore(configDir);
  const paired = {
    url: 'https://api.kingdom.inixiative.com',
    owner: `Organization::${Bun.randomUUIDv7()}:`,
    integrationId: Bun.randomUUIDv7(),
    signetId: Bun.randomUUIDv7(),
  };
  await store.save({ ...defaultConfig(), kingdomIntegrations: [paired] });
  const fake = fakeSetupToken();
  const uploaded: Array<{
    url: string;
    integrationId: string;
    runtime: string;
    token: string;
    name?: string;
  }> = [];
  const upload = async (
    _dir: string,
    integration: { url: string; integrationId: string },
    runtime: string,
    login: { accessToken: string },
    name?: string,
  ) => {
    uploaded.push({
      url: integration.url,
      integrationId: integration.integrationId,
      runtime,
      token: login.accessToken,
      name,
    });
    return {
      integrationId: 'int-claude-99',
      credentialId: 'cred-1',
      resourceId: 'res-1',
      capacityId: 'cap-1',
      owner: { ownerModel: 'Organization' },
    };
  };

  const setup = new LoginSetup({ foundryDir: configDir, store, spawn: fake.spawn, upload });
  const app = new Hono();
  registerKingdomRoutes(
    app,
    store,
    configDir,
    connections,
    { get: async () => ({ status: 'ok', holder: undefined }), forget: () => {} } as never,
    makeKingdomPairings({ store, configDir, connections }),
    undefined,
    { loginSetup: setup, uploadLogin: upload },
  );
  const kingdomId = kingdomIntegrationId(paired);

  const startRes = await app.request('/api/kingdom/logins/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kingdomId, runtime: 'claude', name: 'Org Claude' }),
  });
  expect(startRes.status).toBe(200);
  const started = (await startRes.json()) as { id: string; kingdomId: string };
  expect(started.kingdomId).toBe(kingdomId);
  await Bun.sleep(10);

  const codeRes = await app.request(`/api/kingdom/logins/setup/${started.id}/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'auth-code-123' }),
  });
  expect(codeRes.status).toBe(200);

  const done = await settled(setup, started.id);
  expect(done.state).toBe('done');
  expect(done.uploadedIntegrationId).toBe('int-claude-99');
  expect(JSON.stringify(done)).not.toContain(TOKEN);
  expect(uploaded).toEqual([
    {
      url: paired.url,
      integrationId: paired.integrationId,
      runtime: 'claude',
      token: TOKEN,
      name: 'Org Claude',
    },
  ]);
  expect(existsSync(fake.seen.env!.CLAUDE_CONFIG_DIR!)).toBe(false);
  expect((await store.load()).nativeAuthentication).toBeUndefined();
});

test('POST /api/kingdom/logins/upload pushes existing Foundry Claude setup-token logins and refuses keychain-only Claude or rotating Codex', async () => {
  const configDir = join(root, 'foundry');
  const store = new ConfigStore(configDir);
  const paired = {
    url: 'https://api.kingdom.inixiative.com',
    owner: `User:${Bun.randomUUIDv7()}::`,
    integrationId: Bun.randomUUIDv7(),
    signetId: Bun.randomUUIDv7(),
  };
  const claudeLocalId = Bun.randomUUIDv7();
  const claudeOwnId = Bun.randomUUIDv7();
  const codexLocalId = Bun.randomUUIDv7();
  const claudeDir = join(configDir, 'logins', claudeLocalId);
  mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
  const tokenFile = join(claudeDir, 'setup-token.json');
  writePrivateJson(tokenFile, { token: TOKEN });
  const codexDir = join(configDir, 'logins', codexLocalId);
  mkdirSync(codexDir, { recursive: true, mode: 0o700 });
  writePrivateJson(join(codexDir, 'auth.json'), {
    tokens: { access_token: 'cdx-access', refresh_token: 'cdx-refresh', id_token: 'cdx-id' },
  });

  await store.save({
    ...defaultConfig(),
    kingdomIntegrations: [paired],
    nativeAuthentication: [
      {
        id: claudeLocalId,
        integrationId: Bun.randomUUIDv7(),
        runtime: 'claude',
        mode: 'native-profile',
        profileDirectory: claudeDir,
        tokenFile,
        name: 'Work Claude',
      },
      {
        id: claudeOwnId,
        integrationId: Bun.randomUUIDv7(),
        runtime: 'claude',
        mode: 'native-profile',
        profileDirectory: join(process.env.HOME!, '.claude'),
        name: 'Own Claude',
      },
      {
        id: codexLocalId,
        integrationId: Bun.randomUUIDv7(),
        runtime: 'codex',
        mode: 'native-profile',
        profileDirectory: codexDir,
        name: 'Work Codex',
      },
    ],
  });

  const uploaded: Array<{ runtime: string; login: Record<string, unknown>; name?: string }> = [];
  const upload = async (
    _dir: string,
    _integration: { url: string; integrationId: string },
    runtime: SubscriptionRuntime,
    login: { accessToken: string; refreshToken?: string; idToken?: string },
    name?: string,
  ) => {
    uploaded.push({ runtime, login, name });
    return {
      integrationId: `int-${runtime}`,
      credentialId: `cred-${runtime}`,
      resourceId: `res-${runtime}`,
      capacityId: `cap-${runtime}`,
      owner: { ownerModel: 'User' },
    };
  };

  const app = new Hono();
  registerKingdomRoutes(
    app,
    store,
    configDir,
    connections,
    { get: async () => ({ status: 'ok', holder: undefined }), forget: () => {} } as never,
    makeKingdomPairings({ store, configDir, connections }),
    undefined,
    { uploadLogin: upload },
  );
  const kingdomId = kingdomIntegrationId(paired);

  const claudeRes = await app.request('/api/kingdom/logins/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kingdomId, loginId: claudeLocalId }),
  });
  expect(claudeRes.status).toBe(200);
  const claudeBody = await claudeRes.json();
  expect(JSON.stringify(claudeBody)).not.toContain(TOKEN);
  expect(claudeBody).toMatchObject({ ok: true, runtime: 'claude', name: 'Work Claude' });
  expect(uploaded).toEqual([
    { runtime: 'claude', login: { accessToken: TOKEN }, name: 'Work Claude' },
  ]);

  const codexRes = await app.request('/api/kingdom/logins/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kingdomId, loginId: codexLocalId }),
  });
  expect(codexRes.status).toBe(400);
  expect(((await codexRes.json()) as { error: string }).error).toMatch(/refresh token/);

  const keychainRes = await app.request('/api/kingdom/logins/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kingdomId, loginId: claudeOwnId }),
  });
  expect(keychainRes.status).toBe(400);
  expect(((await keychainRes.json()) as { error: string }).error).toMatch(/OS keychain/);
});

test('Kingdom login setups are hidden from /api/providers/logins/setup/* and remote /api/kingdom/status', async () => {
  const configDir = join(root, 'foundry');
  const store = new ConfigStore(configDir);
  const paired = {
    url: 'https://api.kingdom.inixiative.com',
    owner: `Organization::${Bun.randomUUIDv7()}:`,
    integrationId: Bun.randomUUIDv7(),
    signetId: Bun.randomUUIDv7(),
  };
  await store.save({ ...defaultConfig(), kingdomIntegrations: [paired] });

  const fake = fakeSetupToken();
  const setup = new LoginSetup({
    foundryDir: configDir,
    store,
    spawn: fake.spawn,
    upload: async () => ({
      integrationId: 'int-1',
      credentialId: 'cred-1',
      resourceId: 'res-1',
      capacityId: 'cap-1',
      owner: { ownerModel: 'Organization' },
    }),
  });
  let remote = false;
  const app = new Hono();
  registerKingdomRoutes(
    app,
    store,
    configDir,
    connections,
    { get: async () => ({ status: 'ok', holder: undefined }), forget: () => {} } as never,
    makeKingdomPairings({ store, configDir, connections }),
    undefined,
    { loginSetup: setup, isRemoteRequest: () => remote },
  );
  registerLoginRoutes(app, {
    configStore: store,
    foundryDir: configDir,
    pools: {},
    setup,
    runs: { recent: () => [] } as never,
  });

  const kingdomId = kingdomIntegrationId(paired);
  const startRes = await app.request('/api/kingdom/logins/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kingdomId, runtime: 'claude', name: 'Org Claude' }),
  });
  expect(startRes.status).toBe(200);
  const started = (await startRes.json()) as { id: string };

  // Provider login setup routes must refuse Kingdom-targeted setups.
  expect((await app.request(`/api/providers/logins/setup/${started.id}`)).status).toBe(404);
  expect(
    (
      await app.request(`/api/providers/logins/setup/${started.id}/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'hijack' }),
      })
    ).status,
  ).toBe(404);
  expect(
    (await app.request(`/api/providers/logins/setup/${started.id}`, { method: 'DELETE' })).status,
  ).toBe(404);

  // Local status exposes the active setup; remote tunnel status hides it.
  const localStatus = (await (await app.request('/api/kingdom/status')).json()) as {
    loginSetups: Array<{ id: string }>;
  };
  expect(localStatus.loginSetups.map((item) => item.id)).toContain(started.id);

  remote = true;
  const remoteStatus = (await (await app.request('/api/kingdom/status')).json()) as {
    loginSetups: Array<{ id: string }>;
  };
  expect(remoteStatus.loginSetups).toEqual([]);

  // Clean up running setup.
  setup.cancel(started.id);
  await settled(setup, started.id);
});
