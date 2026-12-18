# 0001. A validação por mudança roda no supervisor local, não no GitHub Actions

Status: aceita (adoção do engineering harness, 2026-11-22).

**Contexto.** O gate de integração já era `npm run test:ci`, rodado localmente sob o lock da máquina antes de entregar e de novo após rebase; o GitHub Actions roda só checagens documentais. Muitos testes dependem de processos reais, KVM e da preparação privada do SDK desta máquina.

**Decisão.** O modo de validação por mudança do Entry Point completo é a execução local do supervisor, e a validação integral é o timer systemd noturno. O GitHub Actions mantém apenas o job documental.

**Razão.** Mover a suíte para runners hospedados exigiria reproduzir o ambiente local e mudaria o fluxo de integração; o custo não compra proteção nova. A cadência integral é conferida contra o `OnCalendar` do timer versionado, não contra um workflow.

**Revisão (#447).** O guest da fábrica (Lambda MicroVM arm64, Alpine, sem KVM nem systemd) também roda `npm run test:ci`. Nenhum teste de `ci` precisa de KVM; os que precisam do gerenciador de usuário do systemd declaram `requires` em `test/tiers.json`, e o runner os deixa de fora, e os lista como não cobertura, num host sem ele ([estratégia de testes](../guides/testing-strategy.md#manifesto-testtiersjson)). Um verde nesse host não cobre esses arquivos.

**Revisão (#1081).** O guest da fábrica também não tem user namespaces sem privilégio sob o adapter `lizard`, porque o kernel recusa `CLONE_NEWUSER` dentro do `chroot` do boot ([ADR 0025](0025-lizard-adapter-rootfs-in-snapshot-and-boot-in-chroot.md)). Os testes que precisam delas declaram `requires: ["unprivileged-namespaces"]` em `test/tiers.json`, e um verde nesse host não cobre esses arquivos.

**Revisão (#1164).** A regra vale também para os testes Go de `agent/`: os que precisam de user namespaces sem privilégio (o doctor roda as ferramentas do rootfs de teste num `chroot` dentro de um user namespace novo) chamam `requires(t, "unprivileged-namespaces", …)`, e o runner os deixa de fora, e os lista como não cobertura, num host sem a capacidade ([estratégia de testes](../guides/testing-strategy.md#manifesto-testtiersjson)). Um verde nesse host não cobre esses testes; a validação por mudança do supervisor local e a validação integral noturna, num host com a capacidade, os rodam.
