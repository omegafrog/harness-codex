import { injectStageContract } from './stage-contract.mjs';
import { ANTIGRAVITY_SHELL } from '../providers/worker-port.mjs';
import { AUTO_COMPACT_WINDOW } from '../workflow/compaction-boundary.mjs';

// A document stage needs these tools and nothing else. Without an allowlist every worker starts with the skill listing and the
// deferred and MCP tool listings (about 10K tokens). Other writable profiles may need a project's MCP tools, so they only lose Skill.
const DOCUMENT_TOOLS = 'Bash, Read, Edit, Write, Agent';
// The ticket implementation GUIDE runs harness commands, the ticket's tests and git (Bash), edits product code and its tests
// (Read, Edit, Write, Grep, Glob) and delegates read-only code research (Agent). It uses no web or project MCP tool.
const TICKET_IMPLEMENTATION_TOOLS = 'Bash, Read, Edit, Write, Grep, Glob, Agent';
// Reviewer profiles run on a fixed model instead of inheriting the main session's model, so review cost does not follow the session.
const CLAUDE_MODELS = {
  plan_reviewer: 'sonnet',
  plan_ticket_reviewer: 'sonnet',
  spec_adversarial_reviewer: 'sonnet',
  contract_reviewer: 'sonnet',
};
const CLAUDE_TOOLS = {
  workflow_stage: DOCUMENT_TOOLS,
  // A stage whose GUIDE never delegates: without Agent the worker skips the agent listing (about 8.9K characters).
  workflow_stage_solo: 'Bash, Read, Edit, Write',
  to_ticket: DOCUMENT_TOOLS,
  tactical_designer: `${DOCUMENT_TOOLS}, WebSearch, WebFetch`,
  tactical_implementation_agent: TICKET_IMPLEMENTATION_TOOLS,
  ticket_implementer: TICKET_IMPLEMENTATION_TOOLS,
  // Structured-result helpers stay read-only except for Write, which they use only for their Harness-assigned result file.
  ...Object.fromEntries(['tactical_contract_reviewer', 'design_consistency_reviewer', 'invariant_boundary_decider', 'code_researcher', 'requirements_gap_reviewer', 'plan_ticket_reviewer'].map((name) => [name, 'Read, Grep, Glob, Write, WebSearch, WebFetch'])),
};

// Codex cuts one `exec` output to 10,000 tokens twice: when the script returns, which only the script's first line lifts, and when the output enters
// the model's context, which tool_output_token_limit in .codex/config.toml lifts (codex-orchestrator-config.mjs writes it). Both are needed.
export const CODEX_OUTPUT_RULE = 'Tool output: a Codex `exec` script returns only 10,000 tokens and drops the rest unless its first line is `// @exec: {"yield_time_ms": 300000, "max_output_tokens": 200000}`. Start every `exec` script with that line and pass no smaller `max_output_tokens` to the commands in it. If an output still says `truncated output`, read the missing part before you rely on it. Select what you read by content, not by cutting lines short. Wait for a command to its end inside the same script: `let r = await tools.exec_command({cmd, workdir, yield_time_ms: 30000}), out = r.output; while (r.session_id) { r = await tools.write_stdin({session_id: r.session_id, chars: "", yield_time_ms: 30000}); out += r.output; } text(out);`. Every further call that only looks whether it is done reads your whole context again; for the same reason put commands that do not depend on what you read in between into one script.';
const withOutputRule = (text) => text.replace(/^developer_instructions = """\r?\n/m, (start) => `${start}${CODEX_OUTPUT_RULE}\n\n`);

export function transformSourceContent(content, transform) {
  // Agent profiles carry the stage contract marker; both provider copies receive the contract text in its place.
  // The Claude conversion injects it below, once the profile name is known, so a profile can get its provider-specific variant.
  const source = content.toString('utf8');
  const text = ['project-local-paths-v1', 'codex-assets-v2'].includes(transform) ? injectStageContract(source, { provider: 'codex', profile: /^name = "([^"]*)"$/m.exec(source)?.[1] }) : source;
  const codex = () => withOutputRule(text);
  if (transform === 'codex-assets-v2') return codex();
  if (transform === 'project-local-paths-v1') return codex().replaceAll('.codex/skills/', '.agents/skills/');
  if (transform === 'claude-skills-v1') {
    return text.replaceAll('.codex/skills/', '.claude/skills/')
      .replace(/^(---\r?\nname: orchestrator\r?\n)/, '$1disable-model-invocation: true\n');
  }
  if (transform === 'antigravity-agent-v1') {
    const field = (key) => JSON.parse(`"${new RegExp(`^${key} = "((?:\\\\.|[^"])*)"$`, 'm').exec(text)?.[1] ?? ''}"`);
    const body = /^developer_instructions = """\r?\n([\s\S]*?)\r?\n"""/m.exec(text)?.[1];
    if (!field('name') || !body) throw new Error('Antigravity agent conversion requires name and developer_instructions');
    const readOnly = field('sandbox_mode') === 'read-only';
    // A profile without a list has no shell at all, so every profile names its tools.
    const tools = ['view_file', 'grep_search', 'list_dir', 'send_message', ...(readOnly ? [] : ['run_command', 'write_to_file', 'replace_file_content', 'invoke_subagent'])];
    return `---
name: ${field('name')}
description: ${JSON.stringify(field('description'))}
subagent: true
mainAgent: false
model: inherit
tools:
${tools.map((name) => `  - ${name}`).join('\n')}
---
${injectStageContract(body, { provider: 'antigravity', profile: field('name') }).replaceAll('.codex/skills/', '.agents/skills/')}

${ANTIGRAVITY_SHELL}
Report your final message to the agent that started you with one send_message call that carries it whole, then end your turn.
`;
  }
  if (transform === 'claude-agent-v1') {
    const fields = Object.fromEntries(['name', 'description', 'sandbox_mode'].map((key) => {
      const match = new RegExp(`^${key} = "((?:\\\\.|[^"])*)"$`, 'm').exec(text);
      if (!match) throw new Error(`Claude agent conversion requires ${key}`);
      return [key, JSON.parse(`"${match[1]}"`)];
    }));
    const body = /^developer_instructions = """\r?\n([\s\S]*?)\r?\n"""\s*$/m.exec(text)?.[1];
    if (!body) throw new Error('Claude agent conversion requires developer_instructions');
    const prompt = injectStageContract(body, { provider: 'claude-code', profile: fields.name });
    const permissionMode = { 'read-only': 'plan', 'workspace-write': 'acceptEdits', 'danger-full-access': 'bypassPermissions' }[fields.sandbox_mode];
    if (!permissionMode) throw new Error(`Unsupported agent sandbox_mode: ${fields.sandbox_mode}`);
    const tools = fields.sandbox_mode === 'read-only' ? 'tools: Read, Grep, Glob, WebSearch, WebFetch' : CLAUDE_TOOLS[fields.name] ? `tools: ${CLAUDE_TOOLS[fields.name]}` : 'disallowedTools: Skill';
    return `---
name: ${fields.name}
description: ${JSON.stringify(fields.description)}
model: ${CLAUDE_MODELS[fields.name] ?? 'inherit'}
permissionMode: ${permissionMode}
${tools}
autoCompactWindow: ${AUTO_COMPACT_WINDOW}
---
${prompt.replaceAll('.codex/skills/', '.claude/skills/')}
`;
  }
  // The source contract module uses only Node built-ins and is already self-contained at its installed path.
  if (transform === 'standalone-contracts-v1') return text;
  return content;
}
