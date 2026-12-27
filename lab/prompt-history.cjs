'use strict';

const { isDeepStrictEqual } = require('node:util');
const { digest } = require('./prefix-shape.cjs');
const { orderedJsonValue } = require('./canonical-json.cjs');
const { upstreamModelParts, plainSystemInstructionText, modelThoughtKind, chatReasoningSignatureFrom } = require('./provider-wire.cjs');

function paragraphs(instruction) {
  const parts = instruction?.parts || [];
  const text = plainSystemInstructionText(parts) ?? parts.map(part => part.text || '').join('\n\n');
  return text.split(/\n\s*\n/).filter(paragraph => paragraph.trim());
}

function uniquePositions(paragraphs, start, end) {
  const positions = new Map();
  for (let index = start; index < end; index++) {
    const paragraph = paragraphs[index];
    positions.set(paragraph, positions.has(paragraph) ? -1 : index);
  }
  return positions;
}

const LARGE_SPAN_CHARS = 1024;
const MAX_REFINED_RATIO = 0.6;

function diffSpans(base, current) {
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) start++;
  let end = 0;
  while (end < base.length - start && end < current.length - start &&
         base[base.length - 1 - end] === current[current.length - 1 - end]) end++;
  const baseEnd = base.length - end;
  const currentEnd = current.length - end;
  const oldPositions = uniquePositions(base, start, baseEnd);
  const newPositions = uniquePositions(current, start, currentEnd);
  const spans = [];
  let oldStart = start;
  let newStart = start;
  function addChange(oldEnd, newEnd) {
    const removed = base.slice(oldStart, oldEnd);
    const added = current.slice(newStart, newEnd);
    if (removed.length || added.length) spans.push({ removed, added });
  }
  // An unchanged, uniquely matched paragraph separates edits. Repeating the entire span
  // between two small changes would resend any long project instructions in that span twice.
  // Crossing matches are a reorder, so keep all moved rules together in the replacement.
  const matches = [];
  for (const [paragraph, oldIndex] of oldPositions) {
    const newIndex = newPositions.get(paragraph);
    if (oldIndex >= 0 && newIndex >= 0) matches.push({ oldIndex, newIndex });
  }
  let nextLowest = currentEnd;
  for (let index = matches.length - 1; index >= 0; index--) {
    const match = matches[index];
    match.nextLowest = nextLowest;
    nextLowest = Math.min(match.newIndex, nextLowest);
  }
  let previousHighest = start - 1;
  for (const { oldIndex, newIndex, nextLowest } of matches) {
    const inOrder = newIndex > previousHighest && newIndex < nextLowest;
    previousHighest = Math.max(previousHighest, newIndex);
    if (!inOrder) continue;
    addChange(oldIndex, newIndex);
    oldStart = oldIndex + 1;
    newStart = newIndex + 1;
  }
  addChange(baseEnd, currentEnd);
  return spans;
}

function difference(base, current) {
  const removed = [];
  const added = [];
  for (const span of diffSpans(base, current)) {
    removed.push(...span.removed);
    added.push(...span.added);
  }
  return { removed, added };
}

function spanChars(items) {
  let total = 0;
  for (const item of items) total += item.length;
  return total;
}

function refineSpan(removed, added) {
  if (!removed.length || !added.length) return { removed, added };
  const originalChars = spanChars(removed) + spanChars(added);
  if (originalChars < LARGE_SPAN_CHARS) return { removed, added };
  const oldLines = removed.flatMap(text => text.split('\n')).filter(line => line.trim());
  const newLines = added.flatMap(text => text.split('\n')).filter(line => line.trim());
  if (!oldLines.length || !newLines.length || (oldLines.length <= 1 && newLines.length <= 1)) {
    return { removed, added };
  }
  const subSpans = diffSpans(oldLines, newLines);
  const refinedRemoved = [];
  const refinedAdded = [];
  for (const span of subSpans) {
    if (span.removed.length) refinedRemoved.push(span.removed.join('\n'));
    if (span.added.length) refinedAdded.push(span.added.join('\n'));
  }
  const refinedChars = spanChars(refinedRemoved) + spanChars(refinedAdded);
  if (refinedChars < MAX_REFINED_RATIO * originalChars) {
    return { removed: refinedRemoved, added: refinedAdded };
  }
  return { removed, added };
}

function instructionDifference(base, current) {
  const removed = [];
  const added = [];
  for (const span of diffSpans(base, current)) {
    const refined = refineSpan(span.removed, span.added);
    removed.push(...refined.removed);
    added.push(...refined.added);
  }
  return { removed, added };
}

function instructionUpdate({ removed, added }) {
  if (!removed.length && !added.length) return;
  const sections = ['System instructions update from the host application. It supersedes the earlier instructions it changes.'];
  if (removed.length) sections.push('These paragraphs of the system instructions no longer apply:', ...removed);
  if (added.length) sections.push(removed.length ? 'They are replaced by:' : 'Additional system instructions:', ...added);
  return sections.join('\n\n');
}

