// Port: runs read-only helper roles as processes of the provider, all at once, and returns their final messages. A provider whose own
// agent tool starts helpers in parallel needs no adapter; the caller then gets null and starts them itself.
const adapters = new Map([['codex', () => import('./codex-role-runner.mjs')], ['antigravity', () => import('./antigravity-role-runner.mjs')]]);

// Adapter: runRole({ prompt, model, effort, cwd, timeoutMs, env }) -> { agent_id, text, usage, error }; it never throws. One that exports
// `continues` also takes `resume`, the `session` an earlier result came with: the role then goes on in its own conversation.
export const loadRoleRunner = async (provider) => (await adapters.get(provider)?.()) ?? null;
