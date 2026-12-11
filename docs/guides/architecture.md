# Arquitetura

## Intenção

A fábrica é um monólito modular: um processo de controle, workers e adapters por Work, compostos a partir de módulos de `src/` com responsabilidades separadas, como a [spec §2](../../.scratch/software-factory/spec.md) e as [interfaces públicas](../../.scratch/software-factory/module-public-interfaces.md) definem. Os sete módulos de aplicação (`control`, `workers`, `sandbox`, `issue-tracker`, `code-repository`, `records`, `protocol`) mais a base neutra `contracts` e as zonas técnicas privadas `platform/github` e `platform/host` são as fronteiras; `src/entrypoints` são raízes de composição, não um módulo.

As fronteiras são verificadas, não confiadas: um import cruzado que o mapa não permite falha antes de chegar a revisão. O modelo de domínio (`src/contracts` e as regras puras de `src/control/rules`) não importa persistência, I/O, SDK nem relógio ambiente; dados e tempo são injetados, para que as regras sejam testáveis sem infraestrutura.

## Julgamento

- Conceito novo entra no módulo cujo vocabulário ele usa ([GLOSSARY.md](../../GLOSSARY.md)). Só abra módulo novo quando o conceito tiver dono, linguagem e ciclo de vida próprios; isso pede um ADR em [docs/adr/](../adr/).
- Uma aresta nova entre módulos é uma decisão de arquitetura: proponha a mudança no mapa com o motivo, nunca um relaxamento oportunista de regra.
- Colaboradores de `control` entram por `import type`; implementações são compostas pelos entrypoints. Se uma regra pura precisa de um efeito, injete o dado ou a função, não o módulo.
- O CLI compõe validação de Sandbox, Protocol, Records e contratos, e só tipos de Control; `setup` é a exceção declarada que alcança Workers para os logins (o primeiro login OAuth do Pi e o login do Claude Code, que roda o `setup-token` do binário da release e grava a credencial) e para a verificação do SDK do pi: `setup` reexporta `resolvePiSdk`, que `setup` e `doctor` chamam para falhar cedo sem carregar o SDK.
- A regra do Harness (qual Harness, provider e modelo um papel pode usar, `chooseHarness`) fica em `contracts`, porque a composição, o `doctor`, a Release e a validação da Configuração da Instalação a consultam e o CLI não alcança Workers; a execução de cada Harness (sessões, credencial, recibo de início) fica em Workers, que carrega os SDKs. Os valores que a Release fixa para o Pi entram na regra por parâmetro.
- Os aliases `#factory-pi*` (`imports` do `package.json`) apontam para o pacote do pi instalado, como é publicado, sem patch ([ADR 0017](../adr/0017-pi-runs-as-published-without-sdk-patches.md)), e o eslint os confina a Workers, como o pacote. `#factory-pi` é a raiz do pacote; `#factory-pi-core/*`, `#factory-pi-auth-storage`, `#factory-pi-model-runtime` e `#factory-pi-prompt-templates` alcançam arquivos internos de `dist/core/`, e `#factory-pi-mime` o classificador de imagem por bytes de `dist/utils/mime.js` (o do `read` do Sandbox), pelo link versionado `pi-sdk` (relativo, para `node_modules/@earendil-works/pi-coding-agent`): o `exports` do pacote só publica `.` e `./rpc-entry`, e o Node recusa um alvo de `imports` com segmento `node_modules`. Esses arquivos servem para que o worker do Harness Claude Code use as ferramentas e o prompt do pi sem carregar o índice, que só uma sessão do Harness Pi carrega, e para o OAuth e os templates, que a raiz não exporta. O risco: esses caminhos não são API pública e podem mudar ou sumir numa versão nova; ao trocar de versão, conferir cada um (o build e os testes de Workers quebram se um caminho sumir).
- O agente de uma tentativa do Triager (`src/entrypoints/triager.ts`) é uma raiz de composição própria, o papel `triager`: roda a sessão de Workers com o shell do Investigation Environment de Sandbox e não alcança Control. O que o Host precisa para esse ambiente é sondado por Sandbox, não por um entrypoint.
- Fixtures de arquitetura afirmam a regra e os caminhos que falham, não só um código de saída não-zero.
- Abra um ADR quando a decisão for difícil de reverter, surpreendente sem contexto e fruto de um trade-off real.

## Lançador e processo dono

`factory run` sobe uma cadeia de três processos: os dois do **lançador** (o `factory run` e o elo intermediário, `src/entrypoints/controller.ts`, que chama o `flock`) e o **processo dono**, o controller sob o lock (`src/entrypoints/controller/owner.ts`, sem fork do `flock`). Cada processo passa ao filho a ponta de leitura de um pipe no descritor 3; o fim de arquivo nele quer dizer que o pai morreu, inclusive por `SIGKILL`, e vale como `SIGTERM`. Se o `factory run` morre, o elo intermediário repassa `SIGTERM` ao processo dono. Se o elo intermediário morre, o processo dono escreve `CONTROLLER_PARENT_LOST` em stderr. Nos dois casos ele faz a parada administrativa e a run termina `clean` quando a cessação confirma; nada é reiniciado, e um novo `factory run` adquire o lock. O dono de `upgrade` não vigia o pai: só recebe o `SIGTERM` do elo intermediário. Sob a unit systemd (`Restart=no`), a morte do `factory run`, que é o processo principal, faz o systemd encerrar a unit; o processo dono pode receber `SIGKILL` antes de confirmar a cessação, e a recuperação durável cobre o próximo boot. Nenhum teste exercita esse caminho.

## Onde estão os fatos

- Mapa de contextos, entradas públicas (`index.ts`, mais `src/contracts/skill-pack.ts`, a lista de versões do pacote de skills que só os consumidores do registro importam), regras de composição, donos de SDK e ciclos: [.dependency-cruiser.cjs](../../.dependency-cruiser.cjs).
- Regras de carregamento analisável e proibições de relógio/I/O nas regras puras: [eslint.config.mjs](../../eslint.config.mjs).
- Testes das próprias regras de arquitetura: [test/architecture/](../../test/architecture/).
- Núcleo (`control`, `workers`) para limites mais estritos: a política de seleção em [scripts/test-runner/policy.json](../../scripts/test-runner/policy.json).
