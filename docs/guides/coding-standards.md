# Padrões de código

## Julgamento

- Nomeie tipos, funções e variáveis pelos termos do [GLOSSARY.md](../../GLOSSARY.md), no identificador inglês que ele registra; um sinônimo listado em _Avoid_ é corrigido no código, não tolerado.
- Prefira um módulo profundo atrás de uma interface pequena (`index.ts`) a vários módulos rasos que expõem detalhes.
- Código novo mora no módulo cujo vocabulário usa e na camada que lhe cabe: regra pura em `src/control/rules`, efeito durável em `src/control/durable`, integração com terceiros no adapter do módulo dono.
- Tempo, aleatoriedade e I/O entram por parâmetro nas regras puras; nunca por global.
- Um comentário diz o porquê que o código não mostra, nos termos do produto, e não cita ticket, issue, spec, review nem prova (`ticket 51:`, `#136`, `spec §6.4`): o vínculo com o pedido fica no commit e no PR, e a citação envelhece quando o código muda. As citações que já existem não são modelo: quem edita um comentário tira a dele.
- Todo catch registra o motivo onde o Operador vê (history do Work, `status` ou um registro durável), ou diz num comentário por que a falha não importa.
- Nada de I/O (rede, disco, `fsync`, processo) dentro da transação durável.
- Toda tentativa repetida tem teto, espaçamento e motivo visível.
- "Harness" e "gate" têm sentido de domínio; ao falar de engenharia, escreva "engineering harness" e "quality gate" ([ADR 0002](../adr/0002-qualified-engineering-harness-terms.md)).

## Onde estão os fatos

- Formatação: [.prettierrc.json](../../.prettierrc.json), com as exclusões de travessia em [.prettierignore](../../.prettierignore); o reformat inicial está em [.git-blame-ignore-revs](../../.git-blame-ignore-revs). Testes que afirmam a forma do código-fonte leem a fonte por [source-text.ts](../../test/architecture/source-text.ts), para que a formatação não mude o que afirmam.
- Linter (conjunto `recommended` do typescript-eslint, a convenção de `_` para bindings mantidos de propósito, as regras de carregamento e, em `src/`, o catch e a função vazios sem comentário): [eslint.config.mjs](../../eslint.config.mjs).
- Supressões do ESLint: cada `eslint-disable` é um achado tolerado e precisa de entrada aprovada em [lint-tolerated.json](../../scripts/test-runner/lint-tolerated.json); uma supressão nova é corrigida, não acrescentada à política.
- Termos evitados: as linhas _Avoid_ do [GLOSSARY.md](../../GLOSSARY.md), lidas pelo [checker](../../scripts/test-runner/avoided-terms.ts).
- Métricas estáticas de `src/`: complexidade até 10 por função, duplicação até 3% e nenhum ciclo, medidos pelo [checker](../../scripts/test-runner/static-metrics.ts), que, rodado sozinho, mostra o que falha e o valor a alcançar. As funções acima do limite na adoção estão em [static-metrics-tolerated.json](../../scripts/test-runner/static-metrics-tolerated.json), cada uma no seu valor: uma função nova fica até 10, uma tolerada não sobe, e uma que baixa baixa a sua entrada na mesma mudança.
- Segredos: o gitleaks fixado em [mise.toml](../../mise.toml) varre o histórico de HEAD e os arquivos não commitados, casados com [secrets-tolerated.json](../../scripts/test-runner/secrets-tolerated.json) pelo [wrapper](../../scripts/test-runner/secrets.ts). Fora da validação integral, um commit que uma varredura já leu não é lido de novo: o registro do que ela leu e achou fica no diretório git, que nenhum commit nem arquivo de uma mudança alcança. Um token sintético de teste é escrito em partes concatenadas (`'ghs_' + '…'`), para que o scanner não o reconheça; um achado novo é corrigido antes do commit, porque depois dele só sai do histórico com push forçado.
- Tipos estritos: [tsconfig.json](../../tsconfig.json).
- Quais quality gates existem e sobre qual escopo: [scripts/test-runner/policy.json](../../scripts/test-runner/policy.json).

## Mensagens de commit

O merge é rebase-merge: cada commit do PR entra na `main` com a mensagem que tem.

- O assunto começa com `tipo(escopo opcional): ` e uma descrição. Os tipos aceitos são `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `style`, `chore`, `build`, `ci` e `revert`.
- O assunto tem no máximo 120 caracteres, contados como caracteres e não como bytes.
- O corpo é opcional. Quando existe, uma linha em branco o separa do assunto.
- A regra não fixa idioma nem modo verbal.

A conferência ([commit-messages.ts](../../scripts/test-runner/commit-messages.ts)) lê os commits entre a merge base com a base da validação por mudança e o HEAD, no `npm run test:ci` e no `npm run test:full` (o check `commit-messages`), e no job `offline-checks` de cada PR, com a base do PR, só com `node`. Ela pula só os commits de merge, cujo assunto vem do git; o commit `WIP: automatic Factory checkpoint` e o de qualquer autor seguem a regra. Na própria base ela lê 0 commits. Rodado sozinho, com a base como argumento opcional, o checker mostra cada commit fora da regra, com o SHA curto, o assunto e a regra.
