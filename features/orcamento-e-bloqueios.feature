# language: pt
Funcionalidade: Orçamento e Bloqueios
  Um Trabalho tem limites. Quando ele não pode avançar, a fábrica diz no Ticket quem o destrava:
  pergunta ao desenvolvedor quando falta uma decisão e avisa quando a saída é do operador.
  A label de admissão é o estado: sem ela o Trabalho é cancelado, e recolocá-la começa outro.

  Cenário: O orçamento de correções acaba, a fábrica pergunta e o desenvolvedor manda continuar
    Dado um repositório com orçamento de uma correção
    E um Trabalho Pronto para revisão humana
    Quando o desenvolvedor pede mudanças no review do PR: "Troque o título da página"
    E o Builder entrega outra proposta para o pedido "Troque o título da página"
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    Quando o desenvolvedor pede mudanças no review do PR: "Troque a cor do botão"
    Então o Ticket recebe um comentário com a Pergunta da fábrica sobre o orçamento de correções
    E a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot
    Quando o desenvolvedor responde "continue" no Ticket
    E o Builder entrega outra proposta para o pedido "Troque a cor do botão"
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O teto de custo acaba, a fábrica pergunta e o desenvolvedor manda continuar
    Dado um repositório com teto de custo de um dólar por Work
    E um Trabalho Pronto para revisão humana
    Quando o desenvolvedor pede mudanças no review do PR: "Troque o título da página"
    Então o Ticket recebe um comentário com a Pergunta da fábrica sobre o orçamento de custo
    E a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot
    Quando o desenvolvedor responde "continue" no Ticket
    E o Builder entrega outra proposta para o pedido "Troque o título da página"
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O teto de custo acaba e o operador concede mais dólares pela CLI
    Dado um repositório com teto de custo de um dólar por Work
    E um Trabalho Pronto para revisão humana
    Quando o desenvolvedor pede mudanças no review do PR: "Troque o título da página"
    Então o Ticket recebe um comentário com a Pergunta da fábrica sobre o orçamento de custo
    E a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot
    E a CLI mostra o teto de custo do Trabalho com limite 1, concedido 0 e consumido 1.2
    Quando o operador concede 1 dólar de custo pela CLI
    E a CLI mostra o teto de custo do Trabalho com limite 1, concedido 1 e consumido 1.2
    E o Builder entrega outra proposta para o pedido "Troque o título da página"
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O desenvolvedor manda encerrar e o Trabalho é cancelado
    Dado um Trabalho aguardando a resposta da Pergunta da fábrica sobre o orçamento de correções
    Quando o desenvolvedor responde "end" no Ticket
    Então a CLI mostra o Trabalho como Cancelado
    E a fábrica tira a label do Ticket

  Cenário: Uma Execução passa do tempo limite e a fábrica pergunta
    Dado um repositório com tempo limite de 5 minutos por Execução
    E um Trabalho em execução
    Quando passam 5 minutos
    Então o Ticket recebe um comentário com a Pergunta da fábrica sobre o tempo limite
    E a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot

  Cenário: Um repositório sem tempo limite declarado usa o padrão de 4 h
    Dado um Trabalho em execução
    Quando passam 4 horas
    Então o Ticket recebe um comentário com a Pergunta da fábrica sobre o tempo limite
    E a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot

  Cenário: O desenvolvedor tira a label e o Trabalho é cancelado
    Dado um Trabalho em execução
    Quando o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado, sem Execução em curso

  Cenário: A label recolocada depois do cancelamento começa outro Trabalho
    Dado um Trabalho cancelado porque o desenvolvedor tirou a label do Ticket
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra dois Trabalhos para o Ticket, o novo em execução
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o novo Trabalho como Pronto para revisão humana

  Cenário: O operador cancela um Trabalho pela CLI
    Dado um Trabalho em execução
    Quando o operador cancela o Trabalho pela CLI
    Então a CLI mostra o Trabalho como Cancelado, sem Execução em curso
    E a fábrica tira a label do Ticket

  Cenário: Um Bloqueio do operador é avisado no Ticket
    Dado um Trabalho em execução
    Quando o Builder falha porque o login da instalação no modelo expirou
    Então o Ticket recebe um Aviso que diz que quem resolve é o operador
    E a CLI mostra o Trabalho com um Bloqueio do operador

  Cenário: O host não confirma que o Sandbox parou e o operador é avisado no Ticket
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket
    Quando o host perde o Sandbox do Builder sem registrar que ele parou
    E o operador reinicia a fábrica, que para sem a cessação confirmada
    Então o Ticket recebe um Aviso da cessação não confirmada, com o ato do operador
    E a CLI mostra o Trabalho com um Bloqueio do operador
    E o Ticket continua com um único Aviso da cessação não confirmada
