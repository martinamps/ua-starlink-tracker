FROM oven/bun:1.3.13-slim

WORKDIR /app

# Install Chromium runtime dependencies (required for Playwright's browser)
# plus curl + unzip (FAA registry job downloads and streams the daily bulk zip)
# and tini (PID 1; see ENTRYPOINT)
RUN apt-get update && apt-get install -y \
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
