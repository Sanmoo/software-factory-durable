# language: pt
Funcionalidade: A Definição da fábrica nova vale a partir do despacho seguinte
  Com a Definição da fábrica num repositório, o merge na branch declarada a aplica sem comando do operador: a Definição do merge
  passa a ser a que está em vigor no fim do ciclo de polling, sem pausa, sem esperar os Slots e sem reiniciar o controlador. Nenhuma
  Execução em andamento é tocada: ela termina na definição que fixou no despacho, e o despacho seguinte já usa a nova. Uma Definição
  da fábrica inválida na branch não muda a definição em vigor: a anterior continua valendo.

  Cenário: Um merge válido passa a valer com uma Execução em andamento, e o Ticket seguinte é despachado com a Definição nova
    Dado uma instalação com a Definição da fábrica num repositório
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    E o Painel mostra a Definição da fábrica do merge como aplicada
    E a CLI mostra a transição da Execução do Ticket "A" para a Definição da fábrica do merge
    E a CLI mostra a Definição da fábrica do merge anterior na Execução em andamento do Ticket "A"
    E a CLI continua mostrando um Trabalho em execução para o Ticket "A"
    E a fábrica não reiniciou
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra a Definição da fábrica do merge na Execução do Ticket "B"
    E a CLI mostra a transição só na Execução do Ticket "A", em texto e em --json
    E o Painel mostra a transição só na Execução do Ticket "A"
    E a CLI mostra um Trabalho em execução para o Ticket "B"

  Cenário: Um merge válido mais novo passa a ser o em vigor, e um inválido depois dele não o troca
    Dado uma instalação com a Definição da fábrica num repositório
    E um Trabalho em execução
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    Quando o desenvolvedor faz o merge de outra Definição da fábrica válida
    Então a CLI mostra a Definição da fábrica do último merge como aplicada
    Quando o desenvolvedor faz o merge de uma Definição da fábrica inválida
    Então o Painel mostra a Definição da fábrica do merge como inválida, com o commit e os erros
    E a CLI continua mostrando a Definição da fábrica do merge válido anterior como aplicada, sem pausa e sem reinício
    E a CLI mostra um Trabalho em execução

  Cenário: Um Trabalho que espera uma Pergunta não segura a aplicação
    Dado uma instalação com a Definição da fábrica num repositório
    E um Trabalho aguardando a resposta da Pergunta "Qual banco de dados usar?"
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    E a CLI continua mostrando o Trabalho aguardando resposta

  Cenário: Uma Definição da fábrica inválida na branch não muda a definição em vigor
    Dado uma instalação com a Definição da fábrica num repositório
    E um Ticket no GitHub
    Quando o desenvolvedor faz o merge de uma Definição da fábrica inválida
    Então o Painel mostra a Definição da fábrica do merge como inválida, com o commit e os erros
    E a CLI continua mostrando a Definição da fábrica anterior como aplicada, sem pausa e sem reinício

  Cenário: Um merge que a composição recusa não muda a definição em vigor
    Dado uma instalação com a Definição da fábrica num repositório
    E um Ticket no GitHub
    Quando o desenvolvedor faz o merge de uma Definição da fábrica que a composição recusa
    Então a CLI mostra a Definição da fábrica do merge como recusada pela composição, com o commit e o motivo
    E o Painel mostra a Definição da fábrica do merge como recusada pela composição, com o commit e os erros
    E a CLI continua mostrando a Definição da fábrica anterior como aplicada, sem pausa e sem reinício

  Cenário: A Execução na definição anterior termina e a transição some
    Dado uma instalação com a Definição da fábrica num repositório
    E um Ticket "A" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    E a CLI mostra a transição só na Execução do Ticket "A", em texto e em --json
    E o Painel mostra a transição só na Execução do Ticket "A"
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI deixa de mostrar a transição da Execução do Ticket "A"
    E o Painel deixa de mostrar a transição

  Cenário: A pausa do operador continua valendo depois da aplicação
    Dado uma instalação com a Definição da fábrica num repositório
    E um Trabalho em execução
    Quando o operador pausa a fábrica pela CLI
    E o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    E a CLI mostra a fábrica pausada pelo operador
    E a fábrica não reiniciou
    E a CLI mostra um Trabalho em execução
