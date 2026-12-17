// The address of a new GitHub issue for Depth Chart, for `depthchart feedback` and the app's
// Feedback link alike. It imports nothing: the browser UI bundles it.

/** Where a new issue is opened, with one of the repository's issue forms (.github/ISSUE_TEMPLATE). */
export const NEW_ISSUE_URL = 'https://github.com/JayGadhia1/depthchart/issues/new';

export type FeedbackKind = 'bug' | 'idea' | 'model';

/** The issue form for each kind. */
export const FEEDBACK_TEMPLATES: Readonly<Record<FeedbackKind, string>> = {
  bug: 'bug.yml',
  idea: 'feature.yml',
  model: 'model.yml',
};

/**
 * All a report is ever filled in with: Depth Chart's version, and for a bug the OS's name and
 * release and Node's version, when they are known. Never a folder, a prompt, a recording or a key.
 */
export interface FeedbackFacts {
  version: string;
  os?: string;
  node?: string;
}

export type FeedbackUrl = `${typeof NEW_ISSUE_URL}?template=${string}`;

/**
 * The new-issue address for `kind`, with its form's fields filled in by GitHub's query
 * parameters (the field's id = its value). Only the fields named in `FeedbackFacts` are read,
 * whatever else `facts` holds, and every value is encoded, so none can add a field.
 */
export function feedbackUrl(kind: FeedbackKind, facts: FeedbackFacts): FeedbackUrl {
  const fields: Array<[string, string]> = [['version', facts.version]];
  if (kind === 'bug') {
    if (facts.os !== undefined) fields.push(['os', facts.os]);
    if (facts.node !== undefined) fields.push(['node', facts.node]);
  }
  const query = fields.map(([name, value]) => `&${name}=${encodeURIComponent(value)}`).join('');
  return `${NEW_ISSUE_URL}?template=${FEEDBACK_TEMPLATES[kind]}${query}`;
}
