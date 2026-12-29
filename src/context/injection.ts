/**
 * Developer Personalization — automatic profile loading and context injection.
 *
 * Registers an OpenCode `context` session hook so that, on every AI request,
 * the developer's effective personalization profile is loaded from Stage 1
 * storage and injected as a structured system instruction.
 *
 * Design notes:
 *   - The hook runs per request, so profile updates take effect without
 *     restarting OpenCode (requirement: reload for subsequent requests).
 *   - Preferences are appended to the existing `system` instructions; they are
 *     never used to replace or override mandatory repository/project rules or
 *     explicit user instructions (lower in the stated preference priority).
 *   - All failures (identity, storage, invalid profile) degrade gracefully to
 *     sensible defaults without breaking the request.
 *
 * The core logic (`injectProfileIntoContext`) is decoupled from the OpenCode
 * host so it can be exercised with mocked dependencies in tests.
 */

import type { Context } from '@opencode/plugin/promise/plugin';
import type { SessionContext } from '@opencode/plugin/promise/session';
import type { Registration } from '@opencode/plugin/promise/registration';
import type { SystemPart } from '@opencode/ai';
import type { DeveloperProfile } from '../profile/schema.js';
import { buildProfile } from '../profile/schema.js';
import { resolveEffectiveProfile } from '../profile/storage.js';
import {
  resolveDeveloperIdentity,
  resolveRepositoryIdentity,
} from '../identity/index.js';

/** Dependencies for the context-injection callback (injected for testing). */
export interface ContextInjectionDeps {
  /** Resolve the developer identifier for the current request. */
  readonly resolveDeveloperId: () => Promise<string>;
  /** Resolve the repository identifier for the current request. */
  readonly resolveRepoId: () => string;
  /** Load the effective profile for the developer+repository. */
  readonly loadProfile: (developerId: string, repoId: string) => Promise<DeveloperProfile | null>;
}

const PERSONALIZATION_HEADER = '## Developer Personalization Preferences';

const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  hi: 'Hindi',
  pa: 'Punjabi',
  es: 'Spanish',
  de: 'German',
  fr: 'French',
  ja: 'Japanese',
  zh: 'Chinese',
  pt: 'Portuguese',
  ko: 'Korean',
  it: 'Italian',
  ru: 'Russian',
  ar: 'Arabic',
};

function formatLanguageDirective(language: string): string {
  const trimmed = language.trim();
  const label = LANGUAGE_LABELS[trimmed.toLowerCase()];
  return label ? `${label} (${trimmed})` : trimmed;
}

function isPunjabiLanguage(language: string): boolean {
  const normalized = language.trim().toLowerCase();
  return normalized === 'pa' || normalized === 'punjabi';
}

const DEPTH_GUIDANCE: Record<DeveloperProfile['explanationDepth'], string> = {
  brief: 'Keep explanations concise and to the point; focus on the answer and key steps without lengthy background.',
  medium: 'Provide balanced explanations with key reasoning and context, avoiding unnecessary verbosity.',
  detailed: 'Provide thorough, step-by-step explanations including rationale, trade-offs, and relevant context.',
};

/**
 * Build a concise, structured preference instruction from a developer profile.
 *
 * Covers language, explanation depth, tone, coding conventions, comments,
 * documentation, commit messages and PR writing. Personal preferences are
 * framed as guidance, never as mandates that override repository standards.
 */
