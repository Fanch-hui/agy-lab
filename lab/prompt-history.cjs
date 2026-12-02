'use strict';

const { isDeepStrictEqual } = require('node:util');
const { digest } = require('./prefix-shape.cjs');

function paragraphs(instruction) {
  const text = (instruction?.parts || []).map(part => part.text || '').join('\n\n');
  return text.split(/\n\s*\n/).filter(paragraph => paragraph.trim());
}

function difference(base, current) {
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) start++;
  let end = 0;
  while (end < base.length - start && end < current.length - start &&
         base[base.length - 1 - end] === current[current.length - 1 - end]) end++;
  return { removed: base.slice(start, base.length - end), added: current.slice(start, current.length - end) };
}

function instructionUpdate({ removed, added }) {
  if (!removed.length && !added.length) return;
  const sections = ['System instructions update from the host application. It supersedes the earlier instructions it changes.'];
  if (removed.length) sections.push('These paragraphs of the system instructions no longer apply:', ...removed);
  if (added.length) sections.push(removed.length ? 'They are replaced by:' : 'Additional system instructions:', ...added);
  return sections.join('\n\n');
}

// Outside plan-mode workflows, adopt a persistent Skills or rules edit on its second request.
function stableSystem(session, systemInstruction) {
  const current = paragraphs(systemInstruction);
  if (session.base && !isDeepStrictEqual(current, session.pending)) {
    const change = difference(session.base.paragraphs, current);
    if (change.removed.length + change.added.length <= 0.5 * session.base.paragraphs.length) {
      const update = instructionUpdate(change);
      session.pending = update ? current : undefined;
      return { systemInstruction: session.base.systemInstruction, update };
    }
  }
  session.base = { systemInstruction, paragraphs: current };
  session.pending = undefined;
  return { systemInstruction };
}

function availabilityUpdate(unavailable) {
  const status = unavailable.length
    ? 'These tools are not available at this step; do not call them: ' + unavailable.join(', ') + '.'
    : 'The previous list of unavailable tools no longer applies.';
  return 'Tool availability update from the host application. This replaces the previous availability notice. ' + status;
}

function planOpening(instruction) {
  const text = '\n\nThe mode instructions above describe the starting step. When the host changes plan mode, ' +
    'follow its updated mode instructions and tool availability from that step onward. Other instructions still apply.';
  return { ...instruction, parts: [...(instruction?.parts || []), { text }] };
}

// A checkpoint distinguishes an append from a rewind, edit or compaction without retaining
// the conversation text. A match covers every earlier insertion, even if tool results repeat.
function checkpoint(contents) {
  return { length: contents.length, key: digest(contents) };
}

function continues(mark, contents) {
  return mark.length <= contents.length && digest(contents.slice(0, mark.length)) === mark.key;
}

function recordUpdate(history, contents, current) {
  if (isDeepStrictEqual(current, history.current)) return;
  // A retry or another mode selection at the same history boundary replaces a pending note.
  const samePosition = history.updates.at(-1)?.after === contents.length;
  const before = samePosition ? history.beforeLast : history.current;
  const notes = [instructionUpdate(difference(before.paragraphs, current.paragraphs))];
  if (!isDeepStrictEqual(before.unavailable, current.unavailable)) notes.push(availabilityUpdate(current.unavailable));
  const text = notes.filter(Boolean).join('\n\n');
  const previous = samePosition ? history.updates.slice(0, -1) : history.updates;
  history.updates = text ? [...previous, { after: contents.length, text }] : previous;
  history.beforeLast = before;
  history.current = current;
  if (contents.length !== history.mark.length) history.mark = checkpoint(contents);
}

function prepareInstructions(session, request, planTools, unavailable) {
  const { systemInstruction, contents = [] } = request;
  if (!session) {
    if (!unavailable.length) return { systemInstruction };
    const parts = [...(systemInstruction?.parts || []), { text: '\n\n' + availabilityUpdate(unavailable) }];
    return { systemInstruction: { ...systemInstruction, parts } };
  }
  let history = session.history;
  if (history && !continues(history.mark, contents)) {
    history = undefined;
    session.history = undefined;
    session.base = undefined;
    session.pending = undefined;
  }
  const stable = planTools ? { systemInstruction } : stableSystem(session, systemInstruction);
  if (!planTools && !unavailable.length && !history) return stable;
  const current = { paragraphs: planTools ? paragraphs(systemInstruction) : [], unavailable };
  if (!history) {
    history = session.history = {
      opening: planTools ? planOpening(systemInstruction) : undefined, mark: checkpoint(contents), updates: [],
      current: { paragraphs: current.paragraphs, unavailable: [] },
    };
  }
  recordUpdate(history, contents, current);
  return { ...stable, systemInstruction: planTools ? history.opening : stable.systemInstruction, historyUpdates: history.updates };
}

module.exports = { prepareInstructions };
