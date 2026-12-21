import type { CompareInfo, CompareMode } from '../../src/shared/types.js';
import { formatCount, percentText } from './format.js';

/** Each choice of what a prompt's answers are compared on, in the menu's words. */
export const COMPARE_LABELS: Record<CompareMode, string> = {
  whole: 'Whole answer',
  'first-line': 'First line',
  json: 'JSON fields',
  tools: 'Tool calls',
};

type Choice = CompareInfo['choices'][number];

/** What a choice would give, beside it in the menu: "12 of 12 same", or why it does not apply. */
export function choiceAside(choice: Choice): string {
  if (!choice.available) return choice.mode === 'json' ? 'not JSON' : choice.mode === 'tools' ? 'no tool calls' : 'does not apply';
  if (choice.total === 0) return 'not replayed yet';
  return `${formatCount(choice.same)} of ${formatCount(choice.total)} same`;
}

/**
 * The one quiet line that offers the first-line comparison: when every answer's first line
 * matches the starter's and the choice in force calls some of them different. It only suggests;
 * nothing switches by itself. Null when there is nothing to suggest.
 */
export function firstLineSuggestion(info: CompareInfo | null): string | null {
  if (!info || info.mode === 'first-line') return null;
  const first = info.choices.find((c) => c.mode === 'first-line');
  const now = info.choices.find((c) => c.mode === info.mode);
  if (!first || !now || !first.available || first.total === 0 || first.same < first.total || now.same >= now.total) return null;
  return `First lines match in ${formatCount(first.same)} of ${formatCount(first.total)} answers.`;
}

/** The column, and the grid's row, of how much the answers that differ changed, headed by what is compared. */
export function changeColumn(mode: CompareMode): { label: string; title: string } {
  switch (mode) {
    case 'json':
      return { label: 'Fields changed', title: 'Median share of JSON fields that differ, in the answers that differ' };
    case 'tools':
      return { label: 'Arguments changed', title: 'Median share of tool-call arguments that differ, in the answers that differ' };
    case 'first-line':
      return { label: 'Words changed', title: 'Median share of the first line’s words removed or added, in the answers that differ' };
    default:
      return { label: 'Words changed', title: 'Median share of words removed or added, in the answers that differ' };
  }
}

/** What one answer's share changed is a share of, in the run grid's titles and under an answer. */
export function changedOf(mode: CompareMode): string {
  switch (mode) {
    case 'json':
      return 'of the JSON fields differ';
    case 'tools':
      return 'of the tool-call arguments differ';
    case 'first-line':
      return 'of the first line’s words removed or added';
    default:
      return 'of the words removed or added';
  }
}

/** The range of the share changed over the answers that differ, for the title of its median. */
export function changeRangeText(range: { low: number; high: number } | null): string | undefined {
  if (!range) return undefined;
  if (percentText(range.low) === percentText(range.high)) return `${percentText(range.low)} in each answer that differs`;
  return `From ${percentText(range.low)} to ${percentText(range.high)} in the answers that differ`;
}
