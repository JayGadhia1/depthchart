#!/bin/sh
# Builds the landing page's image as Railway does (the repository root as the context,
# site/Dockerfile as the Dockerfile), runs it on 127.0.0.1:<port>, checks what it serves and
# how, then stops and removes the container.
#
#   scripts/site-check.sh [port]        (pnpm site:check [port]; 4900 by default)
#
# It talks to 127.0.0.1:<port> only. docker build may pull the Caddy image site/Dockerfile names.
# Exits 1 if any check fails, 2 on a bad port, 3 if the image cannot be built or started.
set -u

PORT=${1:-4900}
case $PORT in '' | *[!0-9]*) echo "usage: scripts/site-check.sh [port]" >&2; exit 2 ;; esac
if [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then echo "The port must be from 1024 to 65535." >&2; exit 2; fi

ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=depthchart-site:check
CONTEXT_IMAGE=depthchart-site:context
NAME=depthchart-site-check-$$
BASE=http://127.0.0.1:$PORT
TMP=$(mktemp -d)
FAILED=0
CHECKS=0

cleanup() {
	docker rm -f "$NAME" >/dev/null 2>&1
	docker rmi "$CONTEXT_IMAGE" >/dev/null 2>&1
	rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

ok() { CHECKS=$((CHECKS + 1)); echo "ok    $*"; }
fail() { CHECKS=$((CHECKS + 1)); FAILED=$((FAILED + 1)); echo "FAIL  $*"; }
# is <what> <got> <want>
is() { if [ "$2" = "$3" ]; then ok "$1: $2"; else fail "$1: got '$2', want '$3'"; fi; }

# get <method> <path> [curl options...]: the status; the headers in $TMP/h, the body in $TMP/b
get() {
	method=$1 path=$2
	shift 2
	case $method in
	GET) ;;
	HEAD) set -- -I "$@" ;;
	*) set -- -X "$method" "$@" ;;
	esac
	: >"$TMP/h"
	: >"$TMP/b"
	curl -s --path-as-is --max-time 10 -D "$TMP/h" -o "$TMP/b" -w '%{http_code}' "$@" "$BASE$path"
}
# header <name>: that header of the last response, or nothing
header() { grep -i "^$1:" "$TMP/h" | head -n 1 | cut -d: -f2- | sed 's/^ *//' | tr -d '\r'; }

CSP="default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
PERMISSIONS="accelerometer=(), browsing-topics=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()"

# secure <what>: the last response carries every security header, exactly, and no Server header
secure() {
	wrong=""
	for pair in \
		"Content-Security-Policy|$CSP" \
		"X-Content-Type-Options|nosniff" \
		"Referrer-Policy|strict-origin-when-cross-origin" \
		"Permissions-Policy|$PERMISSIONS" \
		"Cross-Origin-Opener-Policy|same-origin" \
		"Cross-Origin-Resource-Policy|same-origin" \
		"Strict-Transport-Security|max-age=31536000"; do
		name=${pair%%|*} want=${pair#*|}
		[ "$(header "$name")" = "$want" ] || wrong="$wrong $name"
	done
	if grep -qi '^server:' "$TMP/h"; then wrong="$wrong Server(present)"; fi
	if [ -z "$wrong" ]; then ok "$1: the 7 security headers exact, no Server header"; else fail "$1: wrong or missing:$wrong"; fi
}

# page <method> <path> <status> <content type prefix> <cache-control or -> [curl options...]
page() {
	method=$1 path=$2 status=$3 type=$4 cache=$5
	shift 5
	got=$(get "$method" "$path" "$@")
	ctype=$(header Content-Type)
	cc=$(header Cache-Control)
	problems=""
	[ "$got" = "$status" ] || problems="$problems status $got (want $status);"
	case $ctype in "$type"*) ;; *) problems="$problems Content-Type '$ctype' (want $type);" ;; esac
	[ "$cache" = "-" ] || [ "$cc" = "$cache" ] || problems="$problems Cache-Control '$cc' (want '$cache');"
	said="$method $path -> $got, $ctype"
	[ "$cache" = "-" ] || said="$said, Cache-Control: $cc"
	if [ -z "$problems" ]; then ok "$said"; else fail "$method $path:$problems"; fi
}

cd "$ROOT" || exit 3
echo "Building site/Dockerfile from $ROOT, as Railway does…"
if ! docker build -q -f site/Dockerfile -t "$IMAGE" . >"$TMP/build.log" 2>&1; then
	cat "$TMP/build.log"
	exit 3
