# Security

Depth Chart sits between your app and its model provider, so it handles API keys and whatever your app sends. A weakness in it matters, and a report of one is welcome.

## Reporting a problem

Report it privately, through GitHub's private vulnerability reporting: on the repository's Security tab, **Security → Report a vulnerability**, which opens <https://github.com/JayGadhia1/depthchart/security/advisories/new>. Please do not open a public issue, and do not post it in Discussions.

If there is no Report a vulnerability button, open an issue titled 'Security contact' with no details, and you will get a private way to send them. The [Security contact form](https://github.com/JayGadhia1/depthchart/issues/new?template=security-contact.yml) opens one with that title and nothing to fill in.

Say which version you ran (`depthchart --version`), what you did, and what an attacker could get or do. Use made-up keys in anything you send: a real key is never needed to show a problem.

I will answer as soon as I can, and say when a fix is out.

## In scope

- **API keys.** A key your app sends through Depth Chart, or one a replay uses, being written to disk or a log, shown in the browser or a terminal, kept in a recording, or sent anywhere but the address configured for its provider.
- **The local server and its browser boundary.** Depth Chart listens on `127.0.0.1`. A web page or another site reaching its API or its proxy, getting around the session token or the host and origin checks, or running script in its page (recorded prompts and answers included).
- **Recordings and kept cases.** Reading or writing a file outside `.depthchart/` and `depthchart/cases/`, following a symbolic link there, a credential left in a recording that should have been blanked, or a deleted prompt's text left behind.
- **Where requests go.** A request sent somewhere other than where the configuration says: an app's call forwarded to another address, a replay sent to an address taken from a recording, or a key going with it.
- **The estimate guard.** A replay sending a request that the confirmed estimate did not count, more requests than the cap allows, or anything before it is confirmed.

Out of scope: what a provider does with a request you sent it, and running Depth Chart in front of production traffic, which it is not built for.

## Versions

Fixes go into the latest release. Depth Chart has no telemetry and no update check, so it cannot tell you about one: the [changelog](CHANGELOG.md) says what each release fixes.
