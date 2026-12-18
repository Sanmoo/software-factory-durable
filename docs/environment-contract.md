# Ambiente do repositório: `.factory/Dockerfile`, Contrato de ambiente e doctor

Cada repositório configurado descreve o ambiente de desenvolvimento dos seus Trabalhos em **`.factory/Dockerfile`**, na
branch base. O diretório `.factory/` inteiro é a Declaração de ambiente. É o ambiente de desenvolvimento da fábrica, e não
um Dockerfile de produção. Sem `.factory/Dockerfile`, o Trabalho não começa: a fábrica avisa no Ticket o que criar, e não
existe volta a um guest genérico.

## O que o `.factory/` pode ter

- O `Dockerfile` é livre: qualquer imagem base (Debian, Ubuntu, Alpine, Fedora, uma imagem de linguagem...), `RUN` livre,
  multi-stage e `COPY --from` de imagens públicas. O digest no `FROM` é opcional: com tag, a base se atualiza sozinha; com
  digest, fica congelada. A identidade do ambiente registra o digest resolvido de qualquer jeito.
- O contexto do build é só o `.factory/`: um `COPY` alcança os arquivos versionados ali (um script de preparo, uma
  configuração), e nada mais do repositório entra no build.
- Só arquivos regulares, no máximo 64 arquivos e 256 KiB no total. Symlinks, submódulos e o nome `.factory-agent`
  (reservado para a fábrica) são recusados com o caminho e a causa.
- O build tem a rede HTTP(S) aberta e nenhum segredo: nem token do GitHub, nem segredo da instalação, nem o checkout do
  repositório. O host da fábrica nunca executa o Dockerfile.
- Ao fim do Dockerfile do repositório, a fábrica acrescenta só a cópia do seu agente estático (`factory-agent`) e
  `USER root`, `ENTRYPOINT []` e `CMD`, sem nenhum `RUN`. O `USER`, `ENTRYPOINT`, `CMD`, `WORKDIR` ou `SHELL` do
  repositório não quebram o Sandbox. Os usuários `builder` e `reviewer` e a configuração do `sshd` são escritos pela
  fábrica no boot: o Dockerfile não precisa criá-los.
- Uma mudança em qualquer arquivo de `.factory/` dá um ambiente novo, que vale para os Trabalhos seguintes. Trabalhos com
  a mesma declaração reutilizam a mesma imagem.

Um build que falha bloqueia o Trabalho com `ENVIRONMENT_BUILD_FAILED`, com o passo que falhou e a saída dele; uma imagem
que não atende ao contrato o bloqueia com `ENVIRONMENT_CONTRACT_UNMET`, com todos os itens que faltam de uma vez. A
fábrica não tenta de novo sozinha: corrija o `.factory/` na base, ou, se a causa foi passageira, peça o retry com
`factory resume <trabalho> --retry-blocked-start <código>` (o código do Bloqueio, como
`PREPARE_ENVIRONMENT_BUILD_FAILED`).

## Exemplos

Três Dockerfiles que atendem ao contrato e passam no doctor, um ponto de partida para cada base:

- Debian: [environment-examples/debian/Dockerfile](environment-examples/debian/Dockerfile)
- Alpine: [environment-examples/alpine/Dockerfile](environment-examples/alpine/Dockerfile)
- Fedora: [environment-examples/fedora/Dockerfile](environment-examples/fedora/Dockerfile)

Copie o da base escolhida para `.factory/Dockerfile` e acrescente as ferramentas do projeto (runtime, build, linters).
O guest do `lambda` é `arm64`: use bases e binários que existam para essa arquitetura.

## O contrato

O **Contrato de ambiente** é o que a imagem de um repositório precisa prover para servir de Sandbox. A fonte única
da lista e das versões mínimas é [agent/contract/environment-contract.json](../agent/contract/environment-contract.json):
o doctor a lê embutida no binário, e a tabela abaixo é a mesma fonte impressa por `factory-agent contract` (um teste
do binário recusa uma tabela diferente). Para mudar um item, edite o JSON e cole aqui a saída nova.

