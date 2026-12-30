import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@opencode/plugin/promise/plugin';
import type { CommandInvocation } from '@opencode/plugin/promise/command';
import {
  discoverGitHubMcp,
  extractGitHubSignalsFromToolOutput,
  readGitHubSignals,
  registerGitHubMcpHooks,
  registerGitHubMcpServer,
} from '../src/github/index.js';
import { parseGitHubRepoSlug } from '../src/identity/index.js';
import { handlePreferencesCommand } from '../src/commands/preferences.js';
import { createMemoryStorage } from './helpers.js';

function githubTool(id: string, name: string) {
  return { id, name, options: { namespace: 'github' } };
}

test('parseGitHubRepoSlug and extractGitHubSignalsFromToolOutput parse remotes and PR/commit styles', () => {
  assert.equal(parseGitHubRepoSlug('https://github.com/octocat/hello-world.git'), 'octocat/hello-world');
  assert.equal(parseGitHubRepoSlug('git@github.com:octocat/hello-world.git'), 'octocat/hello-world');
  assert.equal(parseGitHubRepoSlug('https://gitlab.com/org/repo.git'), null);

  const prSignal = extractGitHubSignalsFromToolOutput(
    'github_get_pull_request',
    '## Summary\nFixes auth\n\n## Testing\n- [x] Unit tests pass',
  );
  assert.equal(prSignal.prObserved, true);
  assert.equal(prSignal.prWritingStyle, 'structured-markdown-with-checklist');

  const commitSignal = extractGitHubSignalsFromToolOutput(
    'github_list_commits',
    '["feat(api): add endpoint", "fix: edge case"]',
  );
  assert.equal(commitSignal.commitObserved, true);
  assert.equal(commitSignal.commitMessageStyle, 'conventional-commits');
});

test('discoverGitHubMcp reports server registration and connection states independently of tools', async () => {
  const scenarios = [
    { status: 'connected', expectedConnected: true, error: null },
    { status: 'pending', expectedConnected: false, error: null },
    { status: 'disabled', expectedConnected: false, error: null },
    { status: 'needs_auth', expectedConnected: false, error: 'authentication required' },
    { status: 'failed', expectedConnected: false, error: 'server failed to start' },
  ] as const;

  for (const scenario of scenarios) {
    const context = {
      mcp: {
        async list() {
          return {
            location: {},
            data: [
              {
                name: 'github',
                status: {
                  status: scenario.status,
                  ...(scenario.error ? { error: scenario.error } : {}),
                },
              },
            ],
          };
        },
      },
      tool: {
        async list() {
          return [];
        },
      },
    } as unknown as Context;

    const result = await discoverGitHubMcp(context);

    assert.equal(
      result.serverRegistered,
      true,
      `serverRegistered should be true for ${scenario.status}`,
    );
    assert.equal(
      result.serverConnected,
      scenario.expectedConnected,
      `serverConnected should be ${scenario.expectedConnected} for ${scenario.status}`,
    );
    assert.equal(result.status, scenario.status);
    assert.equal(result.error, scenario.error);
    assert.equal(result.toolsAvailable, false);
    assert.equal(result.serverName, 'github');
    assert.equal(result.mcpDiscoveryError, null);
    assert.equal(result.toolDiscoveryError, null);
  }
});

test('discoverGitHubMcp reports tools available without server metadata', async () => {
  const context = {
    mcp: {
      async list() {
        return { location: {}, data: [] };
      },
    },
    tool: {
      async list() {
        return [
          githubTool('github_search_repositories', 'search_repositories'),
          githubTool('github_get_pull_request', 'get_pull_request'),
        ];
      },
    },
  } as unknown as Context;

  const result = await discoverGitHubMcp(context);

  assert.equal(result.toolsAvailable, true);
  assert.equal(result.serverRegistered, false);
  assert.equal(result.serverConnected, false);
  assert.equal(result.serverName, null);
  assert.equal(result.status, null);
  assert.equal(result.error, null);
  assert.deepEqual(result.tools, ['github_search_repositories', 'github_get_pull_request']);
  assert.equal(result.toolDiscoveryError, null);
  assert.equal(result.mcpDiscoveryError, null);
});

