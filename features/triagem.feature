# language: pt
Funcionalidade: Triagem
  Um Ticket ainda não especificado é avaliado pelo Triador antes de existir um Trabalho.
  O Parecer fica no Ticket com o desfecho, e só o desfecho "pronto para agente" leva a um Trabalho.
  Uma Triagem usa Capacidade de Triagem, nunca um Slot.

  Cenário: Um Ticket triado fica Pronto para agente e vira um Trabalho
    Dado um Ticket no GitHub
    Quando o desenvolvedor pede a Triagem do Ticket
    Então a CLI mostra o Pedido de Triagem do Ticket em investigação
    E a CLI continua sem mostrar Trabalho
    Quando o Triador registra um Parecer com o desfecho "pronto para agente"
    Então o Ticket recebe um comentário com o Parecer
    E a fábrica troca a label de triagem do Ticket pela label de admissão
    E a CLI mostra o Pedido de Triagem como concluído, com o Parecer publicado
    E a CLI mostra um Trabalho em execução para o Ticket
    Quando o Builder lê o Parecer no Ticket e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O Parecer que pede esclarecimentos não leva a um Trabalho
    Dado um Pedido de Triagem em investigação
    Quando o Triador registra um Parecer com o desfecho "precisa de esclarecimentos"
    Então o Ticket recebe um comentário com o Parecer
    E a fábrica troca a label de triagem do Ticket pela label do desfecho
    E a CLI mostra o Pedido de Triagem como concluído, com o Parecer publicado
    E a CLI continua sem mostrar Trabalho

  Cenário: O Parecer de que o Ticket não será implementado fecha o Ticket
    Dado um Pedido de Triagem em investigação
    Quando o Triador registra um Parecer com o desfecho "não será implementado"
    Então o Ticket recebe um comentário com o Parecer
    E a fábrica troca a label de triagem do Ticket pela label do desfecho
    E a fábrica fecha o Ticket como não planejado

  Cenário: Com a Capacidade de Triagem esgotada, o Pedido seguinte espera
    Dado um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor pede a Triagem do Ticket "A"
    Então a CLI mostra o Pedido de Triagem do Ticket "A" em investigação
    Quando o desenvolvedor pede a Triagem do Ticket "B"
    Então a CLI mostra o Pedido de Triagem do Ticket "B" esperando Capacidade de Triagem
    Quando o Triador do Ticket "A" registra um Parecer com o desfecho "precisa de esclarecimentos"
    Então a CLI mostra o Pedido de Triagem do Ticket "B" em investigação
    Quando o Triador do Ticket "B" registra um Parecer com o desfecho "precisa de esclarecimentos"
    Então a CLI mostra o Pedido de Triagem do Ticket "B" como concluído, com o Parecer publicado

  Cenário: Uma Triagem não ocupa Slot
    Dado uma fábrica com um único Slot
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor pede a Triagem do Ticket "B"
    Então a CLI mostra o Pedido de Triagem do Ticket "B" em investigação
    Quando o Triador registra um Parecer com o desfecho "precisa de esclarecimentos"
    E o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O operador cancela um Pedido de Triagem pela CLI
    Dado um Pedido de Triagem em investigação
    Quando o operador cancela o Pedido de Triagem pela CLI
    Então a CLI mostra o Pedido de Triagem como cancelado pelo operador, sem ocupar Capacidade de Triagem

  Cenário: A Triagem de um card do Jira
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card sem componente nesse projeto
    Quando o desenvolvedor pede a Triagem do card
    E o Triador registra um Parecer com o desfecho "pronto para agente" e o componente do repositório
    Então o card recebe um comentário com o Parecer
    E a fábrica troca a label de triagem do card pela label de admissão
    E a fábrica põe no card o componente do repositório
    E a CLI mostra um Trabalho em execução para o card
    Quando o Builder lê o Parecer no Ticket e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
