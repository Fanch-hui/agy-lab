'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor } = require('../lab/responses.cjs');

const BASE = ['<identity>\nYou are AGY.', 'Follow the plan.', 'Mode: execute the steps.', 'Keep edits small.'];

function tool(name) {
  return { name, parameters: { type: 'OBJECT', properties: {} } };
}

function agyRequest(paragraphs, tools, extra = {}) {
  return {
    sessionId: 's1',
    systemInstruction: { parts: [{ text: paragraphs.join('\n\n') }] },
    tools: [{ functionDeclarations: tools.map(tool) }],
    contents: [{ role: 'user', parts: [{ text: 'Fix the bug.' }] }],
    ...extra,
  };
}

function temporaryFile(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stability-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'tools.json');
}

test('keeps the tool list and system prompt stable across a plan-mode switch', context => {
  const file = temporaryFile(context);
  const stability = new PromptStability(file);
  const execute = stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));
  const planParagraphs = [...BASE.slice(0, 2), 'Mode: write a plan first.', BASE[3]];
  const plan = stability.apply('c1', agyRequest(planParagraphs, ['read_file', 'exit_plan_mode']));
  const back = stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));

  const names = result => result.request.tools[0].functionDeclarations.map(declaration => declaration.name);
  assert.deepEqual(names(plan), ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
  assert.deepEqual(names(back), names(plan));
  assert.deepEqual(plan.allowedTools, ['read_file', 'exit_plan_mode']);
  assert.deepEqual(plan.request.systemInstruction, execute.request.systemInstruction);
  const wire = result => requestFor({ model: 'gpt-test' }, result.request, 'low', result).input;
  assert.match(wire(plan).at(-1).content,
    /no longer apply:\n\nMode: execute the steps\.\n\nThey are replaced by:\n\nMode: write a plan first\./);
  assert.deepEqual(wire(back), wire(execute));
  assert.deepEqual(new PromptStability(file).stableTools('c1', []).map(declaration => declaration.name),
    ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
});

test('starts a new base when the system prompt changes too much', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file']));
  const other = ['A different agent.', 'Other rules.', 'More rules.', 'Keep edits small.'];
  const result = stability.apply('c1', agyRequest(other, ['read_file']));
  assert.deepEqual(result.historyUpdates, []);
  assert.match(result.request.systemInstruction.parts[0].text, /^A different agent\./);
});

