# The Depth Chart landing page, served by Caddy. Built from the repository root (the Railway service
# names this file), where .dockerignore sends only site/ to the builder.
FROM caddy:2.11.9-alpine

# Caddy runs as its own user, and cannot change the files it serves.
RUN addgroup -S -g 10001 caddy && adduser -S -D -H -u 10001 -G caddy caddy \
 && chown caddy:caddy /config /data

COPY site/Caddyfile /etc/caddy/Caddyfile
# Only what the pages serve: never site/README.md, this file, the Caddyfile or the
# screenshots the page does not use.
COPY site/index.html site/404.html site/styles.css site/docs.css site/copy.js site/robots.txt site/sitemap.xml /srv/
COPY site/assets/favicon.svg site/assets/og.png site/assets/run-compare.jpg /srv/assets/
COPY site/assets/fonts/ /srv/assets/fonts/
# the docs pages, made from docs/*.md by scripts/site-docs.ts
COPY site/docs/ /srv/docs/

USER caddy
ENV PORT=8080
EXPOSE 8080
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
