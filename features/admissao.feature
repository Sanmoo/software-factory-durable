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

  Cenário: O desenvolvedor autoriza o Ticket, e a fábrica o reivindica no Ticket
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então o Ticket recebe um comentário com a Reivindicação
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o Ticket continua com uma Reivindicação para cada Trabalho

  Cenário: O Trabalho que espera a Dependência também reivindica o Ticket
    Dado um Ticket "A" no GitHub
    E um Ticket "B" no GitHub, com o Ticket "A" como Dependência
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" esperando a Dependência
    E o Ticket "B" recebe um comentário com a Reivindicação

  Cenário: O Ticket readmitido recebe uma Reivindicação nova
    Dado um Trabalho cancelado porque o desenvolvedor tirou a label do Ticket
    Então o Ticket recebe uma Reivindicação para cada Trabalho
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra dois Trabalhos para o Ticket, o novo em execução
    E o Ticket recebe uma Reivindicação para cada Trabalho
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o novo Trabalho como Pronto para revisão humana
    E o Ticket continua com uma Reivindicação para cada Trabalho

  Cenário: A Reivindicação que o GitHub recusou aparece para o operador e é publicada depois, sem parar o Trabalho
    Dado um Ticket no GitHub
    E o GitHub recusa os comentários da fábrica
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket
    E a CLI mostra o Trabalho com a Reivindicação não publicada, com o código da recusa do GitHub e o operador como dono
    E o Ticket continua sem Reivindicação
    Quando o operador abre o Painel
    Então o Painel mostra a Reivindicação não publicada no Trabalho, com o código da recusa do GitHub e o operador como dono
    Quando o operador abre o Trabalho no Painel
    Então o Painel mostra a Reivindicação não publicada no Trabalho, com o código da recusa do GitHub e o operador como dono
    Quando o GitHub volta a aceitar os comentários da fábrica
    Então o Ticket recebe um comentário com a Reivindicação
    E a CLI deixa de mostrar a Reivindicação não publicada
    E o Painel deixa de mostrar a Reivindicação não publicada
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o Ticket continua com uma Reivindicação para cada Trabalho

  Cenário: A label tirada antes da publicação não deixa Reivindicação no Ticket
    Dado um Ticket no GitHub
    E o GitHub recusa os comentários da fábrica
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket
    Quando o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado
    Quando o GitHub volta a aceitar os comentários da fábrica
    Então o Ticket continua sem Reivindicação

  Cenário: Um card do Jira vira um Trabalho
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card nesse projeto
    Quando o desenvolvedor marca o card como pronto para agente
    Então a CLI mostra um Trabalho em execução para o card
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O desenvolvedor autoriza o card, e a fábrica o reivindica no card
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card nesse projeto
    Quando o desenvolvedor marca o card como pronto para agente
    Então o card recebe um comentário com a Reivindicação
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o card continua com uma Reivindicação para cada Trabalho

  Cenário: O card que espera a Dependência também é reivindicado
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card nesse projeto, bloqueado por outro card ainda não concluído
    Quando o desenvolvedor marca o card como pronto para agente
    Então a CLI mostra o Trabalho do card esperando a Dependência
    E o card recebe um comentário com a Reivindicação

  Cenário: O card readmitido recebe uma Reivindicação nova
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card nesse projeto
    Quando o desenvolvedor marca o card como pronto para agente
    Então o card recebe uma Reivindicação para cada Trabalho
    Quando o desenvolvedor tira a label do card
    Então a CLI mostra o Trabalho como Cancelado
    E o card continua com uma Reivindicação para cada Trabalho
    Quando o desenvolvedor marca o card como pronto para agente
    Então a CLI mostra dois Trabalhos para o card, o novo em execução
    E o card recebe uma Reivindicação para cada Trabalho
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o novo Trabalho como Pronto para revisão humana
    E o card continua com uma Reivindicação para cada Trabalho

  Cenário: A label tirada do card antes da publicação não deixa Reivindicação
    Dado um repositório cuja Ticket source é um projeto do Jira
    E um card nesse projeto
    E o Jira recusa os comentários da fábrica
    Quando o desenvolvedor marca o card como pronto para agente
    Então a CLI mostra um Trabalho em execução para o card
    Quando o desenvolvedor tira a label do card
    Então a CLI mostra o Trabalho como Cancelado
    Quando o Jira volta a aceitar os comentários da fábrica
    Então o card continua sem Reivindicação
