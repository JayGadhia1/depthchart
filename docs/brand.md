# Depth Chart: brand and design system

A depth chart is the board a coach keeps: positions down the side, and first string, second string, third string across. In Depth Chart the positions are prompts and the strings are models. The model your app uses today is the starter; the models you try it against come after it, closest answers first.

The design is a tool, not a page. It follows what Obsidian, Linear and Braintrust do in their apps rather than what a website does: a frame with a sidebar, panes that scroll on their own and a status bar; rows and tables instead of cards; small plain type; facts written inline; almost no colour.

## The rules

- **A frame, not a page.** Sidebar on the left, a top bar with a breadcrumb and the screen's few actions, a tab row where a screen has tabs, one scrolling body (with an inspector on the right or a second pane below when a screen needs one), and a status bar along the bottom. No centred column, no big title with a paragraph under it.
- **Rows, not tiles.** Lists and tables with rows 28 to 34 px tall and hairline dividers. No cards, no boxes around things. Only what floats (a dialog, a menu) has a shadow.
- **Facts inline.** A fact is text with a small glyph, not a coloured chip: "19 of 24 same", "$0.31 −26%", "≠ differs 12%". A model's provider follows its id as a quiet word only where another model shares that id. The starter replayed on itself is followed by the quiet word **again** instead, everywhere it is named: the estimate, the Models tab, the run grid and the compare pane. A prompt of calls the folder came with (a repository or an archive brought them, and this machine did not record them) is followed by the quiet words **not recorded here** in the list of prompts, its top bar and Go to; the sidebar lists such prompts under their own heading, "Not recorded here", instead. The mark Depth Chart puts in such a prompt's name is taken out wherever the quiet words stand, so they read once. Their calls say it where Keep as test case would be, since they cannot be kept. Under the replay estimate the total worst case ("Up to $0.13 if every answer runs to its output limit.") stays in sight, with anything that must not be missed (a model with no price, a price from `depthchart/prices.json` that is not checked or is lower than Depth Chart's, calls with no output limit, what ~ means), each one quiet line of 12 px text; the rest of the fine print (where trusted prices came from, each model's own worst case, what the counts assume, the most requests with retries, kept cases, calls the folder came with that are included, calls written out from a conversation kept at the provider) folds under a quiet "How this is estimated", closed at first. Calls left out because the folder came with them stay in sight, apart from calls that cannot be sent at all, with an "Include them" button beside the line.
- **One accent, used rarely.** Amber marks the starter, the selected cell and the focus ring, and nothing else.
- **Terse labels.** No sentence that explains a screen. Sentence case everywhere; "same" and "differs", never "better" or "worse". How much an answer that differs changed is its share of words removed or added: a cell reads "differs 12%", and a model's column or row is headed **Words changed** (Fields changed on JSON fields, Arguments changed on tool calls), shown only when something differs. It gives the median over the answers that differ; their range is in its title.
- **Why answers failed.** When answers failed on a model, the run grid's summary gains a **First error** row: the status and the provider's words ("401 Incorrect API key provided"), cut with an ellipsis, whole in the cell's title. When the run stopped sending to a model after a 401 or 403, an **After it** row says "nothing more was sent" under it, in `--text-3`. The words are the command line's, under its chart.
- **A run while it goes.** The top bar counts the answers, the failures and the requests sent ("3 of 10 answers, 1 failed · 5 sent"), and so does the run's row in the list of runs; both move as answers arrive. A finished run drops the requests sent.
- **The baseline.** The starter replayed on itself ("again") sits right under the starter in the Models tab, unranked, its words in `--text-2` with a stronger hairline (`--line-2`) under it: the line the other models are read against. In the run grid it is the second column.
- **One main button.** At most one per screen. On a prompt nothing has been replayed on, the next step's "Replay on …" in row 2 is the main button, and the top bar's Replay becomes an ordinary one.
- **The demo says so.** In `depthchart demo` (and `pnpm demo:fake`) a row 28 px tall runs across the top of the frame, above the sidebar and every page, in `--side` under a `--line-2` hairline: "**Demo:** fake models, made-up prices", 12 px, centred. It cannot be closed, so no screenshot of the demo passes for real results. Its prices read "made up for the demo" in the model picker and beside a run's cost, and "Prices made up for the demo: not what any real model costs." stays in sight under the estimate.
- **The plainer answer.** Where this file and the components do not cover a case, use a row, a line of text or a hairline.

