# Agent instructions

Software Factory: fábrica local que transforma tickets autorizados em PRs revisáveis, com agentes, controle durável e merge humano.

## Engineering harness

- Entry Point rápido: `npm run test:fast` (ciclo de TDD e hook `pre-commit`).
- Entry Point completo: `npm run test:ci` é a **validação por mudança**; verde cobre só o escopo afetado que o relatório nomeia. `npm run test:full` é a **validação integral** noturna; verde vale para aquela árvore. Uma mudança só está pronta quando `npm run test:ci` está verde.
- O código é a fonte da verdade: quando um Guide e o código divergem, o código vence e o Guide é corrigido; para nomes, [GLOSSARY.md](GLOSSARY.md) vence e o código é corrigido.
- [GLOSSARY.md](GLOSSARY.md): antes de nomear algo do produto.
- [docs/guides/architecture.md](docs/guides/architecture.md): antes de criar módulo, import entre módulos ou mudar fronteira.
- [docs/guides/coding-standards.md](docs/guides/coding-standards.md): ao escrever código.
- [docs/guides/testing-strategy.md](docs/guides/testing-strategy.md): antes de escrever ou rodar testes.
- [docs/adr/](docs/adr/): antes de reverter uma decisão de arquitetura ou de engenharia.

## Issue tracker

Antes de consultar ou alterar specs, tickets ou mapas, ler `docs/agents/issue-tracker.md`.
Antes de classificar tickets, ler `docs/agents/triage-labels.md`.
Numa sessão de grilling, antes da primeira rodada, ler `docs/agents/grilling.md`: a profundidade do plano e a revisão adversarial que antecede a publicação.

Resultados e evidências de pesquisa, de ticket do Wayfinder ou de ensaio ficam em comentários da issue
correspondente, nunca em arquivo do repositório nem em branch de pesquisa, mesmo que uma skill peça
isso. O repositório só recebe o que vira produto.

### Fim de uma sessão de grilling

Uma sessão de grilling, também a que acontece dentro de `/triage`, termina com as decisões na conversa e a issue
da spec só com a label de categoria (`bug` ou `enhancement`), sem label de triagem nem agent brief. O resto espera
o comando do usuário:

- a spec vai para a issue só com `/to-spec`, que a escreve no corpo da própria issue grelhada, sem criar issue
  nova; a issue continua só com a label de categoria até o usuário decidir sobre `/to-tickets`;
- as sub-issues são criadas só com `/to-tickets`;
- as mudanças de `GLOSSARY.md` e as ADRs que a sessão decide vão para a spec, com o texto proposto, e quem
  implementa o ticket as escreve e publica no PR dele (no da própria spec quando ela não tiver tickets); a sessão
  não commita nada, mesmo que uma skill peça para escrevê-las durante a sessão.

## Provas e ensaios

Antes de preparar ou executar provas com modelos ou infraestrutura, ler os [guardrails de ensaios](docs/agents/experiment-proofs.md).

## Contexto de planejamento

Para decisões de produto e desenho do MVP, consultar `.scratch/software-factory/map.md` e os documentos que ele referencia.
Ao interpretar registros migrados, ler `docs/migrations/software-factory-from-pkm.md`: commits e caminhos antigos pertencem ao PKM de origem.

## Testes

`npm run test:ci` uma vez antes de entregar e de novo após rebase; `npm run test:fast` no ciclo de TDD.

No guest da Software Factory, o Node, o gitleaks e o Go fixados já vêm instalados em `/usr/local` pelo `.factory/Dockerfile`
(com a conferência de sha256), junto com as ferramentas que os testes rodam; o Builder só instala as dependências do checkout pelo
lockfile. Isso não precisa de autorização nem é configuração de ambiente fora do declarado.
Cada chamada de `bash` começa com um `PATH` fixo que não guarda `export`. Ali, os gates
documentados são estes comandos, exatamente, e rodá-los assim é rodar o gate (não é dispensa nem configuração de ambiente):

```sh
cd /workspace/checkout && TMPDIR=/tmp npm run test:ci
cd /workspace/checkout && TMPDIR=/tmp npm run test:fast
```

O gate documentado já usa a base da Execution: com `FACTORY_BASE` no ambiente, `npm run test:ci` compara contra `origin/$FACTORY_BASE`, e o Builder não define `VALIDATION_BASE` por conta própria.

As regras para quem escreve teste estão em [docs/guides/testing-strategy.md](docs/guides/testing-strategy.md).

Se um Entry Point falhar com `Disk quota exceeded` (o `/tmp` desta máquina tem limite de uso por usuário, e os testes da
família da Release chegam a ocupar cerca de 4 GB lá, com os três arquivos em paralelo: um build de ~650 MB e as cópias
extraídas dele), a falha é do ambiente, não da mudança: repetir com outro diretório temporário de caminho
curto, `TMPDIR=/var/tmp`.

Num checkout novo a primeira execução de um Entry Point é fria: os caches de `dist/` (compilação, ESLint, Prettier, complexidade,
Avoided terms e supressões de lint) estão vazios, o Secrets lê o histórico inteiro, e o estágio estático custa de 45 s (mudança comum)
a 110 s (validação alargada) a mais em 2 vCPUs. Se o `npm run test:ci` terminar em `BUDGET_EXCEEDED`, rodar de novo uma vez antes de
ler as outras falhas: os arquivos que ainda rodavam quando o orçamento acabou falham junto, por tempo, e a execução seguinte
reaproveita os caches. Se estourar de novo, a mudança
continua sem validação verde: relatar o estouro com o tempo e o teto do relatório. `test/tiers.json` e os testes só mudam quando a
mudança é sobre eles, mesmo que a mensagem do runner sugira reclassificar ou otimizar os arquivos lentos.

## Integração e push

Toda mudança entra em `main` somente por pull request, com review e merge humanos
([ADR 0003](docs/adr/0003-integration-by-pull-request.md)). Isso substitui, neste repositório, o fluxo
global de conclusão que integra por fast-forward.

- Por padrão, cada novo trabalho de desenvolvimento é feito numa worktree nova em `.worktrees/`, com `node_modules` próprio; o
  checkout principal não é alterado.
- Trabalhar numa branch própria, nunca em `main`. Com `npm run test:ci` verde, fazer push da branch e
  abrir o PR sem pedir confirmação. O corpo do PR traz a síntese, o resultado de `npm run test:ci` e
  `Closes #n`.
- Agente nunca faz merge; o merge é sempre rebase-merge feito por humano.
- Sem conflito com `main`, não atualizar a branch. Quando houver conflito, fazer rebase, rodar
  `npm run test:ci` de novo e `git push --force-with-lease` na branch de trabalho.
- Correções de review entram como commits na mesma branch.
- Provas e evidências não citam SHA de commit deste repositório como argumento de que algo foi
  executado; a referência é a issue ou o PR (`#n`).
- Continuam exigindo autorização: push forçado fora da branch de trabalho e publicação de branches de
  protótipo.