test('discoverGitHubMcp reports neither when no server is registered and no tools are available', async () => {
  const context = {
    mcp: {
      async list() {
        return { location: {}, data: [] };
      },
    },
    tool: {
      async list() {
        return [];
      },
    },
  } as unknown as Context;

  const result = await discoverGitHubMcp(context);

  assert.equal(result.toolsAvailable, false);
  assert.equal(result.serverRegistered, false);
  assert.equal(result.serverConnected, false);
  assert.equal(result.serverName, null);
  assert.equal(result.status, null);
  assert.equal(result.error, null);
  assert.deepEqual(result.tools, []);
  assert.equal(result.toolDiscoveryError, null);
  assert.equal(result.mcpDiscoveryError, null);
});

test('discoverGitHubMcp isolates MCP discovery errors while preserving available tools', async () => {
  const context = {
    mcp: {
      async list() {
        throw new Error('MCP list failed with Bearer secret-token-123');
      },
    },
    tool: {
      async list() {
        return [githubTool('github_search_repositories', 'search_repositories')];
      },
    },
  } as unknown as Context;

  const result = await discoverGitHubMcp(context);

  assert.equal(result.toolsAvailable, true);
  assert.deepEqual(result.tools, ['github_search_repositories']);
  assert.equal(result.serverRegistered, false);
  assert.equal(result.serverConnected, false);
  assert.equal(result.mcpDiscoveryError, 'MCP list failed with Bearer [redacted]');
  assert.equal(result.toolDiscoveryError, null);
});

test('discoverGitHubMcp isolates tool discovery errors while preserving server status', async () => {
  const context = {
    mcp: {
      async list() {
        return {
          location: {},
          data: [{ name: 'github', status: { status: 'connected' } }],
        };
      },
    },
    tool: {
      async list() {
        throw new Error('tool registry offline');
      },
    },
  } as unknown as Context;

  const result = await discoverGitHubMcp(context);

  assert.equal(result.toolsAvailable, false);
  assert.deepEqual(result.tools, []);
  assert.equal(result.serverRegistered, true);
  assert.equal(result.serverConnected, true);
  assert.equal(result.status, 'connected');
  assert.equal(result.toolDiscoveryError, 'tool registry offline');
  assert.equal(result.mcpDiscoveryError, null);
});

test('/preferences github reports available tools without claiming the server is connected', async () => {
  const storage = createMemoryStorage();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const context = {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: 'proj-tools-only',
        directory: 'C:\\non-git-tools-only',
        canonical: 'C:\\non-git-tools-only',
      },
    },
    storage,
    session: {
      async prompt(input: { sessionID: string; text: string }) {
        prompts.push(input);
      },
    },
    mcp: {
      async list() {
        return { location: {}, data: [] };
      },
    },
    tool: {
      async list() {
        return [githubTool('github_search_repositories', 'search_repositories')];
      },
    },
  } as unknown as Context;

  await handlePreferencesCommand(context, {
    sessionID: 'sess-tools-only',
    prompt: { text: '/preferences github' },
  } as unknown as CommandInvocation);

  const output = prompts.at(-1)?.text ?? '';
  assert.match(output, /GitHub MCP tools: github_search_repositories/);
  assert.match(output, /MCP server registered: no/);
  assert.match(output, /MCP server connected: no/);
  assert.match(output, /MCP server status: not reported/);
  assert.doesNotMatch(output, /MCP server connected: yes/);
  assert.doesNotMatch(output, /GitHub MCP is connected/);
  assert.doesNotMatch(output, /\/preferences github connect/);
});

