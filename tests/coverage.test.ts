import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@opencode/plugin/promise/plugin';
import type { CommandDefinition, CommandInvocation } from '@opencode/plugin/promise/command';
import plugin, { PLUGIN_ID } from '../src/index.js';
import {
  ONBOARDING_KEY_PREFIX,
  ONBOARDING_TTL_MS,
  handlePreferencesCommand,
  pruneExpiredOnboardingForms,
  readPendingOnboardingForm,
  registerOnboardingFormHandler,
  registerPreferencesCommands,
  writePendingOnboardingForm,
} from '../src/commands/preferences.js';
import { detectGitRemoteUrl, normalizeRepoId, resolveDeveloperIdentity } from '../src/identity/index.js';
import { discoverGitHubMcp } from '../src/github/index.js';
import { createProfile, readProfile, readRepoOverrides, updateProfile } from '../src/profile/index.js';
import { createMemoryStorage } from './helpers.js';

function createFullMockContext(directory: string) {
  const storage = createMemoryStorage();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const sessionHooks: string[] = [];
  const toolHooks: string[] = [];
  const addedCommands: CommandDefinition[] = [];
  const disposed: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  let subscribeSignal: AbortSignal | null = null;
  let formCreateImpl: (input: { id: string }) => Promise<{ id: string }> = async (input) => ({
    id: input.id,
  });

  const context = {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: 'proj-cov',
        directory,
        canonical: directory,
      },
    },
    storage,
    command: {
      async transform(fn: (editor: { add: (def: CommandDefinition) => void }) => void) {
        fn({
          add(def) {
            addedCommands.push(def);
          },
        });
        return {
          dispose: async () => {
            disposed.push('command');
          },
        };
      },
    },
    session: {
      async prompt(input: { sessionID: string; text: string }) {
        prompts.push(input);
      },
      async hook(name: string) {
        sessionHooks.push(name);
        return {
          dispose: async () => {
            disposed.push(`session:${name}`);
          },
        };
      },
      form: {
        async create(input: { id: string }) {
          return formCreateImpl(input);
        },
      },
    },
    tool: {
      async list() {
        return [];
      },
      async hook(name: string) {
        toolHooks.push(name);
        return {
          dispose: async () => {
            disposed.push(`tool:${name}`);
          },
        };
      },
    },
    mcp: {
      async list() {
        return [];
      },
    },
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
        subscribeSignal = signal;
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              const next = await new Promise<unknown>((resolve) => {
                const onAbort = () => resolve(null);
                signal.addEventListener('abort', onAbort, { once: true });
                listeners.push((ev) => {
                  signal.removeEventListener('abort', onAbort);
                  resolve(ev);
                });
              });
              if (next === null) break;
              yield next;
            }
          },
        };
      },
    },
  } as unknown as Context;

  return {
    context,
    storage,
    prompts,
    sessionHooks,
    toolHooks,
    addedCommands,
    disposed,
    emitEvent: (ev: unknown) => listeners.shift()?.(ev),
    isEventAborted: () => subscribeSignal?.aborted ?? false,
    setFormCreate: (fn: (input: { id: string }) => Promise<{ id: string }>) => {
      formCreateImpl = fn;
    },
  };
}