fi
ok "docker build -f site/Dockerfile . -> $IMAGE"

# The build context: only site/ may reach the builder.
FROM=$(sed -n 's/^FROM //p' site/Dockerfile | head -n 1)
if printf 'FROM %s\nCOPY . /context\n' "$FROM" | docker build -q -f - -t "$CONTEXT_IMAGE" . >"$TMP/context.log" 2>&1; then
	is "build context, top level" "$(docker run --rm "$CONTEXT_IMAGE" ls -A /context | tr '\n' ' ' | sed 's/ $//')" "site"
	docker rmi "$CONTEXT_IMAGE" >/dev/null 2>&1
else
	cat "$TMP/context.log"
	fail "could not list the build context"
fi

# What the image holds: the pages' files and nothing else. The docs pages are whatever
# site/docs/ holds (pnpm site:docs makes them, and test/site.test.ts checks they are current).
WANT=$({
	printf '%s\n' /srv/404.html /srv/assets/favicon.svg /srv/assets/fonts/inter-LICENSE.txt /srv/assets/fonts/inter-latin-wght-normal.woff2 /srv/assets/fonts/jetbrains-mono-LICENSE.txt /srv/assets/fonts/jetbrains-mono-latin-wght-normal.woff2 /srv/assets/og.png /srv/assets/run-compare.jpg /srv/copy.js /srv/docs.css /srv/index.html /srv/robots.txt /srv/sitemap.xml /srv/styles.css
	for file in site/docs/*.html; do echo "/srv/docs/${file##*/}"; done
} | sort | tr '\n' ' ' | sed 's/ $//')
is "files in /srv" "$(docker run --rm "$IMAGE" find /srv -type f | sort | tr '\n' ' ' | sed 's/ $//')" "$WANT"

if ! docker run -d --name "$NAME" -e PORT="$PORT" -p "127.0.0.1:$PORT:$PORT" "$IMAGE" >/dev/null; then
	echo "Could not start the container on 127.0.0.1:$PORT." >&2
	exit 3
fi
tries=0
until [ "$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "$BASE/healthz")" = 200 ]; do
	tries=$((tries + 1))
	if [ $tries -ge 40 ]; then
		docker logs "$NAME"
		echo "The container did not answer on $BASE/healthz." >&2
		exit 3
	fi
	sleep 0.25
done
ok "running on 127.0.0.1:$PORT only: $(docker port "$NAME" | tr '\n' ' ' | sed 's/ $//')"
is "runs as user" "$(docker exec "$NAME" id -un)" "caddy"

# The page, its health check, and its error pages.
page GET / 200 text/html "no-cache"
secure "GET /"
page HEAD / 200 text/html "no-cache"
page GET /healthz 200 text/plain -
is "GET /healthz body" "$(cat "$TMP/b")" "ok"
page GET /404-test 404 text/html "no-cache"
secure "GET /404-test"
if grep -q "There is no page here." "$TMP/b"; then ok "GET /404-test body is site/404.html"; else fail "GET /404-test body is not site/404.html"; fi
page GET /some/deeper/path 404 text/html "no-cache"
page GET /assets/nothing.jpg 404 text/html "no-cache"
# the not-found page is not a page of its own
page GET /404.html 404 text/html "no-cache"
page GET /robots.txt 200 text/plain "no-cache"
is "robots.txt" "$(tr '\n' ' ' <"$TMP/b" | sed 's/ $//')" "User-agent: * Allow: / Sitemap: https://depthchart.dev/sitemap.xml"
page GET /styles.css 200 text/css "no-cache"
page GET /docs.css 200 text/css "no-cache"
page GET /copy.js 200 text/javascript "no-cache"
page GET /sitemap.xml 200 text/xml "no-cache"
secure "GET /sitemap.xml"

# The docs: every page the sitemap lists, at its address without .html, as the page is served.
get GET /sitemap.xml >/dev/null
sed -n 's|.*<loc>https://depthchart.dev\(/[^<]*\)</loc>.*|\1|p' "$TMP/b" >"$TMP/pages"
is "pages in the sitemap: the home page and the docs" "$(head -n 2 "$TMP/pages" | tr '\n' ' ' | sed 's/ $//') ($(grep -c '^/docs' "$TMP/pages") docs pages)" "/ /docs ($(ls site/docs/*.html | wc -l | tr -d ' ') docs pages)"
while read -r path; do
	page GET "$path" 200 text/html "no-cache" </dev/null
	secure "GET $path"
	case $path in /docs*) if grep -q '<link rel="canonical" href="https://depthchart.dev'"$path"'">' "$TMP/b"; then ok "GET $path names itself as its canonical address"; else fail "GET $path: no canonical address of its own"; fi ;; esac
