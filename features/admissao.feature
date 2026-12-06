# language: pt
Funcionalidade: Admissão de Ticket (GitHub e Jira)
  A fábrica só trabalha num Ticket Pronto para agente, aberto, de uma Ticket source configurada.
  Cada Ticket vira um único Trabalho, que espera as suas Dependências e um Slot livre.

  Cenário: Um Ticket sem a label de admissão não vira Trabalho
    Dado um Ticket no GitHub
    Então a CLI continua sem mostrar Trabalho

  Cenário: Um Ticket fechado não vira Trabalho
    Dado um Ticket no GitHub
    Quando o desenvolvedor fecha o Ticket
    E o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI continua sem mostrar Trabalho

  Cenário: Um Trabalho espera a Dependência do seu Ticket
    Dado um Ticket "A" no GitHub
    E um Ticket "B" no GitHub, com o Ticket "A" como Dependência
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" esperando a Dependência
    Quando o desenvolvedor fecha o Ticket "A" como concluído
    Então a CLI mostra um Trabalho em execução para o Ticket "B"
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: A Dependência que muda a Declaração de ambiente vale para o Trabalho que a esperava
    Dado um Ticket "A" no GitHub
    E um Ticket "B" no GitHub, com o Ticket "A" como Dependência
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" esperando a Dependência
    Quando o desenvolvedor faz o merge de outro PR, que muda a Declaração de ambiente
    E o desenvolvedor fecha o Ticket "A" como concluído
    Então a CLI mostra um Trabalho em execução para o Ticket "B"
    E a CLI mostra o Trabalho preparado com a Declaração de ambiente nova
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: Com o Slot ocupado, o Trabalho seguinte espera
    Dado uma fábrica com um único Slot
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" esperando um Slot
    Quando o Builder do Ticket "A" entrega uma proposta
    E os Revisores do Ticket "A" não apontam achados
    E o Builder do Ticket "A" publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho do Ticket "A" como Pronto para revisão humana
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    Quando o Builder do Ticket "B" entrega uma proposta
    E os Revisores do Ticket "B" não apontam achados
    E o Builder do Ticket "B" publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho do Ticket "B" como Pronto para revisão humana

  Cenário: A label que continua no Ticket não abre outro Trabalho depois da entrega
    Dado um Trabalho Pronto para revisão humana
    Quando o desenvolvedor faz o merge do PR
    E o desenvolvedor reabre o Ticket
    Então a CLI mostra o Trabalho como Entregue
    E a CLI continua mostrando um único Trabalho para o Ticket

  Cenário: Um PR de outra pessoa que só cita o Ticket não impede a admissão
    Dado um Ticket "A" no GitHub
    E um Ticket "B" no GitHub, com o Ticket "A" como Dependência
    E um PR de outra pessoa, aberto, que só cita o Ticket "B"
    E um PR de outra pessoa, já mergeado, que só cita o Ticket "B"
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" esperando a Dependência
    E o Ticket "B" continua sem Aviso da fábrica

  Cenário: Um PR de outra pessoa que fecha o Ticket impede a admissão, e a recusa é avisada no Ticket
    Dado um Ticket "A" no GitHub
    E um Ticket "B" no GitHub, com o Ticket "A" como Dependência
    E um PR de outra pessoa que fecha o Ticket "B"
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então o Ticket "B" recebe um Aviso da recusa, com o PR e o que fazer
    E a CLI mostra a admissão do Ticket "B" recusada, com o código e o próximo passo
    E a CLI continua sem mostrar Trabalho
    Quando outra pessoa fecha o PR sem merge
    Então a CLI mostra o Trabalho do Ticket "B" esperando a Dependência
    E a CLI deixa de mostrar a admissão do Ticket "B" recusada
    E o Ticket "B" continua com um único Aviso da recusa

  Cenário: Um card do Jira vira um Trabalho
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card nesse projeto
    Quando o desenvolvedor marca o card como pronto para agente
    Então a CLI mostra um Trabalho em execução para o card
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