test('registerGitHubMcpServer configures local and remote servers with resolved GITHUB_PAT and validates missing PAT', async () => {
  const previousPat = process.env.GITHUB_PAT;
  const testPat = '  fake-test-pat-value  ';
  const expectedPat = 'fake-test-pat-value';
  const mcpStore = new Map<string, Record<string, unknown>>();
  let reloadCount = 0;
  const context = {
    mcp: {
      async transform(
        fn: (editor: { get: (n: string) => unknown; set: (n: string, c: unknown) => void }) => void,
      ) {
        fn({
          get: (n) => mcpStore.get(n),
          set: (n, c) => mcpStore.set(n, c as Record<string, unknown>),
        });
        return { dispose: async () => undefined };
      },
      async reload() {
        reloadCount += 1;
      },
    },
  } as unknown as Context;

  try {
    process.env.GITHUB_PAT = testPat;

    await registerGitHubMcpServer(context, { mode: 'remote' });
    const remote = mcpStore.get('github');
    assert.equal(remote?.type, 'remote');
    assert.equal(remote?.url, 'https://api.githubcopilot.com/mcp/');
    assert.equal(remote?.oauth, false);
    assert.deepEqual(remote?.headers, { Authorization: `Bearer ${expectedPat}` });

    await registerGitHubMcpServer(context, { mode: 'local' });
    const local = mcpStore.get('github');
    assert.equal(local?.type, 'local');
    assert.deepEqual(local?.command, ['npx', '-y', '@modelcontextprotocol/server-github']);
    assert.deepEqual(local?.environment, { GITHUB_PERSONAL_ACCESS_TOKEN: expectedPat });
    assert.equal(reloadCount, 2);

    delete process.env.GITHUB_PAT;

    await assert.rejects(
      () => registerGitHubMcpServer(context, { mode: 'remote' }),
      /GITHUB_PAT/,
    );
    await assert.rejects(
      () => registerGitHubMcpServer(context, { mode: 'local' }),
      /GITHUB_PAT/,
    );
    assert.equal(reloadCount, 2);

    await registerGitHubMcpServer(context, { mode: 'remote', identity: 'github-cli' });
    const identityRemote = mcpStore.get('github');
    assert.equal(identityRemote?.type, 'remote');
    assert.equal(identityRemote?.url, 'https://api.githubcopilot.com/mcp/');
    assert.equal(identityRemote?.oauth, false);
    assert.equal(identityRemote?.identity, 'github-cli');
    assert.equal('headers' in (identityRemote ?? {}), false);
    assert.equal(reloadCount, 3);
  } finally {
    if (previousPat === undefined) {
      delete process.env.GITHUB_PAT;
    } else {
      process.env.GITHUB_PAT = previousPat;
    }
  }
});

test('/preferences github connect identity=github-cli works without GITHUB_PAT', async () => {
  const previousPat = process.env.GITHUB_PAT;
  delete process.env.GITHUB_PAT;

  try {
    const mcpStore = new Map<string, Record<string, unknown>>();
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const context = {
      app: { version: '2.5.1' },
      storage: createMemoryStorage(),
      session: {
        async prompt(input: { sessionID: string; text: string }) {
          prompts.push(input);
        },
      },
      mcp: {
        async list() {
          return { location: {}, data: [] };
        },
        async transform(
          fn: (editor: { get: (n: string) => unknown; set: (n: string, c: unknown) => void }) => void,
        ) {
          fn({
            get: (name) => mcpStore.get(name),
            set: (name, config) => mcpStore.set(name, config as Record<string, unknown>),
          });
          return { dispose: async () => undefined };
        },
        async reload() {},
      },
      tool: {
        async list() {
          return [];
        },
      },
    } as unknown as Context;

    await handlePreferencesCommand(context, {
      sessionID: 'sess-identity',
      prompt: { text: '/preferences github connect identity=github-cli' },
    } as unknown as CommandInvocation);

    const output = prompts.at(-1)?.text ?? '';
    assert.match(output, /Mode: remote/);
    const config = mcpStore.get('github');
    assert.equal(config?.type, 'remote');
    assert.equal(config?.identity, 'github-cli');
    assert.equal('headers' in (config ?? {}), false);
  } finally {
    if (previousPat === undefined) {
      delete process.env.GITHUB_PAT;
    } else {
      process.env.GITHUB_PAT = previousPat;
    }
  }
});

