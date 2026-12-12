# Publicação de uma Release

Uma **Release** ([glossário](../GLOSSARY.md)) é o artefato verificável a partir do qual a Factory é instalada e roda sobre o Node do
host: o `.tar`, o `.tar.sha256` e o `build-report.json` de uma GitHub Release. Publicar é uma decisão de uma pessoa neste checkout,
sem CI: o comando é local, recusa o que não pode publicar e deixa um rascunho para revisão. Quem instala não passa por aqui: segue o
[guia de instalação](local-installation.md#release).

O caminho tem quatro partes: a validação integral verde no commit, o comando de publicação, a revisão e a publicação manual do
rascunho e os ensaios que provam o caminho do externo antes de a Release ficar pública.

## Pré-requisito: a validação integral verde naquele commit

Quem prova uma Release é a validação integral, não a validação por mudança
([ADR 0012](adr/0012-validation-by-change-in-180-s-and-release-family-only-integral.md)); e o commit publicado é a ponta de
`origin/main`, integrada por pull request ([ADR 0003](adr/0003-integration-by-pull-request.md)). O script não roda validação
nenhuma: ele lê o registro que a validação integral grava — `~/.local/state/software-factory/nightly-tests/integral-result.json` por
padrão — e recusa sem um registro daquele commit.

```sh
npm run test:full
```

O registro vale só para a árvore em que a validação rodou e traz o commit e o resultado de cada checagem. Quando o noturno validou outro
commit, rode `npm run test:full` no checkout do commit que vai ser publicado antes de publicar; o noturno valida o que estava em `origin/main`
quando rodou, e o commit da publicação pode já ser outro. Uma checagem que não terminou `passed` é recusa: repita a validação até
todas passarem. O script nunca roda a validação integral por conta própria. O `/tmp` desta máquina tem cota por usuário, e a família
da Release chega a ocupar cerca de 4 GB lá: se a validação falhar com `Disk quota exceeded`, repita com `TMPDIR=/var/tmp`.

## O comando

Com a árvore limpa e o `HEAD` na ponta de `origin/main` (o comando faz o `git fetch` antes de decidir), a versão do `package.json`
publicada como argumento:

```sh
npm run release:publish -- <versão>
```

A versão é `<major>.<minor>.<patch>` e é a mesma do `package.json`; o id da Release é a própria versão, a tag é `v<versão>` e o
arquivo é `software-factory-<versão>.tar`. O versionamento é semver `0.x`: sem promessa de API estável, com a promessa de upgrade a
partir da Release anterior. O `package.json` continua `private`: nada é publicado no npm.

O comando coleta os fatos (git, `gh`, o host e o registro da validação integral), aplica a regra de publicação e só então age, nesta
ordem:

1. `git fetch origin main` e a leitura de `HEAD`, de `origin/main`, da árvore, das tags e da GitHub Release;
2. o build da Release num diretório novo, com o id igual à versão;
3. a tag anotada `v<versão>` no `HEAD`;
4. o envio **só** da tag;
5. a GitHub Release como **rascunho** e **pré-release**, com o `.tar`, o `.tar.sha256`, o `build-report.json` e as notas geradas
   pelo GitHub desde a tag anterior.

A tag só é criada depois de um build bem-sucedido: uma falha de build não deixa versão "queimada" sem artefato. A resposta é um
único objeto JSON: em stdout a publicação (exit 0), em stderr a recusa da regra (exit 1) ou um comando que falhou (exit 2), sempre
com um `code` estável e uma `message` que diz o que corrigir.

## As recusas

As recusas são lidas nesta ordem; a primeira que aparece é a que o comando responde.

| Código                                    | Recusa                                                                                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELEASE_PUBLISH_ARGUMENTS`               | Sem versão ou com argumento a mais: responde o uso e sai com exit 2, antes de coletar os fatos; as demais linhas são recusas da regra e saem com exit 1. |
| `RELEASE_PUBLISH_INVALID_VERSION`         | A versão não é `<major>.<minor>.<patch>`.                                                                                                                |
| `RELEASE_PUBLISH_VERSION_MISMATCH`        | A versão pedida não é a do `package.json`: manifesto, tag e arquivo dizem a mesma versão.                                                                |
| `RELEASE_PUBLISH_TREE_DIRTY`              | A árvore não está limpa: a Release publicada é exatamente um commit.                                                                                     |
| `RELEASE_PUBLISH_NOT_INTEGRATED`          | O `HEAD` não é o `origin/main`: só se publica o que foi integrado por pull request.                                                                      |
| `RELEASE_PUBLISH_TAG_EXISTS`              | A tag já existe e aponta para outro commit, no repositório ou no remoto: uma versão nunca é sobrescrita.                                                 |
| `RELEASE_PUBLISH_RELEASE_EXISTS`          | A GitHub Release daquela versão já existe: uma versão nunca é sobrescrita.                                                                               |
| `RELEASE_PUBLISH_HOST_UNSUPPORTED`        | O host não é linux-x64, a única plataforma que publica.                                                                                                  |
| `RELEASE_PUBLISH_VALIDATION_MISSING`      | Não há registro de validação integral, ou o registro não cobre checagem nenhuma.                                                                         |
| `RELEASE_PUBLISH_VALIDATION_OTHER_COMMIT` | O último registro é de outro commit; a `message` diz qual.                                                                                               |
| `RELEASE_PUBLISH_VALIDATION_FAILED`       | O registro é deste commit, mas tem checagens que não passaram; a `message` as nomeia.                                                                    |

Um fato que não pôde ser lido é `RELEASE_PUBLISH_FACTS_UNAVAILABLE`, e um efeito que falhou é `RELEASE_PUBLISH_BUILD_FAILED`,
`RELEASE_PUBLISH_TAG_FAILED`, `RELEASE_PUBLISH_TAG_SEND_FAILED` ou `RELEASE_PUBLISH_RELEASE_FAILED`, cada um com a saída do comando
que falhou. Nada é silencioso: um `git` ou um `gh` que não responde é recusa, não permissão.

## A retomada

A publicação pode parar entre o envio da tag e a criação da GitHub Release. Nesse estado — a tag do remoto no `HEAD` e nenhuma
GitHub Release —, o mesmo comando continua de onde parou: ele reconstrói os artefatos, que o build é determinístico, e cria só o
rascunho, sem criar nem enviar a tag de novo. Não é preciso apagar a tag nem trocar de versão.

Uma tag no remoto que aponta para outro commit não é retomada: é `RELEASE_PUBLISH_TAG_EXISTS`, porque os artefatos de um commit
sairiam sob a tag de outro.

## A revisão e a publicação do rascunho

O rascunho não é público: ninguém baixa nem vê a Release antes de a pessoa que publica terminá-la. Na página da Release:

- as notas geradas listam o que mudou desde a tag anterior; corrija o que não estiver claro, porque é por elas que um externo decide
  se e quando atualizar;
- os três artefatos estão anexados: `software-factory-<versão>.tar`, `software-factory-<versão>.tar.sha256` e
  `build-report.json`. O relatório traz o `archiveSha256` do `.tar` e o `manifestSha256` do manifesto, o mesmo valor que o `doctor`
  da instalação mostra em `release:manifest`;
- a pré-release continua marcada: toda Release `0.x` é pré-release, porque a API ainda pode mudar.

Com as notas e os artefatos revisados, publicar o rascunho é um ato manual na interface do GitHub. O rascunho somente se publica
depois dos ensaios da seção seguinte: um ensaio reprovado não vira Release pública.

## Os ensaios

Um ensaio é uma instalação real, feita só pela documentação e a partir do artefato baixado do rascunho; o resultado dele é o que
autoriza publicar. São dois, e o segundo só existe a partir da segunda Release.

### Instalação limpa a partir do rascunho baixado

O primeiro ensaio é o caminho do externo inteiro: baixar os três artefatos do rascunho (`gh release download <tag> --dir <diretório>`
baixa os anexos de um rascunho com a conta de quem publica), conferir o `.tar` com `sha256sum -c`, extrair numa raiz nova,
`factory setup`, completar a configuração e operar. Para a `v0.1.0` ele é feito com Jira Cloud e Lambda numa conta AWS
separada da do trabalho, e vai até um Ticket virar PR, com o merge humano.

O ensaio não vale se ele usa conhecimento que não está na documentação: o que faltar ou estiver errado no
[guia de instalação](local-installation.md#release) é corrigido antes de a Release ficar pública.

### Upgrade a partir do artefato da Release anterior

A partir da segunda Release, a promessa é que toda Release faz upgrade a partir da anterior, sem reinstalar e sem perder dados. O
ensaio prova isso numa instalação da Release anterior que já operou — com o storage dela e pelo menos um Trabalho processado:

```sh
<raiz>/factory pause                     # com a Release anterior; depois pare o controlador e confirme a saída limpa
tar -xpkf software-factory-<nova>.tar -C <raiz> releases/<nova>   # ao lado da anterior, nunca sobre ela
node <raiz>/releases/<nova>/dist/src/entrypoints/cli.js upgrade check
node <raiz>/releases/<nova>/dist/src/entrypoints/cli.js upgrade apply
<raiz>/factory run                       # a instalação continua pausada
<raiz>/factory unpause
```

O `upgrade check` é read-only e a checagem `upgrade:storage` é a que prova a compatibilidade: ela aceita o formato de armazenamento da
Release anterior quando o manifesto da Release nova o declara em `migratesFrom`, e o `apply` só executa uma migração pedida
explicitamente com `--migrate <id>`, cujo id o próprio check nomeia. Se a checagem recusa o armazenamento da anterior, a Release nova
não pode ser publicada assim: a promessa de upgrade não vale sem aquele formato em `migratesFrom`.

Depois de partir com a Release nova, o ensaio também volta atrás: `upgrade rollback` com a Release nova reseleciona a anterior, o que
só é possível enquanto o armazenamento estiver num formato que a anterior opere, e o ensaio confirma que a instalação volta a rodar
com ela. Um upgrade interrompido no meio não deixa o controlador partir: `upgrade status` mostra o journal, `upgrade resume`
completa o upgrade e `upgrade rollback` volta à anterior.

### A evidência dos ensaios

A evidência dos ensaios vai num comentário da issue da Release que está sendo publicada: o que foi ensaiado, a versão e o commit, o
resultado de cada passo, e os códigos que apareceram. Resultado e evidência não entram no repositório nem numa branch: o repositório
só recebe o que vira produto.

## O build local

A Release é construída **fora** do host operador, por uma ferramenta de desenvolvimento deste checkout
(`dist/src/entrypoints/release-build.js`, nunca no host operador), sobre um checkout já compilado:

```sh
npm ci
npm run build
node dist/src/entrypoints/release-build.js --release <id> --output <diretório-exclusivo-novo>
```

O build compila o binário estático da fábrica, `factory-agent` ([agent/](../agent), o doctor do
[Contrato de ambiente](environment-contract.md)), para `linux-amd64` e `linux-arm64`, em
`releases/<id>/agent/<plataforma>/factory-agent`, e fixa o SHA-256 de cada um no campo `agent` do manifesto. Ele exige o `go` fixado em
[mise.toml](../mise.toml) (`FACTORY_GO`, ou o `go` do `PATH`); outra versão é `RELEASE_GO_NOT_PINNED`, e o toolchain nunca é baixado
(`GOTOOLCHAIN=local`, `GOPROXY=off`).

O diretório de saída não pode existir (`RELEASE_OUTPUT_EXISTS`); o build o cria exclusivamente. Toda entrada distribuída sob
`node_modules` precisa pertencer à closure calculada do lockfile (inclusive o pacote do pi, que os Workers carregam como é publicado);
dependências ausentes são recusadas, e só opcionais ficam de fora: aquelas cujo `os`/`cpu`/`libc` exclui a plataforma e aquelas
construídas por um script de instalação (um addon nativo), que o npm deixa de instalar, com o que só ele precisa, quando o build falha
por falta de compilador (registradas em `metadata.runtime.omittedEdges`, com o motivo).

O build copia o JavaScript emitido (`dist/src`, sem testes/`.d.ts`/`.map`), a closure runtime do `package-lock.json`, o link relativo
`pi-sdk` para o pacote do pi instalado, os skill packs (`assets/skill-pack`), o template da conta Lambda (`assets/lambda`) e os guias do
operador; grava ao lado da `LICENSE` o `THIRD-PARTY-NOTICES` (nome, versão, licença declarada e textos de licença e de aviso de cada
pacote copiado) e o `release-manifest.json` com a identidade da Release, a faixa de Node (major e piso, do Node que roda o build), os
pins de Pi/Durable/perfil/limites e os créditos/licenças, sem a lista dos arquivos. O diretório de saída fica com o
`software-factory-<id>.tar` determinístico, produzido pelo `tar` do host (POSIX, ordenado, dono e mtime normalizados), o seu `.sha256`,
o `build-report.json` e uma cópia do manifesto; só o `.tar`, o `.sha256` e o relatório são anexados à Release. Não há bundler, `npm`
nem download no build.

O build sozinho não publica nada: só o comando desta seção publica, e só com a validação integral verde no commit. O `.tar` e o
`.sha256` de um build local servem aos ensaios, nunca a uma Release.
