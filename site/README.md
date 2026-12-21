# The Depth Chart landing page

A static page: `index.html`, `404.html`, `styles.css`, `copy.js`, `robots.txt` and `assets/`. No build step and no framework. Open `index.html` from the file system, or serve this folder as it is; Railway serves it with Caddy (see [Hosting](#hosting)).

- **Nothing loads from another origin.** The fonts, the icon and the screenshots are in `assets/`.
- **No inline script or style**, so a strict content security policy can be put in front of it, and is. `copy.js` only makes the Copy buttons work; without it they stay hidden and the command can be selected by hand.
- **Light and dark** follow the system setting (`prefers-color-scheme`). The screenshots are of the dark theme in both.
- **Every link out goes to the repository**, `https://github.com/JayGadhia1/depthchart`.
- **Not in the npm package.** `package.json` lists `dist`, `CHANGELOG.md` and `THIRD_PARTY_NOTICES.md` under `files`.

`test/site.test.ts` checks all of the above, on `404.html` too, measures the contrast of every text colour in both themes, checks the decided values below, and fails if a real model's name appears in the page anywhere but in the words for the real run's screenshot (the product shot's alt text and caption, and the link preview's `og:image:alt`). Those two images are of the real run of 20 December 2026 (see [Assets](#assets)), so their words name its models. The figures under "How it works" show only the demo's fake models (`fake-small`, `fake-terse`, `fake-wordy`) with the demo's own figures, and their costs come from the demo's made-up prices, never a real model's.

## Decided

The open items of the draft page, as the owner decided them on 17 December 2026.

| Item | Where | Value |
|---|---|---|
| Install command | The command beside each Copy button, in the hero and in the price section. Copy copies whatever the `<code>` says. | `npm i -g depthchart-cli`, the command the README's Install section leads with (`test/site.test.ts` checks they match). The package is `depthchart-cli` because npm refuses `depthchart` as too like the existing `depth-chart`; the command it installs is `depthchart`. It was run against the packed package before release. On a phone the box's gaps and type are a little smaller, so it fits a 360 px screen with "Copied" in its button (`test/site.test.ts` works the width out from `styles.css`). |
| GitHub | "GitHub" in the header and in the footer. | `https://github.com/JayGadhia1/depthchart` |
| Docs | "Docs" in the header and in the footer, and both "Read the docs" buttons. | `https://github.com/JayGadhia1/depthchart#readme` |
| Changelog | "Changelog" in the footer. | `https://github.com/JayGadhia1/depthchart/blob/main/CHANGELOG.md` |
| Price | The line under "Free on your machine." | "Everything on this page is free and stays that way. A paid add-on for sharing runs with a team is planned.", then "Say what you'd want from it", underlined since it sits in a sentence. |
| The add-on's discussion | "Say what you'd want from it", in the price line. | `https://github.com/JayGadhia1/depthchart/discussions/1`, which asks what a paid add-on for teams should do. |
| Feedback | "Feedback" in the footer, after "GitHub". | `https://github.com/JayGadhia1/depthchart/issues/new/choose`: the issue forms (a bug, a feature, a model or provider), with questions sent to Discussions and security reports to a private advisory. |
| Licence | The right of the footer. | "MIT licence", linked to `https://github.com/JayGadhia1/depthchart/blob/main/LICENSE` |

Still by hand: the version in the footer ("Depth Chart 0.3.0") is written in the page, so it needs changing with each release. `test/site.test.ts` fails until it, and this line, match the version in `package.json`.

The link preview is `<meta>` tags in the head (`og:*` and `twitter:*`). They load nothing from the page's side; a crawler fetches `og:image`, which is `assets/og.png` at the page's own address, `https://depthchart.dev`. If the page moves to another domain, change every absolute address in those tags.

## Hosting

Railway builds `site/Dockerfile` from the repository root, and `.dockerignore` sends it only `site/`. The image is Caddy on an exact Alpine tag, serving only the files the pages use: the two pages, `styles.css`, `copy.js`, `robots.txt`, the icon, the product shot, the link preview image, and the fonts with their licences. Never this file, the Dockerfile or the Caddyfile.

`Caddyfile` listens on `PORT` (8080 when unset), with no admin API, no HTTPS of its own (Railway terminates TLS) and no access log. It answers `GET` and `HEAD` only, `/healthz` with 200, and any other address, `/404.html` itself included, with `404.html` and a 404, compressed like the rest; `404.html` names its files from the site's root, since it answers at any depth. Every response carries a content security policy that allows exactly what the pages load, and the other security headers; fonts and images are cached for a week, everything else (a refused method under `assets/` included) is checked each time.

`pnpm site:check [port]` (`scripts/site-check.sh`) builds the image as Railway does, runs it on `127.0.0.1` (port 4900 by default), checks all of this with `curl`, then stops and removes the container.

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