test('compares same-boundary retries to the last committed instructions', () => {
  const stability = new PromptStability();
  const first = [agyRequest(BASE, ['read_file']).contents[0]];
  const next = [...first, { role: 'model', parts: [{ text: 'Done.' }] },
    { role: 'user', parts: [{ text: 'Continue.' }] }];
  const send = (paragraphs, contents) => stability.apply('c1', agyRequest(paragraphs, ['read_file'], { contents }));
  const editA = [...BASE.slice(0, 1), 'Follow a different plan.', ...BASE.slice(2)];
  const editB = [...BASE.slice(0, 3), 'Ask before editing.'];
  const large = ['Different agent.', 'Other rules.', ...BASE.slice(2)];

  send(BASE, first);
  const originalEdit = send(editA, next);
  assert.equal(originalEdit.historyUpdates.length, 1);
  const replacement = send(editB, next);
  assert.equal(replacement.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.equal(replacement.historyUpdates.length, 1);
  assert.match(replacement.historyUpdates[0].text, /Ask before editing\./);
  assert.doesNotMatch(replacement.historyUpdates[0].text, /Follow a different plan\./);

  const reset = send(large, next);
  assert.equal(reset.request.systemInstruction.parts[0].text, large.join('\n\n'));
  assert.deepEqual(reset.historyUpdates, []);
});

test('keeps executor updates across auxiliary requests and discards them when the host replaces the history', () => {
  const stability = new PromptStability();
  const send = (instructions, tools, contents) => {
    const prepared = stability.apply('c1', agyRequest(instructions, tools, { contents }));
    return requestFor({ model: 'gpt-test' }, prepared.request, 'high', prepared).input;
  };
  const user = text => ({ role: 'user', parts: [{ text }] });
  const original = [user('Original task')];
  const planning = [...original, user('Review the next step')];
  const rule = ['Wait for approval on the original task.'];
  send(BASE, ['enter_plan_mode'], original);
  const previous = send(rule, ['exit_plan_mode'], planning);
  send(['Summarize the task.'], [], [user('Background request')]);
  const resumed = send(rule, ['exit_plan_mode'], [...planning, user('Continue')]);
  assert.deepEqual(resumed.slice(0, previous.length), previous);
  // Even an equal-length replacement with the same last message can belong to a new branch.
  const replacement = send(['Current instructions.'], ['exit_plan_mode'], [user('New task'), planning.at(-1)]);
  assert.match(replacement[0].content, /Current instructions/);
  assert.doesNotMatch(JSON.stringify(replacement), /original task|Mode: execute/i);
});

test('keeps the opening system prompt pinned across repeated rule changes and cancels transient boundary edits', () => {
  const stability = new PromptStability();
  const changed = [...BASE.slice(0, -1), 'Always ask before editing.'];
  const wire = (connection, paragraphs, extra = {}) => {
    const result = stability.apply(connection, agyRequest(paragraphs, ['read_file'], extra));
    return { result, input: requestFor({ model: 'gpt-test' }, result.request, 'low', result).input };
  };

  // At the same history boundary, a transient change is cancelled if the prompt reverts.
  const first = wire('first', BASE);
  assert.equal(first.result.historyUpdates.length, 0);
  const edited = wire('first', changed);
  assert.equal(edited.result.historyUpdates.length, 1);
  assert.equal(wire('first', BASE).result.historyUpdates.length, 0);
  assert.equal(wire('second', changed).result.historyUpdates.length, 0);

  // Across a growing conversation, repeated changed rules stay checkpointed without wiping the opening prefix.
  const turn1 = [agyRequest(BASE, ['read_file']).contents[0]];
  const turn2 = [...turn1, { role: 'model', parts: [{ text: 'ok 1' }] }, { role: 'user', parts: [{ text: 'next 2' }] }];
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'ok 2' }] }, { role: 'user', parts: [{ text: 'next 3' }] }];
  const turn4 = [...turn3, { role: 'model', parts: [{ text: 'ok 3' }] }, { role: 'user', parts: [{ text: 'next 4' }] }];

  const step1 = wire('growing', BASE, { contents: turn1 });
  const step2 = wire('growing', changed, { contents: turn2 });
  const step3 = wire('growing', changed, { contents: turn3 });
  const step4 = wire('growing', BASE, { contents: turn4 });

  assert.equal(step2.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.equal(step3.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(step3.input.slice(0, step2.input.length), step2.input);
  assert.equal(step4.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(step4.input.slice(0, step3.input.length), step3.input);
  assert.match(step4.input.at(-1).content, /Keep edits small\./);

  // A new session or compacted history starts cleanly with the latest instructions.
  const compacted = wire('growing', changed, { contents: [{ role: 'user', parts: [{ text: 'Compacted summary.' }] }] });
  assert.equal(compacted.result.historyUpdates.length, 0);
  assert.equal(compacted.result.request.systemInstruction.parts[0].text, changed.join('\n\n'));
});

test('keeps non-plan tool session updates intact across tool-less auxiliary calls on the same session ID', () => {
  const stability = new PromptStability();
  const changed = [...BASE.slice(0, -1), 'Always ask before editing.'];
  const send = (paragraphs, tools, contents) => {
    const result = stability.apply('c1', agyRequest(paragraphs, tools, { contents }));
    return requestFor({ model: 'gpt-6.2-sol' }, result.request, 'high', result).input;
  };
  const turn1 = [{ role: 'user', parts: [{ text: 'Inspect files.' }] }];
  const turn2 = [...turn1, { role: 'model', parts: [{ text: 'Read them.' }] }, { role: 'user', parts: [{ text: 'Continue.' }] }];
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'Done.' }] }, { role: 'user', parts: [{ text: 'Verify.' }] }];

  send(BASE, ['read_file'], turn1);
  const beforeAux = send(changed, ['read_file'], turn2);
  // Tool-less auxiliary call shares sessionId 's1' (e.g. title/summary on official OpenAI Responses).
  const aux = send(['Summarize the conversation.'], [], [{ role: 'user', parts: [{ text: 'Background request.' }] }]);
  assert.match(aux[0].content, /Summarize the conversation\./);
  const afterAux = send(changed, ['read_file'], turn3);

  assert.equal(afterAux[0].content, BASE.join('\n\n'));
  assert.deepEqual(afterAux.slice(0, beforeAux.length), beforeAux);
});

test('limits callable tools with allowed_tools and appends the update last', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));
  const stable = stability.apply('c1', agyRequest([...BASE.slice(0, 2), 'Mode: plan.', BASE[3]], ['read_file', 'exit_plan_mode'],
    { toolConfig: { functionCallingConfig: { mode: 'ANY' } } }));
  const payload = requestFor({ model: 'gpt-test' }, stable.request, 'low',
    { ...stable, key: 'k' });
  assert.deepEqual(payload.tools.map(item => item.name), ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
  assert.deepEqual(payload.tool_choice, {
    type: 'allowed_tools', mode: 'required',
    tools: [{ type: 'function', name: 'read_file' }, { type: 'function', name: 'exit_plan_mode' }],
  });
  assert.equal(payload.input[0].role, 'system');
  assert.deepEqual(payload.input.at(-1).role, 'developer');
  assert.match(payload.input.at(-1).content, /Mode: plan\./);
  assert.equal(payload.prompt_cache_key, 'k');

  const none = requestFor({ model: 'gpt-test' }, { ...stable.request, toolConfig: undefined }, 'low', { allowedTools: [] });
  assert.equal(none.tool_choice, 'none');
  assert.equal(none.tools.length, 3);
});
