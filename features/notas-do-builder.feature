# language: pt
Funcionalidade: Notas do Builder no Ticket
  O Builder registra uma Nota do Builder durante a Execução, com a ferramenta `ticket_note`, e a fábrica publica
  cada nota como um comentário no Ticket do Trabalho quando a Execução termina, com o cabeçalho fixo e o marcador
  próprio da nota. Uma nota de Reparo sai como comentário novo, e a mesma nota nunca sai duas vezes. A Execução que
  termina em Perda publica as notas que o Builder já registrou; o Trabalho Cancelado durante uma Execução não publica
  as notas dela, e as que já saíram ficam onde estão.

  Cenário: A nota que o Builder registra sai no Ticket quando a Execução termina
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder registra a nota "Causa: o cache não era invalidado na escrita." e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o Ticket recebe um comentário com a Nota do Builder "Causa: o cache não era invalidado na escrita."

  Cenário: A nota de um Reparo sai como comentário novo, e a primeira nota não muda
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder registra a nota "Medição antes: 1,2 s." e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o Ticket recebe um comentário com a Nota do Builder "Medição antes: 1,2 s."
    Quando o desenvolvedor pede mudanças no review do PR: "Meça também o depois"
    E o Builder registra a nota "Medição depois: 0,3 s." e entrega outra proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então o Ticket recebe um comentário com a Nota do Builder "Medição depois: 0,3 s."
    E o Ticket continua com uma Nota do Builder "Medição antes: 1,2 s."
    E o Ticket tem duas Notas do Builder

  Cenário: A falha do GitHub não segura o Trabalho e a mesma nota sai uma só vez
    Dado um Ticket no GitHub
    E o GitHub recusa os comentários da fábrica
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder registra a nota "O check de CI falhou duas vezes antes da correção." e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o Ticket continua sem Nota do Builder
    Quando o GitHub volta a aceitar os comentários da fábrica
    Então o Ticket recebe um comentário com a Nota do Builder "O check de CI falhou duas vezes antes da correção."
    Quando o operador reinicia a fábrica
    Então o Ticket continua com uma Nota do Builder "O check de CI falhou duas vezes antes da correção."

  Cenário: A nota sai como comentário no Card do Jira
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card nesse projeto
    Quando o desenvolvedor marca o card como pronto para agente
    E o Builder registra a nota "Causa: o cache não era invalidado na escrita." e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o card recebe um comentário com a Nota do Builder "Causa: o cache não era invalidado na escrita."
    Quando o operador reinicia a fábrica
    Então o card continua com uma Nota do Builder "Causa: o cache não era invalidado na escrita."

  Cenário: Um Trabalho cancelado não publica a nota, nem depois de o GitHub voltar a aceitar os comentários
    Dado um Ticket no GitHub
    E o GitHub recusa os comentários da fábrica
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder registra a nota "Causa: o cache não era invalidado na escrita." e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o Ticket continua sem Nota do Builder
    Quando o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado
    Quando o GitHub volta a aceitar os comentários da fábrica
    Então o Ticket continua sem Nota do Builder

  Cenário: A Execução que termina em perda do Sandbox publica a nota que o Builder já registrou
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder registra a nota "Causa: o cache não era invalidado na escrita." e continua trabalhando
    E o Sandbox do Builder morre
    Então a CLI mostra a perda do Sandbox do Trabalho
    E o Ticket recebe um comentário com a Nota do Builder "Causa: o cache não era invalidado na escrita."
    E o Ticket continua com uma Nota do Builder "Causa: o cache não era invalidado na escrita."

  Cenário: Um Trabalho cancelado durante a Execução não publica a nota dela
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder registra a nota "Causa: o cache não era invalidado na escrita." e continua trabalhando
    E o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado
    E o Ticket continua sem Nota do Builder

  Cenário: O cancelamento não tira a nota que uma Execução anterior já publicou
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder registra a nota "Medição antes: 1,2 s." e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o Ticket recebe um comentário com a Nota do Builder "Medição antes: 1,2 s."
    Quando o desenvolvedor pede mudanças no review do PR: "Meça também o depois"
    E o Builder registra a nota "Medição depois: 0,3 s." e continua trabalhando
    E o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado
    E o Ticket continua com uma Nota do Builder "Medição antes: 1,2 s."
    E o Ticket tem uma Nota do Builder