function exceedsParagraphChange(baseParagraphs, currentParagraphs) {
  if (!baseParagraphs.length) return false;
  const change = difference(baseParagraphs, currentParagraphs);
  return change.removed.length + change.added.length > 0.5 * baseParagraphs.length;
}

function exceedsStableChange(history, length, currentParagraphs) {
  const last = history.updates.at(-1);
  const before = last?.after === length
    ? (history.updates.at(-2) ?? history.initial)
    : (last ?? history.initial);
  return exceedsParagraphChange(before.current.paragraphs, currentParagraphs);
}

function availabilityUpdate(unavailable, { planningWrites = false } = {}) {
  const status = unavailable.length
    ? `These tools are not available at this step; do not call them: ${unavailable.join(', ')}.${planningWrites ? ' Workspace write tools are restricted only during this read-only planning step; the execution model has them after exit_plan_mode, so plan normal file edits instead of shell workarounds.' : ''}`
    : 'The previous list of unavailable tools no longer applies.';
  return 'Tool availability update from the host application. This replaces the previous availability notice. ' + status;
}

function hasPlanningWrites(unavailable, planningReadOnly) {
  return Boolean(planningReadOnly && unavailable.some(name => planningReadOnly.has(name)));
}

function planOpening(instruction) {
  const text = '\n\nThe mode instructions above describe the starting step. When the host changes plan mode, ' +
    'follow its updated mode instructions and tool availability from that step onward. Other instructions still apply.';
  return { ...instruction, parts: [...(instruction?.parts || []), { text }] };
}

function orderedKeys(value, mapValue) {
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, mapValue(key, value[key])]));
}

function canonicalPart(part, ignorePlainThoughts) {
  if (!ignorePlainThoughts && part.functionCall && Object.hasOwn(part, 'thoughtSignature')) {
    const { thoughtSignature: _ignored, ...rest } = part;
    return orderedJsonValue(rest);
  }
  if (part.functionResponse && Array.isArray(part.functionResponse.response)) {
    return orderedKeys(part, (key, value) => key !== 'functionResponse'
      ? orderedJsonValue(value)
      : orderedKeys(value, (field, item) => field === 'response' ? item : orderedJsonValue(item)));
  }
  return orderedJsonValue(part);
}

function canonicalChatParts(item, parts) {
  if (item?.role !== 'model' || !parts?.length) return parts;
  if (parts.some(part => modelThoughtKind(part) === 'text' && part.text)) return parts;
  let restored;
  for (const part of parts) {
    const reasoning = part.functionCall && chatReasoningSignatureFrom(part.thoughtSignature);
    if (reasoning) {
      restored = reasoning;
      break;
    }
  }
  if (!restored) return parts;
  return [{ text: restored, thought: true }, ...parts.filter(part => modelThoughtKind(part) !== 'text')];
}

function canonicalItem(item, ignorePlainThoughts) {
  // Keep the host's content boundaries for instruction updates; use the same model-part
  // filtering as provider-wire so hidden thoughts cannot alter tool batching and leave hashes stale.
  let parts = item.parts ? upstreamModelParts(item, ignorePlainThoughts) : undefined;
  if (parts && !ignorePlainThoughts) parts = canonicalChatParts(item, parts);
  return orderedKeys(item, (key, value) =>
    key === 'parts' ? parts?.map(part => canonicalPart(part, ignorePlainThoughts)) : orderedJsonValue(value));
}

function contentHashes(contents, ignorePlainThoughts = false) {
  return contents.map(item => digest(canonicalItem(item, ignorePlainThoughts)));
}

function commonPrefixLength(previous, current) {
  let index = 0;
  while (index < previous.length && index < current.length && previous[index] === current[index]) index++;
  return index;
}

function continues(mark, length, keyAt) {
  return mark.length <= length && keyAt(mark.length) === mark.key;
}

function rewind(history, length, keyAt) {
  if (!continues(history.initial.mark, length, keyAt)) return false;
  // The checkpoints are prefix-ordered by construction. When the host edits or rewinds,
  // keep the earlier matching updates; a newer update belongs to the discarded branch.
  let first = 0;
  let end = history.updates.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if (continues(history.updates[middle].mark, length, keyAt)) first = middle + 1;
    else end = middle;
  }
  history.updates.length = first;
  return true;
}

function retainParagraphs(current, previous) {
  const unchanged = new Map(previous.map(paragraph => [paragraph, paragraph]));
  // Retain the changed paragraphs alone: a substring from the parsed host prompt can
  // otherwise keep its entire backing text alive at every checkpoint.
  return current.map(paragraph => unchanged.get(paragraph) ?? structuredClone(paragraph));
}

