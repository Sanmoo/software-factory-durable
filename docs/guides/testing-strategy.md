# Estratégia de testes

Decisão do operador no ticket 36 (`.scratch/software-factory-mvp/issues/36-tiered-parallel-test-runner.md`), reconciliada com a adoção do engineering harness ([ADOPTION-PLAN.md](../../ADOPTION-PLAN.md)).

## Intenção

Os testes fixam o comportamento observado da fábrica: um teste de regressão registra o que ela faz hoje, mesmo quando parece surpreendente, para que uma mudança que o altere falhe em vez de passar despercebida. Um teste verde diz que o comportamento não mudou, não que ele está certo.

## Níveis

- **Unit**: exercita um módulo pela interface pública, sem I/O em runtime e sem substituir nada que a fábrica possui; fixa as regras de domínio (`src/control/rules`, `src/contracts`) e as regras puras do runner. Os arquivos de nível unit estão declarados em [test/levels.json](../../test/levels.json); o cruise de Context boundaries recusa um teste declarado unit que alcance I/O (built-ins de arquivo, processo ou rede, os pacotes de I/O, um import não resolvido), e o achado sai sob o quality gate Unit tests.
- **Integration**: todo outro arquivo de teste. Dirige um contexto contra processos, sistema de arquivos e armazenamento reais; só sistemas de terceiros são dublês na fronteira: o GitHub pelo `gh` local de `test/entrypoints/github-world-fixture.ts` (ou pela porta em processo do mesmo mundo, que responde as mesmas chamadas sem processo; os testes `github-*` ficam no executável, que prova a fronteira do processo `gh`), o Jira pelo mundo HTTP de `test/entrypoints/jira-http-world.ts` atrás do transporte real do adapter, a fonte MCP local de `test/control/mcp-source-fixture.ts` e provedores de modelo roteirizados. Os fluxos de Control usam os dublês de tracker de `test/control/doubles.ts` e `test/control/jira-doubles.ts`.
- **E2E**: os cenários em Gherkin português de [features/](../../features), rodados pelo `@cucumber/cucumber` fixado sobre os steps compilados de [test/e2e/](../../test/e2e), sob o quality gate E2E tests (check `e2e-tests` da política). A decisão está no [ADR 0006](../adr/0006-e2e-tests-local-with-third-party-doubles.md); as regras de leitura estão em [Nível E2E](#nível-e2e).
- As receitas reais `*-qualification` ficam fora dos níveis e dos Entry Points.

Dentro do nível Integration há dois tipos de teste. Não é um quarto nível, e ser compilado não distingue nada: todos os testes rodam sobre `dist/`. O que distingue é processo contra import.

- **Teste de composição:** teste de integração que executa uma raiz de composição (`src/entrypoints/*`) como processo separado, não por import. Use quando o comportamento sob teste está na fronteira do processo: argumentos, código de saída, saída, sinais, sockets, permissões, ambiente herdado. Como o grafo de imports não enxerga esse vínculo, a validação por mudança o seleciona pelo fecho de imports das raízes que ele executa, e o relatório cita a raiz e o arquivo alterado no fecho.
- **Teste de integração direto:** importa o módulo e o exercita contra I/O real; é selecionado pelo grafo de imports, em qualquer pasta.
- Regra: teste de composição novo só quando o comportamento não puder ser provado num teste de integração direto; custa em média ~4 s por arquivo, contra menos de 1 s.

A classificação vem do conteúdo, nunca de declaração nem da pasta: o runner varre o teste e os módulos locais de `test/` que ele importa ou executa. Fora dos especificadores de import, um caminho compilado `src/entrypoints/<nome>.js` é uma raiz executada; um caminho de fonte `src/entrypoints/<nome>.ts` é lido como dado, e o teste depende só desse arquivo; uma menção que não resolve para uma raiz existente (caminho montado em runtime) faz qualquer mudança em `src/` selecionar o teste. Um módulo de `test/` executado como processo por um caminho compilado (um `*-child.js`, por exemplo) conta como importado pelo teste.

Exceção declarada: uma **família** de testes, listada na política (`familyRoots` de um check periódico, hoje `release-family`, os três testes que constroem ou instalam a release real, `slow` em `test/tiers.json`, e `e2e-release`, os cenários `@release` e os seus steps), não segue essa seleção. A validação por mudança só a roda quando a mudança toca o fecho de imports das raízes da família ou dos módulos de `test/` da própria família; fora disso, ela fica para o noturno, e uma falha noturna bloqueia o `ci` de mudança que alcançaria a família. Uma família de cenários alcançada pela mudança roda de novo no `ci`, e é esse resultado que decide.

O quality gate **Mutation** mede a força do nível unit sobre as regras puras do Controller (`src/control/rules`): a validação integral muta essas regras e só os testes unit podem matar cada mutante. Os sobreviventes da adoção estão em [mutation-tolerated.json](../../scripts/test-runner/mutation-tolerated.json), um a um; um sobrevivente novo falha, e um teste que passa a matar um mutante tolerado remove a entrada dele na mesma mudança. O código fora de `src/control/rules` não é mutado.

O quality gate **Validation cost** é periódico, roda na validação integral depois dos testes e não executa teste nenhum. Ele tem um só check, a **sentinela das mudanças canônicas** (`canonical-change-cost` na [política](../../scripts/test-runner/policy.json)), e ela só informa: nunca falha nem bloqueia a validação por mudança. Os tempos por arquivo medidos sob a carga das próprias lanes da validação integral variam até cerca de 2 vezes de uma noite para outra, e um julgamento sobre eles não fica estável.

A sentinela usa uma lista versionada de mudanças típicas, cada uma com um nome e os arquivos alterados (hoje uma linha numa regra de Control, num arquivo de Workers, no entrypoint da CLI, num guia de `docs/` e no `GLOSSARY.md`). Toda noite, o runner chama, para cada uma, o mesmo planejador da validação por mudança, com o grafo e os testes daquela noite, e estima o relógio sem executar nada: o estágio estático medido naquela noite (só os checks que a mudança roda, quando ela é só de documentação) mais os testes selecionados, com os tempos por arquivo da noite, distribuídos pelas lanes (CPUs) da máquina. O relatório noturno mostra, por mudança canônica, o custo estimado contra a meta de **180 s**. Abaixo de cada estimativa vêm os cinco arquivos de teste selecionados mais caros, com o tempo da noite e o motivo da seleção: a raiz de composição que o selecionou, o check periódico da família a que ele pertence (`family check <id>`), o grafo de imports, ou `widened` quando a mudança alarga a validação para tudo. Uma estimativa acima da meta é sinal para otimizar o teste que pesou ou rever a seleção que o trouxe, não uma falha.

Um comportamento novo é testado no nível mais baixo que o prova. Um teste unit não ganha I/O para "testar de verdade": vira integration e sai de `test/levels.json`. Uma falha de arquivo é reportada sob o quality gate do seu nível.

## Nível E2E

Um cenário é a especificação que o mantenedor aprova: o texto de um `.feature` entra como aprovado, e uma mudança de redação volta a ele.

- **O que é real.** A composição de produção em processo (`composeProductionExecution`, `composeProductionAccess` e `composeProductionTriage`) com o adapter `lambda`, o Control, o SQLite, o Painel (`serveDashboard`) e a CLI (`main` de `src/entrypoints/cli.ts`), que fala com o controlador pelo socket `run/control.sock`.
- **O que é dublê.** Só os sistemas de terceiros: a conta AWS e o guest (`test/sandbox/lambda-service-fake.ts`, `test/sandbox/lambda-guest-fake.ts`), o GitHub em memória (`githubWorld` com a porta em processo), o site do Jira em HTTP (`test/entrypoints/jira-http-world.ts`), quando o Ticket do cenário está no Jira, o relógio de polling manual, o relógio manual de Execução e os agentes. Também é dublê o Ambiente de Investigação, embora seja um mecanismo do Host: o de processo (`test/sandbox/investigation-in-process.ts`), que inicia o Triador narrado ([ADR 0006](../adr/0006-e2e-tests-local-with-third-party-doubles.md)). A montagem é a de `test/entrypoints/lambda-composed-fixture.ts`; o mundo de um cenário está em `test/e2e/world.ts`.
- **Mundo padrão.** Um repositório configurado, com três correções, três recuperações e nenhum tempo limite, `main` protegida exigindo PR, o App instalado, a conta do desenvolvedor reconhecida pela instalação e configurada como operador com o id fixado (um review só é aceito de uma conta com id fixado), nenhum check obrigatório, dois Slots e o Painel sem credencial. A Ticket source tem Triagem, com as labels padrão e Capacidade de Triagem de 1; um cenário sem a label de triagem não a usa. Um "Dado" só diz o que foge dele: "um Painel que exige credencial" sobe o servidor do Painel com usuário e senha, sem passar pelo `factory web`. O mundo mantém um único servidor do Painel durante o cenário, porque o Painel guarda a última observação em memória. Na configuração do repositório, um "Dado" muda só o limite de correções ("um repositório com orçamento de uma correção") e o tempo limite da Execução ("um repositório com tempo limite de 5 minutos por Execução"), antes de a fábrica começar; a mudança não alcança os cenários seguintes.
- **Quem age no "Quando".** O desenvolvedor (no GitHub ou no Jira), o operador (CLI, Painel ou a máquina), outra pessoa ou "uma pessoa de fora do repositório" (uma conta do GitHub que a fábrica não reconhece como desenvolvedor: hoje, uma conta ausente da lista `operators`), o tempo, os agentes, o CI do repositório e a infraestrutura do Sandbox. Os passos do CI e da infraestrutura são eventos, sem sujeito. O do CI vale para o commit atual do PR: "o check "build" começa a rodar", "o check "build" falha"; depois de um Reparo publicado, ele vale para o commit novo. O da infraestrutura é "o Sandbox do Builder morre". No PR, o desenvolvedor pede mudanças num review com o texto citado, pede um Reparo com o comando da fábrica num comentário da conversa (o comando não aparece literal no texto) e faz o merge de outro PR que entra em conflito com o do Trabalho: a base anda e o GitHub passa a informar o PR em conflito. Na máquina, "o operador reinicia a fábrica" quando ela adormece: o controlador para do jeito limpo e outro sobe sobre o mesmo armazenamento, no mesmo processo; o comando não aparece literal. "O operador para a fábrica" também espera que ela adormeça e encerra o controlador do jeito limpo; o servidor do Painel continua de pé, e o cenário pode terminar com a fábrica parada.
- **Sujeito do "Então".** A superfície ("a CLI mostra…", "o Painel mostra…") ou a fábrica. Um "Então" observa só a saída da CLI, as páginas do Painel, o PR no GitHub e o tracker do Ticket (o mundo do GitHub ou o do Jira), nunca o armazenamento. "Em Reparo por <motivo>" lê a correção aberta do Trabalho e o motivo dela, não a fase de fila: com Slot livre a fila de reparo dura menos de um ciclo de polling. A fábrica responde no Ticket a um comando, mesmo quando ele veio do PR. A condição de cada termo sobre a saída da CLI está numa tabela única, `terms` em `test/e2e/steps.ts`; "Pronto para revisão humana" lê a fase da CLI (`phaseOf`, em `src/control/rules/inspection.ts`), a mesma que o Painel lê.
- **Tempo do polling.** Fica implícito. Um passo deixa a fábrica trabalhar um ciclo de polling por vez, avançando o relógio manual, até encontrar o que espera, com teto em ciclos (`maxCycles`), nunca em segundos e nunca esperando em relógio real. Um "Então" com "continua" observa depois de um ciclo completo posterior ao último evento. Com a fábrica parada não há ciclo: um "Então", com "continua" ou sem, observa numa única leitura posterior à parada. A espera antes de uma Recuperação também fica implícita: o mundo pula o calendário uma vez, enquanto o Trabalho espera, nunca a cada ciclo. O tempo só é "Quando" em cenário sobre tempo: "passam 5 minutos" avança o relógio manual de Execução, que a composição recebe pela sua porta de relógio e que aceita várias esperas ao mesmo tempo (o tempo limite e o relógio de cada boot do adapter `lambda`); o polling continua implícito.
- **Agentes narrados.** Toda chamada da fábrica a um agente fica retida até um passo dizer o que ele faz (`test/e2e/agents.ts`). O passo narra o ato em termos do domínio: "o Builder entrega uma proposta", "os Revisores não apontam achados" (as duas chamadas, Spec e Standards), "o Builder publica a proposta num PR rascunho". O ato "o Builder pergunta X e para" inclui a chamada seguinte da fábrica, que pede ao Builder para publicar o workspace na branch do Trabalho antes de o ambiente desligar para esperar a resposta. Quando um passo narra a falha do Harness de um Revisor ("o Revisor de Standards esbarra no limite de quota do Harness…", "o Revisor de Spec tem a credencial recusada pelo Harness"), o outro Revisor da rodada responde sem achados no mesmo ato: a rodada só termina com as duas respostas. "O Builder falha porque o login da instalação no modelo expirou" termina a ativação com a credencial do modelo recusada, uma falha que o catálogo de falhas dá ao operador. O único comportamento que nenhum passo narra é o Builder encerrar o turno depois de reviews sem achados; depois de um achado, o próximo ato dele precisa ser narrado. Num Reparo, "o Builder entrega outra proposta" responde a chamada com um conteúdo novo, num commit novo; "…para o pedido "X"" falha se a chamada não trouxe o pedido; "o Builder incorpora a base e entrega outra proposta" deixa o commit novo sem conflito com a base (o dublê não resolve conflito sem um passo que o diga); "o Builder publica a proposta no mesmo PR" responde a chamada de publicação e falha se aparecer um segundo PR. O Triador tem um ato só, "o Triador registra um Parecer com o desfecho X" (no Jira, "…e o componente do repositório"), pela mesma chamada de conclusão que a sessão real usa, com o texto do Parecer fixo no dublê; ele não pede clone nem lê código. "O Builder recebe o Parecer e entrega uma proposta" falha se a chamada não trouxe o texto do Parecer. Um passo de agente falha quando a fábrica não chamou aquele agente ali, e um cenário que termina com uma chamada sem resposta falha nomeando o agente. Uma chamada que a fábrica interrompe, porque o Sandbox morreu, o controlador parou, a Execução passou do tempo limite, o Trabalho foi cancelado ou o operador cancelou o Pedido de Triagem, é solta: deixa de contar como chamada sem resposta, e nenhum passo seguinte age sobre ela. Uma chamada que a fábrica fez e não interrompeu continua exigindo resposta.
- **"Dado" que resume.** Permitido para um estado que algum cenário alcança narrando tudo: o passo refaz exatamente os passos daquele cenário, sem semear o armazenamento.
- **Vocabulário.** Termos do [GLOSSARY.md](../../GLOSSARY.md) na forma em português, mais o do GitHub e do Jira: PR, rascunho, check, merge, branch, label, comentário, review, mudanças pedidas, conflito, base. Os cenários dizem "a fábrica".
- **Cadência e relatório.** O check roda na validação por mudança que toque `src/`, `features/` ou `test/e2e/`, e na validação integral; fica fora do `npm run test:fast`. Uma mudança só nos fixtures de outras pastas de `test/` que os steps importam não o seleciona. Um `.feature` não está no grafo de imports: a política o declara em `scenarios`, e a mudança só de uma feature roda este check sem alargar a validação. O relatório traz o tempo de cada cenário e o do setup da suíte. Um cenário só falha por tempo quando trava: o limite de um step é o que resta do orçamento do runner. O executor falha, em vez de passar, com asserção errada, nenhum cenário, step indefinido ou pendente, mundo que não sobe e steps que não carregam (`test/runner/scenario-executor.test.ts`).
- **Camada de release.** Os cenários marcados `@release` rodam o `factory` da release construída, como processo, sobre os steps de `test/e2e/release-steps.ts`; o executor em processo os ignora. A release é construída uma vez por rodada (`test/entrypoints/release-fixture.ts`), a mesma construção da `release-family`; cada cenário extrai a sua cópia numa raiz própria e a apaga ao terminar. O processo roda com um `HOME` e um `XDG_CONFIG_HOME` descartáveis e um `PATH` que não alcança `aws`, `ssh` nem `websocat`. Um passo observa só a saída em texto dos comandos e os arquivos da instalação e do `HOME` do processo. O check é o periódico `e2e-release`, sob o quality gate E2E tests: a validação por mudança o roda quando a mudança toca o fecho de imports das raízes da `release-family`, a feature ou os seus steps, ou alarga a validação; fora disso, relata o último resultado da validação integral. Uma construção ou extração falhada faz todo cenário `@release` falhar no Contexto.
- **Duplicidade.** No mesmo nível, um comportamento é afirmado num só lugar. Quando uma feature passa a afirmá-lo, o PR dela remove a asserção antiga do teste que a repetia sobre a mesma superfície. Um teste de nível mais baixo sobre a mesma regra não é duplicidade.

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
- Exceção declarada: os testes do Painel em `test/entrypoints/dashboard-server.test.ts` e `test/entrypoints/dashboard-web.test.ts` põem um servidor `node:net` cru no caminho de `run/control.sock`. Ele substitui o canal, não um módulo da fábrica: conta conexões para provar que nenhuma requisição sem credencial chega ao controlador e fecha o canal sem resposta, o estado incompatível que o controlador real nunca produz. `test/dashboard/controller.test.ts` faz o mesmo para o prazo de 5 s, com o relógio do prazo injetado. Disponível, indisponível e reiniciado usam o Control real servido no seu socket pelo handler do proprietário (`serveControl`).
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

- O arquivo de teste tem o nome do comportamento ou do módulo que prova (`cost-sentinel.test.ts`, `skill-pack-source.test.ts`),
  nunca de um ticket, review ou prova. Um cenário novo entra no arquivo existente desse comportamento; não se cria um
  arquivo por ticket. O `fast` recusa, sob o quality gate Lint (passo `test-naming`, de
  [test-naming.ts](../../scripts/test-runner/test-naming.ts)), arquivo de teste com palavra de letras coladas a número
  (`ghchecks34`, `forget31`; `v10`, versão de módulo, passa), primeira palavra `review` ou sufixo `-qualification`. Os que
  já existiam estão em [test-naming-tolerated.json](../../scripts/test-runner/test-naming-tolerated.json), lista que só
  encolhe: apagar ou renomear um deles exige tirar a entrada, e uma entrada sem arquivo falha pedindo a remoção.
- O texto do skill pack tem um arquivo só, `skill-pack-source.test.ts`, com as regras da versão atual agrupadas por
  comportamento. Uma versão nova edita essas regras no lugar e não ganha arquivo próprio: a versão publicada é a árvore git
  fixada em `skill-pack-versions.test.ts` e não muda mais. O que vale para todas as versões, como papéis, `continuation` e
  caminhos de guest, fica em `skill-pack.test.ts`.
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
