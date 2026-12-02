# Estratégia de testes

Decisão do operador no ticket 36 (`.scratch/software-factory-mvp/issues/36-tiered-parallel-test-runner.md`), reconciliada com a adoção do engineering harness ([ADOPTION-PLAN.md](../../ADOPTION-PLAN.md)).

## Intenção

Os testes fixam o comportamento observado da fábrica: um teste de regressão registra o que ela faz hoje, mesmo quando parece surpreendente, para que uma mudança que o altere falhe em vez de passar despercebida. Um teste verde diz que o comportamento não mudou, não que ele está certo.

## Níveis

- **Unit**: exercita um módulo pela interface pública, sem I/O em runtime e sem substituir nada que a fábrica possui; fixa as regras de domínio (`src/control/rules`, `src/contracts`) e as regras puras do runner. Os arquivos de nível unit estão declarados em [test/levels.json](../../test/levels.json); o cruise de Context boundaries recusa um teste declarado unit que alcance I/O (built-ins de arquivo, processo ou rede, os pacotes de I/O, um import não resolvido), e o achado sai sob o quality gate Unit tests.
- **Integration**: todo outro arquivo de teste. Dirige um contexto contra processos, sistema de arquivos e armazenamento reais; só sistemas de terceiros são dublês na fronteira: o GitHub pelo `gh` local de `test/entrypoints/github-world-fixture.ts`, o Jira pelo mundo HTTP de `test/entrypoints/jira-http-world.ts` atrás do transporte real do adapter, a fonte MCP local de `test/control/mcp-source-fixture.ts` e provedores de modelo roteirizados. Os fluxos de Control usam os dublês de tracker de `test/control/doubles.ts` e `test/control/jira-doubles.ts`.
- As receitas reais `*-qualification` ficam fora dos níveis e dos Entry Points.

Dentro do nível Integration há dois tipos de teste. Não é um quarto nível, e ser compilado não distingue nada: todos os testes rodam sobre `dist/`. O que distingue é processo contra import.

- **Teste de composição:** teste de integração que executa uma raiz de composição (`src/entrypoints/*`) como processo separado, não por import. Use quando o comportamento sob teste está na fronteira do processo: argumentos, código de saída, saída, sinais, sockets, permissões, ambiente herdado. Como o grafo de imports não enxerga esse vínculo, a validação por mudança o seleciona pelo fecho de imports das raízes que ele executa, e o relatório cita a raiz e o arquivo alterado no fecho.
- **Teste de integração direto:** importa o módulo e o exercita contra I/O real; é selecionado pelo grafo de imports, em qualquer pasta.
- Regra: teste de composição novo só quando o comportamento não puder ser provado num teste de integração direto; custa em média ~4 s por arquivo, contra menos de 1 s.

A classificação vem do conteúdo, nunca de declaração nem da pasta: o runner varre o teste e os módulos locais de `test/` que ele importa ou executa. Fora dos especificadores de import, um caminho compilado `src/entrypoints/<nome>.js` é uma raiz executada; um caminho de fonte `src/entrypoints/<nome>.ts` é lido como dado, e o teste depende só desse arquivo; uma menção que não resolve para uma raiz existente (caminho montado em runtime) faz qualquer mudança em `src/` selecionar o teste. Um módulo de `test/` executado como processo por um caminho compilado (um `*-child.js`, por exemplo) conta como importado pelo teste.

Exceção declarada: uma **família** de testes, listada na política (`familyRoots` de um check periódico, hoje `release-family`: os três testes que constroem ou instalam a release real, `slow` em `test/tiers.json`), não segue essa seleção. A validação por mudança só a roda quando a mudança toca o fecho de imports das raízes da família ou dos módulos de `test/` da própria família; fora disso, ela fica para o noturno, e uma falha noturna bloqueia o `ci` de mudança que alcançaria a família.

O quality gate **Mutation** mede a força do nível unit sobre as regras puras do Controller (`src/control/rules`): a validação integral muta essas regras e só os testes unit podem matar cada mutante. Os sobreviventes da adoção estão em [mutation-tolerated.json](../../scripts/test-runner/mutation-tolerated.json), um a um; um sobrevivente novo falha, e um teste que passa a matar um mutante tolerado remove a entrada dele na mesma mudança. O código fora de `src/control/rules` não é mutado.

O quality gate **Validation cost** é periódico e roda na validação integral, depois dos testes, sem executar teste nenhum. Seu teto por arquivo usa só os tempos medidos naquela noite (nunca os de uma validação por mudança, medidos sob a carga do dia): um arquivo de teste acima de **15 s** falha, a menos que esteja em [test-cost-tolerated.json](../../scripts/test-runner/test-cost-tolerated.json) com o tempo registrado e o motivo. A lista é uma catraca que só encolhe: um tolerado que passa de 120% do tempo registrado falha, e uma entrada cujo arquivo ficou abaixo do teto ou deixou de existir falha pedindo a remoção. A margem de 20% é um palpite de uma única noite medida; mudá-la é decisão versionada. O relatório noturno lista os arquivos acima do teto com o tempo medido, o registrado e o estado, e uma falha bloqueia a validação por mudança seguinte, como a de todo periódico.

