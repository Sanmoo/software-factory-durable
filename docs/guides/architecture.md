# Arquitetura

## Intenção

A fábrica é um monólito modular: um processo de controle, workers e adapters por Work, compostos a partir de módulos de `src/` com responsabilidades separadas, como a [spec §2](../../.scratch/software-factory/spec.md) e as [interfaces públicas](../../.scratch/software-factory/module-public-interfaces.md) definem. Os sete módulos de aplicação (`control`, `workers`, `sandbox`, `issue-tracker`, `code-repository`, `records`, `protocol`) mais a base neutra `contracts` e as zonas técnicas privadas `platform/github` e `platform/host` são as fronteiras; `src/entrypoints` são raízes de composição, não um módulo.

As fronteiras são verificadas, não confiadas: um import cruzado que o mapa não permite falha antes de chegar a revisão. O modelo de domínio (`src/contracts` e as regras puras de `src/control/rules`) não importa persistência, I/O, SDK nem relógio ambiente; dados e tempo são injetados, para que as regras sejam testáveis sem infraestrutura.

## Julgamento

- Conceito novo entra no módulo cujo vocabulário ele usa ([GLOSSARY.md](../../GLOSSARY.md)). Só abra módulo novo quando o conceito tiver dono, linguagem e ciclo de vida próprios; isso pede um ADR em [docs/adr/](../adr/).
- Uma aresta nova entre módulos é uma decisão de arquitetura: proponha a mudança no mapa com o motivo, nunca um relaxamento oportunista de regra.
- Colaboradores de `control` entram por `import type`; implementações são compostas pelos entrypoints. Se uma regra pura precisa de um efeito, injete o dado ou a função, não o módulo.
- O CLI compõe validação de Sandbox, Protocol, Records e contratos, e só tipos de Control; `setup` é a exceção declarada que alcança Workers para os logins (o primeiro login OAuth do Pi e o login do Claude Code, que roda o `setup-token` do binário da release e grava a credencial) e para a verificação do SDK do pi: `setup` reexporta `resolvePiSdk`, que `setup` e `doctor` chamam para falhar cedo sem carregar o SDK.
- Os aliases `#factory-pi*` (`imports` do `package.json`) apontam para a cópia privada e fixada do SDK do pi que a preparação do SDK (`src/workers/sdk-profile.ts`) gera, e o eslint os confina a Workers, como o SDK. `#factory-pi-core/*` expõe arquivos internos de `dist/core/` (as ferramentas, `skills.js`, `source-info.js`) para que o worker do Harness Claude Code use as ferramentas e o prompt do pi sem carregar o índice do SDK, que só uma sessão do Harness Pi carrega. O risco: esses caminhos não são API pública do SDK e podem mudar ou sumir numa versão nova. Só a versão fixada (e verificada na preparação) é suportada; ao trocar de versão, conferir cada import de `#factory-pi-core/*` (o build e os testes de Workers quebram se um caminho sumir).
- O agente de uma tentativa do Triager (`src/entrypoints/triager.ts`) é uma raiz de composição própria, o papel `triager`: roda a sessão de Workers com o shell do Investigation Environment de Sandbox e não alcança Control. O que o Host precisa para esse ambiente é sondado por Sandbox, não por um entrypoint.
- Fixtures de arquitetura afirmam a regra e os caminhos que falham, não só um código de saída não-zero.
- Abra um ADR quando a decisão for difícil de reverter, surpreendente sem contexto e fruto de um trade-off real.

## Lançador e processo dono

`factory run` sobe uma cadeia de três processos: os dois do **lançador** (o `factory run` e o elo intermediário, `src/entrypoints/controller.ts`, que chama o `flock`) e o **processo dono**, o controller sob o lock (`src/entrypoints/controller/owner.ts`, sem fork do `flock`). Cada processo passa ao filho a ponta de leitura de um pipe no descritor 3; o fim de arquivo nele quer dizer que o pai morreu, inclusive por `SIGKILL`, e vale como `SIGTERM`. Se o `factory run` morre, o elo intermediário repassa `SIGTERM` ao processo dono. Se o elo intermediário morre, o processo dono escreve `CONTROLLER_PARENT_LOST` em stderr. Nos dois casos ele faz a parada administrativa e a run termina `clean` quando a cessação confirma; nada é reiniciado, e um novo `factory run` adquire o lock. O dono de `upgrade` não vigia o pai: só recebe o `SIGTERM` do elo intermediário. Sob a unit systemd (`Restart=no`), a morte do `factory run`, que é o processo principal, faz o systemd encerrar a unit; o processo dono pode receber `SIGKILL` antes de confirmar a cessação, e a recuperação durável cobre o próximo boot. Nenhum teste exercita esse caminho.

## Onde estão os fatos

- Mapa de contextos, entradas públicas (`index.ts`), regras de composição, donos de SDK e ciclos: [.dependency-cruiser.cjs](../../.dependency-cruiser.cjs).
- Regras de carregamento analisável e proibições de relógio/I/O nas regras puras: [eslint.config.mjs](../../eslint.config.mjs).
- Testes das próprias regras de arquitetura: [test/architecture/](../../test/architecture/).
- Núcleo (`control`, `workers`) para limites mais estritos: a política de seleção em [scripts/test-runner/policy.json](../../scripts/test-runner/policy.json).