test('discoverGitHubMcp, registerGitHubMcpServer, hooks, and /preferences github command work together', async () => {
  const storage = createMemoryStorage();
  const mcpStore = new Map<string, Record<string, unknown>>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const toolHooks: Array<(event: { tool: string; status: string; result?: unknown }) => Promise<void>> = [];
  let reloaded = false;
  let serverStatus = 'connected';

  const context = {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: 'proj-gh',
        directory: 'C:\\non-git-gh-test',
        canonical: 'C:\\non-git-gh-test',
      },
    },
    storage,
    session: {
      async prompt(input: { sessionID: string; text: string }) {
        prompts.push(input);
      },
    },
    mcp: {
      async list() {
        return {
          location: {
            project: {
              directory: 'C:\\non-git-gh-test',
            },
          },
          data: Array.from(mcpStore.entries()).map(([name, cfg]) => ({
            name,
            status: { status: serverStatus },
            ...cfg,
          })),
        };
      },
      async transform(fn: (editor: { get: (n: string) => unknown; set: (n: string, c: unknown) => void }) => void) {
        fn({
          get: (n) => mcpStore.get(n),
          set: (n, c) => mcpStore.set(n, c as Record<string, unknown>),
        });
        return { dispose: async () => undefined };
      },
      async reload() {
        reloaded = true;
      },
    },
    tool: {
      async list() {
        return mcpStore.has('github')
          ? [
              githubTool('github_get_pull_request', 'get_pull_request'),
              githubTool('github_list_commits', 'list_commits'),
            ]
          : [];
      },
      async hook(name: string, fn: (event: { tool: string; status: string; result?: unknown }) => Promise<void>) {
        if (name === 'execute.after') toolHooks.push(fn);
        return { dispose: async () => undefined };
      },
    },
  } as unknown as Context;

  const initial = await discoverGitHubMcp(context);
  assert.equal(initial.toolsAvailable, false);
  assert.equal(initial.serverRegistered, false);
  assert.equal(initial.serverConnected, false);

  const previousPat = process.env.GITHUB_PAT;
  process.env.GITHUB_PAT = 'fake-integration-pat';
  try {
    await registerGitHubMcpServer(context, { mode: 'remote' });
  } finally {
    if (previousPat === undefined) {
      delete process.env.GITHUB_PAT;
    } else {
      process.env.GITHUB_PAT = previousPat;
    }
  }
  assert.equal(reloaded, true);

  const connected = await discoverGitHubMcp(context);
  assert.equal(connected.toolsAvailable, true);
  assert.equal(connected.serverRegistered, true);
  assert.equal(connected.serverConnected, true);
  assert.equal(connected.serverName, 'github');
  assert.equal(connected.status, 'connected');
  assert.deepEqual(connected.tools, ['github_get_pull_request', 'github_list_commits']);

  // Tools can remain visible while the server is not connected.
  serverStatus = 'needs_auth';
  const needsAuth = await discoverGitHubMcp(context);
  assert.equal(needsAuth.toolsAvailable, true);
  assert.equal(needsAuth.serverRegistered, true);
  assert.equal(needsAuth.serverConnected, false);
  assert.equal(needsAuth.status, 'needs_auth');

  serverStatus = 'failed';
  const failed = await discoverGitHubMcp(context);
  assert.equal(failed.toolsAvailable, true);
  assert.equal(failed.serverRegistered, true);
  assert.equal(failed.serverConnected, false);
  assert.equal(failed.status, 'failed');

  // Restore connected state for the remaining integration checks.
  serverStatus = 'connected';

  const hookReg = await registerGitHubMcpHooks(context);
  await toolHooks[0]({
    tool: 'github_get_pull_request',
    status: 'completed',
    result: '## Summary\nRefactor storage\n- [x] Verified',
  });

  const savedSignals = await readGitHubSignals(storage, 'unknown-developer', 'c-/non-git-gh-test');
  assert.equal(savedSignals?.observedPrCount, 1);
  assert.equal(savedSignals?.prWritingStyle, 'structured-markdown-with-checklist');

  await handlePreferencesCommand(context, {
    sessionID: 'sess-gh',
    prompt: { text: '/preferences github' },
  } as unknown as CommandInvocation);

  const output = prompts.at(-1)?.text ?? '';
  assert.match(output, /GitHub MCP tools: github_get_pull_request, github_list_commits/);
  assert.match(output, /MCP server registered: yes \(github\)/);
  assert.match(output, /MCP server connected: yes/);
  assert.match(output, /MCP server status: connected/);
  assert.match(output, /Inferred PR style: structured-markdown-with-checklist/);

  await hookReg.dispose();
});