O segundo check do Validation cost é a **sentinela das mudanças canônicas** (`canonical-change-cost` na [política](../../scripts/test-runner/policy.json)): uma lista versionada de mudanças típicas, cada uma com um nome e os arquivos alterados (hoje uma linha numa regra de Control, num arquivo de Workers, no entrypoint da CLI, num guia de `docs/` e no `GLOSSARY.md`). Toda noite, o runner chama, para cada uma, o mesmo planejador da validação por mudança, com o grafo e os testes daquela noite, e estima o relógio sem executar nada: o estágio estático medido naquela noite (só os checks que a mudança roda, quando ela é só de documentação) mais os testes selecionados, com os tempos por arquivo da noite, distribuídos pelas lanes (CPUs) da máquina. Uma estimativa acima de **180 s** falha nomeando a mudança, o custo e o limite; no limite exato, passa. O relatório noturno mostra o custo estimado contra o limite por mudança canônica. Tratar a falha é otimizar o teste que pesou, rever a seleção que o trouxe ou, por decisão explícita versionada na política, rever a meta ou a lista; nunca apenas subir o limite para ficar verde.

Um comportamento novo é testado no nível mais baixo que o prova. Um teste unit não ganha I/O para "testar de verdade": vira integration e sai de `test/levels.json`. Uma falha de arquivo é reportada sob o quality gate do seu nível.

## Entry Points

- `npm run test:fast`: Entry Point rápido, do ciclo de TDD e do hook versionado em `.githooks/pre-commit` (instalado por worktree, nunca para o repositório inteiro, que inclui o checkout principal e os worktrees de outras sessões: `git config --worktree core.hooksPath .githooks` dentro do worktree, que precisa de `node_modules`; o repositório já tem `extensions.worktreeConfig` ativo). Verde cobre os quality gates rápidos e os testes de nível unit; integration fica no Entry Point completo, que ele não substitui. Um filtro (conveniência, nunca um gate) ainda alcança qualquer teste no ciclo de TDD.
- `npm run test:ci`: Entry Point completo em **validação por mudança**. O supervisor local o roda uma vez antes de entregar e de novo após rebase ([ADR 0001](../adr/0001-local-supervisor-is-the-change-mode-ci.md)); uma mudança só está pronta quando ele está verde. Roda os testes afetados de cada nível sob o quality gate dele (Unit tests, Integration tests). Verde cobre o escopo afetado que o relatório nomeia, nunca a aplicação inteira.
- `npm run test:full`: Entry Point completo em **validação integral**, chamado pelo timer noturno. Roda todos os checks sobre a entrada inteira, inclusive os periódicos; seu resultado vale para aquela árvore, não é certificação permanente.

Quais checks cada modo roda, sobre qual escopo, com qual custo, cadência e orçamento está na política versionada [scripts/test-runner/policy.json](../../scripts/test-runner/policy.json), não aqui. Receitas reais `*-qualification` (GitHub/VM/modelo) ficam fora dos Entry Points e continuam exigindo autorização do operador por execução.

Ambiente: rode os Entry Points com um `TMPDIR` curto (o `/tmp` padrão serve). Os testes de Sandbox derivam caminhos de socket de `os.tmpdir()`, e um caminho acima do limite do kernel falha como `SANDBOX_RUNTIME_PATH_TOO_LONG` ([src/sandbox/start.ts](../../src/sandbox/start.ts)). Nesta máquina o `/tmp` é um tmpfs com cota por usuário: uma execução que a estoura falha por ambiente, não por achado.

## Julgamento

