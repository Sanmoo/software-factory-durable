# language: pt
Funcionalidade: Aplicação da Definição da fábrica pelo merge
  Com a Definição da fábrica num repositório, o merge na branch declarada a aplica sem comando do operador: a fábrica pausa
  sozinha, espera os Slots ficarem livres sem interromper nenhuma Execução, reinicia e desfaz só a própria pausa. Uma Definição
  da fábrica inválida na branch não para a fábrica: a anterior continua valendo.

  Cenário: Um merge válido espera a Execução em curso, reinicia e aplica a Definição da fábrica
    Dado uma instalação com a Definição da fábrica num repositório
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a fábrica aplicando a Definição da fábrica do merge, com 1 Slot ocupado
    E o Painel mostra a fábrica aplicando a Definição da fábrica do merge, com 1 Slot ocupado
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI continua sem mostrar Trabalho para o Ticket "B"
    E a CLI continua mostrando um Trabalho em execução para o Ticket "A"
    Quando o Builder do Ticket "A" entrega uma proposta
    E os Revisores do Ticket "A" não apontam achados
    E o Builder do Ticket "A" publica a proposta num PR rascunho
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    E o Painel mostra a Definição da fábrica do merge como aplicada
    E a CLI mostra um Trabalho em execução para o Ticket "B"

  Cenário: Um Trabalho que espera uma Pergunta não segura a aplicação
    Dado uma instalação com a Definição da fábrica num repositório
    E um Trabalho aguardando a resposta da Pergunta "Qual banco de dados usar?"
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    E a CLI continua mostrando o Trabalho aguardando resposta

  Cenário: Uma Definição da fábrica inválida na branch não pausa nem reinicia a fábrica
    Dado uma instalação com a Definição da fábrica num repositório
    E um Ticket no GitHub
    Quando o desenvolvedor faz o merge de uma Definição da fábrica inválida
    Então o Painel mostra a Definição da fábrica do merge como inválida, com o commit e os erros
    E a CLI continua mostrando a Definição da fábrica anterior como aplicada, sem pausa e sem reinício

  Cenário: Um merge que a composição recusa não aplica nem reinicia a fábrica
    Dado uma instalação com a Definição da fábrica num repositório
    E um Ticket no GitHub
    Quando o desenvolvedor faz o merge de uma Definição da fábrica que a composição recusa
    Então a CLI mostra a Definição da fábrica do merge como recusada pela composição, com o commit e o motivo
    E o Painel mostra a Definição da fábrica do merge como recusada pela composição, com o commit e os erros
    E a CLI continua mostrando a Definição da fábrica anterior como aplicada, sem pausa e sem reinício

  Cenário: A pausa do operador continua valendo depois da aplicação
    Dado uma instalação com a Definição da fábrica num repositório
    E um Trabalho em execução
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    E o operador pausa a fábrica pela CLI
    E o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra a Definição da fábrica do merge como aplicada
    E a CLI mostra a fábrica pausada pelo operador

  Cenário: Um commit mais novo durante a drenagem é aplicado com um reinício só
    Dado uma instalação com a Definição da fábrica num repositório
    E um Trabalho em execução
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a fábrica aplicando a Definição da fábrica do merge, com 1 Slot ocupado
    Quando o desenvolvedor faz o merge de outra Definição da fábrica válida
    Então a CLI mostra a fábrica aplicando a Definição da fábrica do último merge, com 1 Slot ocupado
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra a Definição da fábrica do último merge como aplicada, depois de um reinício só

  Cenário: Um merge válido e depois um inválido durante a drenagem aplica o válido
    Dado uma instalação com a Definição da fábrica num repositório
    E um Trabalho em execução
    Quando o desenvolvedor faz o merge de uma Definição da fábrica válida
    Então a CLI mostra a fábrica aplicando a Definição da fábrica do merge, com 1 Slot ocupado
    Quando o desenvolvedor faz o merge de uma Definição da fábrica inválida
    E o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra a Definição da fábrica do merge válido anterior como aplicada, depois de um reinício só
