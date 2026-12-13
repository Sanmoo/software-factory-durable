# language: pt
Funcionalidade: Sandboxes combinados
  Uma instalação soma os Slots de mais de um Sandbox adapter. Um Trabalho novo começa no primeiro adapter da
  configuração com Slot livre. Uma Recuperação volta ao adapter da Execução anterior quando há Slot livre nele e,
  quando não há, migra para um adapter com Slot livre, partindo da branch do Trabalho. A CLI mostra em que adapter
  cada Execução roda, e a limpeza de um Trabalho encerrado passa por todos os adapters.

  Cenário: Um segundo Trabalho começa no daytona enquanto o primeiro ocupa o lambda
    Dado uma fábrica com um Slot no lambda e um Slot no daytona
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "A" em execução no lambda
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" em execução no daytona

  Cenário: A Recuperação volta ao adapter da Execução anterior quando há Slot livre nele
    Dado uma fábrica com um Slot no lambda e um Slot no daytona
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "A" em execução no lambda
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" em execução no daytona
    Quando o Builder do Ticket "A" entrega uma proposta
    E os Revisores do Ticket "A" não apontam achados
    E o Builder do Ticket "A" publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho do Ticket "A" como Pronto para revisão humana
    Quando o Sandbox do Builder do Ticket "B" morre
    Então a CLI mostra a Recuperação do Trabalho do Ticket "B" em execução no daytona, sem Migração

  Esquema do Cenário: A Recuperação migra do <anterior> para o <destino> quando o <anterior> não tem Slot livre
    Dado uma fábrica com um Slot no lambda e um Slot no daytona
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    E um Ticket "C" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "A" em execução no lambda
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" em execução no daytona
    Quando o desenvolvedor marca o Ticket "C" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "C" esperando um Slot
    Quando o Sandbox do Builder do Ticket "<perde>" morre
    Então a CLI mostra o Trabalho do Ticket "C" em execução no <anterior>
    Quando o Builder do Ticket "<libera>" entrega uma proposta
    E os Revisores do Ticket "<libera>" não apontam achados
    E o Builder do Ticket "<libera>" publica a proposta num PR rascunho
    Então a CLI mostra a Recuperação do Trabalho do Ticket "<perde>" em execução no <destino>, migrada do <anterior>
    Quando o Builder do Ticket "<perde>" entrega uma proposta
    E os Revisores do Ticket "<perde>" não apontam achados
    E o Builder do Ticket "<perde>" publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho do Ticket "<perde>" como Pronto para revisão humana
    Quando o desenvolvedor faz o merge do PR do Ticket "<perde>"
    Então a CLI mostra a limpeza do Trabalho do Ticket "<perde>" concluída no lambda e no daytona
    E a CLI mostra o Trabalho do Ticket "C" em execução no <anterior>

    Exemplos:
      | perde | libera | anterior | destino |
      | A     | B      | lambda   | daytona |
      | B     | A      | daytona  | lambda  |

  Cenário: Um quarto Trabalho espera um Slot enquanto os outros três ocupam o lambda, o daytona e o lizard
    Dado uma fábrica com um Slot no lambda, um Slot no daytona e um Slot no lizard
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    E um Ticket "C" no GitHub
    E um Ticket "D" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "A" em execução no lambda
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" em execução no daytona
    Quando o desenvolvedor marca o Ticket "C" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "C" em execução no lizard
    Quando o desenvolvedor marca o Ticket "D" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "D" esperando um Slot
    E a CLI mostra o Trabalho do Ticket "C" em execução no lizard

  Cenário: Numa instalação com lizard, a Recuperação volta ao adapter da Execução anterior quando há Slot livre nele
    Dado uma fábrica com um Slot no lambda, um Slot no daytona e um Slot no lizard
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    E um Ticket "C" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "A" em execução no lambda
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" em execução no daytona
    Quando o desenvolvedor marca o Ticket "C" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "C" em execução no lizard
    Quando o Builder do Ticket "A" entrega uma proposta
    E os Revisores do Ticket "A" não apontam achados
    E o Builder do Ticket "A" publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho do Ticket "A" como Pronto para revisão humana
    Quando o Sandbox do Builder do Ticket "C" morre
    Então a CLI mostra a Recuperação do Trabalho do Ticket "C" em execução no lizard, sem Migração

  Esquema do Cenário: Numa instalação com lizard, a Recuperação migra do <anterior> para o <destino> quando o <anterior> não tem Slot livre
    Dado uma fábrica com um Slot no lambda, um Slot no daytona e um Slot no lizard
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    E um Ticket "C" no GitHub
    E um Ticket "D" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "A" em execução no lambda
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" em execução no daytona
    Quando o desenvolvedor marca o Ticket "C" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "C" em execução no lizard
    Quando o desenvolvedor marca o Ticket "D" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "D" esperando um Slot
    Quando o Sandbox do Builder do Ticket "<perde>" morre
    Então a CLI mostra o Trabalho do Ticket "D" em execução no <anterior>
    Quando o Builder do Ticket "<libera>" entrega uma proposta
    E os Revisores do Ticket "<libera>" não apontam achados
    E o Builder do Ticket "<libera>" publica a proposta num PR rascunho
    Então a CLI mostra a Recuperação do Trabalho do Ticket "<perde>" em execução no <destino>, migrada do <anterior>
    Quando o Builder do Ticket "<perde>" entrega uma proposta
    E os Revisores do Ticket "<perde>" não apontam achados
    E o Builder do Ticket "<perde>" publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho do Ticket "<perde>" como Pronto para revisão humana
    Quando o desenvolvedor faz o merge do PR do Ticket "<perde>"
    Então a CLI mostra a limpeza do Trabalho do Ticket "<perde>" concluída no <anterior> e no <destino>
    E a CLI mostra o Trabalho do Ticket "D" em execução no <anterior>

    Exemplos:
      | perde | libera | anterior | destino |
      | A     | B      | lambda   | daytona |
      | B     | C      | daytona  | lizard  |
      | C     | A      | lizard   | lambda  |

  Cenário: Um lizard indisponível fecha só os seus Slots
    Dado uma fábrica com um Slot no lambda, um Slot no daytona e um Slot no lizard
    E o lizard não responde quando a fábrica começa
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    E um Ticket "C" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "A" em execução no lambda
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "B" em execução no daytona
    Quando o desenvolvedor marca o Ticket "C" como pronto para agente
    Então a CLI mostra o Trabalho do Ticket "C" esperando um Slot
    E a CLI mostra o Trabalho do Ticket "B" em execução no daytona