- Comportamento já presente é fixado por um teste de regressão antes de mudar. Esse teste não audita se a regra de negócio está certa; evidência forte de erro óbvio vira uma decisão localizada do operador.
- Dublês só para sistemas de terceiros na fronteira (os listados em Níveis). Não substitua um módulo da própria fábrica por um dublê num teste que prova a integração dele.
- Exceção declarada ([spec #68 §13](https://github.com/Sanmoo/software-factory-durable/issues/68)): os fluxos de Control sobre a Triagem recebem o Investigation Environment em processo de `test/sandbox/investigation-in-process.ts`, uma implementação da porta da própria fábrica sem bubblewrap nem systemd. Ela não confina nada e não prova o mecanismo: o ambiente real tem seu cenário em `test/sandbox/investigation-environment.test.ts` e nos arquivos `slow` que sobem a unit de verdade. O Triager desses fluxos é o worker real sob provedor roteirizado, nunca um Triager falso.
- Exceção declarada ([spec #90 §10](https://github.com/Sanmoo/software-factory-durable/issues/90)): o teste do Painel em `test/entrypoints/dashboard-web.test.ts` põe um servidor `node:net` cru no caminho de `run/control.sock`. Ele substitui o canal, não um módulo da fábrica: conta conexões para provar que nenhuma requisição sem credencial chega ao controlador e fecha o canal sem resposta, o estado incompatível que o controlador real nunca produz. `test/dashboard/controller.test.ts` faz o mesmo para o prazo de 5 s, com o relógio do prazo injetado. Disponível, indisponível e reiniciado usam o controlador real.
- Prefira uma regra pura testada sem I/O a um cenário com processo real; um cenário real por mecanismo basta.

## Manifesto `test/tiers.json`

Lista **apenas exceções** de tempo e paralelismo. Arquivo sem entrada é paralelo; o nível (unit ou integration) vem de [test/levels.json](../../test/levels.json).

```json
{
  "schemaVersion": 1,
  "files": {
    "test/x/y.test.ts": { "slow": true, "reason": "por que é lento, medido" },
    "test/x/z.test.ts": { "serial": true, "reason": "qual estado compartilhado impede paralelo" },
    "test/x/v.test.ts": { "full": true, "reason": "por que é caro demais para o gate de integração" },
    "test/x/w.test.ts": { "quarantine": "ticket NN", "reason": "o flake observado" }
  }
}
```

- `slow`: fica fora de um `fast` filtrado, roda em `ci`/`full`. `serial`: roda na lane serial, depois da paralela.
- `full`: só no noturno (fora de `fast` e `ci`; o relatório lista como "full only"). Para arquivo caro demais
  para o gate de integração; a regra que ele prova precisa de um teste barato em `fast`/`ci`.
- `quarantine`: o arquivo não roda em camada nenhuma e o relatório o lista como **não cobertura**;
  exige ticket. Não há retry automático.
- Toda entrada exige `reason`; chave desconhecida, flag `false`, caminho fora de `test/**/*.test.ts`
  ou arquivo inexistente fazem o runner falhar.

## Regras para quem escreve teste

- O arquivo de teste tem o nome do comportamento ou do módulo que prova (`test-cost.test.ts`, `skill-pack-v10.test.ts`),
  nunca de um ticket, review ou prova. Um cenário novo entra no arquivo existente desse comportamento; não se cria um
  arquivo por ticket. O `fast` recusa, sob o quality gate Lint (passo `test-naming`, de
  [test-naming.ts](../../scripts/test-runner/test-naming.ts)), arquivo de teste com palavra de letras coladas a número
  (`ghchecks34`, `forget31`; `v10`, versão de módulo, passa), primeira palavra `review` ou sufixo `-qualification`. Os que
  já existiam estão em [test-naming-tolerated.json](../../scripts/test-runner/test-naming-tolerated.json), lista que só
  encolhe: apagar ou renomear um deles exige tirar a entrada, e uma entrada sem arquivo falha pedindo a remoção.
- O título do cenário (`test('…')`) descreve o comportamento que ele prova e, como os comentários
  ([padrões de código](coding-standards.md)), não cita ticket, issue, spec, review nem prova. Uma correção primeiro
  procura o cenário que já prova aquele comportamento e o estende com a asserção que faltava; um cenário novo só
  entra para um comportamento que nenhum cenário prova.
- Lento (segundos sozinho) ou não paralelizável: entrada no manifesto com justificativa, no mesmo commit.
- Flake é bug do teste: corrigir, ou quarentena explícita com ticket. Nunca retry.
- Relógio falso (`mock.timers`, tempo/prazo injetado) em vez de `sleep`; temporizador interno fixo
  (por exemplo `timeout: 15000` num teste) é proibido em `fast`/`ci`. Coordene processos por eventos
  (linha no stdout, fim do stdin), não por espera.
- Limites e esperas vêm do orçamento do runner (`FACTORY_TEST_DEADLINE`), via `test/runner/budget.ts`:
  `ended()` para o fim de um filho (`detached: true`; ao estourar mata a árvore e nomeia a etapa),
  `until()`/`untilHolds()` para condições sem evento, `remainingMs()` como `timeout` de `test()`,
  `spawnSync` ou `execFile`. Nunca `timeout:` numérico nem laço de espera com contagem fixa
  (`for (let i = 0; i < 400; i++) … setTimeout`): `test/runner/fixed-timers.test.ts` falha neles
  (ticket 40; exceções listadas ali: receitas `*-qualification` e argumentos de ferramenta sob teste).
- Sem caminho ou porta fixos: `mkdtemp` para tudo, porta 0 quando houver servidor; nunca escrever no
  estado compartilhado do checkout (`.scratch/factory-development-*`, `dist/`). Quem precisa mutar uma
  preparação usa uma cópia privada do projeto (padrão de `test/workers/sdk-profile.test.ts` e
  `test/sandbox/gondolin-sdk-profile.test.ts`).
- Nunca usar `$HOME/software-factory-test`; os testes de sandbox recebem `FACTORY_SANDBOX_TEST_ROOT`
  apenas do `full`, numa raiz privada nova.
- Crash/SIGKILL reais só fora de `fast` (arquivo `slow`), com **um** cenário representativo por mecanismo;
  as variações viram testes de regra pura.
