# The Depth Chart landing page

A static page: `index.html`, `404.html`, `styles.css`, `copy.js`, `robots.txt` and `assets/`, and the docs at `/docs` (`docs/`, `docs.css`, `sitemap.xml`; see [Docs](#docs)). No framework, and no build step but the docs pages, which a script makes from the Markdown. Open `index.html` from the file system, or serve this folder as it is; Railway serves it with Caddy (see [Hosting](#hosting)). The docs pages need the server: they name their files from the site's root, at addresses without `.html`.

- **Nothing loads from another origin.** The fonts, the icon and the screenshots are in `assets/`.
- **No inline script or style**, so a strict content security policy can be put in front of it, and is. `copy.js` only makes the Copy buttons work; without it they stay hidden and the command can be selected by hand.
- **Light and dark** follow the system setting (`prefers-color-scheme`). The screenshots are of the dark theme in both.
- **Every link out goes to the repository**, `https://github.com/JayGadhia1/depthchart`; on the docs pages, also to an address the Markdown gives (pnpm's site, Anthropic's pricing page, the contact address).
- **Not in the npm package.** `package.json` lists `dist`, `CHANGELOG.md` and `THIRD_PARTY_NOTICES.md` under `files`.

`test/site.test.ts` checks all of the above, on `404.html` and the docs pages too, measures the contrast of every text colour in both themes, checks the decided values below, and fails if a real model's name appears in the 404 page, or in the landing page anywhere but in the words for the real run's screenshots (the product shot's alt text and caption, and the link preview's `og:image:alt`). Those two images are of the real run of 20 December 2026 (see [Assets](#assets)), so their words name its models. The docs name real models where the Markdown does (the bundled prices are Anthropic's). The figures under "How it works" show only the demo's fake models (`fake-small`, `fake-terse`, `fake-wordy`) with the demo's own figures, and their costs come from the demo's made-up prices, never a real model's.

## Decided

The open items of the draft page, as the owner decided them on 17 December 2026.

| Item | Where | Value |
|---|---|---|
| Install command | The command beside each Copy button, in the hero and in the price section. Copy copies whatever the `<code>` says. | `npm i -g depthchart-cli`, the command the README's Install section leads with (`test/site.test.ts` checks they match). The package is `depthchart-cli` because npm refuses `depthchart` as too like the existing `depth-chart`; the command it installs is `depthchart`. It was run against the packed package before release. On a phone the box's gaps and type are a little smaller, so it fits a 360 px screen with "Copied" in its button (`test/site.test.ts` works the width out from `styles.css`). |
| GitHub | "GitHub" in the header and in the footer. | `https://github.com/JayGadhia1/depthchart` |
| Docs | "Docs" in the header and in the footer, and both "Read the docs" buttons; "Docs" in the 404 page's header. | `/docs`, the docs on this site (see [Docs](#docs)). Until 21 December 2026 it was the README on GitHub. |
| Changelog | "Changelog" in the footer. | `https://github.com/JayGadhia1/depthchart/blob/main/CHANGELOG.md` |
| Price | The line under "Free on your machine." | "Everything on this page is free and stays that way. A paid add-on for sharing runs with a team is planned.", then "Say what you'd want from it", underlined since it sits in a sentence. |
| The add-on's discussion | "Say what you'd want from it", in the price line. | `https://github.com/JayGadhia1/depthchart/discussions/1`, which asks what a paid add-on for teams should do. |
| Feedback | "Feedback" in the footer, after "GitHub". | `https://github.com/JayGadhia1/depthchart/issues/new/choose`: the issue forms (a bug, a feature, a model or provider), with questions sent to Discussions and security reports to a private advisory. |
| Licence | The right of the footer. | "MIT licence", linked to `https://github.com/JayGadhia1/depthchart/blob/main/LICENSE` |

Still by hand: the version in the footer ("Depth Chart 0.3.0") is written in the page, so it needs changing with each release. `test/site.test.ts` fails until it, and this line, match the version in `package.json`. The docs pages take theirs from `package.json`: run `pnpm site:docs` after the version changes.

The link preview is `<meta>` tags in the head (`og:*` and `twitter:*`). They load nothing from the page's side; a crawler fetches `og:image`, which is `assets/og.png` at the page's own address, `https://depthchart.dev`. If the page moves to another domain, change every absolute address in those tags.

## Docs

The docs pages are made from the Markdown, so the docs on GitHub and on the site are one text: `pnpm site:docs` (`scripts/site-docs.ts`) renders `docs/*.md` and the README's opening sections with `marked` (a pinned dev dependency; nothing is added to the CLI's), and writes `site/docs/*.html` and `site/sitemap.xml`. Never edit them by hand: change the Markdown and run `pnpm site:docs`, then commit both. `test/site.test.ts` makes the pages again and fails if any differs from what is committed, and `pnpm site:docs --check` says which.

| Address | Made from |
|---|---|
| `/docs` | The README: its opening paragraphs, Quick start, What each library needs, Install and Feedback and support, with a list of the other pages. |
| `/docs/demo`, `/docs/recording`, `/docs/grouping`, `/docs/replay`, `/docs/trust`, `/docs/storage`, `/docs/privacy` | One `##` section of `docs/guide.md` each: Try the demo, Recording, How grouping works, Replay and the estimate, Kept cases and trust, What is stored, and where, Privacy and safety. A section added to the guide gets a page of its own at the end of the Guide, named after its heading. |
| `/docs/cli`, `/docs/windows`, `/docs/limits` | `docs/cli.md`, `docs/windows.md`, `docs/limits.md`. |

- **Links.** A link between the Markdown files goes to the page and anchor that text is on; a link to the whole guide goes to its list on `/docs`; a link to a README section the site leaves out goes to the guide's section of that name, or the README on GitHub. A link to any other file of the repository goes to it on GitHub. A link to a file or anchor that does not exist stops the script, as do raw HTML and images in the Markdown.
- **Each page** has its own title, description and canonical address; the link preview is the landing page's (`assets/og.png`). The menu, the descriptions in it and the address of each page are in `GROUPS` at the top of the script.
- **Its look** is the landing page's: the same fonts, tokens, header and footer, in both themes. `docs.css` lays the pages out after the docs of Vite, Bun, uv, Astro Starlight and Stripe: the menu on the left, the page at a readable measure, "On this page" on the right of a wide screen, an anchor on each heading, the previous and next page at the foot, and a Copy button on commands (`copy.js`, as on the landing page; shell comments are set quieter when the page is made, and nothing runs to colour code). It has no colour of its own. Below 1200 px "On this page" folds above the page; below 860 px the menu folds under the header; on a phone, each row of a table becomes a block with its cells named by their columns, so only code scrolls sideways.

To see the site as Railway serves it, docs included, from the repository root:

```sh
docker build -f site/Dockerfile -t depthchart-site . && docker run --rm -p 127.0.0.1:4745:8080 depthchart-site
```

and open `http://127.0.0.1:4745/docs`; Ctrl+C stops it.

## Hosting

Railway builds `site/Dockerfile` from the repository root, and `.dockerignore` sends it only `site/`. The image is Caddy on an exact Alpine tag, serving only the files the pages use: the two pages, the docs pages, `styles.css`, `docs.css`, `copy.js`, `robots.txt`, `sitemap.xml`, the icon, the product shot, the link preview image, and the fonts with their licences. Never this file, the Dockerfile or the Caddyfile.

`Caddyfile` listens on `PORT` (8080 when unset), with no admin API, no HTTPS of its own (Railway terminates TLS) and no access log. It answers `GET` and `HEAD` only, `/healthz` with 200, and any other address, `/404.html` itself included, with `404.html` and a 404, compressed like the rest; `404.html` names its files from the site's root, since it answers at any depth. The docs are at addresses without `.html`: `/docs` is `docs/index.html` and `/docs/cli` is `docs/cli.html`; `/docs/` and a page's `.html` address redirect (301) to its address, and anything else under `/docs/` is the 404. Every response carries a content security policy that allows exactly what the pages load, and the other security headers; fonts and images are cached for a week, everything else (the pages, the docs and a refused method under `assets/` included) is checked each time.

`pnpm site:check [port]` (`scripts/site-check.sh`) builds the image as Railway does, runs it on `127.0.0.1` (port 4900 by default), checks all of this with `curl`, every docs page the sitemap lists and every link within the site, anchors included, then stops and removes the container.

## Hosting on Railway

Railway no longer reads `railway.toml` for new services, so the service `depthchart-site` is configured in Railway itself:

- Dockerfile path: `site/Dockerfile` (the build context is the repository root, which `.dockerignore` cuts down to `site/`).
- Health check: `/healthz`, with a 30 s timeout.
- Restart policy: on failure, up to 5 times.
- Variable: `PORT=8080`.
- No watch patterns.
- Custom domains: `depthchart.dev` and `www.depthchart.dev` are attached to the service. The Railway address, `depthchart-site-production.up.railway.app`, keeps working but redirects: the `Caddyfile` answers `www.depthchart.dev` and that address with a 301 to `https://depthchart.dev` and the same path and query, except `/healthz`, which answers 200 for any `Host` (Railway's health check uses its own). Any other `Host` is served as is.

Deploys are `railway up --service depthchart-site`, run from a clean clone of a release tag.

## Assets

| File | What | Used |
|---|---|---|
| `assets/og.png` | The link preview image, 1200 by 630: the mark, the headline, the line under it and the install command, beside the real run's Models tab for the lookup prompt in Depth Chart 0.3.0 (claude-haiku-5-5: 3 of 3 the same, −97% per 1,000 calls). | `og:image` and `twitter:image`, by absolute address. |
| `assets/run-compare.jpg` | The real run of 20 December 2026 in Depth Chart 0.3.0: the classify prompt's run, its four calls down and claude-opus-5-5 (recorded and replayed again), claude-sonnet-5-5 and claude-haiku-5-5 across, with the recorded answer beside claude-haiku-5-5's below, the changed words marked. 2144 by 1040 (a 1280 px wide window at 2x, cut below the compare pane, for the 1072 px column on a 2x screen), dark theme, taken from a copy of the run's files. | The product shot in the hero. |
| `assets/favicon.svg` | The app's mark, copied from `ui/public/favicon.svg`. | The tab icon. |
| `assets/fonts/inter-latin-wght-normal.woff2`, `assets/fonts/jetbrains-mono-latin-wght-normal.woff2` | Inter and JetBrains Mono, variable, Latin, copied from `@fontsource-variable/inter` 5.3.2 and `@fontsource-variable/jetbrains-mono` 5.3.1. | All text. |
| `assets/fonts/inter-LICENSE.txt`, `assets/fonts/jetbrains-mono-LICENSE.txt` | Their licences (SIL Open Font License 1.1), from the same packages. | Shipped beside the fonts, as the licence asks. |

The figures under "How it works" repeat what the demo shows, written from a run of it on 17 December 2026:

- the estimate for replaying "You are a support assistant for Acme Outdoor Gear." (4 calls) on `fake-wordy`, `fake-terse` and `fake-small`, all as OpenAI models, with the costs the demo's made-up prices give (`examples/support-bot/depthchart/prices.json`) and the line saying where they came from. The costs carry `~` because the sample app streams these calls without asking for token counts. The fake provider's address is shown at its default port, 4663;
- that prompt's depth chart: each model's cost per 1,000 calls and median time, with the difference from the starter, and "OpenAI" beside the replayed `fake-small`, since the starter has its id. `pnpm demo:fake` gives each fake model a fixed time to answer (`fake-small` 400 ms, `fake-terse` 250 ms, `fake-wordy` 900 ms), so the times are believable and change only by a few milliseconds from run to run; `fake-small`'s 0.40 s is within 50 ms of the starter's 0.43 s, so it gets no percentage. A cost difference that rests on the starter's estimated counts has no `~` before its sign; its `title` says so, as in the app;
- the recorded answer to the double-charge ticket beside `fake-terse`'s, marked as the app's own diff marks it, with the space after "Your" kept outside the struck-out words.

If the demo changes, change them with it.