test('COV-1: Plugin.define setup wires all hooks, commands, and event listeners and disposes cleanly', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-cov-entry-'));
  try {
    const h = createFullMockContext(tempDir);
    assert.equal(plugin.id, PLUGIN_ID);

    const cleanup = await plugin.setup(h.context);
    assert.equal(typeof cleanup, 'function');

    assert.deepEqual(h.sessionHooks.sort(), ['context', 'prompt']);
    assert.equal(h.toolHooks.filter((t) => t === 'execute.after').length, 2);
    assert.equal(h.addedCommands.length, 1);
    assert.equal(h.addedCommands[0].name, 'preferences');
    assert.equal(h.isEventAborted(), false);

    if (cleanup) await cleanup();
    assert.equal(h.isEventAborted(), true);
    assert.ok(h.disposed.includes('command'));
    assert.ok(h.disposed.includes('session:context'));
    assert.ok(h.disposed.includes('session:prompt'));
    assert.equal(h.disposed.filter((d) => d === 'tool:execute.after').length, 2);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('COV-2: registerPreferencesCommands, /preferences help, and unknown subcommands', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-cov-cmd-'));
  try {
    const h = createFullMockContext(tempDir);
    const regs = await registerPreferencesCommands(h.context);
    assert.equal(regs.length, 2);
    assert.equal(h.addedCommands[0].name, 'preferences');

    const execute = h.addedCommands[0].execute;
    await execute({ sessionID: 's1', prompt: { text: '/preferences' } } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Available subcommands:/);

    await execute({ sessionID: 's1', prompt: { text: '/preferences help' } } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Available subcommands:/);

    await execute({ sessionID: 's1', prompt: { text: '/preferences bogus-sub' } } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Available subcommands:/);

    await Promise.all(regs.map((r) => r.dispose()));
    assert.equal(h.isEventAborted(), true);
    assert.ok(h.disposed.includes('command'));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('COV-3: onboarding lifecycle covers form.cancelled, TTL expiry, pruning, re-keying, and missing form API', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-cov-onboard-'));
  try {
    const h = createFullMockContext(tempDir);
    const reg = await registerOnboardingFormHandler(h.context);

    // 1. Form ID re-keying when host assigns a different ID.
    h.setFormCreate(async () => ({ id: 'host-form-999' }));
    await handlePreferencesCommand(h.context, {
      sessionID: 's-rekey',
      prompt: { text: '/preferences setup' },
    } as unknown as CommandInvocation);

    const scanAfterCreate = await h.storage.scan({ prefix: ONBOARDING_KEY_PREFIX });
    assert.equal(scanAfterCreate.entries.length, 1);
    assert.equal(scanAfterCreate.entries[0].key, `${ONBOARDING_KEY_PREFIX}host-form-999`);

    // 2. form.cancelled cleans up pending form and replies with cancellation message.
    h.emitEvent({ type: 'form.cancelled', data: { id: 'host-form-999' } });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(h.prompts.at(-1)?.text ?? '', /Setup cancelled/);
    assert.equal(await readPendingOnboardingForm(h.storage, 'host-form-999'), null);

    // 3. 24-hour TTL expiry & pruneExpiredOnboardingForms.
    await writePendingOnboardingForm(h.storage, {
      formId: 'expired-1',
      developerId: 'unknown-developer',
      sessionID: 's-old',
      createdAt: Date.now() - ONBOARDING_TTL_MS - 1000,
    });
    await writePendingOnboardingForm(h.storage, {
      formId: 'fresh-1',
      developerId: 'unknown-developer',
      sessionID: 's-new',
      createdAt: Date.now(),
    });
    await h.storage.set(`${ONBOARDING_KEY_PREFIX}corrupt-1`, 'bad');

    // Reading expired returns null and removes it.
    assert.equal(await readPendingOnboardingForm(h.storage, 'expired-1'), null);
    const pruned = await pruneExpiredOnboardingForms(h.storage);
    assert.equal(pruned, 1); // corrupt-1 removed; fresh-1 preserved
    assert.ok(await readPendingOnboardingForm(h.storage, 'fresh-1'));

    // 4. Missing context.session.form API degrades gracefully.
    const noFormCtx = {
      ...h.context,
      session: { prompt: h.context.session.prompt },
    } as unknown as Context;
    await handlePreferencesCommand(noFormCtx, {
      sessionID: 's-noform',
      prompt: { text: '/preferences setup' },
    } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Setup unavailable/);

    await reg.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('COV-4: detectGitRemoteUrl and discoverGitHubMcp handle HTTPS, SSH, and missing origin remotes', async () => {
  const httpsRepo = mkdtempSync(path.join(tmpdir(), 'dp-cov-https-'));
  const sshRepo = mkdtempSync(path.join(tmpdir(), 'dp-cov-ssh-'));
  const noOriginRepo = mkdtempSync(path.join(tmpdir(), 'dp-cov-noorigin-'));
  try {
    for (const dir of [httpsRepo, sshRepo, noOriginRepo]) {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    }
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/octocat/demo-https.git'], {
      cwd: httpsRepo,
      stdio: 'ignore',
    });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:octocat/demo-ssh.git'], {
      cwd: sshRepo,
      stdio: 'ignore',
    });

    assert.equal(await detectGitRemoteUrl(httpsRepo), 'https://github.com/octocat/demo-https.git');
    assert.equal(await detectGitRemoteUrl(sshRepo), 'git@github.com:octocat/demo-ssh.git');
    assert.equal(await detectGitRemoteUrl(noOriginRepo), null);

    const hHttps = createFullMockContext(httpsRepo);
    const hSsh = createFullMockContext(sshRepo);
    const hNone = createFullMockContext(noOriginRepo);

    assert.equal((await discoverGitHubMcp(hHttps.context)).repoSlug, 'octocat/demo-https');
    assert.equal((await discoverGitHubMcp(hSsh.context)).repoSlug, 'octocat/demo-ssh');
    assert.equal((await discoverGitHubMcp(hNone.context)).repoSlug, null);
  } finally {
    rmSync(httpsRepo, { recursive: true, force: true });
    rmSync(sshRepo, { recursive: true, force: true });
    rmSync(noOriginRepo, { recursive: true, force: true });
  }
});

test('COV-5: handleReset confirmation/not-found/success and handleLearn error catching', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-cov-reset-'));
  try {
    const h = createFullMockContext(tempDir);
    const dev = 'unknown-developer';
    const repoId = normalizeRepoId(tempDir);

    await createProfile(h.storage, dev, { language: 'es', tone: 'direct' });
    await updateProfile(h.storage, dev, { language: 'fr' }, repoId);

    // Without confirm=true: asks for confirmation, does not delete.
    await handlePreferencesCommand(h.context, {
      sessionID: 's1',
      prompt: { text: '/preferences reset scope=repo' },
    } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Reset confirmation/);
    assert.equal((await readRepoOverrides(h.storage, dev, repoId))?.language, 'fr');

    // Confirm repo reset: deletes repo override, keeps global.
    await handlePreferencesCommand(h.context, {
      sessionID: 's1',
      prompt: { text: '/preferences reset scope=repo confirm=true' },
    } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Reset repository overrides/);
    assert.equal(await readRepoOverrides(h.storage, dev, repoId), null);
    assert.equal((await readProfile(h.storage, dev))?.language, 'es');

    // Second repo reset: not found.
    await handlePreferencesCommand(h.context, {
      sessionID: 's1',
      prompt: { text: '/preferences reset scope=repo confirm=true' },
    } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /No repository overrides found/);

    // Global reset + not found.
    await handlePreferencesCommand(h.context, {
      sessionID: 's1',
      prompt: { text: '/preferences reset scope=global confirm=true' },
    } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Reset global profile/);
    assert.equal(await readProfile(h.storage, dev), null);

    await handlePreferencesCommand(h.context, {
      sessionID: 's1',
      prompt: { text: '/preferences reset scope=global confirm=true' },
    } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /No global profile found/);

    // handleLearn error-catching branch when storage throws.
    const brokenCtx = {
      ...h.context,
      storage: {
        async get() {
          throw new Error('storage offline');
        },
        async set() {},
        async remove() {},
        async scan() {
          return { entries: [] };
        },
      },
    } as unknown as Context;
    await handlePreferencesCommand(brokenCtx, {
      sessionID: 's-err',
      prompt: { text: '/preferences learn' },
    } as unknown as CommandInvocation);
    assert.match(h.prompts.at(-1)?.text ?? '', /Failed to learn preferences: storage offline/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('COV-6: email validation supports local hostnames like alice@localhost and rejects malformed emails', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-cov-email-'));
  try {
    const h = createFullMockContext(tempDir);

    const localHost = await resolveDeveloperIdentity(h.context, {
      gitIdentity: { email: 'alice@localhost', name: 'Alice' },
    });
    assert.equal(localHost.source, 'git-email');
    assert.equal(localHost.developerId, 'alice@localhost');

    for (const badEmail of ['not-an-email', '@localhost', 'alice@', '<>']) {
      const res = await resolveDeveloperIdentity(h.context, {
        gitIdentity: { email: badEmail, name: 'Alice Fallback' },
      });
      assert.equal(res.source, 'git-name');
      assert.equal(res.developerId, 'alice-fallback');
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
