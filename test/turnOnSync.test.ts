import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_FILES, STORAGE_KEYS } from '../src/constants';

type Choice = 'Merge (Combine Local & Remote)' | 'Replace Local (Download from GitHub)' | 'Replace Remote (Upload from this device)';
let choice: Choice | undefined;
let settings: Map<string, unknown>;
let notices: string[];
let errors: string[];
let warnings: string[];
let events: string[];

mock.module('vscode', () => ({
  ConfigurationTarget: { Global: 1 },
  env: { appName: 'VS Code', machineId: 'synthetic-machine' },
  version: 'synthetic',
  extensions: { all: [] },
  window: {
    createOutputChannel: () => ({ appendLine() {} }),
    showInputBox: async () => 'test-owner/target',
    showInformationMessage: async (message: string, options?: { modal: boolean }) => {
      notices.push(message);
      return options?.modal ? choice : undefined;
    },
    showErrorMessage: (message: string) => errors.push(message),
    showWarningMessage: (message: string) => warnings.push(message)
  },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback?: unknown) => settings.get(key) ?? fallback,
      update: async (key: string, value: unknown) => {
        events.push(`config:${key}`);
        settings.set(key, value);
      }
    })
  }
}));

const { SyncManager } = await import('../src/sync/syncManager');
const { PathResolver } = await import('../src/sync/pathResolver');
type ManagerArgs = ConstructorParameters<typeof SyncManager>;
let localDir: string;
let pathSpy: ReturnType<typeof spyOn>;
const previousRepository = 'test-owner/previous';

beforeEach(async () => {
  choice = undefined;
  notices = [];
  errors = [];
  warnings = [];
  events = [];
  settings = new Map<string, unknown>([
    ['repository', previousRepository],
    ['autoSync', false],
    ['syncExtensions', false]
  ]);
  localDir = await mkdtemp(join(tmpdir(), 'repo-settings-sync-'));
  pathSpy = spyOn(PathResolver, 'getUserDataDir').mockReturnValue(localDir);
  await writeFile(join(localDir, 'settings.json'), '{"editor.fontSize":16}');
});

afterEach(async () => {
  pathSpy.mockRestore();
  await rm(localDir, { recursive: true, force: true });
});

function harness(
  files: Readonly<Record<string, string>>,
  options: { failUpload?: boolean; enabled?: boolean; waitForFirstLogin?: Promise<void> } = {}
) {
  const state = new Map<string, unknown>([[STORAGE_KEYS.IS_SYNC_ENABLED, options.enabled ?? false]]);
  let reads = 0;
  let logins = 0;
  let uploadFailures = 0;
  const octokit = {
    rest: {
      repos: { get: async () => ({ data: { default_branch: 'main' } }) },
      git: {
        getRef: async ({ repo }: { repo: string }) => ({ data: { object: { sha: repo === 'previous' ? 'previous-sha' : `remote-${++reads}` } } }),
        getCommit: async ({ commit_sha }: { commit_sha: string }) => {
          events.push(`read:${commit_sha}`);
          return { data: { tree: { sha: 'remote-tree' } } };
        },
        getTree: async () => ({
          data: { tree: Object.keys(files).map((path) => ({ path, sha: path, type: 'blob' })) }
        }),
        getBlob: async ({ file_sha }: { file_sha: string }) => ({
          data: { content: Buffer.from(files[file_sha]!).toString('base64'), encoding: 'base64' }
        }),
        createBlob: async () => {
          events.push('attempt-upload');
          if (options.failUpload && uploadFailures++ === 0) {
            throw new Error('synthetic upload failure');
          }
          return { data: { sha: 'new-blob' } };
        },
        createTree: async () => ({ data: { sha: 'new-tree' } }),
        createCommit: async () => ({ data: { sha: 'new-commit' } }),
        updateRef: async ({ repo }: { repo: string }) => events.push(`upload:${repo}`)
      }
    }
  };
  const manager = new SyncManager(
    {
      globalStorageUri: { fsPath: localDir },
      globalState: {
        get: (key: string, fallback?: unknown) => state.get(key) ?? fallback,
        update: async (key: string, value: unknown) => {
          events.push(`state:${key}`);
          state.set(key, value);
        }
      }
    } as unknown as ManagerArgs[0],
    {
      getSession: async () => {
        if (++logins === 1) await options.waitForFirstLogin;
        return { username: 'test-owner', octokit };
      }
    } as unknown as ManagerArgs[1],
    { setStatus: mock(() => {}) } as unknown as ManagerArgs[2]
  );
  return { manager, state };
}