## The mark

<img src="../ui/public/favicon.svg" alt="The Depth Chart mark" width="48" height="48">

Three bars that get shorter and fainter: first string, second string, third string. It is drawn in the colour of the text around it, so it is one drawing in both themes.

| File | Use |
|---|---|
| `ui/src/brand/mark.svg` | The mark: three bars on an 18-unit grid, filled with `currentColor` (black as a file on its own). |
| `ui/src/components/Logo.tsx` | The same bars drawn inline in the sidebar, beside the project folder's name. |
| `ui/public/favicon.svg` | The same bars in the dark theme's text colour (`#E4E4E7`) on its background (`#1B1B1D`), a rounded square, so the tab icon reads on any browser bar, and the logo at the top of the README on a light or dark page. |

- **Geometry.** Bars 3 units tall with corners of 1.2, 2 units apart, 16, 11 and 6.5 units long, at full, 60% and 32% strength.
- **One drawing.** `test/ui-safety.test.ts` fails if the sidebar's, the file's or the favicon's bars stop being the same.
- **The name.** "Depth Chart" is set in Inter like any other text. There is no drawn wordmark.

## Type

Both faces are bundled as variable fonts (`ui/src/fonts.ts`, from `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono`) and served by Depth Chart itself; the page loads nothing from another address.

| Role | Token | Face | Used for |
|---|---|---|---|
| Text | `--sans` | Inter, with its single-storey a and round quotes (`cv11`, `ss03`) | Everything that is not an id or code. |
| Ids and code | `--mono` | JetBrains Mono | Model ids, recorded requests and answers, lines to copy. Never for labels. |

Sizes: 13 px text; 12 px for secondary text, table heads and counts; 11.5 px in the status bar; 13.5 px for an answer read side by side; 14 px semibold for a dialog's title and 15 px semibold at most for anything else. Weights 400, 500 and 600.

## Colour

All colours are custom properties in `ui/src/styles/tokens.css`. The light theme is the default; the dark one applies when the system asks for it, and it defines every colour the light one does.

