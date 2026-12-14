# language: pt
Funcionalidade: Retro
  Uma Retro avalia os Works difíceis encerrados de um repositório e registra Candidatos: mudanças no
  ambiente em que os agentes trabalham, nunca no código do produto. O Retrospector investiga num
  Ambiente de Investigação, com o índice de cada Work e o clone do repositório só para leitura, e a
  CLI mostra o resultado que ele registra. Nada é publicado aqui.

  Cenário: O Retrospector registra um Candidato e a CLI mostra a Retro concluída
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder pergunta "Qual banco de dados usar?" e para
    Quando o desenvolvedor responde "PostgreSQL" no Ticket
    E o Builder recebe a resposta "PostgreSQL" e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Quando o desenvolvedor faz o merge do PR
    Então a CLI mostra o Trabalho como Entregue
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato

  Cenário: Um Work já tratado não gasta vaga de investigação
    Dado uma instalação com uma vaga de investigação por Retro
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "A"
    E o desenvolvedor tira a label do Ticket "A"
    Então a CLI mostra o Trabalho do Ticket "A" como Cancelado
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    E o desenvolvedor tira a label do Ticket "B"
    Então a CLI mostra o Trabalho do Ticket "B" como Cancelado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector marca o Work do Ticket "A" como já tratado e investiga o Work do Ticket "B"
    Então a CLI mostra a Retro concluída com o Work do Ticket "A" já tratado e o do Ticket "B" investigado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro concluída sem Work entregue

  Cenário: O Work não alcançado volta na Retro seguinte
    Dado um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "A"
    E o desenvolvedor tira a label do Ticket "A"
    Então a CLI mostra o Trabalho do Ticket "A" como Cancelado
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    E o desenvolvedor tira a label do Ticket "B"
    Então a CLI mostra o Trabalho do Ticket "B" como Cancelado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector não alcança o Work do Ticket "A" e investiga o Work do Ticket "B"
    Então a CLI mostra a Retro concluída com o Work do Ticket "A" não alcançado e o do Ticket "B" investigado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação só com o Work do Ticket "A"
    Quando o Retrospector investiga o Work entregue
    Então a CLI mostra a Retro concluída com o Work investigado
