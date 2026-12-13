# 0027. A Nota do Builder é preservada por uma ferramenta e publicada no fim da Execution

Status: aceita (spec #936, 2026-12-13).

## Contexto

O Builder não consegue registrar nada num comentário do Ticket: os grants dele só leem issues, e quem comenta é a fábrica, com grants
próprios. Na #897 um review humano pediu um comentário com a causa e as medições; o Builder parou com uma Pergunta e uma pessoa publicou
o comentário à mão. Dar `issues:write` ao guest foi descartado: põe credencial de escrita no Sandbox, sem limite de tamanho nem de alvo.

Três formas de a fábrica publicar o que o Builder escreve foram comparadas:

- **Arquivo na publicação:** o Builder escreve a nota num arquivo em `/artifacts`, ao lado do corpo do PR, e a fábrica a publica junto com
  o PR. É a menor mudança, mas prende a nota a um passo e a um arquivo que a skill impõe, e o Builder só registra algo ao publicar.
- **Ferramenta que publica na hora,** nos moldes do `ask_user`: dá liberdade total, mas herda o ACK síncrono com o Control, a
  reconciliação de um ACK perdido na Recovery e uma publicação que pode deixar nota órfã de um Work que depois é Cancelado.
- **Ferramenta que só preserva:** o Builder chama `ticket_note` quando quiser; a ferramenta valida e grava a nota nos Records do Work, no
  host, e a fábrica publica as notas quando a Execution termina.

## Decisão

A Nota do Builder é uma **ferramenta que só preserva**, e a fábrica a **publica no fim da Execution**.

- A ferramenta é só do Builder e não recebe alvo: a nota vai para o Ticket do próprio Work, nunca para outra issue nem para o PR.
- Ela recusa na hora, com erro para o Builder, a nota vazia, com mais de 10.000 caracteres, com caracteres de controle ou com um segredo
  conhecido, e a quarta nota de uma Execution.
- Não há IPC nem ACK: a nota preservada nos Records é o fato, e o Control a lê depois que a Execution termina, pelo mesmo caminho por que a
  Recovery já lê a Pergunta preservada.
- Cada nota vira um comentário no Ticket, com cabeçalho da fábrica e marcador próprio para a publicação ser idempotente. Uma Execution que
  termina em Perda publica as notas; um Work Cancelado não publica.
- A falha ao publicar é tentada de novo e nunca segura o Work, o PR ou a próxima Execution.

## Consequências

- A nota só aparece no Ticket quando a Execution termina. Uma nota visível enquanto o Builder ainda trabalha pede a ferramenta que publica
  na hora, com o custo descrito acima; não há caso que a peça hoje.
- A ferramenta existe nas duas harnesses, mas é simples: valida e grava um Record.
- O guest continua sem credencial de escrita em issues.
