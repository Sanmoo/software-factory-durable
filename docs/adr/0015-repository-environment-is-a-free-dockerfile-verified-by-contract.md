# 0015. O ambiente do repositório é um Dockerfile livre, construído isolado e verificado por contrato

Status: aceita (spec #452, 2026-12-06). Emendada pela [ADR 0017](0017-gondolin-removed-lambda-only-adapter.md) (#549, 2026-12-06): o Gondolin saiu, e a imagem passou a ser construída só pelo build da AWS do `lambda`. Emendada pela [ADR 0025](0025-lizard-adapter-rootfs-in-snapshot-and-boot-in-chroot.md) (#880, 2026-12-12): a imagem também é construída dentro de um build Sandbox da Lizard, e a identidade do ambiente registra o id da imagem do `docker build`.

**Contexto.** Cada repositório declarava o ambiente dos seus Trabalhos num arquivo `environment.yaml` em `.factory/`, um esquema fechado: pacotes `apk` em versão Alpine exata e imagens pré-baixadas por digest, sem scripts nem comandos livres (a regra do ticket 44, spec §7.4). O esquema prendia o Developer ao Alpine e ao musl, não tinha passo de setup, e o pin apodrecia: o mirror Alpine guarda só o build atual de cada pacote, e uma versão declarada some quando sai um `-rN` novo.

**Decisão.**

- A Declaração de ambiente passa a ser o diretório `.factory/`, com um `Dockerfile` livre: qualquer base, `RUN` livre, multi-stage, `COPY --from` de imagens públicas e `COPY` de arquivos de `.factory/`. Isso reverte a regra "sem scripts nem comandos livres" do ticket 44.
- A fábrica constrói a imagem isolada (no `lambda`, pelo build da AWS; no `gondolin`, dentro da VM de preparo), com rede HTTP(S) aberta e sem segredo. O host nunca executa o Dockerfile.
- A identidade do ambiente deixa de ser "manifesto igual ao declarado" e passa a ser o hash da declaração mais o digest da imagem resultante (e os digests das bases resolvidas).
- A imagem precisa atender ao Contrato de ambiente: git, gh, docker (CLI e daemon), sshd, um `sh` POSIX e ca-certificates, em versões mínimas, mais o `dockerd` subindo. A lista e os mínimos vivem numa fonte única, [agent/contract/environment-contract.json](../../agent/contract/environment-contract.json), lida pelo doctor e impressa na documentação ([environment-contract.md](../environment-contract.md)).
- O doctor é um papel do binário Go estático da fábrica ([agent/](../../agent)), compilado no build da Release com o toolchain fixado em [mise.toml](../../mise.toml) e com o hash no manifesto. Ele não confia em nada da imagem e relata todos os itens de uma vez. O mesmo binário recebe o papel de agente de hooks do `lambda`.

**Razão.** O Developer precisa da liberdade de um Dockerfile (runtimes glibc, binários de GitHub releases, setup por script) sem perder o isolamento da spec §7.3: o build roda isolado e sem segredo, e os usuários `builder` e `reviewer` e o `sshd_config`, que são invariantes de segurança, continuam criados pela fábrica no boot. O que a fábrica precisa da imagem é pouco e verificável; verificar é mais barato e mais robusto do que fornecer.

**Alternativas descartadas.**

- Uma camada de ferramentas da fábrica com binários estáticos na Release: a fábrica passaria a manter e atualizar git, gh, docker e sshd para todas as bases, e um binário estático de `dockerd` ou `sshd` depende do kernel, do PAM e da libc da base de jeitos que quebram em silêncio.
- Um estágio Alpine com wrappers copiado para a imagem do repositório: os wrappers dependem do loader e das bibliotecas do Alpine dentro de uma base qualquer, e o custo de manter essa ponte cresce com cada base nova.

**Consequência.** Perde-se a reprodutibilidade: o mesmo `.factory/` pode produzir imagens diferentes em dias diferentes, por base com tag ou por `RUN` que baixa a versão do dia. Isso é aceito: a identidade registra o digest resultante, e uma troca de base fica visível no histórico do Trabalho, sem ser impedida. Um repositório que quer uma base congelada fixa o `FROM` por digest. O preparo passa a depender de um build com rede aberta, e um contrato não atendido é um Bloqueio que lista todos os itens.
