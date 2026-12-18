# Testes `systemd-user` num gate obrigatório

Nenhum gate obrigatório roda os arquivos de teste que declaram `requires: ["systemd-user"]` em
[`test/tiers.json`](../test/tiers.json): os que provam o confinamento da Triagem, da Retro e do Investigation Environment
(`test/entrypoints/triager-agent.test.ts`, `test/entrypoints/triage-crash.test.ts`,
`test/control/retro-session-mount.test.ts` e `test/sandbox/investigation-environment.test.ts`). A fábrica não ganha um job
no GitHub Actions, um passo no próprio host nem a capacidade no guest para rodá-los.

## Por que está fora do escopo

**O guest não tem a capacidade.** O guest do Builder não tem o gerenciador de usuário do systemd, e o runner deixa esses
arquivos de fora e os lista como não cobertura (`excluded, this host lacks systemd-user (not coverage): …`), pela regra de
`requires` da [estratégia de testes](../docs/guides/testing-strategy.md#manifesto-testtiersjson). A
[ADR 0001](../docs/adr/0001-local-supervisor-is-the-change-mode-ci.md) já registra que um verde nesse host não cobre esses
arquivos, e a [ADR 0025](../docs/adr/0025-lizard-adapter-rootfs-in-snapshot-and-boot-in-chroot.md) fixa o boot do guest do
adapter `lizard`, que não muda para trazê-lo.

**Os outros caminhos mudam decisões registradas.** Um job no GitHub Actions contraria a
[ADR 0001](../docs/adr/0001-local-supervisor-is-the-change-mode-ci.md), que deixa lá só o job documental. Um passo que a
fábrica executa no próprio host traria de volta a prova de execução que a
[ADR 0026](../docs/adr/0026-the-factory-trusts-the-declared-gates.md) removeu: a fábrica confia nos gates que o Builder
declara. E um PR que não fica pronto enquanto esses testes não rodam contraria a ADR 0026 e a
[ADR 0029](../docs/adr/0029-a-declared-gate-that-did-not-pass-gains-a-label-on-the-pr.md), em que uma Validação `not-run`
nunca impede a prontidão.

**O desvio fica visível.** O Builder declara uma Validação `not-run` por capacidade que o relatório diz faltar ao guest
(por exemplo `test-ci-systemd-user-tier`), com a linha `excluded, this host lacks …` no motivo. Pela ADR 0029 ela aparece na
seção "Gates declarados" do PR e põe o rótulo `factory:gate-not-passed`; os Revisores a recebem no Contexto da revisão.

## Risco aceito

Uma regressão no confinamento da Triagem, da Retro ou do Investigation Environment pode passar por todos os gates
obrigatórios, com os Revisores sem achados, e só aparecer num Work real.

## Mitigação manual

Quem mexe nessa área roda os testes à mão, num host com o gerenciador de usuário do systemd (a sonda é
`systemctl --user show-environment`). A validação por mudança roda os arquivos que a mudança seleciona:

```sh
npm run test:ci
```

Para rodar os quatro arquivos direto, compilados:

```sh
npm run build
node --experimental-test-module-mocks --test --test-isolation=none \
  dist/test/entrypoints/triager-agent.test.js \
  dist/test/entrypoints/triage-crash.test.js \
  dist/test/control/retro-session-mount.test.js \
  dist/test/sandbox/investigation-environment.test.js
```

## Pedidos anteriores

- #1140: "Testes que exigem systemd de usuário (isolamento da Retro, Triagem, investigação) não rodam em nenhum gate"
