# Ambiente lean mais dockerd, exigido pelo adapter daytona (que o constrói em linux/amd64).
# procps: o check de mutação chama `ps` (sem ele, `mutation-unavailable` com `spawn ps ENOENT`).
# No daytona, / é overlayfs, e o Sandbox.remove recusa árvores nele (st_dev de diretório e arquivo diferem): o TMPDIR é /t,
# um bind mount do ext4 de /var/lib/docker. Precisa ser curto (SANDBOX_RUNTIME_PATH_TOO_LONG) e canônico (um symlink falha com
# SESSION_ROOT_NOT_CANONICAL). O disco só existe com o Sandbox de pé, então o mount é refeito a cada boot por dockerd-with-tmp.
# trixie (glibc 2.41): o rtk de aarch64 só sai em build gnu, que exige glibc >= 2.39 (bookworm tem 2.36).
FROM node:24.21.0-trixie-slim
ARG GITLEAKS_VERSION=8.30.1
ARG RTK_VERSION=0.51.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gh ripgrep fd-find bubblewrap python3 strace openssh-client patch procps docker.io \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && npm install -g npm@11.19.0
# gitleaks fixado como em mise.toml; o test-runner o acha por FACTORY_GITLEAKS.
RUN arch=$(dpkg --print-architecture | sed 's/amd64/x64/') \
 && curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz" \
    | tar -xz -C /usr/local/bin gitleaks \
 && gitleaks version
ENV FACTORY_GITLEAKS=/usr/local/bin/gitleaks
# Go fixado como em mise.toml (binário factory-agent: check go-tests e build da Release); o test-runner o acha por FACTORY_GO.
ARG GO_VERSION=1.27.4
RUN arch=$(dpkg --print-architecture) \
 && case "$arch" in amd64) sum=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840 ;; arm64) sum=3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92 ;; *) echo "go: unsupported arch $arch" >&2; exit 1 ;; esac \
 && curl -fsSL -o /tmp/go.tar.gz "https://go.dev/dl/go${GO_VERSION}.linux-${arch}.tar.gz" \
 && echo "$sum  /tmp/go.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/go.tar.gz -C /usr/local && rm /tmp/go.tar.gz \
 && /usr/local/go/bin/go version
ENV FACTORY_GO=/usr/local/go/bin/go PATH=/usr/local/go/bin:$PATH
# Cache do Go já aquecido: sem ele, o primeiro test:ci do Sandbox compila a biblioteca padrão três vezes (go-tests e o build
# estático do release-agent para cada arquitetura), ~90 s de CPU em 2 vCPUs. Os mesmos três builds de .factory/Dockerfile.
RUN export CGO_ENABLED=0 GOTOOLCHAIN=local \
 && go build std \
 && GOOS=linux GOARCH=amd64 go build -trimpath std \
 && GOOS=linux GOARCH=arm64 go build -trimpath std
COPY dockerd-with-tmp /usr/sbin/dockerd-with-tmp
RUN mkdir /t \
 && mv /usr/sbin/dockerd /usr/sbin/dockerd.real \
 && mv /usr/sbin/dockerd-with-tmp /usr/sbin/dockerd \
 && chmod 755 /usr/sbin/dockerd
ENV TMPDIR=/t
RUN case "$(uname -m)" in \
      x86_64) t=x86_64-unknown-linux-musl ;; \
      aarch64) t=aarch64-unknown-linux-gnu ;; \
      *) echo "rtk: unsupported arch $(uname -m)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/rtk-$t.tar.gz" | tar -xz -C /usr/local/bin rtk