function recordUpdate(history, length, keyAt, current) {
  const last = history.updates.at(-1);
  if (isDeepStrictEqual(current, (last ?? history.initial).current)) return;
  // A retry or another mode selection at the same history boundary replaces a pending note.
  if (last?.after === length) history.updates.pop();
  const before = history.updates.at(-1) ?? history.initial;
  const notes = [instructionUpdate(instructionDifference(before.current.paragraphs, current.paragraphs))];
  if (!isDeepStrictEqual(before.current.unavailable, current.unavailable) ||
      Boolean(before.current.planningWrites) !== Boolean(current.planningWrites)) {
    notes.push(availabilityUpdate(current.unavailable, { planningWrites: Boolean(current.planningWrites) }));
  }
  const text = notes.filter(Boolean).join('\n\n');
  if (!text) return;
  const mark = length === before.mark.length ? before.mark : { length, key: keyAt(length) };
  current.paragraphs = retainParagraphs(current.paragraphs, before.current.paragraphs);
  history.updates.push({ after: length, text, mark, current });
}

function statelessInstructions(systemInstruction, unavailable, { planningWrites = false } = {}) {
  if (!unavailable.length) return { systemInstruction };
  const parts = [...(systemInstruction?.parts || []), { text: '\n\n' + availabilityUpdate(unavailable, { planningWrites }) }];
  return { systemInstruction: { ...systemInstruction, parts } };
}

function prepareCheckpoint(session, systemInstruction, length, keyAt, current, matchedPrefixCount) {
  // Checkpoint compaction is a one-off call against the warm history. Never mutate session state
  // so a cancelled or retried checkpoint leaves the active conversation prefix intact.
  const working = {
    opening: session.history.opening,
    initial: session.history.initial,
    updates: [...session.history.updates],
  };
  let stabilityResetReason;
  if (!continues(working.updates.at(-1)?.mark ?? working.initial.mark, length, keyAt)
      && !rewind(working, length, keyAt)) {
    const matched = matchedPrefixCount ?? 0;
    const kept = working.updates.filter(update => update.after <= matched);
    const baseline = kept.at(-1) ?? working.initial;
    if (!matched && exceedsParagraphChange(baseline.current.paragraphs, current.paragraphs)) {
      return {
        ...statelessInstructions(systemInstruction, current.unavailable, { planningWrites: current.planningWrites }),
        diagnostics: { contentsCount: length, matchedPrefixCount, stabilityResetReason: 'checkpoint_reset' },
      };
    }
    working.updates = kept;
    stabilityResetReason = 'checkpoint_partial';
  }
  recordUpdate(working, length, keyAt, current);
  const historyUpdates = working.updates.map(({ after, text }) => ({ after, text }));
  return {
    systemInstruction: working.opening,
    historyUpdates,
    diagnostics: {
      contentsCount: length,
      ...(matchedPrefixCount !== undefined ? { matchedPrefixCount } : {}),
      ...(stabilityResetReason ? { stabilityResetReason } : {}),
    },
  };
}

function prepareInstructions(session, request, {
  planTools, unavailableFor, ignorePlainThoughts = false, isCheckpoint, hashes, planningReadOnly,
}) {
  const { systemInstruction, contents = [] } = request;
  const length = contents.length;
  if (!session) {
    const unavailable = unavailableFor(false);
    return {
      ...statelessInstructions(systemInstruction, unavailable, {
        planningWrites: hasPlanningWrites(unavailable, planningReadOnly),
      }),
      diagnostics: { contentsCount: length },
    };
  }
  hashes ??= contentHashes(contents, ignorePlainThoughts);
  const matchedPrefixCount = session.lastHashes ? commonPrefixLength(session.lastHashes, hashes) : undefined;
  const keyAt = size => digest(hashes.slice(0, size));
  const current = { paragraphs: paragraphs(systemInstruction) };
  if (isCheckpoint && session.history) {
    current.unavailable = unavailableFor(true);
    current.planningWrites = hasPlanningWrites(current.unavailable, planningReadOnly);
    return prepareCheckpoint(session, systemInstruction, length, keyAt, current, matchedPrefixCount);
  }
  let history = session.history;
  let stabilityResetReason;
  if (history && !continues(history.updates.at(-1)?.mark ?? history.initial.mark, length, keyAt)) {
    if (!rewind(history, length, keyAt)) {
      history = session.history = undefined;
      stabilityResetReason = 'rewind_failed';
    }
  }
  if (history && !planTools && exceedsStableChange(history, length, current.paragraphs)) {
    history = session.history = undefined;
    stabilityResetReason = 'large_system_change';
  }
  current.unavailable = unavailableFor(Boolean(history));
  current.planningWrites = hasPlanningWrites(current.unavailable, planningReadOnly);
  if (!history) {
    history = session.history = {
      opening: planTools ? planOpening(systemInstruction) : systemInstruction,
      updates: [],
      initial: {
        mark: { length, key: keyAt(length) },
        current: { paragraphs: current.paragraphs, unavailable: [], planningWrites: false },
      },
    };
  }
  recordUpdate(history, length, keyAt, current);
  session.lastHashes = hashes;
  const historyUpdates = history.updates.map(({ after, text }) => ({ after, text }));
  return {
    systemInstruction: history.opening,
    historyUpdates,
    diagnostics: {
      contentsCount: length,
      ...(matchedPrefixCount !== undefined ? { matchedPrefixCount } : {}),
      ...(stabilityResetReason ? { stabilityResetReason } : {}),
    },
  };
}

module.exports = { contentHashes, commonPrefixLength, prepareInstructions };
