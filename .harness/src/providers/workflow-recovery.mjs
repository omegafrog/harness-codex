import { runtimeAgentProvider } from '../workflow/agent-config.mjs';

// Recovery readers are installed for every consumer so recorded owners can be checked after changing providers.
const adapters = new Map([
  ['codex', () => import('./codex-recovery.mjs')],
  ['claude-code', () => import('./claude-recovery.mjs')],
  ['antigravity', () => import('./antigravity-recovery.mjs')],
]);

export const defaultRecoveryProvider = 'codex';
export const NO_CALLER = 'this command could not identify the calling conversation: no Codex conversation (CODEX_THREAD_ID is not set) and no Claude Code session was detected';
export const UNSUPPORTED_OWNER = 'only a stage started by a Codex, Claude Code or Antigravity conversation can be taken over by another conversation';

// Synchronous stage diagnostics can use an existing environment session id or a legacy explicit session id.
export function synchronousCallerIdentity(identity, env = process.env) {
  if (identity !== undefined) return { provider: defaultRecoveryProvider, sessionId: identity };
  const provider = runtimeAgentProvider(env);
  return { provider, sessionId: provider === defaultRecoveryProvider ? env.CODEX_THREAD_ID || null : null };
}

export const supportsRecovery = (provider) => adapters.has(provider);
export const loadRecoveryPort = (provider) => adapters.get(provider || defaultRecoveryProvider)?.();

export async function callerConversation(root, env = process.env, provider = runtimeAgentProvider(env)) {
  const adapter = provider ? await loadRecoveryPort(provider) : null;
  return { provider: provider || null, sessionId: await adapter?.callerSessionId(root, env) || null };
}
