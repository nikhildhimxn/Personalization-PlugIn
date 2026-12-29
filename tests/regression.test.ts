import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@opencode/plugin/promise/plugin';
import type { CommandInvocation } from '@opencode/plugin/promise/command';
import type { SessionContext } from '@opencode/plugin/promise/session';
import {
  buildProfile,
  createProfile,
  readProfile,
  readRepoOverrides,
  resetProfile,
  resolveEffectiveProfile,
  safeProfile,
  safeRepoOverride,
  updateProfile,
} from '../src/profile/index.js';
import {
  normalizeRepoId,
  resolveDeveloperIdentity,
  resolveRepositoryIdentity,
  setManualIdentity,
} from '../src/identity/index.js';
import {
  buildPreferenceInstruction,
  injectProfileIntoContext,
  registerProfileInjection,
} from '../src/context/injection.js';
import {
  handlePreferencesCommand,
  parseKeyValues,
  registerOnboardingFormHandler,
} from '../src/commands/preferences.js';
import { createMemoryStorage } from './helpers.js';

function createIntegrationContext(directory: string, projectId = 'proj-1') {
  const storage = createMemoryStorage();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const contextHooks: Array<(input: SessionContext) => Promise<void>> = [];
  const createdForms: Array<{ id: string; fields: Array<{ key: string; default?: string }> }> = [];
  const listeners: Array<(event: unknown) => void> = [];

  const context = {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: projectId,
        directory,
        canonical: directory,
      },
    },
    storage,
    mcp: {
      async list() {
        return [];
      },
      async transform(fn: (editor: { get: () => unknown; set: () => void }) => void) {
        fn({ get: () => undefined, set: () => undefined });
        return { dispose: async () => undefined };
      },
      async reload() {},
    },
    tool: {
      async list() {
        return [];
      },
    },
    session: {
      async prompt(input: { sessionID: string; text: string }) {
        prompts.push(input);
      },
      async hook(name: string, fn: (input: SessionContext) => Promise<void>) {
        if (name === 'context') contextHooks.push(fn);
        return { dispose: async () => undefined };
      },
      form: {
        async create(input: { id: string; fields: Array<{ key: string; default?: string }> }) {
          createdForms.push(input);
          return { id: input.id };
        },
      },
    },
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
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

  const invoke = async (text: string, sessionID = 'sess-existing') => {
    await handlePreferencesCommand(context, {
      sessionID,
      prompt: { text },
    } as unknown as CommandInvocation);
  };

  const emitEvent = (event: unknown) => {
    const listener = listeners.shift();
    if (listener) listener(event);
  };

  return { context, storage, prompts, contextHooks, createdForms, invoke, emitEvent };
}

