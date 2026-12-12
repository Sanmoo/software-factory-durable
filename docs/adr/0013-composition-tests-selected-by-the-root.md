# 0013. Testes de composição são selecionados pela raiz, não pelo fecho de imports

Status: aceita (spec #483, 2026-12-05); estendida pela spec #493 (2026-12-06): o fecho de imports do próprio teste também não seleciona.

**Contexto.** Um teste de composição executa uma raiz de `src/entrypoints/` como processo separado. Até aqui, a validação por mudança o selecionava por qualquer arquivo alterado no fecho de imports das raízes que ele executa. Medida em 2026-12-05, uma linha em `src/workers/declarations.ts` (então `gates.ts`) selecionou 57 testes de composição só porque o arquivo está no fecho de `src/entrypoints/worker.ts`: 1140 s de 2326 s de lanes (49 %), e a validação levou 320 s contra a meta de 180 s ([ADR 0012](0012-validation-by-change-in-180-s-and-release-family-only-integral.md)).

**Decisão.**

- A validação por mudança seleciona um teste de composição quando muda um arquivo de `src/entrypoints/` no fecho de imports de uma raiz que ele executa (a própria raiz incluída), ou quando muda algo que o teste importa (o grafo de imports, como antes).
- Uma mudança no fecho de uma raiz fora de `src/entrypoints/` não seleciona os testes de composição dessa raiz; a validação integral os roda toda noite. Uma falha integral continua bloqueando a mudança que alcança o check periódico.
- Um teste que executa uma raiz que o scan não resolve (caminho montado em tempo de execução) continua selecionado por qualquer mudança em `src/`, para errar para o lado de validar mais.
- O relatório diz, por teste de composição, a raiz e o arquivo alterado que o selecionou, ou o arquivo alterado no fecho que o deixou para a validação integral.

**Razão.** O comportamento de um módulo de Control, Workers ou CLI é provado pelos testes de integração que o importam, que a validação por mudança continua selecionando pelo grafo. O que só um teste de composição vê é a fronteira do processo (argumentos, código de saída, saída, sinais, sockets, ambiente herdado), e ela é montada em `src/entrypoints/`. Pagar todos os testes de composição de uma raiz por qualquer linha do seu fecho dobra o custo da validação por mudança sem proteger o que eles provam de exclusivo.

**Consequência.** Risco residual aceito: uma mudança fora de `src/entrypoints/` que quebre só a fronteira do processo de uma raiz passa na validação por mudança e aparece na validação integral da noite seguinte. Daí em diante, a falha integral bloqueia a validação por mudança que a alcança até ser tratada.

## Extensão: o fecho do próprio teste também não seleciona (spec #493)

**Contexto.** Depois da regra acima, uma linha em `src/workers/declarations.ts` (então `gates.ts`) ainda levou 315 s (2026-12-05). Os testes de composição mais caros entravam pelo próprio fecho de imports: o fixture importa módulos de Workers, e uma linha em Workers alcança o teste pelo grafo.

**Decisão.**

- Um teste de composição é selecionado pela validação por mudança só por: um arquivo de `src/entrypoints/` alterado no fecho de uma raiz que ele executa; um arquivo de `src/entrypoints/` que ele lê como dado; uma raiz que o scan não resolve (qualquer mudança em `src/`); ou o próprio código de teste alterado (o teste e os módulos de `test/` que ele importa ou executa).
- O fecho de imports do teste e dos fixtures, fora isso, não o seleciona: a validação integral o roda, e o relatório diz qual arquivo alterado o alcançou pelos imports.
- O teste de composição alcançado e não selecionado entra no escopo de bloqueio dos checks periódicos: uma falha noturna continua bloqueando a mudança que o alcança, pela raiz ou pelos imports.
- O que um teste de composição prova por import mora num teste que não executa raiz nenhuma, como os pares `*-process` / `*-session`. Quando o código de um teste de composição muda, o relatório aponta, como aviso que não reprova, os casos que não executam raiz nenhuma (uma heurística sobre o texto do teste, dos hooks e dos helpers e fixtures que os casos chamam).

**Razão.** O aviso é um achado não bloqueante, não uma lista versionada: a varredura é uma heurística de texto, e reprovar por ela reprovaria falsos positivos (um caso que executa a raiz por um caminho que o texto não mostra). Ele aparece quando o autor mexe no teste, que é quando a decisão de onde escrever o caso é tomada.

**Consequência.** Risco residual aceito, além do de cima: uma mudança fora de `src/entrypoints/` que quebre um caso que um teste de composição prova por import passa na validação por mudança, se nenhum teste sem raiz prova o mesmo, e aparece na validação integral da noite seguinte. A adoção moveu para testes sem raiz os casos de produto provados por import. Os casos que o aviso ainda aponta são de testes de receitas (`*-qualification`, `*-recipe-safety`), da medida `three24`, da guarda do VFS auditado e do runner: provam sobretudo código de `test/` ou de `scripts/`, selecionado quando ele mesmo muda.
