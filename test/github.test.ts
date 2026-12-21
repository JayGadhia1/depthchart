// What GitHub shows someone who wants to report a bug, ask for a feature or a model, ask a
// question, or report a security problem: the issue forms, their chooser, SECURITY.md,
// CONTRIBUTING.md and the README's "Feedback and support". None but the README goes to npm.
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

const REPO = 'https://github.com/JayGadhia1/depthchart';
const QUESTIONS = `${REPO}/discussions/categories/q-a`;
const ADVISORY = `${REPO}/security/advisories/new`;
const CHOOSE = `${REPO}/issues/new/choose`;
/** The discussion that asks what a paid add-on for teams should do. */
const TEAMS = `${REPO}/discussions/1`;
/** What to do while GitHub's private vulnerability reporting is off. */
const FALLBACK =
  'Or email jay@depthchart.dev, for instance if there is no Report a vulnerability button.';

describe('the README', () => {
  const readme = read('README.md');
  /** One `## ` section's text, without its heading. */
  const section = (title: string) => readme.split(/^## /m).find((part) => part.startsWith(`${title}\n`))?.slice(title.length + 1) ?? '';

  it('says where feedback, questions and security reports go', () => {
    const text = section('Feedback and support');
    expect(text).not.toBe('');
    expect(text).toContain(`(${CHOOSE})`);
    expect(text).toContain('`depthchart feedback`');
    expect(text).toContain(`(${QUESTIONS})`);
    expect(text).toContain('[SECURITY.md](SECURITY.md)');
    expect(text).toMatch(/privately/);
    expect(text).toMatch(/Never paste an API key/);
    // exactly what opening the form sends: its address, to GitHub
    expect(text).toContain(
      "The command sends nothing itself. It opens GitHub's form in your browser, so GitHub sees what the address holds (the version and, for a bug, the OS and Node version); nothing is posted until you submit it.",
    );
  });

  it('asks what a paid add-on for teams should do, with the discussion for it', () => {
    expect(readme).toContain(`A paid add-on for teams is planned; say what you would want from it: ${TEAMS}`);
    expect(readme).not.toContain('<DISCUSSION_URL>');
  });

  it('lists the feedback command with the others', () => {
    expect(section('Command line')).toContain('`depthchart feedback [--bug \\| --idea \\| --model]`');
  });

  it('never tells people to run npx inside a project, where a cloned repository’s node_modules would answer', () => {
    const install = section('Install');
    expect(install).not.toMatch(/write `npx depthchart-cli` where/);
    expect(install).toContain('cd ~ && npx depthchart-cli@0.3.0 --dir /path/to/your/project');
    expect(install).toContain('Never run `npx depthchart-cli` inside a repository you do not trust.');
    // nowhere else either
    for (const doc of ['README.md', 'docs/guide.md', 'docs/cli.md', 'docs/windows.md', 'docs/limits.md']) {
      expect(read(doc).match(/npx depthchart-cli(?!@0\.3\.0 --dir)(?!` inside a repository)/g), doc).toBeNull();
    }
  });

  it('starts the quick start with the demo, installed globally, never through npx', () => {
    const [first] = section('Quick start').trim().split('\n');
    expect(first).toBe('Try it first, without a key or an app: `npm i -g depthchart-cli && depthchart demo`. See [Try the demo](#try-the-demo).');
    expect(section('Try the demo')).toContain('```sh\nnpm i -g depthchart-cli\ndepthchart demo\n```');
    for (const doc of ['README.md', 'docs/guide.md', 'docs/cli.md', 'site/index.html', 'CONTRIBUTING.md']) {
      expect(read(doc).match(/npx[^\n`]*\bdemo\b/g), doc).toBeNull();
    }
  });

  it('stays short for a newcomer, and links the full reference in docs/, which is there', () => {
    expect(readme.split(/\s+/).filter(Boolean).length).toBeLessThan(2600);
    for (const doc of ['docs/guide.md', 'docs/cli.md', 'docs/windows.md', 'docs/limits.md']) {
      expect(readme, doc).toContain(`](${doc})`);
      expect(existsSync(new URL(doc, ROOT)), doc).toBe(true);
    }
    // the stopping line, and where the full options are
    expect(section('How it works, in brief')).toContain('An app still pointed at it then fails');
    expect(read('docs/cli.md')).toContain('| `--include-repository` | replay |');
  });
});

/** The ids of a form's fields, in order. */
const fieldIds = (form: string) => [...form.matchAll(/^ {4}id: ([a-z-]+)$/gm)].map((m) => m[1]);
/** The `type:` of each item of a form's body, in order. */
const itemTypes = (form: string) => [...form.matchAll(/^ {2}- type: ([a-z]+)$/gm)].map((m) => m[1]);
/** The text of the markdown note a form starts with. */
const firstNote = (form: string) => /^ {2}- type: markdown\n {4}attributes:\n {6}value: \|\n((?: {8}.*\n|\n)+)/m.exec(form)?.[1] ?? '';

const FORMS = {
  'bug.yml': ['version', 'os', 'node', 'what-you-ran', 'what-happened', 'expected'],
  'feature.yml': ['problem', 'idea', 'version'],
  'model.yml': ['provider', 'model', 'why', 'version'],
} as const;

describe('the issue forms', () => {
  for (const [file, ids] of Object.entries(FORMS)) {
    describe(file, () => {
      const form = read(`.github/ISSUE_TEMPLATE/${file}`);

      it('has a name, a description and exactly its fields, each with a label', () => {
        expect(form).toMatch(/^name: \S.+$/m);
        expect(form).toMatch(/^description: \S.+$/m);
        expect(fieldIds(form)).toEqual(ids);
        // every field has a label, and every id is a field the form shows
        expect([...form.matchAll(/^ {6}label: \S.+$/gm)]).toHaveLength(ids.length);
        expect(form).not.toMatch(/\t/);
      });

      it('starts with a note: no API key, only what you are free to share, and no key needed to debug', () => {
        expect(itemTypes(form)[0]).toBe('markdown');
        const note = firstNote(form);
        expect(note).toMatch(/never paste an API key/i);
        expect(note).toMatch(/prompts or recordings you are free to share/);
        expect(note).toMatch(/Depth Chart never needs your key to debug/);
      });

      it('asks for the version as `depthchart --version` prints it, and requires it', () => {
        const version = /^ {2}- type: input\n {4}id: version\n([\s\S]*?)(?=^ {2}- type:|(?![\s\S]))/m.exec(form)?.[1] ?? '';
        expect(version).toContain('depthchart --version');
        expect(version).toMatch(/required: true/);
      });
    });
  }

  it('the bug form asks for the OS and Node version, and what was run, what happened and what was expected', () => {
    const form = read('.github/ISSUE_TEMPLATE/bug.yml');
    expect(form).toContain('node --version');
    for (const id of ['what-you-ran', 'what-happened', 'expected']) {
      expect(form).toMatch(new RegExp(`- type: textarea\\n {4}id: ${id}\\n`));
    }
    // a security problem is not a public issue
    expect(firstNote(form)).toContain('SECURITY.md');
  });

  it('the bug form gives OS examples in the form `depthchart feedback` fills in: the name and release Node reports', () => {
    const form = read('.github/ISSUE_TEMPLATE/bug.yml');
    const os = /^ {4}id: os\n {4}attributes:\n(?: {6}.*\n)*? {6}description: (.+)$/m.exec(form)?.[1] ?? '';
    for (const example of ['Darwin 25.6.0', 'Linux 6.8.0', 'Windows_NT 10.0.22631']) expect(os).toContain(example);
    expect(os).not.toMatch(/macOS|Ubuntu|Windows 11/);
  });

  it('the model form is the one that asks for a model or provider', () => {
    expect(read('.github/ISSUE_TEMPLATE/model.yml')).toMatch(/^name: Support a model or provider$/m);
  });

  it('the chooser offers only the forms, with questions to Discussions and security reports to a private advisory', () => {
    const config = read('.github/ISSUE_TEMPLATE/config.yml');
    expect(config).toMatch(/^blank_issues_enabled: false$/m);
    const urls = [...config.matchAll(/^ {4}url: (\S+)$/gm)].map((m) => m[1]);
    expect(urls).toEqual([QUESTIONS, ADVISORY]);
    expect([...config.matchAll(/^ {4}about: \S.+$/gm)]).toHaveLength(2);
    expect([...config.matchAll(/^ {2}- name: \S.+$/gm)]).toHaveLength(2);
    // while private reporting is off, the security link says what to do instead
    const security = /^ {2}- name: Report a security problem\n {4}url: \S+\n {4}about: (.+)$/m.exec(config)?.[1] ?? '';
    expect(security).toContain(FALLBACK);
  });
});

describe('SECURITY.md', () => {
  const security = read('SECURITY.md');

  it('asks for a private report through GitHub, never a public issue', () => {
    expect(security).toContain('private vulnerability reporting');
    expect(security).toContain('Security → Report a vulnerability');
    expect(security).toContain(ADVISORY);
    expect(security).toMatch(/not .*public issue/i);
  });

  it('says what to do while there is no Report a vulnerability button', () => {
    expect(security.replace(/\s+/g, ' ')).toContain(FALLBACK);
    expect(security).not.toContain('security-contact');
  });

  it('says what is in scope', () => {
    for (const part of [/API keys?/, /local server/, /browser/, /recordings/i, /kept cases/, /where requests go/i, /estimate/]) {
      expect(security).toMatch(part);
    }
  });

  it('promises no response time beyond "as soon as I can"', () => {
    expect(security).toContain('as soon as I can');
    expect(security).not.toMatch(/\b\d+\s*(?:hours?|days?|weeks?|business days?)\b/i);
  });
});

describe('CONTRIBUTING.md', () => {
  const contributing = read('CONTRIBUTING.md');

  it('says how to set up, test and run the demo', () => {
    for (const command of ['pnpm install', 'pnpm test', 'pnpm demo:fake']) expect(contributing).toContain(command);
  });

  it('gives the rules: the fake provider and made-up keys in tests, never a real key, tests first', () => {
    expect(contributing).toMatch(/fake provider/);
    expect(contributing).toMatch(/made-up keys/);
    expect(contributing).toMatch(/never a real (?:API )?key/i);
    expect(contributing).toMatch(/tests? first/i);
  });

  it('says how to open a pull request', () => {
    expect(contributing).toMatch(/pull request/i);
  });
});

it('keeps the GitHub files, SECURITY.md and CONTRIBUTING.md out of the npm package', () => {
  const pkg = JSON.parse(read('package.json')) as { files: string[] };
  for (const path of ['.github', 'SECURITY.md', 'CONTRIBUTING.md']) {
    expect(existsSync(new URL(path, ROOT)), path).toBe(true);
    expect(pkg.files.some((entry) => entry === path || path.startsWith(`${entry}/`)), path).toBe(false);
  }
});