done <"$TMP/pages"
page HEAD /docs 200 text/html "no-cache"
page HEAD /docs/cli 200 text/html "no-cache"
# /docs/ and a page's .html address redirect to its address, with the query kept; any other
# address under /docs is the site's 404
for pair in "/docs/ /docs" "/docs/index.html /docs" "/docs/cli.html /docs/cli" "/docs/?a=1 /docs?a=1" "/docs/cli.html?a=1 /docs/cli?a=1"; do
	from=${pair% *} to=${pair#* }
	got=$(get GET "$from")
	is "GET $from -> status and Location" "$got $(header Location)" "301 $to"
	secure "GET $from"
	is "GET $from, Cache-Control" "$(header Cache-Control)" "no-cache"
done
for path in /docs/index /docs/nope /docs/nope.html /docs/cli/ /docs/CLI /docs/cli.htm /docs/.html /docs/../docs/x /docs.html /docs/docs; do
	got=$(get GET "$path")
	if [ "$got" = 404 ] && grep -q "There is no page here." "$TMP/b"; then ok "GET $path -> 404, the site's 404 page"; else fail "GET $path -> $got"; fi
done
# Caddy takes the slash off a file's address first, as it does for any file
is "GET /docs/cli.html/ -> status and Location" "$(get GET /docs/cli.html/) $(header Location)" "308 /docs/cli.html"
is "GET /docs with Host: www.depthchart.dev" "$(get GET /docs -H "Host: www.depthchart.dev") $(header Location)" "301 https://depthchart.dev/docs"
get GET /docs -H "Accept-Encoding: gzip, zstd" >/dev/null
is "GET /docs with Accept-Encoding: gzip, zstd, Content-Encoding" "$(header Content-Encoding)" "zstd"

# Every link within the site, on every page the sitemap lists and on the 404 page: its address
# answers 200, and a #anchor names an id on the page it leads to.
mkdir "$TMP/seen"
LINKS=0
BROKEN=""
echo /404-test >>"$TMP/pages"
while read -r from; do
	get GET "$from" >/dev/null </dev/null
	cp "$TMP/b" "$TMP/from"
	grep -o 'href="[^"]*"' "$TMP/from" | sed 's/^href="//; s/"$//' | grep -E '^[/#]' | sort -u >"$TMP/hrefs"
	while read -r href; do
		path=${href%%#*}
		anchor=""
		case $href in *'#'*) anchor=${href#*#} ;; esac
		[ -n "$path" ] || path=$from
		key=$(printf '%s' "$path" | tr -c 'a-zA-Z0-9.-' '_')
		if [ ! -f "$TMP/seen/$key" ]; then
			get GET "$path" >"$TMP/seen/$key.status" </dev/null
			cp "$TMP/b" "$TMP/seen/$key"
		fi
		LINKS=$((LINKS + 1))
		if [ "$(cat "$TMP/seen/$key.status")" != 200 ]; then
			BROKEN="$BROKEN $from->$href($(cat "$TMP/seen/$key.status"))"
		elif [ -n "$anchor" ] && ! grep -qF "id=\"$anchor\"" "$TMP/seen/$key"; then
			BROKEN="$BROKEN $from->$href(no such id)"
		fi
	done <"$TMP/hrefs"
done <"$TMP/pages"
if [ -z "$BROKEN" ] && [ "$LINKS" -gt 100 ]; then ok "links within the site: all $LINKS resolve, anchors included"; else fail "links within the site ($LINKS):$BROKEN"; fi

# One canonical host: www and the Railway address redirect to depthchart.dev, with the path and
# query kept; the health check answers for any Host, before any redirect; other Hosts are served.
for host in www.depthchart.dev depthchart-site-production.up.railway.app; do
	for target in "/" "/some/path?a=1&b=2" "/assets/run-compare.jpg"; do
		got=$(get GET "$target" -H "Host: $host")
		is "GET $target with Host: $host -> status and Location" "$got $(header Location)" "301 https://depthchart.dev$target"
		secure "GET $target with Host: $host"
		cc=$(header Cache-Control)
		case $cc in *max-age*) fail "GET $target with Host: $host: 301 is cached ('$cc')" ;; *) ok "GET $target with Host: $host: the 301 has no long cache ('$cc')" ;; esac
	done
	is "HEAD / with Host: $host" "$(get HEAD / -H "Host: $host") $(header Location)" "301 https://depthchart.dev/"
	is "GET /healthz with Host: $host" "$(get GET /healthz -H "Host: $host") $(cat "$TMP/b")" "200 ok"
