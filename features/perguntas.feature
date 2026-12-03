# language: pt
Funcionalidade: Perguntas duráveis e retomada
  O Builder pode parar para perguntar. A Pergunta fica no Ticket, o Trabalho espera sem ocupar Slot
  e volta quando uma pessoa reconhecida pela instalação responde.

  Cenário: O Builder pergunta, o desenvolvedor responde no Ticket e o Trabalho é retomado
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder pergunta "Qual banco de dados usar?" e para
    Então o Ticket recebe um comentário com a Pergunta
    E a CLI mostra o Trabalho aguardando resposta, sem ocupar Slot
    Quando o desenvolvedor responde "PostgreSQL" no Ticket
    E o Builder recebe a resposta "PostgreSQL" e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O operador responde pela CLI
    Dado um Trabalho aguardando a resposta da Pergunta "Qual banco de dados usar?"
    Quando o operador responde "PostgreSQL" pela CLI
    E o Builder recebe a resposta "PostgreSQL" e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: A resposta de uma conta que a instalação não reconhece não retoma o Trabalho
    Dado um Trabalho aguardando a resposta da Pergunta "Qual banco de dados usar?"
    Quando outra pessoa responde "PostgreSQL" no Ticket
    Então a CLI continua mostrando o Trabalho aguardando resposta
    E a CLI mostra a resposta como ignorada

  Cenário: A Pergunta e a resposta num Ticket do Jira
    Dado um Ticket no Jira
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder pergunta "Qual banco de dados usar?" e para
    Então o Ticket recebe um comentário com a Pergunta
    Quando o desenvolvedor responde "PostgreSQL" no Ticket
    E o Builder recebe a resposta "PostgreSQL" e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
