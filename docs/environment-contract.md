# Contrato de ambiente e doctor

O **Contrato de ambiente** é o que a imagem de um repositório precisa prover para servir de Sandbox. A fonte única
da lista e das versões mínimas é [agent/contract/environment-contract.json](../agent/contract/environment-contract.json):
o doctor a lê embutida no binário, e a tabela abaixo é a mesma fonte impressa por `factory-agent contract` (um teste
do binário recusa uma tabela diferente). Para mudar um item, edite o JSON e cole aqui a saída nova.

<!-- contract:start -->
| Item | Requirement | Why |
| --- | --- | --- |
| `git` | `git` on the PATH, version 2.31.0 or later | The Builder's commands get the GitHub credential helper through GIT_CONFIG_COUNT, read since git 2.31. |
| `gh` | `gh` on the PATH, version 2.0.0 or later | The Builder runs gh auth git-credential, gh pr list --json, gh pr create --draft --body-file and gh pr edit --body-file. |
| `docker` | `docker` on the PATH, version 20.10.0 or later | The Docker CLI of the Builder, from the same line as the daemon. |
| `dockerd` | `dockerd` on the PATH, version 20.10.0 or later | The Sandbox runs dockerd under cgroup v2, supported since Docker 20.10. |
| `sshd` | `sshd` on the PATH, version 8.7 or later | The Factory's sshd_config uses KbdInteractiveAuthentication (OpenSSH 8.7) and DisableForwarding (7.4). |
| `sh` | `/bin/sh` runs POSIX shell | A POSIX sh at /bin/sh runs the Factory's commands and the scripts of the repository. |
| `ca-certificates` | a CA bundle at `/etc/ssl/certs/ca-certificates.crt`, `/etc/pki/tls/certs/ca-bundle.crt`, `/etc/ssl/cert.pem` | git, gh and docker verify TLS against the system CA bundle. |
| `dockerd-starts` | `dockerd` starts within 60 s | The Builder's containers need a running daemon: dockerd must start and answer /_ping. |
<!-- contract:end -->

Cada ferramenta é procurada em `/usr/local/sbin`, `/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin` e `/bin` da
imagem. A própria imagem traz essas ferramentas, pelo gerenciador de pacotes da base que ela escolher.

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
