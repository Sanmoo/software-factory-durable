# language: pt
Funcionalidade: Revisões e correção de achados
  Antes de publicar, a Proposta do Builder passa pelos Revisores de Spec e de Standards.
  O Builder decide se acata cada Achado: corrige, não adota e diz por quê, ou encerra sem tratá-lo.
  Um Achado sem Tratamento não impede a publicação: a Proposta vai para o PR com os Achados visíveis.
  Uma Validação que o Builder declara falha ou não executada não impede a publicação: ela vai para o PR, na sua própria seção, com o motivo que ele deu.
  Uma Observação não é Achado: ela diz o que a revisão não verificou e vai para o PR sem Tratamento.

  Cenário: Um Revisor aponta um Achado, o Builder corrige e os Revisores não apontam mais nada
    Dado um Trabalho em execução
    Quando o Builder entrega uma proposta
    E o Revisor de Spec aponta o achado "A página não cita o Ticket"
    E o Revisor de Standards não aponta achados
    E o Builder corrige o achado e entrega outra proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: Os Revisores não apontam Achados e registram uma Observação
    Dado um Trabalho em execução
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados e registram a observação "A revisão é somente de leitura: não rodei o build nem os scripts."
    E o Builder publica a proposta num PR rascunho, com as Observações dos Revisores
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o PR traz a Observação "A revisão é somente de leitura: não rodei o build nem os scripts."

  Cenário: O Builder não adota um Achado e a Proposta é publicada como estava
    Dado um Trabalho em execução
    Quando o Builder entrega uma proposta
    E o Revisor de Spec não aponta achados
    E o Revisor de Standards aponta o achado "O título da página é longo"
    E o Builder não adota o achado, com a justificativa "O título repete o do Ticket"
    E o Builder publica a proposta num PR rascunho, com os Achados dos Revisores
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E a CLI mostra o achado "O título da página é longo" não adotado, com a justificativa "O título repete o do Ticket"
    Quando o operador abre o Painel
    E o operador abre o Trabalho no Painel
    Então o Painel mostra o achado "O título da página é longo" não adotado, com a justificativa "O título repete o do Ticket"

  Cenário: O Builder encerra sem tratar um Achado e a Proposta é publicada mesmo assim
    Dado um Trabalho em execução
    Quando o Builder entrega uma proposta
    E o Revisor de Spec aponta o achado "A página não cita o Ticket"
    E o Revisor de Standards não aponta achados
    E o Builder encerra o turno sem tratar o achado
    E o Builder publica a proposta num PR rascunho, com os Achados dos Revisores
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E a CLI mostra o achado "A página não cita o Ticket" sem tratamento declarado
    E o Ticket não recebe Pergunta da fábrica

  Cenário: Um Revisor falha e só ele é chamado de novo
    Dado um Trabalho em execução
    Quando o Builder entrega uma proposta
    E o Revisor de Standards não aponta achados
    E o Revisor de Spec falha
    E o Revisor de Spec não aponta achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O Builder declara uma validação que falhou e a Proposta é publicada com a validação no PR
    Dado um Trabalho em execução
    Quando o Builder entrega uma proposta declarando uma validação que falhou
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho, com os Gates declarados
    Então a CLI mostra o Trabalho como Pronto para revisão humana
    E o PR traz a validação "t1" declarada como falha, com o motivo
