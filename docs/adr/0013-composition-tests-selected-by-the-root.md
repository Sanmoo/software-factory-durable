# 0013. Testes de composição são selecionados pela raiz, não pelo fecho de imports

Status: aceita (spec #483, 2026-12-05).

**Contexto.** Um teste de composição executa uma raiz de `src/entrypoints/` como processo separado. Até aqui, a validação por mudança o selecionava por qualquer arquivo alterado no fecho de imports das raízes que ele executa. Medida em 2026-12-05, uma linha em `src/workers/gates.ts` selecionou 57 testes de composição só porque o arquivo está no fecho de `src/entrypoints/worker.ts`: 1140 s de 2326 s de lanes (49 %), e a validação levou 320 s contra a meta de 180 s ([ADR 0012](0012-validation-by-change-in-180-s-and-release-family-only-integral.md)).

**Decisão.**

- A validação por mudança seleciona um teste de composição quando muda um arquivo de `src/entrypoints/` no fecho de imports de uma raiz que ele executa (a própria raiz incluída), ou quando muda algo que o teste importa (o grafo de imports, como antes).
- Uma mudança no fecho de uma raiz fora de `src/entrypoints/` não seleciona os testes de composição dessa raiz; a validação integral os roda toda noite. Uma falha integral continua bloqueando a mudança que alcança o check periódico.
- Um teste que executa uma raiz que o scan não resolve (caminho montado em tempo de execução) continua selecionado por qualquer mudança em `src/`, para errar para o lado de validar mais.
- O relatório diz, por teste de composição, a raiz e o arquivo alterado que o selecionou, ou o arquivo alterado no fecho que o deixou para a validação integral.

**Razão.** O comportamento de um módulo de Control, Workers ou CLI é provado pelos testes de integração que o importam, que a validação por mudança continua selecionando pelo grafo. O que só um teste de composição vê é a fronteira do processo (argumentos, código de saída, saída, sinais, sockets, ambiente herdado), e ela é montada em `src/entrypoints/`. Pagar todos os testes de composição de uma raiz por qualquer linha do seu fecho dobra o custo da validação por mudança sem proteger o que eles provam de exclusivo.

**Consequência.** Risco residual aceito: uma mudança fora de `src/entrypoints/` que quebre só a fronteira do processo de uma raiz passa na validação por mudança e aparece na validação integral da noite seguinte. Daí em diante, a falha integral bloqueia a validação por mudança que a alcança até ser tratada.