| Token | Light | Dark | Used for |
|---|---|---|---|
| `--bg` | `#FFFFFF` | `#1B1B1D` | The main pane. |
| `--side` | `#F7F7F8` | `#161618` | The sidebar, the status bar, a dialog's foot, a pane's head, the grid's summary rows. |
| `--raised` | `#FFFFFF` | `#232326` | Dialogs and menus. |
| `--hover` | `rgba(0,0,0,.045)` | `rgba(255,255,255,.05)` | A row under the pointer. |
| `--sel` | `rgba(0,0,0,.075)` | `rgba(255,255,255,.09)` | The current row, tab or sidebar entry. |
| `--line` | `rgba(0,0,0,.08)` | `rgba(255,255,255,.08)` | Hairlines between rows and panes. |
| `--line-2` | `rgba(0,0,0,.16)` | `rgba(255,255,255,.16)` | A stronger hairline (under the starter's "again" row); the meter's track. |
| `--edge` | `#8B8B93` | `#74747C` | The border of a control: a button, a field. |
| `--text` | `#1F1F22` | `#E4E4E7` | Text. |
| `--text-2` | `#55555C` | `#A3A3AA` | Secondary text, quiet buttons. |
| `--text-3` | `#65656D` | `#9999A1` | Labels, counts, times, the quietest text. |
| `--accent` | `#985D00` | `#E3AD42` | The starter's mark, the selected cell's outline, the focus ring. |
| `--accent-wash` | `rgba(203,138,0,.10)` | `rgba(227,173,66,.06)` | Behind the selected cell, over its row's selection. |
| `--same` | `#64646C` | `#A1A1A9` | An answer the same as the starter's; also "not measured", "not replayed", "waiting". |
| `--differs` | `#1961CA` | `#6EA8FF` | An answer that differs; a running run's dot. |
| `--flag` | `#9F4F00` | `#F0A04B` | A flagged answer. |
| `--fail` | `#BF2A32` | `#F57D84` | A failed answer or call; dearer or slower; an error. |
| `--good` | `#177A48` | `#4FC98F` | Cheaper or faster; a finished run; "listening". |
| `--rec` | `#D9363E` | `#F0575E` | The recording light in the status bar. |
| `--bar-same` | `#8B8B93` | `#85858D` | The meter: the share of a model's answers that are the same as the starter's. |
| `--add`, `--add-ink` | `#DAFBE1`, `#116329` | `rgba(46,160,67,.2)`, `#8DDFA5` | Words a model added, as a code diff shows them, underlined as well as tinted. |
| `--del`, `--del-ink` | `#FFEBE9`, `#A0111F` | `rgba(248,81,73,.17)`, `#FFA39E` | Words it left out, struck through. |
| `--btn`, `--btn-text` | `#1F1F22`, `#FFFFFF` | `#E4E4E7`, `#1B1B1D` | The main button: the text colour turned round. At most one per screen. |
| `--code` | `#F7F7F8` | `#161618` | Behind recorded text and code. |
| `--scrim` | `rgba(0,0,0,.32)` | the same | Behind a dialog. |
| `--shadow` | a soft drop and a hairline | a deeper drop and a light hairline | Dialogs and menus only. |

What the colours mean:

- **Grey** is everything by default, and "same".
- **Amber** is the starter and the current selection, and nothing else.
- **Blue** is "differs". **Orange** is "flagged". **Red** is "failed", and a cost or time that went up.
- **Green** is a cost or time that went down, a finished run, and "listening".
- A colour is never the only signal: each verdict has its own glyph (= same, ≠ differs, a flag, × failed) and its word, every run's dot has its state written beside it or read out, the meter's counts are written next to it, removed words are struck through and added words underlined.
- A figure marked `~` rests on token counts Depth Chart estimated where the provider reported none (and, in a replay estimate, where the request was counted instead or an image or document was assumed); every screen that shows one says so once, in a quiet line.

### Contrast

Text is at least 4.5:1 against what is behind it, and control borders, the focus ring, the line under added words and the dots that carry a state are at least 3:1, in both themes (WCAG 2). A see-through background is blended over what is under it before it is measured, with each channel rounded to a whole number as a screen draws it: a hovered or selected row, the run grid's selected cell (its wash over its row's selection over the page), the added and removed words. `test/ui-safety.test.ts` measures every pair from the token file, checks that every colour the stylesheets give to text is in a pair and that every verdict's colour is measured on the selected cell, and fails if one drops below its minimum.

The lowest ratio each colour reaches over the surfaces it is used on:

| Colour | Lowest, light | Lowest, dark |
|---|---|---|
| Text (`--text`) | 12.9 on a selected sidebar row | 9.4 on a selected row of a dialog |
| Secondary text (`--text-2`) | 5.8 on a selected sidebar row | 4.7 on a selected row of a dialog |
| Quiet text (`--text-3`) | 4.6 on a selected sidebar row | 4.7 on a selected row |
| The starter's mark (`--accent`) | 4.6 on a selected row | 5.8 on a selected row of the model picker |
| cheaper or faster (`--good`) | 4.5 on a selected row | 5.7 on a selected row of the model picker |
| same, and not measured | 4.6 on the selected cell | 4.6 on the selected cell |
| differs | 4.5 on the selected cell | 4.8 on the selected cell |
| flagged | 4.5 on the selected cell | 5.5 on the selected cell |
| failed | 4.5 on the selected cell | 4.5 on the selected cell |
| Added words | 6.6 | 8.2 |
| Removed words | 7.1 | 7.3 |
| The main button's label | 16.4 | 13.6 |
| Control borders (`--edge`) | 3.2 on the sidebar | 3.4 on a dialog |
| Focus ring and the selected cell's outline (`--accent`) | 4.2 on the selected cell | 5.7 on the selected cell |
| The line under added words (`--add-ink`) | 6.6 | 8.2 |

These tokens differ slightly from the mockup this design came from, each moved just far enough to pass once hover, selection and the selected cell's wash were blended in and rounded:

