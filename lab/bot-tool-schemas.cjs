'use strict';

// Gemini function declarations and quota helpers for Master Bot tools.
// Pure Node module: no Electron or CLI imports.

const REMOTE_ALLOWED_TOOLS = new Set([
  'job_report', 'manage_task', 'list_clones', 'list_projects', 'get_quota_overview', 'dispatch_task', 'list_tasks',
  'get_task_progress', 'handoff_task', 'sync_history', 'launch_clone', 'stop_clone',
  'get_lab_settings', 'list_models', 'sync_clone_config', 'get_powertools_settings', 'get_recent_errors',
  'read_tool_result',
]);

const CLONE_ONLY_TOOLS = new Set([
  'list_clones', 'create_clone', 'update_clone', 'delete_clone',
  'launch_clone', 'stop_clone', 'switch_clone_account', 'focus_clone',
  'dispatch_task', 'manage_task', 'job_report', 'handoff_task',
  'sync_history', 'sync_clone_config',
]);

const TOOL_DECLARATIONS = [
  {
    name: 'list_clones',
    description: 'List all configured clones, their running/connected state, and leased Google accounts.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_projects',
    description: 'List configured workspace projects (id, name, path) so tasks can target a specific projectId.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_quota_overview',
    description: 'Get remaining quota fractions for Google accounts and ChatGPT subscription accounts.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'launch_clone',
    description: 'Launch a stopped clone bound to a Google account.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, googleEmail: { type: 'string' } },
      required: ['cloneId'],
    },
  },
  {
    name: 'stop_clone',
    description: 'Stop a running clone cleanly.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
      required: ['cloneId'],
    },
  },
  {
    name: 'switch_clone_account',
    description: 'Switch the Google account bound to a clone (restarts the clone if running).',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, googleEmail: { type: 'string' } },
      required: ['cloneId', 'googleEmail'],
    },
  },
  {
    name: 'focus_clone',
    description: 'Focus/bring a clone window to the foreground.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
      required: ['cloneId'],
    },
  },
  {
    name: 'dispatch_task',
    description: 'Dispatch a new task conversation to a specific clone or auto-pick the idle clone with the most remaining quota.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        cloneId: { type: 'string', description: 'Target clone ID or "auto".' },
        prompt: { type: 'string' },
        projectId: { type: 'string' },
        workspacePath: { type: 'string' },
        title: { type: 'string' },
        model: { type: 'string' },
        useWorktree: { type: 'boolean' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Existing jobIds that must pass acceptance first' },
        check: { type: 'string', description: 'Exact user-requested test command to verify in native steps' },
        requiresImages: { type: 'boolean' },
        autoHandoff: { type: 'boolean', description: 'Only with user permission, transfer once on exhausted quota' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'manage_task', description: 'Control one Bot job. Append takes text. Acceptance is manual in the desktop board.',
    parametersJsonSchema: { type: 'object', properties: {
      jobId: { type: 'string' }, action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'retry', 'append'] },
      text: { type: 'string' },
    }, required: ['jobId', 'action'] },
  },
  {
    name: 'job_report', description: 'Get a consolidated report of jobs, results, branches, dependency and test evidence.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_tasks',
    description: 'List conversations/tasks across connected clones (and optionally a specific clone).',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, includeArchived: { type: 'boolean' } },
    },
  },
  {
    name: 'get_task_progress',
    description: 'Inspect a conversation run state, metadata, and recent transcript tail.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, conversationId: { type: 'string' } },
      required: ['cloneId', 'conversationId'],
    },
  },
  {
    name: 'handoff_task',
    description: 'Hand off an in-progress or quota-limited task to another clone with transcript context.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        fromCloneId: { type: 'string' },
        conversationId: { type: 'string' },
        toCloneId: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['fromCloneId', 'conversationId', 'toCloneId'],
    },
  },
  {
    name: 'sync_history',
    description: 'Synchronize idle conversation history between Master and Clones.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
    },
  },
  {
    name: 'create_clone',
    description: 'Create a new clone and optionally bind Google and/or ChatGPT accounts (desktop only).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display name for the new clone.' },
        googleEmail: { type: 'string', description: 'Optional preferred Google account email.' },
        chatgptAccountId: { type: 'string', description: 'Optional ChatGPT subscription account ID (empty to follow master).' },
      },
      required: ['name'],
    },
  },
  {
    name: 'update_clone',
    description: 'Update a clone name, preferred Google account, or preferred ChatGPT account (desktop only).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        cloneId: { type: 'string' },
        name: { type: 'string' },
        googleEmail: { type: 'string' },
        chatgptAccountId: { type: 'string', description: 'ChatGPT account ID, or empty string to follow master.' },
      },
      required: ['cloneId'],
    },
  },
  {
    name: 'delete_clone',
    description: 'Delete a stopped clone (desktop only).',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
      required: ['cloneId'],
    },
  },
  {
    name: 'sync_clone_config',
    description: 'Immediately sync Master non-account configuration (MCP, proxy, projects, review cadence) to one or all clones.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
    },
  },
  {
    name: 'get_lab_settings',
    description: 'Read sanitized AGY Lab global settings: history mode, MCP sync mode, proxy state, model idle timeout, Orchestrator review interval, subagent model policy, Codex quota bridge, and account summary.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_lab_settings',
    description: 'Update one or more AGY Lab global settings (desktop only).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        historyMode: { type: 'string', enum: ['separate', 'shared'] },
        mcpSyncMode: { type: 'string', enum: ['separate', 'shared'] },
        proxy: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['system', 'direct', 'custom'] },
            url: { type: 'string' },
          },
          required: ['mode'],
        },
        modelIdleMinutes: { type: 'number', description: 'External model idle timeout in minutes (3-15).' },
        orchestratorReviewInterval: { type: 'number', description: 'Orchestrator scheduled review interval in seconds (30-60).' },
        subagentModels: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            allowInherit: { type: 'boolean' },
            models: { type: 'array', items: { type: 'string' } },
          },
          required: ['enabled'],
        },
        codexQuotaBridge: { type: 'boolean', description: 'Enable or disable Codex quota bridge.' },
        clonesEnabled: { type: 'boolean', description: 'Enable or disable Multi-Clone Windows (default off).' },
      },
    },
  },
  {
    name: 'list_models',
    description: 'List all configured external API and ChatGPT subscription model connections (sanitized metadata without keys).',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'configure_model',
    description: 'Update parameters for a saved model connection or run a connectivity/tool probe (desktop only).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Connection ID from list_models.' },
        contextTokens: { type: 'number' },
        orchestratorContextTokens: { type: 'number', description: 'Orchestrator context tokens; 0/null follows main model.' },
        efforts: { type: 'array', items: { type: 'string' }, description: 'Reasoning effort override list, or null for default.' },
        wireApi: { type: 'string', enum: ['chat', 'responses', 'anthropic', 'gemini'] },
        responsesWebSocket: { type: 'boolean' },
        orchestratorOnly: { type: 'boolean' },
        supportsImages: { type: 'boolean' },
        subscriptionSpeed: {
          type: 'object',
          properties: {
            speed: { type: 'string', enum: ['priority', 'ultrafast'] },
            enabled: { type: 'boolean' },
          },
          required: ['speed', 'enabled'],
        },
        test: { type: 'string', enum: ['chat', 'tools'], description: 'Optionally probe chat or tool calling.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'switch_master_account',
    description: 'Switch Master window active Google or ChatGPT account; returns needsConfirmation if context is high unless force=true (desktop only).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['google', 'chatgpt'] },
        account: { type: 'string', description: 'Google email, or ChatGPT account ID / email.' },
        force: { type: 'boolean', description: 'Switch even if active context is large.' },
      },
      required: ['provider', 'account'],
    },
  },
  {
    name: 'get_powertools_settings',
    description: 'Read current allowed Powertools UI/feature settings and list of configurable keys.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_powertools_settings',
    description: 'Update one or more safe Powertools UI/feature settings live (desktop only). Call get_powertools_settings first to inspect valid keys and current values.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        settings: {
          type: 'object',
          description: 'Key-value map of Powertools settings to update (e.g. sidebarRunningGroup, composerWorkingBeam, userBubbleTint, compact, autoExpandThinking, autoCollapseMcpTools, officePreview).',
        },
      },
      required: ['settings'],
    },
  },
  {
    name: 'get_recent_errors',
    description: 'Read recent sanitized desktop error records (model, HTTP status, error code, truncated message; no credentials or raw bodies).',
    parametersJsonSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Maximum number of recent errors to return (1-30, default 10).' } },
    },
  },
  {
    name: 'run_lab_action',
    description: 'Run a safe desktop-only maintenance action: check_updates, refresh_proxy, open_config_dir, or export_errors.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['check_updates', 'refresh_proxy', 'open_config_dir', 'export_errors'] },
      },
      required: ['action'],
    },
  },
  {
    name: 'read_tool_result',
    description: 'Read another page of a large tool result previously returned with _resultId. Only works within the same conversation scope.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        resultId: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['resultId'],
    },
  },
];

function minRemainingFraction(account) {
  const fractions = [];
  for (const group of (account?.groups || [])) {
    for (const bucket of (group?.buckets || [])) {
      const frac = bucket.effectiveFraction ?? bucket.remainingFraction;
      if (typeof frac === 'number' && Number.isFinite(frac)) fractions.push(frac);
    }
  }
  return fractions.length ? Math.min(...fractions) : null;
}

function chatgptRemainingFraction(account) {
  const fractions = [];
  for (const key of ['fiveHour', 'weekly']) {
    const frac = account?.[key]?.remainingFraction;
    if (typeof frac === 'number' && Number.isFinite(frac)) fractions.push(frac);
  }
  return fractions.length ? Math.min(...fractions) : null;
}

module.exports = {
  REMOTE_ALLOWED_TOOLS,
  CLONE_ONLY_TOOLS,
  TOOL_DECLARATIONS,
  minRemainingFraction,
  chatgptRemainingFraction,
};
