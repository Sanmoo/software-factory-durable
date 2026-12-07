# Adapter de Sandbox Docker local

A fábrica não tem um adapter de Sandbox que rode os Trabalhos no Docker da máquina do Operador, nem com o socket do host
montado, nem numa modalidade isolada (sysbox, Docker rootless ou parecida).

## Por que está fora do escopo

**Socket do host montado.** Quem controla o socket do Docker controla o host. O Builder roda código do repositório com a
credencial do GitHub do Trabalho; com o socket, ele alcança o host inteiro, e o resultado deixa de ser um Sandbox, que o
[GLOSSARY](../GLOSSARY.md) define como ambiente isolado. Essa modalidade também contraria o
[Contrato de ambiente](../docs/environment-contract.md), que exige um `dockerd` próprio dentro de cada Sandbox, e não o
daemon do host.

**Modalidade isolada.** Para cumprir o contrato, ela precisaria rodar Docker dentro de Docker sem privilégio, e o mecanismo
(sysbox, rootless aninhado, um runtime de microVM sob o Docker) impõe requisitos ao host do Operador: kernel, distro,
root, cgroup v2. Um adapter local também traria de volta a variação de comportamento entre adapters que a
[ADR 0017](../docs/adr/0017-gondolin-removed-lambda-only-adapter.md) eliminou ao remover o Gondolin, a microVM local
anterior que nenhuma instalação usava. Os Sandboxes da fábrica ficam em providers que entregam o isolamento prontos: hoje o
`lambda`, e o Daytona em seguida.

## Pedidos anteriores

- #255: "Adapter de Sandbox Docker local, com socket do host montado ou isolado"