<!-- contract:start -->
| Item | Requirement | Why |
| --- | --- | --- |
| `git` | `/usr/bin/git`, version 2.31.0 or later, reported within 60 s | The Builder's commands get the GitHub credential helper through GIT_CONFIG_COUNT, read since git 2.31. The handoff capture runs /usr/bin/git by its path. |
| `gh` | `/usr/bin/gh`, version 2.0.0 or later, reported within 60 s | The Builder runs gh auth git-credential, gh pr list --json, gh pr create --draft --body-file and gh api --method PATCH -F body=@<file>; git reaches the credential helper as /usr/bin/gh. |
| `docker` | `/usr/bin/docker`, version 20.10.0 or later, reported within 60 s | The Docker CLI of the Builder, from the same line as the daemon. |
| `dockerd` | `dockerd` on the PATH, version 20.10.0 or later, reported within 60 s | The Sandbox runs dockerd under cgroup v2, supported since Docker 20.10. |
| `sshd` | `sshd` on the PATH, version 8.7 or later, reported within 60 s | The Factory's sshd_config uses KbdInteractiveAuthentication (OpenSSH 8.7) and DisableForwarding (7.4). |
| `python3` | `/usr/bin/python3`, version 3.6 or later, reported within 60 s | The Factory's read, write and edit tools, the reviewer's user switch, the handoff capture and the artifact programs run /usr/bin/python3 -I -S; json.loads of bytes needs Python 3.6. |
| `bash` | `/bin/bash`, version 2.04 or later, reported within 60 s | Every command of the Builder and the reviewer runs under /bin/bash -c (bash on the PATH over the lambda channel), whose prelude reads its environment with read -d, since bash 2.04. |
| `env` | `/usr/bin/env` is executable | The Factory starts the Builder's commands and its guest programs with /usr/bin/env -i, an empty environment. |
| `sh` | `/bin/sh` runs POSIX shell | A POSIX sh at /bin/sh runs the Factory's commands and the scripts of the repository. |
| `utilities` | on the PATH: `awk`, `cat`, `grep`, `head`, `ln`, `mkdir`, `mount`, `mv`, `readlink`, `rm`, `rmdir`, `seq`, `setsid`, `sleep`, `sync`, `tail`, `timeout`, `wc` | The Factory's own guest scripts run these by name: boot wait, clone, preservation gate, Loss marker, end of a call, evidence, storage check and clean stop (sleep takes fractions of a second). |
| `ca-certificates` | a CA bundle at `/etc/ssl/certs/ca-certificates.crt`, `/etc/pki/tls/certs/ca-bundle.crt`, `/etc/ssl/cert.pem` | git, gh and docker verify TLS against the system CA bundle. |
| `dockerd-starts` | `dockerd` starts within 60 s | The Builder's containers need a running daemon: dockerd must start and answer /_ping. |
<!-- contract:end -->

Cada ferramenta é procurada em `/usr/local/sbin`, `/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin` e `/bin` da
imagem; a que a fábrica roda por caminho absoluto (`/usr/bin/git`, `/usr/bin/python3`, `/bin/bash`...) precisa
estar exatamente nele, e em outro diretório conta como ausente. A própria imagem traz essas ferramentas, pelo gerenciador de pacotes da base que ela escolher.

## O doctor

O doctor é o papel `doctor` do binário estático da fábrica, `factory-agent`. Ele não confia em nada da imagem: acha
cada ferramenta percorrendo ele mesmo o rootfs (links resolvidos dentro dele), pergunta a versão, roda uma sonda de
shell POSIX em `/bin/sh`, lê o bundle de CAs e sobe o `dockerd` num socket e diretórios próprios até ele responder
`/_ping`. Todos os itens são verificados e relatados de uma vez, em JSON na saída padrão:

```json
{
  "contract": "unmet",
  "root": "/",
  "items": [
    { "id": "git", "status": "outdated", "found": "2.30.2", "minimum": "2.31.0", "path": "/usr/bin/git" },
    { "id": "gh", "status": "missing", "minimum": "2.0.0", "detail": "gh not found on ..." }
  ]
}
```

O `status` de cada item é `ok`, `missing`, `outdated` ou `failed`. O código de saída é `0` com o contrato
atendido, `1` com o contrato não atendido e `2` para uso inválido.

Cada comando tem um limite: um comando que não termina nele é morto, e o item fica `failed` com o limite no
`detail` (`killed after the limit of 1m0s`). O de cada item de versão é o `timeoutSeconds` dele no contrato (60 s,
os mesmos do `dockerd-starts`): a primeira execução de um binário numa imagem grande pode ser lenta, e essa lentidão
não reprova uma ferramenta que responde. A sonda de `/bin/sh` tem 10 s, cada `/_ping` 1 s, e o `dockerd` tem mais 10 s
para parar depois do `SIGTERM`. Com todos os comandos no limite, o doctor termina em 501 s; a espera de cada adapter
pelo relatório cobre esse pior caso, então uma ferramenta travada dá uma recusa com o motivo, e não uma verificação
incompleta.

- `factory-agent doctor` verifica o ambiente em que roda.
- `factory-agent doctor --root <dir>` verifica um rootfs extraído num diretório: as ferramentas rodam com `<dir>`
  como raiz (`chroot`; sem root, numa user namespace própria). Para o `dockerd` subir, o rootfs precisa de `/proc`,
  `/sys` e `/dev`; fora de uma imagem em execução, use o modo acima.

## Uso local pelo Developer

O Developer roda o doctor contra a própria imagem antes de abrir um Trabalho. Docker no laptop do Developer é
permitido; a Instalação continua sem Docker.

1. Compile o binário a partir do checkout da fábrica (toolchain Go fixado em [mise.toml](../mise.toml)):

   ```sh
   cd agent && CGO_ENABLED=0 GOOS=linux go build -trimpath -o /tmp/factory-agent .
   ```

   Ou use o de uma Release: `releases/<id>/agent/linux-amd64/factory-agent` (ou `linux-arm64`).

2. Construa a imagem do repositório e rode o doctor dentro dela. O `--privileged` é o que deixa o `dockerd` subir
   dentro do container:

   ```sh
   docker build -t meu-ambiente .factory
   docker run --rm --privileged --user root --entrypoint /factory-agent \
     -v /tmp/factory-agent:/factory-agent:ro meu-ambiente doctor
   ```

Um contrato não atendido lista todos os itens que faltam ou estão abaixo do mínimo; corrija todos numa mesma mudança.
