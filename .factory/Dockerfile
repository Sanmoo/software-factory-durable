# Development environment the Software Factory builds for the Works of this repository (not a production image). It meets the
# Environment contract (docs/environment-contract.md) and carries everything the Entry Points need, so the Builder installs nothing
# but the checkout's dependencies (npm ci, from the lockfile).
# The Lambda guest is arm64; amd64 is kept so a Developer can run the doctor on a laptop. Each download is checked by its sha256.
FROM debian:trixie-slim

# The Environment contract (git, gh, docker CLI and daemon, sshd, python3, bash, CA bundle), plus what the tests and the release build run:
# util-linux flock (the tests that start a controller hold it with --no-fork), setpriv (the Claude Code Harness drops privileges with it),
# script and prlimit; bubblewrap (the Investigation Environment confines with it); GNU patch, strace and GNU tar (--format and --sort in
# the release build); xz-utils for the Node archive.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash bubblewrap ca-certificates curl docker-cli docker.io gh git openssh-server patch python3 strace tar util-linux xz-utils \
 && rm -rf /var/lib/apt/lists/*

# The project pins Node 24.21.0 exactly (.node-version, package.json engines, engine-strict, and the test runner refuses another), with
# the npm 11.19.0 it bundles; the official glibc build, in /usr/local.
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      arm64) arch=arm64; sha=6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2 ;; \
      amd64) arch=x64; sha=fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6 ;; \
    esac; \
    curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-$arch.tar.xz"; \
    echo "$sha  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    rm /tmp/node.tar.xz

# The secrets gate runs gitleaks 8.30.1 (mise.toml), found on the PATH without mise.
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      arm64) arch=arm64; sha=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;; \
      amd64) arch=x64; sha=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;; \
    esac; \
    curl -fsSLo /tmp/gitleaks.tgz "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_$arch.tar.gz"; \
    echo "$sha  /tmp/gitleaks.tgz" | sha256sum -c -; \
    tar -xzf /tmp/gitleaks.tgz -C /usr/local/bin gitleaks; \
    rm /tmp/gitleaks.tgz

# The Go tests of agent/ and the release build need go 1.27.4 (mise.toml); Debian's go is another version. /usr/local/go/bin is put on
# the PATH by the link below, since the Factory gives every command a fixed PATH.
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      arm64) sha=3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92 ;; \
      amd64) sha=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840 ;; \
    esac; \
    curl -fsSLo /tmp/go.tgz "https://go.dev/dl/go1.27.4.linux-$(dpkg --print-architecture).tar.gz"; \
    echo "$sha  /tmp/go.tgz" | sha256sum -c -; \
    tar -xzf /tmp/go.tgz -C /usr/local; \
    ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/; \
    rm /tmp/go.tgz

# The Go build cache comes warm: without it, the first validation of each Execution compiles the standard library three times (go-tests,
# and release-agent's static build for each Sandbox architecture), ~90 s of CPU on the 2 vCPUs of the Lambda guest. Every command
# gets a fixed HOME on the workspace disk, so the cache is named in Go's own defaults (go.env) and left writable for the builder account.
RUN set -eu; \
    echo 'GOCACHE=/var/cache/go-build' >> /usr/local/go/go.env; \
    export CGO_ENABLED=0 GOTOOLCHAIN=local; \
    go build std; \
    GOOS=linux GOARCH=amd64 go build -trimpath std; \
    GOOS=linux GOARCH=arm64 go build -trimpath std; \
    chmod -R a+rwX /var/cache/go-build
