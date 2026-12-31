# The digest is the image the tests and the trial builds ran on; the tag beside
# it only says which Bun that is, and can be re-pointed upstream. Move both
# together: `docker buildx imagetools inspect oven/bun:<version>-slim` prints
# the digest. tests/dockerfile-init.test.ts keeps this line.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643

WORKDIR /app

# Install Chromium runtime dependencies (required for Playwright's browser)
# plus curl + unzip (FAA registry job downloads and streams the daily bulk zip)
# and tini (PID 1; see ENTRYPOINT).
# `upgrade` comes first because the base image is frozen by its digest: without
# it, every system package this list doesn't name stays as old as the base
# (on 5 Dec 2026 that was ten packages, OpenSSL and glibc among them).
RUN apt-get update && apt-get upgrade -y && apt-get install -y \
    tini \
    curl \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    libxshmfence1 \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# bun.lock is what CI's tests ran under. A plain `bun install` here once took
# whatever was newest on build day (Playwright six minors past the lockfile), so
# two builds of one commit differed and a revert didn't bring its packages back.
# --frozen-lockfile fails the build if package.json and bun.lock disagree.
# tests/dockerfile-init.test.ts keeps these lines.
# Some packages unpack with files any user may write; the bit is cleared in the
# same step, so the image does not carry those files twice.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile && find node_modules -perm -0002 ! -type l -exec chmod o-w {} +

# Install Playwright's bundled Chromium to the same path used by scripts
ENV PLAYWRIGHT_BROWSERS_PATH=/app/do_not_commit/playwright-browsers
RUN bunx playwright install chromium

# The browser that reads other sites' pages is started as this user, not as
# root (src/utils/checking-browser.ts, scripts/browser-as-user.sh). The server
# itself stays root: no USER line. tests/dockerfile-init.test.ts keeps this.
RUN groupadd --gid 10001 browser && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin browser

COPY . .

# Local times and dates at airports are read from Debian's time zone table, not
# from the one built into Bun (src/utils/zone-table.ts). Below COPY, so a deploy
# that changes any file copied above asks for the newest: after a country's
# clock change, deploy a new commit or build without the cache. The same files
# built again reuse this step, and the table it held then. A mirror that is
# down, silent or slow keeps the table already in the image and never fails the
# build: the download gets two minutes a step, since apt's own limit is only per
# try. tests/zone-table.test.ts keeps this line.
RUN (timeout 120 apt-get -o Acquire::http::Timeout=20 update && timeout 120 apt-get -o Acquire::http::Timeout=20 install -y --only-upgrade --download-only tzdata && apt-get install -y --no-download --only-upgrade tzdata) || echo "tzdata not refreshed"; rm -rf /var/lib/apt/lists/*

# Tailwind is compiled here rather than committed: the CSS is derived from the
# markup in this image, so a branch that adds a page can never ship without the
# utilities it uses. server.ts refuses to boot in production if this is missing.
RUN bun run build:css

# Nothing under /app is the browser user's to change, however the files above
# arrived. Last of the lines that write there: it finds nothing after the
# install step's own sweep, and then adds nothing to the image.
# tests/dockerfile-init.test.ts keeps this line.
RUN find /app -xdev -perm -0002 ! -type l -exec chmod o-w {} +

EXPOSE 3000

ARG SOURCE_COMMIT=unknown

ENV NODE_ENV=production
ENV LOG_DIR=/srv/ua-starlink-tracker/logs

# Datadog APM configuration
ENV DD_ENV=prod
ENV DD_SERVICE=ua-starlink-tracker
ENV DD_VERSION=${SOURCE_COMMIT}
ENV DD_GIT_COMMIT_SHA=${SOURCE_COMMIT}
ENV DD_GIT_REPOSITORY_URL=github.com/martinamps/ua-starlink-tracker
ENV DD_TRACE_AGENT_HOSTNAME=host.docker.internal
ENV DD_RUNTIME_METRICS_ENABLED=false

# Every United check leaves Chromium helpers orphaned; they are re-parented to
# PID 1, and Bun never reaps children it didn't spawn, so each became a zombie
# for the container's life (~1,700 a day, ~55 KB kernel memory each, toward the
# container's task limit). tini reaps them and forwards SIGTERM to the server.
# tests/dockerfile-init.test.ts keeps this line.
ENTRYPOINT ["/usr/bin/tini", "--"]

# The proxy routes only to a healthy container, so a new one gets no request
# before it listens, and an old one that has received SIGTERM fails this check
# and is taken out of the proxy while it still serves (src/server/lifecycle.ts).
# No --start-interval: Docker Engine before 25 fails the build on it. At 2 s
# a new container is healthy about 2-4 s after it starts (Bun listens in ~2 s).
# tests/server-lifecycle.test.ts keeps these numbers in step with the drain.
HEALTHCHECK --interval=2s --timeout=2s --retries=2 --start-period=60s \
  CMD curl -fsS -o /dev/null http://127.0.0.1:3000/healthz || exit 1
CMD ["bun", "--smol", "server.ts"]