describe('Turn on Settings Sync', () => {
  it('does not enable syncing or overwrite another repository when initial setup is dismissed', async () => {
    const { manager, state } = harness({ [REPO_FILES.SETTINGS]: '{}' });
    await manager.turnOnSync();
    expect(state.get(STORAGE_KEYS.IS_SYNC_ENABLED)).toBe(false);
    expect(settings.get('repository')).toBe(previousRepository);
    expect(events).toEqual(['read:remote-1']);
  });

  it('prompts for existing snippets even when the repository has no settings.json', async () => {
    const { manager, state } = harness({ 'snippets/example.json': '{}' }, { enabled: true });
    await manager.turnOnSync();
    expect(notices.some((notice) => notice.startsWith('Repository test-owner/target already contains'))).toBe(true);
    expect(settings.get('repository')).toBe(previousRepository);
    expect(state.get(STORAGE_KEYS.IS_SYNC_ENABLED)).toBe(true);
    expect(events).toEqual(['read:remote-1']);
  });

  it('leaves the prior configuration untouched when the first upload fails', async () => {
    const { manager, state } = harness({}, { failUpload: true });
    await manager.turnOnSync();
    expect(events).toContain('attempt-upload');
    expect(state.get(STORAGE_KEYS.IS_SYNC_ENABLED)).toBe(false);
    expect(settings.get('repository')).toBe(previousRepository);
    expect(errors).toHaveLength(1);
    expect(notices.some((notice) => notice.includes('now active'))).toBe(false);
  });

  it('enables sync only after successful initial upload to the selected repository', async () => {
    const { manager, state } = harness({});
    await manager.turnOnSync();
    expect(events).toContain('upload:target');
    expect(events.indexOf('upload:target')).toBeLessThan(events.indexOf('config:repository'));
    expect(events.indexOf('config:repository')).toBeLessThan(events.lastIndexOf(`state:${STORAGE_KEYS.IS_SYNC_ENABLED}`));
    expect(settings.get('repository')).toBe('test-owner/target');
    expect(state.get(STORAGE_KEYS.IS_SYNC_ENABLED)).toBe(true);
  });

  it('does not switch repos while background sync is already authenticating', async () => {
    const firstLogin = Promise.withResolvers<void>();
    const { manager } = harness({}, { enabled: true, waitForFirstLogin: firstLogin.promise });
    const background = manager.syncNow();
    try {
      await manager.turnOnSync();
      expect(warnings).toEqual(['Sync is already in progress. Try again after it finishes.']);
      expect(settings.get('repository')).toBe(previousRepository);
      expect(events).toEqual([]);
    } finally {
      firstLogin.resolve();
      await background;
    }
  });

  it('downloads and records the same remote snapshot the user reviewed', async () => {
    choice = 'Replace Local (Download from GitHub)';
    const { manager, state } = harness({ [REPO_FILES.SETTINGS]: '{"editor.fontSize":18}' });
    await manager.turnOnSync();
    expect(await readFile(join(localDir, 'settings.json'), 'utf-8')).toBe('{"editor.fontSize":18}');
    expect(state.get(STORAGE_KEYS.LAST_REMOTE_COMMIT_SHA)).toBe('remote-1');
    expect(events.filter((event) => event.startsWith('read:'))).toEqual(['read:remote-1']);
    expect(state.get(STORAGE_KEYS.IS_SYNC_ENABLED)).toBe(true);
  });
});


it('a failed merge into a new target must not be synced to the previous repository', async () => {
  choice = 'Merge (Combine Local & Remote)';
  const { manager, state } = harness({ [REPO_FILES.SETTINGS]: '{"editor.tabSize":3}' }, { enabled: true, failUpload: true });
  state.set(STORAGE_KEYS.LAST_REMOTE_COMMIT_SHA, 'previous-sha');
  state.set(STORAGE_KEYS.LAST_SYNCED_FILES_HASH, createHash('sha256').update(REPO_FILES.SETTINGS).update('{"editor.fontSize":16}').digest('hex'));
  await manager.turnOnSync();
  expect(errors).toHaveLength(1);
  expect(settings.get('repository')).toBe(previousRepository);
  expect(state.get(STORAGE_KEYS.IS_SYNC_ENABLED)).toBe(false);
  expect(state.get(STORAGE_KEYS.SETUP_INCOMPLETE)).toBe(true);
  expect(errors[0]).toContain('Sync remains off');
  const merged = JSON.parse(await readFile(join(localDir, 'settings.json'), 'utf-8'));
  expect(merged['editor.tabSize']).toBe(3);
  await manager.syncNow();
  await manager.uploadSettings();
  await manager.downloadSettings();
  expect(warnings).toHaveLength(2);
  expect(events).not.toContain('upload:previous');
  // A corrected setup can proceed and clears the persisted hold.
  await manager.turnOnSync();
  expect(settings.get('repository')).toBe('test-owner/target');
  expect(state.get(STORAGE_KEYS.SETUP_INCOMPLETE)).toBe(false);
  expect(state.get(STORAGE_KEYS.IS_SYNC_ENABLED)).toBe(true);
});