| Token | Mockup, light | Now, light | Mockup, dark | Now, dark |
|---|---|---|---|---|
| `--text-3` | `#6C6C74` | `#65656D` | `#8C8C94` | `#9999A1` |
| `--same` | `#6C6C74` | `#64646C` | `#8C8C94` | `#A1A1A9` |
| `--accent` | `#A56A00` | `#985D00` | `#E3AD42` | the same |
| `--accent-wash` | `rgba(203,138,0,.14)` | `.10` | `rgba(227,173,66,.15)` | `.06` |
| `--differs` | `#1A66D6` | `#1961CA` | `#6EA8FF` | the same |
| `--flag` | `#A85400` | `#9F4F00` | `#F0A04B` | the same |
| `--fail` | `#C62B34` | `#BF2A32` | `#F47078` | `#F57D84` |

The selected cell's wash is lighter than the mockup's because it lies over the row's selection: at the mockup's strength no grey, blue, orange or red word could keep 4.5:1 on it without moving far from its colour. The cell keeps its amber outline. On a dialog's selected row (Go to, the model picker) the quiet words step up to `--text-2`.

The meter is one bar whose drawn length is the share of answers that are the same as the starter's; the rest is track. A model with none the same leaves it empty, so a full bar never stands for the furthest result. It is not held to 3:1 against its track: the counts are always written beside it ("0 of 4 same, 4 differ"), so the bar adds a picture and takes nothing away when it cannot be seen.

## Controls added in 0.3

- **Compare.** At the right of a prompt's tab row (and the run's): a quiet "Compare" and the choice in force, a quiet button whose menu lists Whole answer, First line, JSON fields and Tool calls, each with what it would give ("12 of 12 same") or why it does not apply ("not JSON"). Choosing one sends nothing. When every first line matches and the choice in force says otherwise, one notice line offers "Compare first line"; nothing switches by itself. Compared on the first line, the compare pane sets the rest of each answer in `--text-3`, unmarked.
- **The model picker.** The model field is a combobox: a floating list (it has the shadow, as a menu does) of priced models grouped by provider, cheapest first, each with its price per million tokens and this prompt's calls against the starter ("−97%"), the starter marked with its star; what was typed stays the last choice. A known model shows its price inside its field, in `--text-3`.
- **A checkbox.** Drawn in the main button's colours when ticked (`.check`): "Also replay on claude-opus-5-5 · the starter, as a baseline", ticked by default.
- **The prompt's name.** The title in the top bar is a button: a click turns it into a field framed like the others, with "↵ save esc cancel" beside it in 12 px `--text-3`.
- **A wide table.** A table wider than its pane scrolls sideways inside it, and the edge where it is cut fades out over 48 px, so it shows there is more.
- **Asking first.** A question before an action (Keep as test case, Delete recordings, Trust recordings) is the app's own small dialog, never the browser's `confirm()`.
- **The calls the folder came with.** In the replay dialog, a second checkbox, "Include the calls that came with the folder · not recorded on this machine", unticked at first and shown only where there are such calls (or the estimate left some out). On the Status page, under Storage, one short line with their count and what follows ("2 recordings were not made on this machine, so replays leave them out.") and a quiet "Trust them", which asks first in the dialog, in two short sentences, with the words `depthchart trust` uses; where they cannot be trusted, the line says why instead of offering it. The line is said once there: the banner leaves it to that line on the Status page, and links to the Status page everywhere else, and Recent notices does not repeat it. In the list of prompts below 640 px the name keeps at least 12em and the quiet words go under it; the table scrolls sideways rather than squeeze a name to nothing.
- **The recording key.** When the key that seals recordings is for this session only, the Status page says so in one quiet 12 px line under Storage ("Recording key: for this session only.", then why).

## Do not

- Do not draw a box around content, or a shadow under anything that does not float.
- Do not use amber for anything but the starter, the selection and focus.
- Do not use red or green to say an answer is worse or better; they are for costs and times going up or down.
- Do not set a style from the code. The page's content security policy drops inline styles, so every style is a class in `ui/src/styles`, and a length that is data (the meter, the progress line) is an SVG attribute or a `<progress>`.
- Do not add a font, image or script from another address.

## Where things are

`ui/src/styles` holds the tokens, the element defaults, the frame (`shell.css`), the components (`components.css`) and the Status page's few rules (`status.css`). `ui/src/components` holds the components; `ui/src/pages` holds the screens built from them.