export function buildPreferenceInstruction(profile: DeveloperProfile): SystemPart {
  const languageLabel = formatLanguageDirective(profile.language);
  const punjabiScriptNote = isPunjabiLanguage(profile.language)
    ? ' Use Gurmukhi script (ਪੰਜਾਬੀ) only — do NOT respond in Hindi or Devanagari script.'
    : '';
  const guidanceLines = [
    `- Language: You MUST write your entire natural-language response in ${languageLabel} (even if the user writes in another language or earlier turns in this conversation used a different language), while keeping code, file paths, identifiers, and technical terms accurate.${punjabiScriptNote} Only switch languages if the user explicitly asks you to reply in a different language or a mandatory repository rule requires it.`,
    `- Explanation depth: ${DEPTH_GUIDANCE[profile.explanationDepth]}`,
    `- Tone: Adopt a "${profile.tone}" communication tone across your responses.`,
  ];

  if (profile.codingConventions.length > 0) {
    guidanceLines.push(
      `- Coding conventions: Follow these conventions when writing or editing code: ${profile.codingConventions.join('; ')}.`,
    );
  }
  if (profile.commentStyle) {
    guidanceLines.push(`- Comment style: Use "${profile.commentStyle}" when adding or updating code comments.`);
  }
  if (profile.documentationStyle) {
    guidanceLines.push(`- Documentation style: Use "${profile.documentationStyle}" when writing documentation.`);
  }
  if (profile.commitMessageStyle) {
    guidanceLines.push(`- Commit message style: Format commit messages using "${profile.commitMessageStyle}".`);
  }
  if (profile.prWritingStyle) {
    guidanceLines.push(`- PR writing style: Structure pull request descriptions using "${profile.prWritingStyle}".`);
  }

  const lines = [
    PERSONALIZATION_HEADER,
    '',
    `- Language: ${profile.language}`,
    `- Explanation depth: ${profile.explanationDepth}`,
    `- Tone: ${profile.tone}`,
    `- Coding conventions: ${profile.codingConventions.length
      ? profile.codingConventions.join('; ')
      : 'none specified'}`,
    `- Comment style: ${profile.commentStyle || 'none specified'}`,
    `- Documentation style: ${profile.documentationStyle || 'none specified'}`,
    `- Commit message style: ${profile.commitMessageStyle || 'none specified'}`,
    `- PR writing style: ${profile.prWritingStyle || 'none specified'}`,
    '',
    '### Behavioral Guidance',
    ...guidanceLines,
    '',
    'These are your saved personal preferences. Apply them by default (superseding any',
    'earlier-turn style in this session), unless they conflict with mandatory repository',
    'standards, project rules, or explicit user instructions in the current request.',
  ];
  // SystemPart is structurally { type: "text", text: string, cache?, metadata? }.
  // Constructing a plain object literal avoids a runtime import of @opencode/ai.
  return { type: 'text' as const, text: lines.join('\n') };
}

function isPersonalizationPart(part: SystemPart): boolean {
  return (
    part !== null &&
    typeof part === 'object' &&
    part.type === 'text' &&
    typeof part.text === 'string' &&
    part.text.startsWith(PERSONALIZATION_HEADER)
  );
}

/**
 * Load the effective profile for the given developer and repository and push a
 * preference instruction onto the request's system instructions.
 *
 * Removes any stale personalization instruction part first so repeated hook
 * invocations never produce duplicate or contradictory instructions.
 * Falls back to a defaults-only profile when nothing is stored or when loading
 * fails, so the request is never broken by missing or invalid profile data.
 */
export async function injectProfileIntoContext(
  input: SessionContext,
  deps: ContextInjectionDeps,
): Promise<void> {
  if (!input || !Array.isArray(input.system)) {
    return;
  }

  let profile: DeveloperProfile | null = null;
  try {
    const developerId = await deps.resolveDeveloperId();
    const repoId = deps.resolveRepoId();
    profile = await deps.loadProfile(developerId, repoId);
  } catch {
    // Identity/storage resolution failed: use defaults with a safe developer id.
    profile = null;
  }

  if (!profile) {
    profile = buildProfile('unknown-developer');
  }

  // Remove any prior personalization part to avoid duplicates or stale state.
  for (let i = input.system.length - 1; i >= 0; i--) {
    if (isPersonalizationPart(input.system[i])) {
      input.system.splice(i, 1);
    }
  }

  input.system.push(buildPreferenceInstruction(profile));
}

/**
 * Register the automatic profile-loading / context-injection hook on the
 * given OpenCode plugin context.
 *
 * The hook resolves identity + repository per request (so updates take effect
 * without restart), loads the effective profile from Stage 1 storage, and
 * appends a preference instruction to the request's existing system
 * instructions. Existing context and project instructions are preserved.
 *
 * Returns a `Registration` whose `dispose()` removes the hook.
 */
export async function registerProfileInjection(
  context: Context,
): Promise<Registration> {
  const deps: ContextInjectionDeps = {
    resolveDeveloperId: async () => {
      const result = await resolveDeveloperIdentity(context);
      return result.developerId;
    },
    resolveRepoId: () => resolveRepositoryIdentity(context).repoId,
    loadProfile: (developerId, repoId) =>
      resolveEffectiveProfile(context.storage, developerId, repoId),
  };

  const hookCallback = async (input: SessionContext): Promise<void> => {
    await injectProfileIntoContext(input, deps);
  };

  return context.session.hook('context', hookCallback);
}
