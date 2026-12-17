# Plano de adoção: engineering harness do software-factory-durable

> **Adoção concluída em 2026-12-03 (#237).** Registro histórico: as regras em vigor estão nos Guides ([docs/guides/](../guides/)) e nas políticas de `scripts/test-runner/`.

Status: **aprovado pelo mantenedor em 2026-11-22**, antes de qualquer mudança na aplicação, nos testes ou no tooling. Os registros de cada etapa vêm ao fim.
Árvore medida: `main` em `fa17c6456b0e` (2026-11-22). Acceptance run de Sanmoo/skills#27, caminho de adoção.
Respostas confirmadas: [interview-answers.md](interview-answers.md), seção _Adoption_. Inventário e medições: [inventory.md](inventory.md).

"Harness" e "gate" pertencem ao domínio da fábrica. Este plano e os Guides que ele escreve dizem **engineering harness** e **quality gate** (ADR). Os nomes das Gate Contracts (Format, Lint…) são nomes próprios.

## Execução

- Destino de integração: `main`, por fast-forward, com `git push origin main` após cada integração (AGENTS.md do repositório). Uma branch e um worktree por etapa (`.worktrees/harness-sN`), com rebase sobre `main` antes do fast-forward quando `main` andar.
- O ferramental do branch `acceptance/adoption-2026-11-21` (#24) é portado, não reescrito. As partes mecânicas (reformat, correções de lint, reescrita de tokens) são refeitas nesta árvore. Toda Gate Proof roda de novo na árvore da etapa: evidência de #24 não vale aqui.
- Cada etapa começa re-medindo seus achados na árvore em que começa. Um achado de dívida legada que este plano não nomeia é uma emenda aprovada como o plano, nunca uma entrada silenciosa.
- Orçamento de investigação de teste vermelho: 1 h por etapa. Depois disso o Gate afetado fica pendente.

## Gate Floor: estado atual

Todo quality gate está **pendente** na árvore medida. Uma ferramenta existente não é um quality gate adotado: nenhuma tem Gate Proof no `main`.

| Quality gate | Check existente | Estado | Etapa |
|---|---|---|---|
| Types | tsc 6.0.3 strict, verde | pendente (sem prova) | S1 |
| Context boundaries | dependency-cruiser 18.7.2, verde | pendente (filtro `dist` esconde alvos de terceiros) | S1 |
| Dependency rule | `neutral-contracts`, `pure-rules-imports`, ESLint em `control/rules` | pendente (vazio para pacotes com entrada em `dist/`) | S1 |
| Guide pointers | `scripts/agent-checks/check.mjs`, só no GitHub Actions | pendente (escopo parcial, sem regra de comandos) | S1 |
| Lint | ESLint 10.14.0, só `no-restricted-syntax` | pendente (vazio como linter) | S2 |
| Avoided terms | nenhum; sem `GLOSSARY.md` | pendente (ausente) | S2 |
| Dependency vulnerabilities | nenhum | pendente (ausente) | S2 |
| Unit tests | node:test por velocidade, não por nível | pendente (sem nível) | S3 |
| Integration tests | idem | pendente (sem nível) | S3 |
| Format | nenhum | pendente (ausente) | S4 |
| Secrets | nenhum versionado | pendente (ausente) | S5 |
| Static metrics | só `no-cycles` | pendente (parcial) | S6 |
| E2E tests | nenhum | **bloqueado** | — (desbloqueado em 2026-12-02; adotado em 2026-12-03, #237) |
| Mutation | nenhum | pendente (decisão aberta) | S7 (adotado em 2026-11-30) |

## Entry Points, modos, orçamento, cadência (todas as etapas)

- **Fast Entry Point**: `npm run test:fast` (retido). Um hook `pre-commit` versionado o chama; instalar o hook (`core.hooksPath`) é passo do operador.
- **Full Entry Point**: o runner `scripts/test-runner/run`, retido, com os dois modos:
  - validação por mudança: `npm run test:ci`, rodado pelo supervisor local sob o lock de máquina antes de entregar e após rebase. Essa execução é o CI do projeto (ADR). O GitHub Actions mantém só o job documental.
  - validação integral: `npm run test:full`, chamado às 03:30 pelo timer systemd versionado, sobre `main`.
- **Política de seleção**: código versionado ao lado do runner com cada check, seu tier, as mudanças que o fazem aplicar, o escopo que verifica, a cadência, o custo estimado e o orçamento. Escopo afetado = arquivos alterados + dependentes pelo grafo do dependency-cruiser, contra uma base única: `VALIDATION_BASE`, se definida; senão `origin/$FACTORY_BASE`, quando a Execution a entrega; senão a base da política (`main`). As dependências que o grafo não vê (testes que rodam o artefato construído ou alcançam código por processo filho) são declaradas na política. Amplia em manifesto/lockfile, config compartilhada, config de quality gate, arquivos de ignore, CI/runner/política, ou impacto não estabelecido. Validação exigida acima do orçamento avisa, com a estimativa e o limite, e inicia os testes assim mesmo (emenda de 2026-12-11, #795: era inconclusiva e não iniciava nada caro).
- **Orçamento**: validação por mudança ≤ 15 min de relógio (o teto `ci` passa de 600 s para 900 s; medido hoje: 339 s ocioso). Validação integral: noturna, ≤ 2 h (`RuntimeMaxSec`).
- **Checks periódicos** (só integral): sandbox em disco real e a passada em ordem aleatória, já em `test:full`. A política registra a proteção entre execuções e o risco residual de cada um. O último resultado integral é publicado em `$XDG_STATE_HOME/software-factory/nightly-tests/`, onde a validação por mudança o lê. A cadência da política é checada contra o `OnCalendar` do timer.
- **Pré-requisito de ambiente**: `TMPDIR` curto (caminhos de socket ≤ 107 bytes); o `/tmp` desta máquina é tmpfs com cota por usuário. Vai para o Guide de testes.
- **Passo do operador**: instalar as unidades systemd (agora apontando para `main`) e o hook. Sem a instalação nenhum check periódico é adotável, porque a cadência não roda.
- **Rehearsal**: script executável fora dos dois Entry Points que ensaia os modos numa cópia descartável (dependente pego sem ampliar; config compartilhada amplia; acima do orçamento avisa e inicia os testes; integral roda um check periódico que a validação por mudança só reporta). A transcrição não é commitada.
- **Gate Proofs**: um arquivo de provas executável fora dos dois Entry Points; cada prova roda o Entry Point do tier numa cópia descartável com uma só violação, e as regras de atribuição são testadas. Resultados em [docs/gate-proofs.md](../gate-proofs.md).

## S1: modos, quality gates estruturais, Guides

- **Escopo**: repositório inteiro; `src/`, `test/` e `scripts/` conforme cada Contract mede.
- **Contracts realizados**: Types, Context boundaries, Dependency rule, Guide pointers; os dois modos e a política de seleção.
- **Critérios de adoção**:
  - Types: tsc strict sobre `src`, `test` e `scripts` (`tsconfig.json` existente); fast.
  - Context boundaries: o mapa do dependency-cruiser é o context map, com o carve-out `cli-workers-setup-only`. `options.exclude` ancorado na raiz (`^(dist|\.git|\.worktrees|\.scratch)(/|$)`): o código de terceiros continua não percorrido (`doNotFollow`), mas visível como alvo. Fast.
  - Dependency rule: modelo de domínio = `src/contracts` e `src/control/rules`; regras existentes. `sdk:*-owner` vale para código de produção em `src/` (decisão 8o de #24, confirmada). Fast.
  - Guide pointers: o checker documental é retido e estendido a `GLOSSARY.md`, `docs/guides/`, `docs/adr/`, caminhos entre crases e à regra de comandos (um Guide só nomeia os Entry Points e os modos). Entra no fast Entry Point.
- **Achados tolerados**: nenhum (os quatro estão verdes; o filtro corrigido é re-medido na etapa).
- **Gate Proofs**: Types: argumento de tipo errado numa função de `src/control/rules`. Context boundaries: import de um módulo não público de outro contexto. Dependency rule: import de um **pacote** com entrada em `dist/` (ex.: `yaml`) num módulo de `src/control/rules`, para a cegueira não voltar escondida. Guide pointers: link de Guide para arquivo inexistente.
- **Mudanças de tooling**: modos e política no runner, resultado inconclusivo, leitura do último integral; dependency-cruiser e checker documental no fast; nightly validando `main`; hook `pre-commit`; `mise.toml` fixando gitleaks 8.30.1 (Node continua em `.node-version`); rehearsal; arquivo de provas.
- **Guides** (em português, como os existentes; identificadores e nomes de quality gate em inglês):
  - `AGENTS.md` emendado: Entry Points e modos, o que cada verde cobre, o código é a fonte da verdade (o `GLOSSARY.md` prevalece em nomes), links para o glossário, os Guides e os ADRs. Symlink `CLAUDE.md`.
  - `GLOSSARY.md` criado: termos do PRD §3 com os identificadores ingleses; _Avoid_: Work → job; Slot → seat; Repair → hotfix. Só vocabulário de produto, sem modelo novo (`map.md:21` honrado).
  - `docs/guides/architecture.md` criado a partir da parte de arquitetura de `docs/development.md`, que passa a apontar para ele; a prosa desatualizada sobre a CLI é corrigida.
  - `docs/guides/testing-strategy.md` substitui `docs/agents/testing.md` (movido e emendado, links atualizados), com o pré-requisito de `TMPDIR`.
  - `docs/guides/coding-standards.md` criado (só julgamento; ponteiros para formatter, linter e metrics).
  - `docs/adr/`: 0001 o `test:ci` supervisionado local é o CI da validação por mudança; 0002 terminologia qualificada do engineering harness.
- **Orçamento**: 1 sessão de trabalho; `test:ci` verde depois da etapa.
- **Continua pendente**: tudo fora de S1.

## S2: Lint, Avoided terms, Dependency vulnerabilities

- **Critérios de adoção**:
  - Lint: ESLint 10.14.0 retido com suas regras, mais typescript-eslint 8.72.1 `recommended`, sobre `src`, `test` e `scripts`; `--max-warnings 0`; fast. A convenção de `_` para bindings mantidos de propósito é configurada em `no-unused-vars`. A complexidade não é Lint (é S6).
  - Avoided terms: checker que lê as linhas _Avoid_ do `GLOSSARY.md`, faz o parse dos identificadores (sem ler texto de string ou comentário) e os divide em camelCase, snake_case e kebab-case, sobre `src`, `test` e `scripts`; fast.
  - Dependency vulnerabilities: `npm audit --audit-level=high` com o npm fixado em `engines` (11.19.0) sobre o lockfile; full; selecionado por mudança de lockfile ou manifesto, por ampliação e no integral.
- **Mudanças de código**: corrigir os 125 achados medidos (34 `no-unused-vars` + 3 `prefer-const` em src; 47 `no-unused-vars`, 26 `prefer-const`, 11 `no-explicit-any`, 2 `no-this-alias` em test), menos os que a convenção de `_` cobre. Renomear qualquer identificador com termo evitado que o checker encontrar. Comportamento preservado; `test:ci` verde.
- **Achados tolerados**: nenhum. Vulnerabilities: 0 high/critical hoje (5 moderate, abaixo do limite).
- **Gate Proofs**: Lint: variável não usada. Avoided terms: um identificador de Slot renomeado para `seatLimit`. Vulnerabilities: travar `minimist@0.0.8` (advisory crítico publicado).
- **Guides**: `coding-standards.md` ganha ponteiros para a config do ESLint.
- **Orçamento**: 1 sessão + um `test:ci` depois das correções.

## S3: níveis Unit e Integration

- **Critérios de adoção**:
  - Um `level` (unit ou integration) versionado por arquivo de teste, na política do runner; nenhum arquivo é movido. O cruise de fronteiras falha um teste declarado unit que alcança I/O de runtime (`node:fs`, `node:child_process`, `node:net` ou helper que cria processo).
  - Unit tests: todo arquivo unit passa; fast (o fast Entry Point roda o nível unit; um filtro ainda alcança qualquer teste). Integration tests: todo arquivo integration passa, com a fixture local de `gh` e providers de modelo roteirizados como os únicos dublês (sistemas de terceiros na fronteira); full. As receitas `*-qualification` reais continuam fora dos níveis (autorizadas pelo operador).
- **Contrato de regressão**: a suíte `test:ci` atual; `journey-composed` e `release-install/artifact/upgrade` são as jornadas prioritárias.
- **Investigação**: `test/entrypoints/finite-qualification.test.ts` falha 2–3 de 17 testes em ordem aleatória (sementes 1, 2, 3) e passa em ordem normal. É investigado dentro do orçamento e corrigido preservando o comportamento afirmado. Sem quarentena e sem retry. Se não fechar, Unit/Integration continua adotável na validação por mudança, e o resultado integral fica vermelho e registrado.
- **Achados tolerados**: nenhum.
- **Gate Proofs**: Unit: inverter uma condição numa operação de `src/control/rules`. Integration: quebrar um mapeamento num adapter (ex.: rótulos no adapter do issue tracker).
- **Guides**: `testing-strategy.md` ganha as definições de nível e o ponteiro para a política de níveis.
- **Orçamento**: 1 sessão.

## S4: Format (reformat aprovado como etapa própria)

- **Gatilho**: só começa quando você disser que os branches ativos estão integrados ou pausados (hoje: 9 worktrees e uma sessão pi commitando em `main`).
- **Antes do reformat**: identificar os testes que afirmam a forma do texto-fonte (em #24 foram 6, que passaram a ler a fonte por `test/architecture/source-text.ts`). A atualização de expectativa deles precisa da sua aprovação antes de ser feita.
- **Critérios de adoção**: Prettier 3.9.10 fixado, modo check, sobre `*.{ts,mts,cts,js,mjs,cjs}`; fast; conjunto alterado na validação por mudança, árvore inteira no integral. Um commit só de formatação, listado em `.git-blame-ignore-revs`. Hoje: 704 arquivos diferem.
- **Achados tolerados**: nenhum.
- **Gate Proof**: desindentar uma linha, declarando o arquivo como escopo da prova.
- **Orçamento**: 1 sessão + `test:ci` depois do reformat.

## S5: Secrets

Vem depois de S4 porque as identidades dos achados na árvore usam linha e coluna.

- **Critérios de adoção**: gitleaks 8.30.1 (via `mise.toml`) sobre a árvore de trabalho e o histórico alcançável de HEAD (não todas as refs locais); fast. Um wrapper casa cada achado com uma entrada da política de tolerância pela identidade (commit ou árvore, arquivo, regra, linha:coluna) e falha achados sem entrada, entradas duplicadas, achados que cresceram e entradas obsoletas.
- **Mudanças de código**: os 9 tokens sintéticos de `test/` são reescritos para formas que o gitleaks não reconhece, comportamento preservado.
- **Achados tolerados**, cada um com a sua decisão explícita registrada ao lado da entrada na política:
  - árvore: os 6 de `.scratch/software-factory-v2/research/alpine-guest-evidence.json` ("fingerprint público de host key SSH em evidência que não se altera; sem credencial") e o de `src/sandbox/lambda/transport.ts` ("template do cabeçalho PEM de uma chave gerada em runtime; sem material de chave"). Medidos em `fa17c645` (apêndice abaixo); re-identificados na árvore pós-reformat.
  - histórico de HEAD: os 16 achados do apêndice ("fixture sintética, fingerprint público ou template; sem credencial").
- **Regra de aperto**: uma entrada sai na mesma mudança revisada que remove o seu achado; uma entrada obsoleta falha. Um achado de segurança novo depois do início da adoção só é tolerado por nova decisão explícita registrada ao lado dele; qualquer outro achado novo é corrigido.
- **Gate Proof**: adicionar um arquivo com uma chave de acesso AWS falsa bem formada.
- **Orçamento**: 1 sessão.

## S6: Static metrics

- **Critérios de adoção**: complexidade ≤ 10 por função (ESLint `complexity`), zero ciclos (`no-cycles` existente), duplicação ≤ 3% (jscpd 5.4.2), sobre `src/` (produção). `test/` e `scripts/` ficam fora do escopo declarado, como alvos que não são de produção; o motivo fica na config. Fast.
- **Achados tolerados**: as 412 funções de `src/` acima do limite, cada uma pela sua identidade (arquivo + função + valor medido; função anônima também pela posição), listadas no apêndice "complexity-src" medido em `fa17c645`. S6 roda depois do reformat e re-identifica as posições na mesma mudança revisada, sem acrescentar nem elevar nenhuma entrada. Duplicação: 1,12% em `src/` (56 clones), dentro do limite, sem tolerância.
- **Regra de aperto**: uma função que baixa de complexidade baixa (ou remove) sua entrada na mesma mudança revisada; uma que sobe falha; uma função nova acima de 10 falha.
- **Gate Proof**: uma função nova em `src/control/rules` com onze ramos independentes.
- **Orçamento**: 1 sessão.

## Fora das etapas

- **E2E tests — desbloqueado na emenda de 2026-12-02 (abaixo).** Na aprovação do plano o gate estava bloqueado: o Contract pede cenários que dirigem a CLI `factory` da release construída e que, juntos, alcançam todos os contextos. A fixture de release tem assets de guest sintéticos e não bootáveis, e Builder e revisores precisam de sessões reais de modelo sob autorização por execução. **Para desbloquear**: uma release com os assets de guest reais e bootáveis, credenciais de modelo e autorização por execução para a rodada E2E. Quando houver: @cucumber/cucumber fixado, features em Gherkin português (`# language: pt`), você aprova os cenários antes das step definitions.
- **Mutation — decidido na emenda de 2026-11-30 (S7, abaixo).** Em #24, o Stryker 10.1.1 gerou 58.473 mutantes sobre `src/` inteiro, e a estimativa era de cerca de 12 h só no nível unit. O mantenedor escolheu o escopo menor, `src/control/rules/**`.

## Expectativa de estabelecimento

Ao fim de S1–S6, E2E continua bloqueado e Mutation pendente: o engineering harness **não estará estabelecido**, e o relatório final dirá isso, com o estado de cada quality gate.

## Apêndice A — Secrets, árvore de trabalho (fa17c645)

| Arquivo | Regra | Linha:coluna | Tratamento |
|---|---|---|---|
| `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 33:1168 | tolerado por decisão explícita |
| `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 33:1362 | tolerado por decisão explícita |
| `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:1168 | tolerado por decisão explícita |
| `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:1362 | tolerado por decisão explícita |
| `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:1922 | tolerado por decisão explícita |
| `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:2116 | tolerado por decisão explícita |
| `test/control/budget-doubles.ts` | generic-api-key | 83:31 | reescrito em S5 (token sintético) |
| `test/control/delivery-control-flow.test.ts` | generic-api-key | 34:66 | reescrito em S5 (token sintético) |
| `test/control/cycles-flow.test.ts` | generic-api-key | 34:66 | reescrito em S5 (token sintético) |
| `test/control/continuation-flow.test.ts` | generic-api-key | 52:31 | reescrito em S5 (token sintético) |
| `test/control/review13-question-flow.test.ts` | generic-api-key | 64:45 | reescrito em S5 (token sintético) |
| `src/sandbox/lambda/transport.ts` | private-key | 87:19 | tolerado por decisão explícita |
| `test/control/question-flow.test.ts` | generic-api-key | 41:31 | reescrito em S5 (token sintético) |
| `test/entrypoints/inspect29-qualification.test.ts` | jwt | 35:85 | reescrito em S5 (token sintético) |
| `test/entrypoints/long34-provider.ts` | generic-api-key | 13:15 | reescrito em S5 (token sintético) |
| `test/sandbox/lambda-tools.test.ts` | generic-api-key | 465:10 | reescrito em S5 (token sintético) |

## Apêndice B — Secrets, histórico de HEAD (fa17c645)

| Commit | Arquivo | Regra | Linha:coluna |
|---|---|---|---|
| `a1af7992ba5c377a3333f672194751557e2e7aef` | `test/sandbox/lambda-tools.test.ts` | generic-api-key | 465:10 |
| `0aed0e8b786d32211f2b74cfd40fc0e3f052abac` | `src/sandbox/lambda/transport.ts` | private-key | 82:19 |
| `0d2e225ffdd44c7fd9089131c04a141b931b88d2` | `test/entrypoints/long34-provider.ts` | generic-api-key | 11:15 |
| `f6b463c83399b5f86709f5e2ce711162242e4c81` | `test/entrypoints/inspect29-qualification.test.ts` | jwt | 35:85 |
| `da556394ac379673709b2f8468d675d12bb8cdcd` | `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 33:1168 |
| `da556394ac379673709b2f8468d675d12bb8cdcd` | `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 33:1362 |
| `da556394ac379673709b2f8468d675d12bb8cdcd` | `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:1168 |
| `da556394ac379673709b2f8468d675d12bb8cdcd` | `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:1362 |
| `da556394ac379673709b2f8468d675d12bb8cdcd` | `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:1922 |
| `da556394ac379673709b2f8468d675d12bb8cdcd` | `.scratch/software-factory-v2/research/alpine-guest-evidence.json` | generic-api-key | 37:2116 |
| `dc080a446b6a95423dd98855229f04309366908b` | `test/control/cycles-flow.test.ts` | generic-api-key | 33:66 |
| `a719df2e0e60ffa8eb08b09f703c0f90ba5ed316` | `test/control/delivery-control-flow.test.ts` | generic-api-key | 33:66 |
| `807f6798d600c9c467ac6fbe3d382f5015375d51` | `test/control/review13-question-flow.test.ts` | generic-api-key | 60:45 |
| `48eb6e96a54617034f91f0cbb2855e819ee82637` | `test/control/continuation-flow.test.ts` | generic-api-key | 42:31 |
| `6be181a3118602987aa0456e1c119c229d7b01fb` | `test/control/budget-doubles.ts` | generic-api-key | 71:31 |
| `04f4878f03609ed4168962302cd2c933e1be1f56` | `test/control/question-flow.test.ts` | generic-api-key | 40:31 |

## Apêndice C — Static metrics, complexidade em src/ (fa17c645, 412 entradas)

| # | Arquivo | Função | Linha:coluna | Complexidade |
|---|---|---|---|---|
| 1 | `src/code-repository/delivery.ts` | Async method `readOwnMerge` | 69:5 | 14 |
| 2 | `src/code-repository/delivery.ts` | Async method `cleanupBranch` | 103:5 | 14 |
| 3 | `src/code-repository/delivery.ts` | Async arrow function | 112:71 | 25 |
| 4 | `src/code-repository/index.ts` | Async function `associate` | 109:3 | 31 |
| 5 | `src/code-repository/index.ts` | Async arrow function | 169:84 | 14 |
| 6 | `src/code-repository/index.ts` | Async method `findPublication` | 266:5 | 27 |
| 7 | `src/code-repository/loss-markers.ts` | Async method `cleanupLostMarkers` | 54:5 | 17 |
| 8 | `src/code-repository/pull-request.ts` | Arrow function | 104:41 | 28 |
| 9 | `src/code-repository/pull-request.ts` | Arrow function | 134:56 | 13 |
| 10 | `src/code-repository/pull-request.ts` | Async function `requirements` | 154:3 | 13 |
| 11 | `src/code-repository/pull-request.ts` | Async function `readPullRequest` | 191:10 | 17 |
| 12 | `src/contracts/environment.ts` | Function `validateEnvironmentDeclaration` | 34:8 | 11 |
| 13 | `src/contracts/environment.ts` | Arrow function | 45:86 | 13 |
| 14 | `src/control/durable/admission.ts` | Async arrow function | 93:34 | 16 |
| 15 | `src/control/durable/admission.ts` | Arrow function | 142:50 | 13 |
| 16 | `src/control/durable/admission.ts` | Async function `ownCycles` | 160:8 | 23 |
| 17 | `src/control/durable/admission.ts` | Async arrow function | 191:34 | 17 |
| 18 | `src/control/durable/boot-swap.ts` | Async arrow function | 28:34 | 11 |
| 19 | `src/control/durable/boot-swap.ts` | Async arrow function | 58:34 | 11 |
| 20 | `src/control/durable/boot-swap.ts` | Async arrow function | 77:34 | 14 |
| 21 | `src/control/durable/boot-swap.ts` | Async arrow function | 116:34 | 12 |
| 22 | `src/control/durable/checks.ts` | Async arrow function | 35:34 | 19 |
| 23 | `src/control/durable/checks.ts` | Async method `pass` | 93:5 | 27 |
| 24 | `src/control/durable/control.ts` | Async function `openControl` | 114:8 | 42 |
| 25 | `src/control/durable/control.ts` | Async method `afterCycle` | 157:5 | 11 |
| 26 | `src/control/durable/control.ts` | Arrow function | 217:65 | 20 |
| 27 | `src/control/durable/control.ts` | Arrow function | 231:78 | 20 |
| 28 | `src/control/durable/control.ts` | Arrow function | 248:99 | 14 |
| 29 | `src/control/durable/control.ts` | Async method `accept` | 287:5 | 21 |
| 30 | `src/control/durable/control.ts` | Async method `inspect` | 319:5 | 55 |
| 31 | `src/control/durable/control.ts` | Async method `run` | 427:5 | 24 |
| 32 | `src/control/durable/control.ts` | Async arrow function | 436:33 | 11 |
| 33 | `src/control/durable/cycles.ts` | Async arrow function | 63:43 | 16 |
| 34 | `src/control/durable/cycles.ts` | Async arrow function | 95:43 | 17 |
| 35 | `src/control/durable/cycles.ts` | Async arrow function | 130:43 | 21 |
| 36 | `src/control/durable/cycles.ts` | Async arrow function | 168:43 | 13 |
| 37 | `src/control/durable/cycles.ts` | Async arrow function | 204:43 | 19 |
| 38 | `src/control/durable/cycles.ts` | Async function `acceptNewCycle` | 256:8 | 16 |
| 39 | `src/control/durable/cycles.ts` | Async arrow function | 280:43 | 22 |
| 40 | `src/control/durable/cycles.ts` | Async arrow function | 383:34 | 20 |
| 41 | `src/control/durable/cycles.ts` | Async function `reopen` | 452:3 | 12 |
| 42 | `src/control/durable/delivery-desk.ts` | Async function `sweep` | 87:3 | 37 |
| 43 | `src/control/durable/delivery-desk.ts` | Async method `cycle` | 158:5 | 19 |
| 44 | `src/control/durable/delivery.ts` | Async arrow function | 30:34 | 36 |
| 45 | `src/control/durable/dispatch.ts` | Async function `renew` | 119:3 | 14 |
| 46 | `src/control/durable/dispatch.ts` | Async function `reviewRound` | 298:3 | 72 |
| 47 | `src/control/durable/dispatch.ts` | Async arrow function | 351:110 | 12 |
| 48 | `src/control/durable/dispatch.ts` | Async arrow function | 373:54 | 25 |
| 49 | `src/control/durable/dispatch.ts` | Async arrow function | 417:76 | 21 |
| 50 | `src/control/durable/dispatch.ts` | Async function `authorizedChangesOf` | 503:3 | 11 |
| 51 | `src/control/durable/dispatch.ts` | Async function `activationPlan` | 554:3 | 124 |
| 52 | `src/control/durable/dispatch.ts` | Async function `substituteInstruction` | 700:3 | 20 |
| 53 | `src/control/durable/dispatch.ts` | Async function `publicationPlan` | 728:3 | 18 |
| 54 | `src/control/durable/dispatch.ts` | Async function `reconciliationPlan` | 762:3 | 30 |
| 55 | `src/control/durable/dispatch.ts` | Async function `discover` | 823:3 | 27 |
| 56 | `src/control/durable/dispatch.ts` | Async function `reconcileOne` | 868:3 | 20 |
| 57 | `src/control/durable/dispatch.ts` | Async function `execute` | 895:3 | 312 |
| 58 | `src/control/durable/dispatch.ts` | Async arrow function | 944:154 | 12 |
| 59 | `src/control/durable/dispatch.ts` | Async arrow function | 997:146 | 12 |
| 60 | `src/control/durable/dispatch.ts` | Async arrow function | 1032:49 | 19 |
| 61 | `src/control/durable/dispatch.ts` | Async arrow function | 1061:56 | 32 |
| 62 | `src/control/durable/dispatch.ts` | Async arrow function | 1118:109 | 34 |
| 63 | `src/control/durable/dispatch.ts` | Async arrow function | 1185:44 | 12 |
| 64 | `src/control/durable/dispatch.ts` | Arrow function | 1366:18 | 12 |
| 65 | `src/control/durable/dispatch.ts` | Async arrow function | 1546:184 | 67 |
| 66 | `src/control/durable/dispatch.ts` | Async function `revalidateRepair` | 1997:3 | 39 |
| 67 | `src/control/durable/dispatch.ts` | Async function `dispatchOne` | 2095:3 | 91 |
| 68 | `src/control/durable/execution.ts` | Function `interruptionBasis` | 31:8 | 15 |
| 69 | `src/control/durable/execution.ts` | Async arrow function | 86:34 | 183 |
| 70 | `src/control/durable/execution.ts` | Function `consumeReservation` | 258:8 | 11 |
| 71 | `src/control/durable/execution.ts` | Arrow function | 317:110 | 14 |
| 72 | `src/control/durable/execution.ts` | Async arrow function | 382:48 | 17 |
| 73 | `src/control/durable/execution.ts` | Async arrow function | 465:49 | 17 |
| 74 | `src/control/durable/execution.ts` | Async arrow function | 499:34 | 19 |
| 75 | `src/control/durable/execution.ts` | Async arrow function | 566:34 | 11 |
| 76 | `src/control/durable/execution.ts` | Async arrow function | 580:34 | 11 |
| 77 | `src/control/durable/execution.ts` | Async arrow function | 600:49 | 20 |
| 78 | `src/control/durable/execution.ts` | Async arrow function | 631:34 | 26 |
| 79 | `src/control/durable/execution.ts` | Function `applyConfirmedCessation` | 658:8 | 23 |
| 80 | `src/control/durable/execution.ts` | Async arrow function | 700:34 | 12 |
| 81 | `src/control/durable/feedback.ts` | Async arrow function | 50:34 | 39 |
| 82 | `src/control/durable/feedback.ts` | Async arrow function | 104:34 | 21 |
| 83 | `src/control/durable/feedback.ts` | Async function `observeFeedback` | 200:8 | 12 |
| 84 | `src/control/durable/feedback.ts` | Async arrow function | 230:34 | 13 |
| 85 | `src/control/durable/forget.ts` | Async arrow function | 54:43 | 13 |
| 86 | `src/control/durable/forget.ts` | Async arrow function | 79:43 | 16 |
| 87 | `src/control/durable/forget.ts` | Function `contentRequestIds` | 149:8 | 15 |
| 88 | `src/control/durable/forget.ts` | Async arrow function | 171:34 | 25 |
| 89 | `src/control/durable/forget.ts` | Async arrow function | 213:34 | 13 |
| 90 | `src/control/durable/format.ts` | Async function `examine` | 74:8 | 53 |
| 91 | `src/control/durable/inspection.ts` | Async function `inspectLogs` | 29:8 | 18 |
| 92 | `src/control/durable/inspection.ts` | Async function `inspectLog` | 64:8 | 25 |
| 93 | `src/control/durable/inspection.ts` | Async function `workUsage` | 108:8 | 32 |
| 94 | `src/control/durable/inspection.ts` | Async function `inspectUsage` | 168:8 | 11 |
| 95 | `src/control/durable/loss.ts` | Async arrow function | 14:34 | 13 |
| 96 | `src/control/durable/migration.ts` | Async function `migrateStorage` | 23:8 | 19 |
| 97 | `src/control/durable/origin-divergence.ts` | Async arrow function | 35:34 | 11 |
| 98 | `src/control/durable/origin-divergence.ts` | Async arrow function | 59:34 | 20 |
| 99 | `src/control/durable/origin-read.ts` | Async function `readOriginOf` | 10:8 | 13 |
| 100 | `src/control/durable/polling.ts` | Async function `entry` | 80:3 | 12 |
| 101 | `src/control/durable/polling.ts` | Async function `publish` | 118:3 | 18 |
| 102 | `src/control/durable/polling.ts` | Async function `dependencies` | 153:3 | 17 |
| 103 | `src/control/durable/polling.ts` | Async function `cycle` | 175:3 | 18 |
| 104 | `src/control/durable/preservation.ts` | Async arrow function | 15:34 | 13 |
| 105 | `src/control/durable/preservation.ts` | Async arrow function | 35:34 | 12 |
| 106 | `src/control/durable/publication.ts` | Async arrow function | 30:34 | 12 |
| 107 | `src/control/durable/publication.ts` | Arrow function | 46:40 | 36 |
| 108 | `src/control/durable/publication.ts` | Arrow function | 87:40 | 30 |
| 109 | `src/control/durable/publication.ts` | Arrow function | 111:40 | 13 |
| 110 | `src/control/durable/publication.ts` | Arrow function | 143:40 | 11 |
| 111 | `src/control/durable/publication.ts` | Async arrow function | 184:52 | 89 |
| 112 | `src/control/durable/publication.ts` | Async arrow function | 345:52 | 22 |
| 113 | `src/control/durable/publication.ts` | Async arrow function | 407:34 | 15 |
| 114 | `src/control/durable/question-desk.ts` | Async function `publishPending` | 23:3 | 25 |
| 115 | `src/control/durable/question-desk.ts` | Async function `publishReplies` | 59:3 | 22 |
| 116 | `src/control/durable/question-desk.ts` | Async function `ingestAnswers` | 81:3 | 13 |
| 117 | `src/control/durable/questions.ts` | Async arrow function | 58:34 | 15 |
| 118 | `src/control/durable/questions.ts` | Async arrow function | 130:34 | 19 |
| 119 | `src/control/durable/questions.ts` | Async arrow function | 172:34 | 25 |
| 120 | `src/control/durable/readiness.ts` | Arrow function | 50:55 | 23 |
| 121 | `src/control/durable/readiness.ts` | Arrow function | 84:55 | 17 |
| 122 | `src/control/durable/readiness.ts` | Arrow function | 129:55 | 24 |
| 123 | `src/control/durable/readiness.ts` | Async arrow function | 173:34 | 21 |
| 124 | `src/control/durable/readiness.ts` | Async method `pass` | 225:5 | 32 |
| 125 | `src/control/durable/recovery-request.ts` | Function `applyRecoveryRequest` | 10:8 | 12 |
| 126 | `src/control/durable/recovery.ts` | Function `unconfirmedBoot` | 36:8 | 20 |
| 127 | `src/control/durable/recovery.ts` | Function `boundDiscoveredDuration` | 113:1 | 11 |
| 128 | `src/control/durable/recovery.ts` | Async arrow function | 140:34 | 108 |
| 129 | `src/control/durable/recovery.ts` | Function `settleInterruptedReviews` | 322:1 | 13 |
| 130 | `src/control/durable/recovery.ts` | Async function `reconcileExecution` | 336:8 | 15 |
| 131 | `src/control/durable/recovery.ts` | Async function `recordUninspectedLoss` | 368:1 | 16 |
| 132 | `src/control/durable/recovery.ts` | Async function `reconcileBoot` | 386:8 | 48 |
| 133 | `src/control/durable/repair.ts` | Async arrow function | 28:34 | 75 |
| 134 | `src/control/durable/repair.ts` | Async method `pass` | 162:5 | 13 |
| 135 | `src/control/durable/retention-desk.ts` | Async function `executeForgets` | 95:3 | 15 |
| 136 | `src/control/durable/retention-desk.ts` | Async function `executePlans` | 145:3 | 18 |
| 137 | `src/control/durable/retention-desk.ts` | Async method `cycle` | 178:5 | 15 |
| 138 | `src/control/durable/retention.ts` | Async function `preserveSessions` | 73:8 | 12 |
| 139 | `src/control/durable/retention.ts` | Arrow function | 116:40 | 21 |
| 140 | `src/control/durable/retention.ts` | Arrow function | 188:40 | 21 |
| 141 | `src/control/durable/retention.ts` | Arrow function | 229:40 | 11 |
| 142 | `src/control/durable/retention.ts` | Async arrow function | 309:43 | 22 |
| 143 | `src/control/durable/review-recovery.ts` | Arrow function | 27:78 | 19 |
| 144 | `src/control/durable/review-recovery.ts` | Async arrow function | 70:34 | 17 |
| 145 | `src/control/durable/review.ts` | Arrow function | 41:101 | 47 |
| 146 | `src/control/durable/review.ts` | Arrow function | 50:65 | 21 |
| 147 | `src/control/durable/review.ts` | Arrow function | 115:78 | 22 |
| 148 | `src/control/durable/review.ts` | Async arrow function | 176:34 | 12 |
| 149 | `src/control/durable/scope.ts` | Async arrow function | 21:34 | 14 |
| 150 | `src/control/durable/store.ts` | Async function `openStore` | 21:8 | 21 |
| 151 | `src/control/rules/admission.ts` | Function `evaluateEntry` | 25:8 | 13 |
| 152 | `src/control/rules/boot-notice.ts` | Function `originContinuity` | 27:8 | 11 |
| 153 | `src/control/rules/budget-continuation.ts` | Function `budgetEndProgress` | 14:8 | 13 |
| 154 | `src/control/rules/budget-continuation.ts` | Function `builderBudgetPolicy` | 44:8 | 11 |
| 155 | `src/control/rules/budget-continuation.ts` | Function `stateSummary` | 93:8 | 31 |
| 156 | `src/control/rules/budget.ts` | Function `durationView` | 100:8 | 15 |
| 157 | `src/control/rules/checks.ts` | Arrow function | 72:25 | 36 |
| 158 | `src/control/rules/checks.ts` | Function `evaluateChecks` | 162:8 | 93 |
| 159 | `src/control/rules/checks.ts` | Arrow function | 168:69 | 11 |
| 160 | `src/control/rules/continuation.ts` | Function `scopeUpdateDecision` | 25:8 | 13 |
| 161 | `src/control/rules/continuation.ts` | Function `sessionDecision` | 44:8 | 13 |
| 162 | `src/control/rules/continuation.ts` | Function `recoveryContext` | 76:8 | 18 |
| 163 | `src/control/rules/cycles.ts` | Function `authorizationChange` | 51:8 | 20 |
| 164 | `src/control/rules/cycles.ts` | Function `reopenDecision` | 127:8 | 11 |
| 165 | `src/control/rules/cycles.ts` | Function `newCycleDecision` | 143:8 | 18 |
| 166 | `src/control/rules/delivery.ts` | Function `ownPullRequestOf` | 16:8 | 11 |
| 167 | `src/control/rules/delivery.ts` | Function `decideMerge` | 34:8 | 18 |
| 168 | `src/control/rules/delivery.ts` | Function `cleanupEligibility` | 66:8 | 16 |
| 169 | `src/control/rules/delivery.ts` | Function `planCleanup` | 89:8 | 14 |
| 170 | `src/control/rules/dependencies.ts` | Function `evaluateDependencies` | 83:8 | 27 |
| 171 | `src/control/rules/divergence.ts` | Function `knownRemote` | 28:8 | 18 |
| 172 | `src/control/rules/divergence.ts` | Function `divergenceQuestion` | 66:8 | 17 |
| 173 | `src/control/rules/environment.ts` | Function `environmentOutcome` | 23:8 | 12 |
| 174 | `src/control/rules/feedback.ts` | Function `reviewRequests` | 24:8 | 14 |
| 175 | `src/control/rules/forget.ts` | Function `forgetRefusals` | 19:8 | 31 |
| 176 | `src/control/rules/forget.ts` | Function `minimalMemoryOf` | 66:8 | 17 |
| 177 | `src/control/rules/inspection.ts` | Function `chainExecution` | 78:1 | 29 |
| 178 | `src/control/rules/inspection.ts` | Function `phaseOf` | 100:8 | 20 |
| 179 | `src/control/rules/inspection.ts` | Function `chainOf` | 124:8 | 72 |
| 180 | `src/control/rules/inspection.ts` | Function `usageActivity` | 219:8 | 37 |
| 181 | `src/control/rules/inspection.ts` | Function `usageSubjects` | 284:8 | 31 |
| 182 | `src/control/rules/inspection.ts` | Function `sessionLocator` | 306:8 | 15 |
| 183 | `src/control/rules/inspection.ts` | Function `bootConsumption` | 375:8 | 21 |
| 184 | `src/control/rules/preservation.ts` | Function `gateDecision` | 22:8 | 12 |
| 185 | `src/control/rules/publication.ts` | Function `publishableContent` | 25:8 | 37 |
| 186 | `src/control/rules/publication.ts` | Function `preservationCheck` | 115:8 | 17 |
| 187 | `src/control/rules/publication.ts` | Function `otherPublications` | 169:8 | 11 |
| 188 | `src/control/rules/publication.ts` | Function `decideDiscovery` | 225:8 | 107 |
| 189 | `src/control/rules/publication.ts` | Function `descriptionCheck` | 367:8 | 17 |
| 190 | `src/control/rules/publication.ts` | Function `publicationPrompt` | 395:8 | 14 |
| 191 | `src/control/rules/publication.ts` | Function `publicationStep` | 472:8 | 39 |
| 192 | `src/control/rules/questions.ts` | Function `parseFactoryCommand` | 20:8 | 14 |
| 193 | `src/control/rules/questions.ts` | Function `validateQuestionRequest` | 88:8 | 11 |
| 194 | `src/control/rules/questions.ts` | Function `recoveredQuestionDecision` | 134:8 | 14 |
| 195 | `src/control/rules/questions.ts` | Function `recoveryPrompt` | 203:8 | 13 |
| 196 | `src/control/rules/questions.ts` | Arrow function | 223:57 | 22 |
| 197 | `src/control/rules/quiescence.ts` | Arrow function | 8:29 | 11 |
| 198 | `src/control/rules/readiness.ts` | Function `readinessBasis` | 28:8 | 20 |
| 199 | `src/control/rules/readiness.ts` | Function `evaluateReadiness` | 49:8 | 69 |
| 200 | `src/control/rules/readiness.ts` | Function `readinessAction` | 134:8 | 33 |
| 201 | `src/control/rules/readiness.ts` | Function `readinessNextStep` | 181:8 | 12 |
| 202 | `src/control/rules/recovery.ts` | Function `overrideBlockedRecoveryDecision` | 213:8 | 26 |
| 203 | `src/control/rules/recovery.ts` | Function `retryBlockedStartDecision` | 284:8 | 25 |
| 204 | `src/control/rules/recovery.ts` | Function `newReviewRoundDecision` | 332:8 | 22 |
| 205 | `src/control/rules/repair.ts` | Function `repairTriggers` | 27:8 | 35 |
| 206 | `src/control/rules/repair.ts` | Function `repairDecision` | 96:8 | 26 |
| 207 | `src/control/rules/repair.ts` | Function `correctionClosure` | 137:8 | 26 |
| 208 | `src/control/rules/retention.ts` | Function `retentionProtections` | 30:8 | 35 |
| 209 | `src/control/rules/retention.ts` | Function `planExplicitCleanup` | 130:8 | 52 |
| 210 | `src/control/rules/retention.ts` | Function `revalidateItem` | 202:8 | 12 |
| 211 | `src/control/rules/review-recovery.ts` | Function `sameReviewProfile` | 110:8 | 13 |
| 212 | `src/control/rules/review-recovery.ts` | Function `carryPlan` | 128:8 | 21 |
| 213 | `src/control/rules/review-recovery.ts` | Function `preservedReviewContext` | 175:8 | 16 |
| 214 | `src/control/rules/review.ts` | Arrow function | 46:33 | 21 |
| 215 | `src/control/rules/review.ts` | Function `concludeRound` | 102:8 | 18 |
| 216 | `src/control/rules/review.ts` | Function `sameProposal` | 156:8 | 11 |
| 217 | `src/control/rules/review.ts` | Function `classifyCapture` | 175:8 | 12 |
| 218 | `src/control/rules/review.ts` | Function `opinionCorrelated` | 202:8 | 16 |
| 219 | `src/control/rules/review.ts` | Function `inheritedRounds` | 231:8 | 12 |
| 220 | `src/control/rules/review.ts` | Function `verifyExecution` | 258:8 | 44 |
| 221 | `src/control/rules/review.ts` | Arrow function | 294:33 | 30 |
| 222 | `src/control/rules/review.ts` | Arrow function | 332:65 | 11 |
| 223 | `src/control/rules/substitute.ts` | Function `substituteVersions` | 44:8 | 16 |
| 224 | `src/control/rules/substitute.ts` | Function `substitutePackage` | 74:8 | 32 |
| 225 | `src/entrypoints/cli.ts` | Function `inspectionOptions` | 46:1 | 50 |
| 226 | `src/entrypoints/cli.ts` | Function `inspectionQuery` | 67:1 | 15 |
| 227 | `src/entrypoints/cli.ts` | Async function `operational` | 78:1 | 90 |
| 228 | `src/entrypoints/cli.ts` | Arrow function | 129:44 | 11 |
| 229 | `src/entrypoints/cli.ts` | Async function `main` | 156:8 | 255 |
| 230 | `src/entrypoints/configuration.ts` | Async function `readConfiguration` | 68:8 | 15 |
| 231 | `src/entrypoints/controller/composition.ts` | Async function `composeProductionExecution` | 140:8 | 21 |
| 232 | `src/entrypoints/controller/inspection.ts` | Async function `answerInspection` | 31:8 | 16 |
| 233 | `src/entrypoints/controller/owner.ts` | Async function `own` | 11:1 | 26 |
| 234 | `src/entrypoints/controller/serve.ts` | Async method `message` | 39:29 | 12 |
| 235 | `src/entrypoints/controller/upgrade.ts` | Async function `readJournal` | 64:8 | 13 |
| 236 | `src/entrypoints/controller/upgrade.ts` | Async function `selectedRelease` | 82:1 | 14 |
| 237 | `src/entrypoints/controller/upgrade.ts` | Async function `compatibility` | 112:1 | 71 |
| 238 | `src/entrypoints/controller/upgrade.ts` | Async function `finish` | 244:1 | 16 |
| 239 | `src/entrypoints/controller/upgrade.ts` | Async function `upgrade` | 276:8 | 55 |
| 240 | `src/entrypoints/controller/upgrade.ts` | Async function `main` | 388:1 | 12 |
| 241 | `src/entrypoints/doctor.ts` | Async function `doctor` | 10:8 | 45 |
| 242 | `src/entrypoints/release-build.ts` | Async function `copyTree` | 34:8 | 16 |
| 243 | `src/entrypoints/release-build.ts` | Async arrow function | 94:52 | 16 |
| 244 | `src/entrypoints/release-build.ts` | Function `unaccountedShippedPaths` | 144:8 | 18 |
| 245 | `src/entrypoints/release-build.ts` | Async function `buildRelease` | 210:8 | 50 |
| 246 | `src/entrypoints/release-build.ts` | Async function `main` | 406:1 | 13 |
| 247 | `src/entrypoints/release.ts` | Function `productionBuilderPrompt` | 116:8 | 14 |
| 248 | `src/entrypoints/release.ts` | Async arrow function | 228:89 | 14 |
| 249 | `src/entrypoints/release.ts` | Async function `verifyReleaseTree` | 296:8 | 16 |
| 250 | `src/entrypoints/release.ts` | Async function `inspectRelease` | 344:8 | 24 |
| 251 | `src/entrypoints/setup.ts` | Async function `setup` | 28:8 | 20 |
| 252 | `src/entrypoints/setup.ts` | Async function `setupService` | 97:8 | 12 |
| 253 | `src/issue-tracker/index.ts` | Async function `readDependencyGraph` | 132:3 | 36 |
| 254 | `src/issue-tracker/index.ts` | Async method `postComment` | 289:5 | 22 |
| 255 | `src/platform/github/index.ts` | Function `validate` | 181:3 | 11 |
| 256 | `src/platform/github/index.ts` | Function `parseResponse` | 192:3 | 58 |
| 257 | `src/platform/github/index.ts` | Async function `issue` | 277:3 | 30 |
| 258 | `src/platform/github/index.ts` | Async function `appRequest` | 298:5 | 16 |
| 259 | `src/platform/github/index.ts` | Arrow function | 322:35 | 13 |
| 260 | `src/platform/github/index.ts` | Async method `list` | 387:8 | 26 |
| 261 | `src/platform/github/index.ts` | Async function `revokeToken` | 432:3 | 12 |
| 262 | `src/platform/github/index.ts` | Async function `pullMutation` | 452:3 | 44 |
| 263 | `src/platform/github/index.ts` | Async method `comment` | 520:6 | 25 |
| 264 | `src/platform/github/index.ts` | Async method `cleanup` | 565:6 | 15 |
| 265 | `src/platform/github/index.ts` | Async method `deleteRefIfAt` | 588:47 | 20 |
| 266 | `src/platform/github/index.ts` | Async method `read` | 658:6 | 18 |
| 267 | `src/platform/host/index.ts` | Async function `controllerPaths` | 27:8 | 19 |
| 268 | `src/platform/host/index.ts` | Async function `verifyControllerLock` | 56:8 | 11 |
| 269 | `src/platform/host/worker-bootstrap.ts` | Function `rolePolicies` | 78:1 | 25 |
| 270 | `src/platform/host/worker-launch.ts` | Function `planWorkerLaunch` | 32:8 | 13 |
| 271 | `src/platform/host/worker-launch.ts` | Async function `privateJson` | 102:1 | 12 |
| 272 | `src/platform/host/worker-launch.ts` | Async function `prepareReviewerContinuation` | 147:8 | 21 |
| 273 | `src/platform/host/worker-launch.ts` | Async function `launchWorker` | 190:8 | 16 |
| 274 | `src/platform/host/worker-launch.ts` | Arrow function | 253:31 | 18 |
| 275 | `src/platform/host/worker-launch.ts` | Async arrow function | 278:24 | 21 |
| 276 | `src/platform/host/worker-secret-ipc.ts` | Function `message` | 84:3 | 13 |
| 277 | `src/platform/host/worker-secret-ipc.ts` | Async method `acknowledgeSecrets` | 103:5 | 14 |
| 278 | `src/platform/host/worker-secret-ipc.ts` | Function `message` | 195:3 | 11 |
| 279 | `src/platform/host/worker-session-file.ts` | Async function `readConfinedFile` | 37:8 | 25 |
| 280 | `src/protocol/index.ts` | Arrow function | 50:19 | 17 |
| 281 | `src/records/forget.ts` | Async function `scan` | 32:1 | 12 |
| 282 | `src/records/forget.ts` | Async function `forgetWorkRecords` | 80:8 | 18 |
| 283 | `src/records/index.ts` | Async function `privateDirectory` | 53:1 | 12 |
| 284 | `src/records/index.ts` | Function `visit` | 127:3 | 20 |
| 285 | `src/records/index.ts` | Async function `openCapture` | 222:3 | 11 |
| 286 | `src/records/index.ts` | Async method `write` | 318:9 | 11 |
| 287 | `src/records/index.ts` | Async generator function `stream` | 392:5 | 21 |
| 288 | `src/records/index.ts` | Async function `readPage` | 448:3 | 43 |
| 289 | `src/records/index.ts` | Async function `find` | 505:3 | 35 |
| 290 | `src/records/retention.ts` | Async function `captureClass` | 38:1 | 11 |
| 291 | `src/records/retention.ts` | Async function `listEvidence` | 109:1 | 18 |
| 292 | `src/records/retention.ts` | Async function `listSessions` | 131:1 | 11 |
| 293 | `src/records/retention.ts` | Async function `preserveSessionCopy` | 170:8 | 19 |
| 294 | `src/records/retention.ts` | Async function `removeRecordsDetail` | 211:8 | 30 |
| 295 | `src/sandbox/adapter.ts` | Async function `runSandboxAdapter` | 28:8 | 15 |
| 296 | `src/sandbox/adapter.ts` | Async arrow function | 64:29 | 17 |
| 297 | `src/sandbox/artifact-seeds.ts` | Async function `seedArtifacts` | 57:8 | 22 |
| 298 | `src/sandbox/bash-tools.ts` | Async arrow function | 71:126 | 48 |
| 299 | `src/sandbox/boot-markers.ts` | Method `observe` | 28:5 | 11 |
| 300 | `src/sandbox/capacity.ts` | Function `capacityDiagnostic` | 64:8 | 15 |
| 301 | `src/sandbox/checkout-fingerprint.ts` | Async function `fingerprintCheckout` | 20:8 | 21 |
| 302 | `src/sandbox/checkout-fingerprint.ts` | Async arrow function | 39:58 | 14 |
| 303 | `src/sandbox/checkout-inspection.ts` | Async function `inspectCheckout` | 15:8 | 24 |
| 304 | `src/sandbox/checkout.ts` | Async method `prepare` | 149:5 | 21 |
| 305 | `src/sandbox/checkout.ts` | Async function `reconcileInterruptedCaches` | 197:8 | 14 |
| 306 | `src/sandbox/cleanup-publication.ts` | Async function `recoverLinkedPublication` | 16:1 | 21 |
| 307 | `src/sandbox/cleanup-publication.ts` | Async function `publishCleanupRecord` | 44:8 | 11 |
| 308 | `src/sandbox/confined.ts` | Async function `components` | 10:1 | 11 |
| 309 | `src/sandbox/environment-base.ts` | Function `parseResolvedManifest` | 119:8 | 21 |
| 310 | `src/sandbox/environment-base.ts` | Async function `prepareBase` | 222:1 | 36 |
| 311 | `src/sandbox/evidence-export.ts` | Async function `exportEvidence` | 16:8 | 14 |
| 312 | `src/sandbox/filesystem.ts` | Async function `checkDiskFilesystem` | 95:8 | 20 |
| 313 | `src/sandbox/filesystem.ts` | Async function `ownDisk` | 146:1 | 14 |
| 314 | `src/sandbox/filesystem.ts` | Async function `replacePreservedDisk` | 230:8 | 16 |
| 315 | `src/sandbox/filesystem.ts` | Async function `copyBaseDisk` | 273:8 | 16 |
| 316 | `src/sandbox/gondolin-sdk-profile.ts` | Async function `context` | 74:1 | 36 |
| 317 | `src/sandbox/gondolin-sdk-profile.ts` | Async function `verifyPrepared` | 139:1 | 13 |
| 318 | `src/sandbox/gondolin-sdk-profile.ts` | Async function `prepareDevelopmentGondolinSdk` | 161:8 | 12 |
| 319 | `src/sandbox/guest-assets.ts` | Async function `readAsset` | 28:1 | 22 |
| 320 | `src/sandbox/guest-assets.ts` | Async function `inspectGuestAssets` | 70:8 | 16 |
| 321 | `src/sandbox/guest-journal.ts` | Async function `deriveJournaledGuestAssets` | 21:8 | 20 |
| 322 | `src/sandbox/index.ts` | Async method `start` | 362:5 | 32 |
| 323 | `src/sandbox/index.ts` | Async method `prepare` | 421:5 | 16 |
| 324 | `src/sandbox/index.ts` | Async method `validate` | 448:5 | 22 |
| 325 | `src/sandbox/inventory.ts` | Async function `inventoryRuntime` | 22:8 | 22 |
| 326 | `src/sandbox/lambda/artifacts.ts` | Async function `collectLambdaArtifacts` | 234:8 | 12 |
| 327 | `src/sandbox/lambda/artifacts.ts` | Async function `restoreLambdaArtifacts` | 305:8 | 15 |
| 328 | `src/sandbox/lambda/boot.ts` | Function `ended` | 155:1 | 16 |
| 329 | `src/sandbox/lambda/boot.ts` | Async function `startLambdaBoot` | 243:8 | 51 |
| 330 | `src/sandbox/lambda/boot.ts` | Async function `observeLambdaBoot` | 371:8 | 20 |
| 331 | `src/sandbox/lambda/boot.ts` | Async function `stopLambdaBoot` | 416:8 | 21 |
| 332 | `src/sandbox/lambda/cli-service.ts` | Function `classify` | 33:1 | 11 |
| 333 | `src/sandbox/lambda/cli-service.ts` | Function `listedMicrovms` | 188:8 | 16 |
| 334 | `src/sandbox/lambda/image-cleanup.ts` | Async function `cleanupInstallationImages` | 49:8 | 30 |
| 335 | `src/sandbox/lambda/image.ts` | Async function `prepareLambdaImage` | 95:8 | 46 |
| 336 | `src/sandbox/lambda/owner.ts` | Async function `removeLambdaEnvironment` | 124:8 | 11 |
| 337 | `src/sandbox/lambda/reconciliation.ts` | Function `planLambdaReconciliation` | 41:8 | 15 |
| 338 | `src/sandbox/lambda/reconciliation.ts` | Async function `reconcileLambdaInstallation` | 78:8 | 23 |
| 339 | `src/sandbox/lambda/ssh-transport.ts` | Async function `connect` | 79:3 | 12 |
| 340 | `src/sandbox/lambda/tools.ts` | Async function `recovered` | 70:1 | 16 |
| 341 | `src/sandbox/lambda/tools.ts` | Async arrow function | 135:67 | 22 |
| 342 | `src/sandbox/lambda/tools.ts` | Async method `bind` | 274:5 | 12 |
| 343 | `src/sandbox/lambda/transport.ts` | Async method `exec` | 132:5 | 17 |
| 344 | `src/sandbox/lambda/usage.ts` | Function `lambdaBootUsage` | 21:8 | 18 |
| 345 | `src/sandbox/lambda/usage.ts` | Async function `lambdaImageBuilds` | 46:8 | 13 |
| 346 | `src/sandbox/lambda/validate.ts` | Async function `accountChecks` | 37:1 | 36 |
| 347 | `src/sandbox/lifecycle.ts` | Async function `metadata` | 64:8 | 26 |
| 348 | `src/sandbox/lifecycle.ts` | Async function `observeBootEnvironment` | 148:8 | 35 |
| 349 | `src/sandbox/lifecycle.ts` | Async function `observeEnvironment` | 218:8 | 23 |
| 350 | `src/sandbox/owner-registration.ts` | Async method `message` | 66:5 | 75 |
| 351 | `src/sandbox/preparation-vm.ts` | Async method `run` | 66:5 | 13 |
| 352 | `src/sandbox/preparation-vm.ts` | Async function `runEnvironmentPreparation` | 113:8 | 23 |
| 353 | `src/sandbox/prepare.ts` | Async function `prepareEnvironment` | 45:8 | 30 |
| 354 | `src/sandbox/prepare.ts` | Async arrow function | 58:53 | 22 |
| 355 | `src/sandbox/proposal-identity.ts` | Async function `observeProposal` | 19:8 | 33 |
| 356 | `src/sandbox/read-tools.ts` | Async function `serveReadTools` | 137:8 | 12 |
| 357 | `src/sandbox/read-tools.ts` | Async function `executeBoundTool` | 179:3 | 111 |
| 358 | `src/sandbox/read-tools.ts` | Async arrow function | 280:71 | 11 |
| 359 | `src/sandbox/read-tools.ts` | Async method `executeTool` | 412:5 | 35 |
| 360 | `src/sandbox/remove.ts` | Async function `deleteResource` | 34:1 | 18 |
| 361 | `src/sandbox/remove.ts` | Async function `removeEnvironment` | 87:8 | 18 |
| 362 | `src/sandbox/start.ts` | Async function `startEnvironment` | 90:8 | 58 |
| 363 | `src/sandbox/stop.ts` | Async function `stopEnvironment` | 24:8 | 30 |
| 364 | `src/sandbox/storage-observation.ts` | Async function `diskUsage` | 30:1 | 16 |
| 365 | `src/sandbox/storage-observation.ts` | Async arrow function | 75:69 | 19 |
| 366 | `src/sandbox/write-tools.ts` | Async arrow function | 122:137 | 25 |
| 367 | `src/sandbox/write-tools.ts` | Async function `execute` | 270:10 | 45 |
| 368 | `src/workers/ask-user.ts` | Async method `execute` | 31:5 | 14 |
| 369 | `src/workers/bash.ts` | Function `guestPresentation` | 32:1 | 23 |
| 370 | `src/workers/bash.ts` | Async method `exec` | 96:19 | 17 |
| 371 | `src/workers/bash.ts` | Async method `execute` | 125:5 | 40 |
| 372 | `src/workers/builder-handoff.ts` | Async method `execute` | 85:5 | 21 |
| 373 | `src/workers/edit.ts` | Async method `execute` | 93:5 | 22 |
| 374 | `src/workers/edit.ts` | Async method `access` | 123:9 | 14 |
| 375 | `src/workers/edit.ts` | Async method `readFile` | 138:9 | 16 |
| 376 | `src/workers/edit.ts` | Async method `writeFile` | 153:9 | 13 |
| 377 | `src/workers/factory-oauth.ts` | Function `verifySelectedModules` | 35:1 | 11 |
| 378 | `src/workers/factory-oauth.ts` | Function `validatePath` | 66:1 | 19 |
| 379 | `src/workers/factory-oauth.ts` | Function `credential` | 89:1 | 14 |
| 380 | `src/workers/factory-oauth.ts` | Async arrow function | 200:43 | 13 |
| 381 | `src/workers/factory-oauth.ts` | Function `privateSetupDirectory` | 259:1 | 13 |
| 382 | `src/workers/factory-oauth.ts` | Async function `firstFactoryOAuthLogin` | 287:8 | 13 |
| 383 | `src/workers/factory-oauth.ts` | Method `notify` | 356:7 | 13 |
| 384 | `src/workers/gates.ts` | Arrow function | 81:58 | 17 |
| 385 | `src/workers/handoff.ts` | Arrow function | 215:99 | 11 |
| 386 | `src/workers/handoff.ts` | Function `parseHandoffSummary` | 245:8 | 15 |
| 387 | `src/workers/index.ts` | Async method `observeStart` | 157:3 | 15 |
| 388 | `src/workers/index.ts` | Async method `observe` | 210:5 | 15 |
| 389 | `src/workers/index.ts` | Async method `deliver` | 231:8 | 29 |
| 390 | `src/workers/index.ts` | Async method `activate` | 266:6 | 62 |
| 391 | `src/workers/index.ts` | Async arrow function | 349:22 | 46 |
| 392 | `src/workers/oauth-qualification.ts` | Function `budgetFor` | 36:8 | 11 |
| 393 | `src/workers/oauth-qualification.ts` | Arrow function | 71:52 | 12 |
| 394 | `src/workers/opinion-observation.ts` | Async function `observeOpinionRecord` | 19:8 | 21 |
| 395 | `src/workers/push-policy.ts` | Function `pushDenied` | 20:8 | 18 |
| 396 | `src/workers/question-observation.ts` | Async function `observeQuestionRecord` | 19:8 | 26 |
| 397 | `src/workers/read.ts` | Async function `page` | 36:7 | 19 |
| 398 | `src/workers/read.ts` | Async method `access` | 52:9 | 12 |
| 399 | `src/workers/review.ts` | Method `observe` | 50:5 | 32 |
| 400 | `src/workers/review.ts` | Function `composeOpinion` | 100:8 | 24 |
| 401 | `src/workers/sdk-profile.ts` | Async function `ownedTree` | 46:1 | 12 |
| 402 | `src/workers/sdk-profile.ts` | Async function `prepareDevelopmentSdk` | 54:8 | 31 |
| 403 | `src/workers/sdk-profile.ts` | Async function `verify` | 104:3 | 16 |
| 404 | `src/workers/session-usage.ts` | Function `sessionUsage` | 19:8 | 35 |
| 405 | `src/workers/session-usage.ts` | Async function `observeSessionCopyUsage` | 63:8 | 24 |
| 406 | `src/workers/session-usage.ts` | Async function `observeSessionUsage` | 93:8 | 22 |
| 407 | `src/workers/skill-pack.ts` | Async function `loadSkillPack` | 64:8 | 11 |
| 408 | `src/workers/worker-process.ts` | Async method `executeTool` | 45:37 | 36 |
| 409 | `src/workers/worker-process.ts` | Async function `run` | 91:8 | 42 |
| 410 | `src/workers/worker-session.ts` | Async function `reopenSession` | 41:1 | 14 |
| 411 | `src/workers/worker-session.ts` | Async function `executeSession` | 61:8 | 127 |
| 412 | `src/workers/worker-start.ts` | Async function `startWorker` | 48:8 | 44 |

## Registros das etapas

### S1 — concluída em 2026-11-22

- **Mudou**: os dois modos do runner e a política de seleção versionada (`scripts/test-runner/policy.json`, `selection.ts`, `changes.ts`, `architecture.ts`; `ci` é a validação por mudança com teto de 900 s, `full` é a validação integral, que roda todo check e registra o resultado); dependency-cruiser e o checker documental no fast Entry Point; o checker passa a cobrir `GLOSSARY.md`, `docs/guides/`, `docs/adr/`, caminhos entre crases e a regra de comandos; `.dependency-cruiser.cjs` com as exclusões ancoradas na raiz (alvos de terceiros visíveis, não percorridos) e `sdk:*-owner` limitado a `src/`; dependency-cruiser depois do compile; nightly e unidade systemd validando `main`; hook `pre-commit` versionado; `mise.toml` fixando gitleaks; rehearsal (`scripts/test-runner/rehearse-modes.ts`) e arquivo de provas (`scripts/test-runner/gate-proofs.ts`, atribuição testada). Guides: `AGENTS.md` emendado, `CLAUDE.md`, `GLOSSARY.md`, `docs/guides/{architecture,coding-standards,testing-strategy}.md` (o último movido de `docs/agents/testing.md`, com o pré-requisito de `TMPDIR`), ADRs 0001–0002. Portado de #24 (`d15f04a9`, mais a correção do cruise de `35ec2b86`).
- **Re-medição**: com o filtro ancorado, o cruise vê 762 módulos e 0 violações; nenhum achado novo e nada tolerado.
- **Regressão**: `test:ci` no branch: a primeira execução ficou vermelha só por `test/entrypoints/journey-composed.test.ts`, que esperou 714 s por `merge-blocked` com a pergunta pendente até esgotar o prazo; sozinho passa em 9,4 s, e a repetição completa passou (2163 testes, 308 s de 900 s). É um travamento intermitente sob carga, não causado por S1 (que não toca `src/` nem esse teste); fica para a investigação de S3, sem quarentena nem retry.
- **Adotados**: Types, Context boundaries, Dependency rule, Guide pointers — provas (repetidas após o rebase sobre `main`, com `test:ci` verde: 2163 testes, 288 s) em [docs/gate-proofs.md](../gate-proofs.md).
- **Rehearsal dos modos**: 4/4 cenários passaram (dependente pego sem ampliar; config compartilhada amplia; acima do orçamento é inconclusivo e não inicia nada; integral roda os checks periódicos que a validação por mudança só reporta).
- **Passos do operador pendentes**: instalar as unidades systemd e o hook (`git config core.hooksPath .githooks`). Até lá a validação integral não roda, e nenhum check periódico pode ser adotado.
- **Decisão do mantenedor (2026-11-22)**: o hook `pre-commit` só é instalado depois de S3. O `core.hooksPath` vale para todo o repositório (todos os worktrees e sessões de agente), e hoje o fast Entry Point roda quase a suíte inteira (171 s de 180 s); em S3 ele passa a rodar só o nível unit.
- **Continuam pendentes**: Lint, Avoided terms, Dependency vulnerabilities (S2); Unit tests, Integration tests (S3); Format (S4); Secrets (S5); Static metrics (S6); Mutation. **Bloqueado**: E2E tests.

### S2 — concluída em 2026-11-22

- **Mudou**: ESLint adota o typescript-eslint 8.72.1 `recommended` sobre `src/`, `test/` e `scripts/`, com a convenção de `_` em `no-unused-vars`; os 66 achados restantes depois da convenção (re-medidos na árvore da etapa) foram corrigidos preservando o comportamento: bindings não usados removidos (inicializadores com efeito mantidos como instrução), `let` atribuído uma vez virou `const` (ou `let … = undefined` explícito onde um `t.after` pode lê-lo antes da atribuição), `any` substituído pelos tipos públicos das views do Control ou por tipos estruturais locais, aliases de `this` removidos. Avoided terms (`scripts/test-runner/avoided-terms.ts`) e Dependency vulnerabilities (`npm audit --audit-level=high`, só quando a política o seleciona e nunca numa validação inconclusiva) entram no runner e na política; `GLOSSARY.md` passa a ser configuração compartilhada, então uma mudança nele nunca é tratada como só documentação. As provas de conjunto alterado verificam o escopo analisado. `coding-standards.md` ganha os ponteiros.
- **Achados tolerados**: nenhum. Avoided terms: 0 identificadores com `job`, `seat` ou `hotfix`; Vulnerabilities: 0 high/critical.
- **Observação para o mantenedor**: o código já tinha 3 supressões `eslint-disable-next-line no-restricted-syntax`, cada uma com o seu motivo (`src/sandbox/gondolin-sdk-runtime.ts:23`, `test/sandbox/adapter-diagnostics-fixture.ts:31` e `:53`). São anteriores à adoção e escondem achados da regra de carregamento da arquitetura; não foram tocadas. Decisão pendente: mantê-las como estão ou movê-las para uma política de tolerância do Lint.
- **Regressão**: `test:ci` verde (2168 testes, 324 s de 900 s).
- **Adotados**: Lint, Avoided terms, Dependency vulnerabilities; Types, Context boundaries, Dependency rule e Guide pointers provados de novo nesta árvore — [docs/gate-proofs.md](../gate-proofs.md).
- **Continuam pendentes**: Unit tests, Integration tests (S3); Format (S4); Secrets (S5); Static metrics (S6); Mutation. **Bloqueado**: E2E tests.

### Emenda aprovada (2026-11-22): supressões do ESLint como achados tolerados do Lint

Toda diretiva `eslint-disable` esconde um achado do Lint, então cada uma é um achado tolerado, casado um a um (arquivo, regra, o código que ela alcança) com `scripts/test-runner/lint-tolerated.json`, nos dois Entry Points; uma diretiva sem entrada falha, uma entrada sem diretiva é obsoleta e falha, e o ESLint (`reportUnusedDisableDirectives`) falha uma diretiva que já não suprime nada. Entradas, cada uma com a decisão explícita do mantenedor registrada ao lado: as 8 supressões `no-restricted-syntax` anteriores à adoção, em `src/sandbox/gondolin-sdk-runtime.ts` (1), `test/sandbox/adapter-diagnostics-fixture.ts` (5), `test/sandbox/adapter-fixture-network-guard.test.ts` (1) e `test/sandbox/gondolin-sdk-runtime.test.ts` (1). O registro de S2 falou em 3: a busca daquele momento estava truncada; são 8. Regra de aperto: uma supressão nova é corrigida, não acrescentada; a entrada sai na mesma mudança que remove a sua supressão.

### S3 — concluída em 2026-11-22

- **Mudou**: `test/levels.json` declara o nível unit (42 arquivos, recalculados nesta árvore: os 34 de #24 que existem aqui, 7 testes de regra pura novos, `test/sandbox/lambda-guest-image.test.ts` e o teste do checker de supressões); todo outro arquivo de teste é integration. O cruise de fronteiras falha um teste unit declarado que alcança I/O de runtime, sob o quality gate Unit tests, nos dois Entry Points. A política divide a suíte em `unit-tests` (fast) e `integration-tests` (full); cada arquivo vermelho é reportado sob o gate do seu nível; `test/levels.json` é configuração compartilhada. O fast Entry Point roda só o nível unit (54 s, antes ~171 s; um filtro ainda alcança qualquer teste). O Guide de testes define os níveis. Mais a emenda acima.
- **Investigação da regressão (dentro do orçamento)**:
  - `test/entrypoints/finite-qualification.test.ts` dependia da ordem: os testes compartilham dublês de módulo e afirmavam valores absolutos que só valiam na ordem do arquivo. Cada teste agora começa de dublês reiniciados, e a asserção de import inerte lê um retrato tirado logo depois do import (`forbidden` nunca é reiniciado). Asserções inalteradas. Sementes 0–11 passam (antes 1, 2 e 3 falhavam).
  - `test/entrypoints/journey-composed.test.ts` travava sob carga (1 vez num `test:ci`, ~1 em 32 execuções concorrentes): a fixture do GitHub (`test/entrypoints/github-world-fixture.ts`) fazia ler-mudar-gravar de `world.json` sem lock, no `gh` substituto e no `update()` do teste, e a resposta do operador se perdia. Agora tudo passa por um `flock` e toda gravação é um rename atômico; as requisições da App (só leitura, via `spawnSync` em processo) não pegam o lock, sem deadlock. 48 de 48 execuções concorrentes passaram com carga 22–28. Código da aplicação e asserções inalterados.
  - Observação: `test/entrypoints/github-delivery-fixture.ts` tem o mesmo padrão sem lock; nenhuma falha observada, não foi alterado.
- **Achados tolerados**: nenhum nos níveis de teste; Lint: as 8 supressões da emenda.
- **Regressão**: `test:ci` verde (2177 testes, 389 s de 900 s), e de novo após o rebase sobre `main` (2188 testes, 333 s); as provas foram repetidas na árvore rebaseada.
- **Adotados**: Unit tests, Integration tests; todos os quality gates já adotados provados de novo nesta árvore, mais a prova de supressão do Lint — [docs/gate-proofs.md](../gate-proofs.md). Rehearsal dos modos: 4/4.
- **Passo do operador agora possível**: instalar o hook, como decidido em S1. Emendado pelo mantenedor em 2026-11-22: por worktree, não para o repositório (`extensions.worktreeConfig` ativo; `git config --worktree core.hooksPath .githooks` em cada worktree que o queira). O `core.hooksPath` do repositório alcançaria o checkout principal, que não tem `node_modules` e onde as sessões de planejamento commitam (o runner recusaria e bloquearia esses commits), e os worktrees de outras sessões, onde cada commit pagaria ~54 s. Os worktrees de etapa desta adoção o instalam.
- **Continuam pendentes**: Format (S4); Secrets (S5); Static metrics (S6); Mutation. **Bloqueado**: E2E tests. Os checks periódicos dependem de o timer noturno estar instalado.

### S4 — concluída em 2026-11-22

- **Mudou**: Prettier 3.9.10 fixado como dependência de desenvolvimento, `.prettierrc.json` (largura 160, aspas simples, vírgulas finais, `arrowParens: avoid`) e `.prettierignore` (`dist/`, `node_modules/`, `.worktrees/`, `.scratch/`). O quality gate Format roda `prettier --list-different`: no fast e na validação por mudança, sobre os arquivos alterados; na validação integral, e sempre que a configuração do Prettier muda, sobre `**/*.{ts,mts,cts,js,mjs,cjs}`. Ele entrou na política de seleção e nas Gate Proofs, e `coding-standards.md` ganhou os ponteiros.
- **Reformat**: um commit só de formatação (`df1d6dd4`, 756 arquivos), listado em `.git-blame-ignore-revs`. O Prettier precisou de duas passadas para estabilizar, porque alguns literais de tipo longos expandem e depois recolhem; uma terceira passada não muda nada. Feito na árvore do `main` depois da integração do Jira; os branches ativos fazem rebase sobre ele, como decidido pelo mantenedor.
- **Atualização de expectativa aprovada** (testes que afirmam a forma do texto-fonte): `publication-boundary`, `long34-recipe-safety`, `bash-copy`, `gondolin-sdk-runtime`, `native-builder-write` e `native-builder-edit` leem a fonte por `test/architecture/source-text.ts` (`sourceShape`: espaços colapsados, sem vírgulas finais, sem espaço junto a parênteses e colchetes). As asserções afirmam o mesmo código. Duas correções depois do reformat, na mesma regra:
  - a regex de `publication-boundary` sobre os documentos GraphQL foi ancorada neles, porque com os espaços normalizados também casava com uma declaração TypeScript;
  - o ternário aninhado de `lostMarker` perdeu parênteses que não mudavam o significado.
  
  A comparação do gate do Builder em `native-builder-write` passou a ler os dois lados por `sourceShape`.
- **Identidade das supressões do Lint**: passou de "linha seguinte" para o comando inteiro em forma normalizada, porque o reformat movia o alvo de uma supressão. As 8 entradas de `scripts/test-runner/lint-tolerated.json` foram re-identificadas sem mudar a decisão de nenhuma.
- **Rehearsal**: o cenário integral alterava um teste acrescentando uma linha em branco final, o que o Format agora rejeita; a alteração passou a ser um comentário final.
- **Achados tolerados**: nenhum.
- **Regressão**: `test:ci` verde (2338 testes, 305 s de 900 s), e de novo após o rebase sobre `main` (2338 testes, 314 s). Uma execução anterior, sobre a base antiga, ficou vermelha por cota de `/tmp` (`release-install`) e por carga (prova de Context boundaries acima de 180 s); as duas são ambientais e não se repetiram.
- **Adotados**: Format; todos os quality gates já adotados provados de novo nesta árvore — [docs/gate-proofs.md](../gate-proofs.md). Rehearsal dos modos: 4/4.
- **Continuam pendentes**: Secrets (S5); Static metrics (S6); Mutation. **Bloqueado**: E2E tests.

### Emenda aprovada (2026-11-22): 11 achados de Secrets no histórico além dos medidos

A re-medição do S5 no `main` depois do reformat achou 27 achados no histórico de HEAD em vez de 16, todos sintéticos e sem credencial:
- **9 no commit de reformat `df1d6dd4`**: os mesmos tokens de teste, o mesmo JWT de exemplo e o mesmo template PEM já aprovados, numa posição nova porque o reformat moveu as suas linhas.
- **2 trazidos pelo trabalho do Jira**: `ghs_syntheticJiraQuestion0123` (`12527db0`, `test/control/jira-question-flow.test.ts`) e `ATATT3xFfGF0SYNTHETIC_SECRET` (`6491677c`, `test/entrypoints/configuration-sources.test.ts`).

O mantenedor decidiu tolerar os 11, cada um com a sua decisão ao lado da entrada. Os 2 do Jira também foram reescritos na árvore, como os 9 do plano.

### S5 — concluída em 2026-11-22

- **Mudou**:
  - O quality gate Secrets: gitleaks 8.30.1 (fixado em `mise.toml`) sobre o histórico de HEAD e os arquivos não commitados, nos dois Entry Points. O wrapper `scripts/test-runner/secrets.ts`, portado de #24, casa cada achado com `scripts/test-runner/secrets-tolerated.json` pela identidade (commit, arquivo, regra, linha, coluna). Falha um achado sem entrada, dois achados numa entrada só, e uma entrada cujo commit a varredura cobriu mas que ela já não reporta.
  - O check `secrets` entrou na política de seleção, e a Gate Proof foi adicionada.
  - Ponteiro em `coding-standards.md`.
  - As cópias descartáveis do rehearsal e das provas passaram a herdar o histórico de HEAD, com os objetos emprestados por `alternates`. Numa cópia de um commit só, todo achado tolerado caía num commit que nenhuma entrada nomeia, e o Secrets ficava vermelho ao lado de toda prova.
- **Mudanças de código**: os 11 tokens sintéticos da árvore (os 9 do plano e os 2 do Jira) são escritos em partes concatenadas (`'ghs_' + '…'`), com o mesmo valor em runtime. A árvore fica só com os 7 achados aprovados: 6 fingerprints de host key em `.scratch/software-factory-v2/research/alpine-guest-evidence.json` e o template PEM em `src/sandbox/lambda/transport.ts`. Os dois estão commitados, então são tolerados pelas entradas de histórico dos commits que os introduziram ou moveram.
- **Achados tolerados**: 27 entradas de histórico, as 16 do apêndice B e as 11 da emenda, cada uma com a decisão explícita do mantenedor.
- **Regra de aperto**: uma entrada sai na mesma mudança revisada que remove o seu achado, e uma entrada obsoleta falha. Um achado novo é corrigido antes do commit: depois de commitado, só sai do histórico com push forçado, e tolerá-lo exige uma nova decisão explícita.
- **Atenção**: uma mudança que reescreva a linha do template PEM de `src/sandbox/lambda/transport.ts` (inclusive um reformat) cria um achado novo no commit dela, e esse achado precisa de uma decisão explícita.
- **Regressão**: `test:ci` verde (2342 testes, 370 s de 900 s). Na primeira execução das provas, Context boundaries, Guide pointers e Format estouraram o teto de 180 s do tier fast por carga da máquina; repetidas sem carga, as três passaram.
- **Integração**: pelo PR #34, conforme o ADR 0003, que entrou no `main` durante a etapa: o merge é humano, por rebase.
- **Adotados**: Secrets; todos os quality gates já adotados provados de novo nesta árvore — [docs/gate-proofs.md](../gate-proofs.md). Rehearsal dos modos: 4/4.
- **Continuam pendentes**: Static metrics (S6); Mutation. **Bloqueado**: E2E tests.

### Emenda aprovada (2026-11-22): 64 funções de `src/` corrigidas antes de ligar o Static metrics

A re-medição do S6 no `main` depois do S5 achou 435 funções acima de 10, contra as 412 do apêndice C. O trabalho escrito depois do início da adoção (Jira, correções do v2, Lambda) trouxe 25 funções novas acima do limite e fez 39 funções da herança subirem acima do valor aprovado: 64 em 36 arquivos. Duas delas são funções anônimas extraídas e renomeadas (`acceptCancel > arrow#1` virou `cancelIn`, `acceptAnswer > arrow#1` virou `answerIn`) e foram re-identificadas no valor aprovado. O contrato não permite tolerar uma violação posterior ao início da adoção nem subir uma entrada, e o mantenedor decidiu corrigir as 64 nesta etapa, em vez de ligar o gate com elas pendentes.

### S6 — concluída em 2026-11-22

- **Mudou**:
  - O quality gate Static metrics sobre `src/`, nos dois Entry Points:
    - complexidade até 10 por função, pela regra `complexity` do ESLint 10.14.0 com uma config própria, para que a config do Lint não mude o que ele mede;
    - duplicação até 3%, pelo jscpd 5.4.2 fixado;
    - zero ciclos, que continua vindo do `no-cycles` do cruise, já reportado sob este gate.
  - `test/` e `scripts/` ficam fora do escopo, porque não são código de produção; o motivo está na config.
  - `scripts/test-runner/static-metrics.ts` e `complexity.ts`, com testes do nível unit. A política de seleção ganhou o check `static-metrics`, e a Gate Proof foi adicionada. Ponteiro em `coding-standards.md`.
  - As Gate Proofs passam a compartilhar uma cópia descartável já compilada (portada de #24), restaurada entre as provas; a prova de vulnerabilidades continua com cópia própria. Cada prova do tier fast deixou de pagar a compilação inicial e o preparo do SDK.
- **Identidade de um achado**: arquivo e a cadeia de declarações nomeadas que contêm a função (`createDispatcher > discover`); uma função anônima, pelo tipo e pela ordem entre as anônimas do seu contêiner (`admitTicket > arrow#1`). Nenhuma identidade depende de linha, então o reformat do S4 e edições em outro ponto do arquivo não mexem nelas. Foi assim que as 412 entradas do apêndice C foram re-identificadas.
- **Refactors** (emenda acima): as 64 funções voltaram ao limite ou ao valor aprovado, com refactors que preservam o comportamento, feitos em quatro frentes (Jira, dois grupos do Control durable, regras com entrypoints). Cada mudança extrai lógica para helpers privados do mesmo arquivo (cada um até 10), troca cadeias de ramos por tabelas ou usa retornos antecipados. Entradas, saídas, códigos de erro, ordem de efeitos e fronteiras de transação ficam iguais, e nenhum teste foi alterado.
- **Achados tolerados**: 404 funções, cada uma no seu valor. Em relação ao apêndice C, 8 entradas saíram porque as funções ficaram em 10 ou menos, e 28 baixaram para o valor medido. Nenhuma foi acrescentada nem subiu. Duplicação: 1,49% (97 clones), dentro do limite, sem tolerância. Ciclos: zero.
- **Regra de aperto**: uma função que baixa de complexidade baixa ou remove a sua entrada na mesma mudança revisada; uma que sobe falha; uma função nova acima de 10 falha.
- **Regressão**: `test:ci` verde (2348 testes, 314 s de 900 s).
- **Integração**: pelo PR #39 (ADR 0003).
- **Adotados**: Static metrics; todos os quality gates já adotados provados de novo nesta árvore — [docs/gate-proofs.md](../gate-proofs.md). Rehearsal dos modos: 4/4.
- **Continuam pendentes**: Mutation. **Bloqueado**: E2E tests. Com isso as etapas S1–S6 do plano terminam, e o engineering harness **não está estabelecido**, como a expectativa de estabelecimento previa.

### Emenda aprovada (2026-11-30): S7, Mutation sobre `src/control/rules/**`

Aprovada pelo mantenedor no grilling de #42; a aprovação é o comentário de decisões naquela issue. Sem ADR: estreitar ou ampliar o escopo depois é barato.

- **Escopo**: só `src/control/rules/**`, as regras puras do Controller, pelo mesmo glob da regra `pure-rules-imports`; um arquivo novo de regra entra sem mudar a política. Os caminhos "runner com cobertura por teste" (troca o runner do nível unit) e "cadência maior sobre o código inteiro" (ocupa a máquina por cerca de 12 h) foram descartados.
- **Quem mata**: só o nível unit (`test/levels.json`), nunca o nível integration.
- **Cadência**: check periódico da validação integral (a noturna das 03:30, teto `RuntimeMaxSec=2h`), com o modo incremental do Stryker. Bloqueante como os demais periódicos: um sobrevivente não tolerado na última validação integral fecha o `test:ci` de uma mudança no escopo do check.
- **Tolerância**: um a um, com catraca, no padrão de `lint-tolerated.json` e `static-metrics-tolerated.json`. Um sobrevivente sem entrada falha; uma entrada que já não sobrevive falha como obsoleta. Sem limiar de score.
- **Identidade de um mutante**: arquivo, a função que o contém (a identidade do Static metrics), o mutador e o trecho de código normalizado antes e depois da mutação, nunca a linha; dois mutantes com a mesma identidade na mesma função se distinguem pela ordem.
- **Linha de base**: todo sobrevivente da medição entra na lista. Equivalentes levam a decisão "equivalente"; os demais, "anterior à adoção, a matar", com a issue de acompanhamento.
- **Risco residual**: o código fora de `src/control/rules/**` não é mutado; a força dos testes dele não é medida por nenhum quality gate. Entre duas noites, um teste enfraquecido das regras passa na validação por mudança.

### S7 — concluída em 2026-11-30

- **Mudou**:
  - O quality gate Mutation: Stryker 10.1.1 com o tap runner (`@stryker-mutator/core` e `@stryker-mutator/tap-runner` fixados), em `scripts/test-runner/mutation.ts`. Ele muta o código compilado de `src/control/rules/**` em `dist/`, onde o nível unit roda: os tipos já foram apagados e nunca são mutados. O tap runner mede a cobertura por arquivo de teste, então cada mutante roda só os arquivos unit que o alcançam (`coverageAnalysis: perTest`); a estimativa de 12 h de #24 não usava essa cobertura.
  - O check `mutation` na política de seleção, `cadence: periodic`, com `cron`, `protectionBetweenRuns` e `residualRisk`. A validação integral o roda depois das duas passadas de testes; a validação por mudança só reporta o último resultado integral.
  - O arquivo incremental fica fora do versionamento, ao lado do registro integral: `$XDG_STATE_HOME/software-factory/nightly-tests/mutation-incremental.json`, ou `FACTORY_MUTATION_INCREMENTAL`.
  - A identidade e a catraca em `scripts/test-runner/mutants.ts`, com testes do nível unit. A Gate Proof foi adicionada; as provas aceitam o tier full, com filtro de testes.
  - Ponteiro em `docs/guides/testing-strategy.md`.
- **Medição** (8 CPUs, carga da máquina entre 9 e 12 durante as execuções):
  - 42 arquivos, 15.459 mutantes. 8.016 mortos pelo nível unit. 7.443 não mortos: 2.303 sobrevivem a um teste unit que os cobre, e 5.140 não têm teste unit que os alcance (NoCoverage).
  - Execução completa, sem resultados incrementais: 407 s. Execução incremental sem mudança nas regras nem nos testes: 9 s. Um teste enfraquecido refaz só os mutantes que ele cobre (169 numa das medições).
  - Folga da noturna: 2 h menos os cerca de 14 min da validação integral atual. Uma execução completa cabe nela.
  - A primeira medição não passava `--test-reporter=tap` ao node:test: o tap runner recebia a saída spec, e todo mutante morto aparecia como erro de runtime. A configuração adotada passa o reporter; os números acima são dela.
- **Achados tolerados**: os 7.443, em `scripts/test-runner/mutation-tolerated.json`, cada um com a decisão "anterior à adoção, a matar"; matá-los é #118. Nenhum foi classificado como equivalente na adoção: classificar 7.443 mutantes à mão não cabia na etapa. Um sobrevivente que se mostrar equivalente ao ser tratado em #118 troca a decisão para "equivalente", com a justificativa.
- **Regra de aperto**: um teste que mata um mutante tolerado remove a entrada na mesma mudança revisada; uma entrada obsoleta falha. Um sobrevivente novo é morto por um teste unit, ou tolerado por decisão explícita do mantenedor. Um mutante tolerado cujo código muda (por exemplo, o corpo de uma função num `BlockStatement`) ganha identidade nova: a mudança que o altera atualiza a entrada.
- **Atenção**:
  - a lista tem uma entrada por linha (cerca de 2 MB), para que a remoção de uma entrada seja uma linha do diff;
  - o trecho de cada identidade é o JavaScript que o tsc emite: uma troca de versão do TypeScript ou de `tsconfig.json` que mude o código emitido das regras renomeia entradas em massa (obsoletas mais sobreviventes novos), e a mesma mudança re-identifica a lista, sem acrescentar sobrevivente;
  - `appliesTo` inclui `test/**`: com o último Mutation vermelho, toda mudança que toca um teste, até de integração, fica bloqueada até o tratamento.
- **Regressão**: `test:ci` verde (2712 testes, 504 s de 900 s).
- **Integração**: pelo PR #120 (ADR 0003).
- **Adotados**: Mutation, com a Gate Proof em [docs/gate-proofs.md](../gate-proofs.md).
- **Continuam pendentes**: nenhum. **Bloqueado**: E2E tests. O engineering harness continua **não estabelecido** enquanto E2E estiver bloqueado.

### Emenda aprovada (2026-12-02): E2E tests locais, sobre a composição de produção

Aprovada pelo mantenedor no grilling de #43. A decisão está no [ADR 0006](../adr/0006-e2e-tests-local-with-third-party-doubles.md), e a spec da adoção é a própria #43.

- **O que mudou**: o gate deixa de esperar assets de guest bootáveis, credenciais de modelo e autorização por execução. O E2E é local: cenários em Gherkin português sobre a composição de produção em processo, com dublês só nos sistemas de terceiros e retornos fixos das LLMs. Só a feature de instalação e diagnóstico roda sobre a release construída.
- **Estado**: E2E tests passa de bloqueado a pendente. A adoção, com a Gate Proof, vem com #237.
- **Cadência**: os cenários em processo rodam na validação por mudança que toque `src/`, as features ou os steps; os de release seguem a `release-family`.
- **Gate Proof prevista**: trocar a expectativa de um "Então" numa feature. Nenhum cenário, step indefinido ou pendente e artefato que não sobe são testes do executor.
- **Risco residual**: dublê não comprova fronteira substituída; VM, modelo e GitHub reais continuam só como provas autorizadas por execução. A entrega pela release construída não é exercitada (#247).
- **Estabelecimento**: o engineering harness continua **não estabelecido** até E2E tests ser adotado.

### Adoção do E2E tests (2026-12-03, #237)

Esqueleto do quality gate pela spec #43, com os textos e as regras de leitura aprovados pelo mantenedor no grilling de #237.

- **Mudou**:
  - `@cucumber/cucumber` 13.3.0, fixado como dependência de desenvolvimento.
  - As features `features/entrega.feature` (três cenários) e `features/painel.feature` (um cenário), com o texto aprovado.
  - O executor: os steps, o mundo de um cenário e os agentes narrados em `test/e2e/`; o check `e2e-tests` na política, sob o quality gate E2E tests, rodado por `scripts/test-runner/steps.ts` e julgado por `scripts/test-runner/e2e.ts` sobre o fluxo de mensagens do Cucumber.
  - Os testes do executor em `test/runner/scenario-executor.test.ts`: asserção errada, nenhum cenário, step indefinido, step pendente, mundo que não sobe e steps que não carregam falham.
  - O nível E2E em `docs/guides/testing-strategy.md`, a emenda do ADR 0006 e os termos aprovados no `GLOSSARY.md`.
  - `test/e2e/` entra nas pastas de teste de composição do `.dependency-cruiser.cjs`.
- **Cadência**: validação por mudança que toque `src/`, `features/` ou `test/e2e/`, e a validação integral. Fora do `npm run test:fast`.
- **Gate Proof**: trocar a expectativa de um "Então" em `features/entrega.feature`, em [docs/gate-proofs.md](../gate-proofs.md).
- **Risco residual**: os do ADR 0006. Além deles, uma mudança só nos fixtures de `test/` que os steps importam de fora de `test/e2e/` não seleciona o check na validação por mudança; a validação integral o roda.
- **Adotados**: E2E tests. Com ele, todos os quality gates do plano estão adotados e o engineering harness está **estabelecido**.