test('REG-A1: preference update propagates immediately to next request in existing session', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-reg-a1-'));
  try {
    const h = createIntegrationContext(tempDir);
    const reg = await registerProfileInjection(h.context);

    // Initial request in existing session uses default English.
    const req1 = { sessionID: 'sess-existing', system: [{ type: 'text', text: 'Repo rules' }] } as unknown as SessionContext;
    await h.contextHooks[0](req1);
    assert.match((req1.system[1] as { text: string }).text, /Language: en/);

    // Update language to Hindi in the same session.
    await h.invoke('/preferences update language=hi', 'sess-existing');
    assert.match(h.prompts.at(-1)?.text ?? '', /Updated 1 preference\(s\)/);

    // Immediately following request in the same session must reflect Hindi + mid-session directive.
    const req2 = { sessionID: 'sess-existing', system: [{ type: 'text', text: 'Repo rules' }] } as unknown as SessionContext;
    await h.contextHooks[0](req2);
    const injected = (req2.system[1] as { text: string }).text;
    assert.match(injected, /Language: hi/);
    assert.match(injected, /Hindi \(hi\)/);
    assert.match(injected, /earlier turns in this conversation used a different language/);

    await reg.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('REG-A2: updating global preference warns when shadowed by repository override', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-reg-a2-'));
  try {
    const h = createIntegrationContext(tempDir);
    await h.invoke('/preferences update language=en repo=true');
    await h.invoke('/preferences update language=hi');
    const reply = h.prompts.at(-1)?.text ?? '';
    assert.match(reply, /Updated 1 preference\(s\) in global profile/);
    assert.match(reply, /repository has override\(s\) for \(language\)/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('REG-B1: global and repo overrides isolate across multiple repos and developers without undefined clobbering', async () => {
  const storage = createMemoryStorage();
  const alice = 'alice@example.com';
  const bob = 'bob@example.com';
  const repoA = '/repos/alpha';
  const repoB = '/repos/beta';

  await createProfile(storage, alice, { language: 'es', tone: 'friendly', explanationDepth: 'detailed' });
  await createProfile(storage, bob, { language: 'de', tone: 'direct', explanationDepth: 'brief' });

  // Partial repo override with explicit undefined must NOT clobber global language.
  await updateProfile(storage, alice, { language: undefined, tone: 'direct' }, repoA);
  const effAliceA = await resolveEffectiveProfile(storage, alice, repoA);
  const effAliceB = await resolveEffectiveProfile(storage, alice, repoB);
  const effBobA = await resolveEffectiveProfile(storage, bob, repoA);

  assert.equal(effAliceA.language, 'es');
  assert.equal(effAliceA.tone, 'direct');
  assert.equal(effAliceA.explanationDepth, 'detailed');
  assert.equal(effAliceB.tone, 'friendly');
  assert.equal(effBobA.language, 'de');
  assert.equal(effBobA.tone, 'direct');

  // Global update does not overwrite repoA override.
  await updateProfile(storage, alice, { tone: 'professional' });
  const effAliceAAfter = await resolveEffectiveProfile(storage, alice, repoA);
  assert.equal(effAliceAAfter.tone, 'direct');
});

test('REG-C1: invalid Git email falls back to Git name, and non-Git dir ignores global config', async () => {
  const nonGitDir = mkdtempSync(path.join(tmpdir(), 'dp-reg-nongit-'));
  const gitDir = mkdtempSync(path.join(tmpdir(), 'dp-reg-git-'));
  try {
    const hNonGit = createIntegrationContext(nonGitDir, 'proj-nongit');
    const nonGitId = await resolveDeveloperIdentity(hNonGit.context);
    assert.equal(nonGitId.source, 'fallback');
    assert.equal(nonGitId.developerId, 'unknown-developer');

    // Manual identity in proj-nongit does not leak to proj-other.
    await setManualIdentity(hNonGit.context, 'alice@example.com');
    const hOther = createIntegrationContext(nonGitDir, 'proj-other');
    const otherId = await resolveDeveloperIdentity(hOther.context);
    assert.equal(otherId.source, 'fallback');

    // Invalid git email falls back to git name.
    const invalidEmailId = await resolveDeveloperIdentity(hNonGit.context, {
      gitIdentity: { email: 'not-an-email', name: 'Alice Smith' },
    });
    assert.equal(invalidEmailId.source, 'git-name');
    assert.equal(invalidEmailId.developerId, 'alice-smith');

    // Empty/punctuation-only git name falls back to manual identity (when set).
    const punctId = await resolveDeveloperIdentity(hNonGit.context, {
      gitIdentity: { email: '<>', name: '---' },
    });
    assert.equal(punctId.source, 'manual');
    assert.equal(punctId.developerId, 'alice@example.com');

    // Real git repo detects local git config and reflects changes immediately.
    execFileSync('git', ['init'], { cwd: gitDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev1@example.com'], { cwd: gitDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev One'], { cwd: gitDir, stdio: 'ignore' });

    const hGit = createIntegrationContext(gitDir, 'proj-git');
    const id1 = await resolveDeveloperIdentity(hGit.context);
    assert.equal(id1.source, 'git-email');
    assert.equal(id1.developerId, 'dev1@example.com');

    execFileSync('git', ['config', 'user.email', 'dev2@example.com'], { cwd: gitDir, stdio: 'ignore' });
    const id2 = await resolveDeveloperIdentity(hGit.context);
    assert.equal(id2.developerId, 'dev2@example.com');
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(gitDir, { recursive: true, force: true });
  }
});

test('REG-C2: resolveRepositoryIdentity and normalizeRepoId never throw on missing location or root path', () => {
  assert.equal(normalizeRepoId('/'), '/');
  const emptyCtx = { app: { version: '2.5.1' }, storage: createMemoryStorage() } as unknown as Context;
  const repo = resolveRepositoryIdentity(emptyCtx);
  assert.equal(repo.repoId, 'unknown-repository');
});

test('REG-D1: injectProfileIntoContext deduplicates prior personalization parts and preserves repo rules', async () => {
  const input = {
    system: [
      { type: 'text', text: 'Mandatory repo rules' },
      { type: 'text', text: '## Developer Personalization Preferences\n\n- Language: en' },
    ],
  } as unknown as SessionContext;

  await injectProfileIntoContext(input, {
    resolveDeveloperId: async () => 'alice@example.com',
    resolveRepoId: () => '/repos/app',
    loadProfile: async (id) => buildProfile(id, { language: 'fr', explanationDepth: 'detailed', tone: 'direct' }),
  });

  assert.equal(input.system.length, 2);
  assert.equal((input.system[0] as { text: string }).text, 'Mandatory repo rules');
  assert.match((input.system[1] as { text: string }).text, /French \(fr\)/);
});

test('REG-E1: buildPreferenceInstruction includes actionable guidance for all preference fields', () => {
  const profile = buildProfile('alice@example.com', {
    language: 'ja',
    explanationDepth: 'detailed',
    tone: 'direct',
    codingConventions: ['strict-typescript', '2-space-indent'],
    commentStyle: 'jsdoc-docstrings',
    documentationStyle: 'markdown-readme-with-examples',
    commitMessageStyle: 'conventional-commits',
    prWritingStyle: 'structured-markdown-with-checklist',
  });
  const text = (buildPreferenceInstruction(profile) as { text: string }).text;
  assert.match(text, /Japanese \(ja\)/);
  assert.match(text, /step-by-step explanations/);
  assert.match(text, /"direct" communication tone/);
  assert.match(text, /strict-typescript; 2-space-indent/);
  assert.match(text, /"jsdoc-docstrings"/);
  assert.match(text, /"markdown-readme-with-examples"/);
  assert.match(text, /"conventional-commits"/);
  assert.match(text, /"structured-markdown-with-checklist"/);
});

test('REG-G1: command parsing, reset scope validation, empty value rejection, and setup clearing', async () => {
  assert.deepEqual(
    parseKeyValues('tone="friendly and concise" language=\'hi\''),
    { tone: 'friendly and concise', language: 'hi' },
  );

  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-reg-g1-'));
  try {
    const h = createIntegrationContext(tempDir);
    const reg = await registerOnboardingFormHandler(h.context);

    // Case-insensitive command + newline separator.
    await h.invoke('/Preferences\nupdate language=es tone="direct"');
    assert.match(h.prompts.at(-1)?.text ?? '', /Updated 2 preference\(s\)/);

    // Empty language rejected.
    await h.invoke('/preferences update language=');
    assert.match(h.prompts.at(-1)?.text ?? '', /value cannot be empty/);

    // Invalid reset scope rejected without deleting global profile.
    await h.invoke('/preferences reset scope=reop confirm=true');
    assert.match(h.prompts.at(-1)?.text ?? '', /Invalid reset scope/);
    const stillExists = await readProfile(h.storage, 'unknown-developer');
    assert.equal(stillExists?.language, 'es');

    // Invalid github connect mode rejected.
    await h.invoke('/preferences github connect mode=bogus');
    assert.match(h.prompts.at(-1)?.text ?? '', /Invalid mode/);

    // Setup form can clear codingConventions and commentStyle.
    await h.invoke('/preferences update codingConventions=prettier commentStyle=jsdoc');
    await h.invoke('/preferences setup');
    h.emitEvent({
      type: 'form.replied',
      data: {
        id: h.createdForms[0].id,
        answer: {
          language: 'en',
          explanationDepth: 'brief',
          tone: 'professional',
          codingConventions: '',
          commentStyle: '',
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const afterSetup = await readProfile(h.storage, 'unknown-developer');
    assert.deepEqual(afterSetup?.codingConventions, []);
    assert.equal(afterSetup?.commentStyle, '');

    await reg.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('REG-H1: storage handles corrupt records, duplicate create, and concurrent updates safely', async () => {
  const storage = createMemoryStorage();
  const dev = 'alice@example.com';

  // Corrupt records return null instead of throwing.
  await storage.set('developer-personalization:profile:global:corrupt', 'not-an-object');
  assert.equal(await readProfile(storage, 'corrupt'), null);
  assert.equal(safeProfile({ developerId: '', language: 'en', explanationDepth: 'brief', tone: 'direct', codingConventions: [], commentStyle: '', documentationStyle: '', commitMessageStyle: '', prWritingStyle: '', source: 'manual', updatedAt: 'x', schemaVersion: 1 }), null);
  assert.equal(safeRepoOverride({ developerId: 'alice', source: 'invalid-source' }), null);

  await createProfile(storage, dev, { language: 'en', tone: 'professional' });
  await assert.rejects(() => createProfile(storage, dev, { language: 'es' }), /Profile already exists/);

  // Concurrent updates serialize without losing either field.
  await Promise.all([
    updateProfile(storage, dev, { language: 'hi' }),
    updateProfile(storage, dev, { tone: 'friendly' }),
  ]);
  const merged = await readProfile(storage, dev);
  assert.equal(merged?.language, 'hi');
  assert.equal(merged?.tone, 'friendly');

  assert.equal(await resetProfile(storage, dev), true);
  assert.equal(await readRepoOverrides(storage, dev, '/missing'), null);
});

test('REG-E2: Punjabi (pa) directive explicitly requires Punjabi in Gurmukhi script without affecting Hindi (hi)', () => {
  const punjabiProfile = buildProfile('alice@example.com', { language: 'pa' });
  const punjabiText = (buildPreferenceInstruction(punjabiProfile) as { text: string }).text;
  assert.match(punjabiText, /- Language: pa/);
  assert.match(punjabiText, /Punjabi \(pa\)/);
  assert.match(punjabiText, /Gurmukhi script \(ਪੰਜਾਬੀ\)/);
  assert.match(punjabiText, /do NOT respond in Hindi or Devanagari script/);

  const hindiProfile = buildProfile('alice@example.com', { language: 'hi' });
  const hindiText = (buildPreferenceInstruction(hindiProfile) as { text: string }).text;
  assert.match(hindiText, /- Language: hi/);
  assert.match(hindiText, /Hindi \(hi\)/);
  assert.doesNotMatch(hindiText, /Gurmukhi/);
});
