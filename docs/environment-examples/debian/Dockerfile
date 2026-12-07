# Ambiente de desenvolvimento da fábrica (não é um Dockerfile de produção): Debian com o Contrato de ambiente.
FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates docker-cli docker.io gh git openssh-server python3 \
 && rm -rf /var/lib/apt/lists/*