done
is "GET / with Host: depthchart.dev" "$(get GET / -H "Host: depthchart.dev") '$(header Location)'" "200 ''"
is "GET /healthz with Host: depthchart.dev" "$(get GET /healthz -H "Host: depthchart.dev")" 200
is "GET / with an unknown Host" "$(get GET / -H "Host: preview.example.test") '$(header Location)'" "200 ''"
is "GET /healthz with an unknown Host" "$(get GET /healthz -H "Host: preview.example.test")" 200
is "GET /nowhere with an unknown Host" "$(get GET /nowhere -H "Host: preview.example.test")" 404

# GET and HEAD only: the page, a missing address and the health check alike.
# A refusal is never cached, under /assets/ either.
for target in "POST /" "PUT /" "PATCH /" "DELETE /" "OPTIONS /" "POST /404-test" "POST /healthz" "OPTIONS /assets/run-compare.jpg"; do
	method=${target% *} path=${target#* }
	got=$(get "$method" "$path")
	said="$method $path -> $got, Allow: '$(header Allow)', Cache-Control: '$(header Cache-Control)'"
	if [ "$got" = 405 ] && [ "$(header Allow)" = "GET, HEAD" ] && [ "$(header Cache-Control)" = "no-cache" ]; then ok "$said"; else fail "$said"; fi
done
get POST / >/dev/null
secure "POST /"

# Nothing but the page's own files.
for path in /README.md /Caddyfile /Dockerfile /site/README.md /etc/caddy/Caddyfile /../package.json /%2e%2e/package.json /..%2f..%2fetc/passwd /assets/prompt-models.jpg /assets/all-prompts.jpg /assets/ /assets/fonts/ /.dockerignore; do
	got=$(get GET "$path")
	is "GET $path" "$got" 404
done

# Fonts and images: their types, and cached for a week.
page GET /assets/fonts/inter-latin-wght-normal.woff2 200 font/woff2 "public, max-age=604800"
page GET /assets/fonts/jetbrains-mono-latin-wght-normal.woff2 200 font/woff2 "public, max-age=604800"
page GET /assets/run-compare.jpg 200 image/jpeg "public, max-age=604800"
page GET /assets/favicon.svg 200 image/svg+xml "public, max-age=604800"
page GET /assets/og.png 200 image/png "public, max-age=604800"
secure "GET /assets/run-compare.jpg"

# Compression of the page.
for encoding in gzip zstd; do
	get GET / -H "Accept-Encoding: $encoding" >/dev/null
	is "GET / with Accept-Encoding: $encoding, Content-Encoding" "$(header Content-Encoding)" "$encoding"
done
get GET / -H "Accept-Encoding: gzip, zstd" >/dev/null
is "GET / with Accept-Encoding: gzip, zstd, Content-Encoding" "$(header Content-Encoding)" "zstd"
is "GET / Vary" "$(header Vary)" "Accept-Encoding"
get GET / >/dev/null
is "GET / without Accept-Encoding, Content-Encoding" "$(header Content-Encoding)" ""
got=$(get GET /404-test -H "Accept-Encoding: gzip, zstd")
is "GET /404-test with Accept-Encoding: gzip, zstd, status and Content-Encoding" "$got $(header Content-Encoding)" "404 zstd"

# No access log: nothing Caddy wrote names a visitor's address.
docker logs "$NAME" >"$TMP/logs" 2>&1
GATEWAY=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$NAME")
if grep -Eq "remote_ip|client_ip|remote_addr|\"request\"" "$TMP/logs" || { [ -n "$GATEWAY" ] && grep -qF "$GATEWAY" "$TMP/logs"; }; then
	fail "the container's log names a visitor's address"
else
	ok "the container's log ($(wc -l <"$TMP/logs" | tr -d ' ') lines) holds no request and no visitor's address"
fi

docker stop -t 5 "$NAME" >/dev/null && docker rm "$NAME" >/dev/null && ok "container stopped and removed"

echo
if [ $FAILED -eq 0 ]; then
	echo "All $CHECKS checks passed."
else
	echo "$FAILED of $CHECKS checks failed."
	exit 1
fi
