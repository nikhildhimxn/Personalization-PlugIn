
import type { Context } from '@opencode/plugin/promise/plugin';
import type { Registration } from '@opencode/plugin/promise/registration';
import type { StorageDomain } from '@opencode/plugin/promise/storage';
import type { Mcp } from '@opencode/schema/mcp';
import { PLUGIN_NAMESPACE } from '../profile/schema.js';
import { detectGitRemoteUrl, parseGitHubRepoSlug } from '../identity/git.js';
import { resolveDeveloperIdentity, resolveRepositoryIdentity } from '../identity/resolver.js';

export const GITHUB_MCP_SERVER_NAME = 'github';
export const GITHUB_REMOTE_MCP_URL = 'https://api.githubcopilot.com/mcp/';

const GITHUB_SIGNALS_KEY_PREFIX = `${PLUGIN_NAMESPACE}:github-signals:`;

function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]');
}

function errorMessage(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

export interface GitHubMcpStatus {
  readonly toolsAvailable: boolean;
  readonly serverRegistered: boolean;
  readonly serverConnected: boolean;
  readonly serverName: string | null;
  readonly status: string | null;
  readonly error: string | null;
  readonly repoSlug: string | null;
  readonly tools: readonly string[];
  readonly toolDiscoveryError: string | null;
  readonly mcpDiscoveryError: string | null;
}

export interface GitHubSignals {
  readonly repoSlug?: string;
  readonly prWritingStyle?: string;
  readonly commitMessageStyle?: string;
  readonly observedPrCount: number;
  readonly observedCommitCount: number;
  readonly updatedAt: string;
}

type StoredValue = Parameters<StorageDomain['set']>[1];

export function githubSignalsKey(developerId: string, repoId: string): string {
  return `${GITHUB_SIGNALS_KEY_PREFIX}${developerId}:${repoId}`;
}

export async function readGitHubSignals(
  storage: StorageDomain,
  developerId: string,
  repoId: string,
): Promise<GitHubSignals | null> {
  const raw = await storage.get(githubSignalsKey(developerId, repoId));

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const obj = raw as Record<string, unknown>;

  if (
    typeof obj.observedPrCount !== 'number' ||
    typeof obj.observedCommitCount !== 'number'
  ) {
    return null;
  }

  return {
    repoSlug: typeof obj.repoSlug === 'string' ? obj.repoSlug : undefined,
    prWritingStyle:
      typeof obj.prWritingStyle === 'string' ? obj.prWritingStyle : undefined,
    commitMessageStyle:
      typeof obj.commitMessageStyle === 'string'
        ? obj.commitMessageStyle
        : undefined,
    observedPrCount: obj.observedPrCount,
    observedCommitCount: obj.observedCommitCount,
    updatedAt:
      typeof obj.updatedAt === 'string'
        ? obj.updatedAt
        : new Date().toISOString(),
  };
}

export async function writeGitHubSignals(
  storage: StorageDomain,
  developerId: string,
  repoId: string,
  signals: GitHubSignals,
): Promise<void> {
  await storage.set(
    githubSignalsKey(developerId, repoId),
    signals as unknown as StoredValue,
  );
}

interface NormalizedMcpServer {
  readonly name: string;
  readonly title?: string;
  readonly integrationID?: string;
  readonly status: string;
  readonly error: string | null;
}

function normalizeServerEntry(
  entry: unknown,
  fallbackName?: string,
): NormalizedMcpServer | null {
  if (!entry || typeof entry !== 'object') return null;

  const obj = entry as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name : fallbackName;

  if (!name) return null;

  const rawStatus = obj.status;
  let status = 'unknown';
  let error: string | null = null;

  if (typeof rawStatus === 'string') {
    status = rawStatus;
  } else if (rawStatus && typeof rawStatus === 'object') {
    const sObj = rawStatus as Record<string, unknown>;

    if (typeof sObj.status === 'string') status = sObj.status;
    if (typeof sObj.error === 'string') error = redactSecrets(sObj.error);
  }

  return {
    name,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    integrationID:
      typeof obj.integrationID === 'string' ? obj.integrationID : undefined,
    status,
    error,
  };
}

function normalizeServerList(raw: unknown): NormalizedMcpServer[] {
  const payload =
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    Array.isArray((raw as Record<string, unknown>).data)
      ? (raw as { data: unknown[] }).data
      : raw;

  if (Array.isArray(payload)) {
    return payload
      .map((item) => normalizeServerEntry(item))
      .filter((item): item is NormalizedMcpServer => item !== null);
  }

  if (payload && typeof payload === 'object') {
    return Object.entries(payload as Record<string, unknown>)
      .map(([name, val]) => normalizeServerEntry(val, name))
      .filter((item): item is NormalizedMcpServer => item !== null);
  }

  return [];
}

function isGitHubTool(tool: unknown): boolean {
  if (!tool || typeof tool !== 'object') return false;

  const obj = tool as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id : '';
  const name = typeof obj.name === 'string' ? obj.name : '';
  const options =
    obj.options && typeof obj.options === 'object'
      ? (obj.options as Record<string, unknown>)
      : null;
  const namespace =
    options && typeof options.namespace === 'string' ? options.namespace : '';

  return (
    /github/i.test(namespace) || /github/i.test(id) || /github/i.test(name)
  );
}

/**
 * Discover GitHub MCP tools first, then inspect MCP server metadata as a
 * secondary source. Tool visibility and server connection are tracked
 * independently so one source failing never hides the other.
 */
export async function discoverGitHubMcp(
  context: Pick<Context, 'mcp' | 'tool' | 'location'>,
  cwdOverride?: string,
): Promise<GitHubMcpStatus> {
  const cwd = cwdOverride ?? context.location?.project?.directory;
  const remoteUrl = cwd ? await detectGitRemoteUrl(cwd) : null;
  const repoSlug = remoteUrl ? parseGitHubRepoSlug(remoteUrl) : null;

  let tools: string[] = [];
  let toolDiscoveryError: string | null = null;

  try {
    if (context.tool && typeof context.tool.list === 'function') {
      const listed = await context.tool.list();
      tools = listed
        .filter((tool) => isGitHubTool(tool))
        .map((tool) => tool.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
    }
  } catch (err) {
    toolDiscoveryError = errorMessage(err);
  }

  let servers: NormalizedMcpServer[] = [];
  let mcpDiscoveryError: string | null = null;

  try {
    if (context.mcp && typeof context.mcp.list === 'function') {
      servers = normalizeServerList(await context.mcp.list());
    }
  } catch (err) {
    mcpDiscoveryError = errorMessage(err);
  }

  const githubServer =
    servers.find(
      (s) =>
        /github/i.test(s.name) ||
        (s.title !== undefined && /github/i.test(s.title)) ||
        (s.integrationID !== undefined && /github/i.test(s.integrationID)),
    ) ?? null;

  return {
    toolsAvailable: tools.length > 0,
    serverRegistered: githubServer !== null,
    serverConnected: githubServer?.status === 'connected',
    serverName: githubServer?.name ?? null,
    status: githubServer?.status ?? null,
    error: githubServer?.error ?? null,
    repoSlug,
    tools,
    toolDiscoveryError,
    mcpDiscoveryError,
  };
}

export interface RegisterGitHubMcpOptions {
  readonly mode?: 'remote' | 'local';
  readonly serverName?: string;
  readonly url?: string;
  readonly identity?: string;
}

/**
 * Register a GitHub MCP server configuration in OpenCode via
 * context.mcp.transform and reload MCP servers.
 */
export async function registerGitHubMcpServer(
  context: Pick<Context, 'mcp'>,
  options: RegisterGitHubMcpOptions = {},
): Promise<Registration> {
  const serverName = options.serverName ?? GITHUB_MCP_SERVER_NAME;
  const mode = options.mode ?? 'remote';
  const pat = process.env.GITHUB_PAT?.trim();

  let config: Mcp.ServerConfig;
  if (mode === 'local') {
    if (!pat) {
      throw new Error(
        'GitHub credentials are missing: set GITHUB_PAT in the OpenCode environment before connecting.',
      );
    }
    config = {
      type: 'local',
      command: ['npx', '-y', '@modelcontextprotocol/server-github'],
      environment: {
        GITHUB_PERSONAL_ACCESS_TOKEN: pat,
      },
    } as unknown as Mcp.ServerConfig;
  } else if (options.identity) {
    config = {
      type: 'remote',
      url: options.url ?? GITHUB_REMOTE_MCP_URL,
      oauth: false,
      identity: options.identity,
    } as unknown as Mcp.ServerConfig;
  } else {
    if (!pat) {
      throw new Error(
        'GitHub credentials are missing: set GITHUB_PAT in the OpenCode environment before connecting, or pass an OpenCode identity (for example `identity=github-cli`).',
      );
    }
    config = {
      type: 'remote',
      url: options.url ?? GITHUB_REMOTE_MCP_URL,
      oauth: false,
      headers: {
        Authorization: `Bearer ${pat}`,
      },
    } as unknown as Mcp.ServerConfig;
  }

  const registration = await context.mcp.transform((editor) => {
    editor.set(serverName, config);
  });

  await context.mcp.reload();

  return registration;
}

/**
 * Extract PR / commit style hints from raw GitHub MCP tool output text.
 */
export function extractGitHubSignalsFromToolOutput(
  toolId: string,
  outputText: string,
): {
  readonly prWritingStyle?: string;
  readonly commitMessageStyle?: string;
  readonly prObserved: boolean;
  readonly commitObserved: boolean;
} {
  const isPrTool = /pull_request|pullrequest|\bpr\b/i.test(toolId);
  const isCommitTool = /commit/i.test(toolId);

  let prWritingStyle: string | undefined;
  let commitMessageStyle: string | undefined;

  if (isPrTool && outputText.trim().length > 0) {
    const hasChecklist = /- \[[ xX]\]/.test(outputText);

    const hasHeadings =
      /^#{1,3}\s+(summary|description|changes|testing|test plan|context)/im.test(
        outputText,
      );

    if (hasHeadings && hasChecklist) {
      prWritingStyle = 'structured-markdown-with-checklist';
    } else if (hasHeadings) {
      prWritingStyle = 'structured-markdown';
    } else if (outputText.length > 0) {
      prWritingStyle = 'concise-summary';
    }
  }

  if (isCommitTool && outputText.trim().length > 0) {
    const conventionalMatches = outputText.match(
      /(?:^|\n|["'])(feat|fix|chore|docs|refactor|perf|test|build|ci)(\([^)]+\))?!?:/gm,
    );

    if (conventionalMatches && conventionalMatches.length > 0) {
      commitMessageStyle = 'conventional-commits';
    }
  }

  return {
    prWritingStyle,
    commitMessageStyle,
    prObserved: isPrTool && outputText.trim().length > 0,
    commitObserved: isCommitTool && outputText.trim().length > 0,
  };
}

/**
 * Listen to completed GitHub MCP tool executions and record inferred PR/commit
 * style cues into plugin storage for /preferences learn.
 */
export async function registerGitHubMcpHooks(
  context: Context,
): Promise<Registration> {
  if (!context.tool || typeof context.tool.hook !== 'function') {
    return { dispose: async () => undefined };
  }

  return context.tool.hook('execute.after', async (event) => {
    if (event.status !== 'completed') return;
    if (!/github/i.test(event.tool)) return;

    const rawText =
      typeof event.result === 'string'
        ? event.result
        : JSON.stringify(event.result ?? '');

    const extracted = extractGitHubSignalsFromToolOutput(event.tool, rawText);

    if (!extracted.prObserved && !extracted.commitObserved) return;

    try {
      const identity = await resolveDeveloperIdentity(context, {
        cwd: context.location?.project?.directory,
      });

      const repo = resolveRepositoryIdentity(context);

      const remoteUrl = context.location?.project?.directory
        ? await detectGitRemoteUrl(context.location.project.directory)
        : null;

      const repoSlug = remoteUrl ? parseGitHubRepoSlug(remoteUrl) : null;

      const existing = await readGitHubSignals(
        context.storage,
        identity.developerId,
        repo.repoId,
      );

      const updated: GitHubSignals = {
        repoSlug: repoSlug ?? existing?.repoSlug,
        prWritingStyle: extracted.prWritingStyle ?? existing?.prWritingStyle,
        commitMessageStyle:
          extracted.commitMessageStyle ?? existing?.commitMessageStyle,
        observedPrCount:
          (existing?.observedPrCount ?? 0) + (extracted.prObserved ? 1 : 0),
        observedCommitCount:
          (existing?.observedCommitCount ?? 0) +
          (extracted.commitObserved ? 1 : 0),
        updatedAt: new Date().toISOString(),
      };

      await writeGitHubSignals(
        context.storage,
        identity.developerId,
        repo.repoId,
        updated,
      );
    } catch {
      // Passive GitHub signal capture must never break tool execution.
    }
  });
}
