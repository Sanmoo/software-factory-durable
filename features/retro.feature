# language: pt
Funcionalidade: Retro
  Uma Retro avalia os Works difíceis encerrados de um repositório e registra Candidatos: mudanças no
  ambiente em que os agentes trabalham, nunca no código do produto. O Retrospector investiga num
  Ambiente de Investigação, com o índice de cada Work e o clone do repositório só para leitura, e a
  CLI mostra o resultado que ele registra. Nada é publicado aqui.

  Cenário: O Retrospector registra um Candidato e a CLI mostra a Retro concluída
    Dado a Retro está ligada
    E um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder pergunta "Qual banco de dados usar?" e para
    Quando o desenvolvedor responde "PostgreSQL" no Ticket
    E o Builder recebe a resposta "PostgreSQL" e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Quando o desenvolvedor faz o merge do PR
    Então a CLI mostra o Trabalho como Entregue
    E a CLI mostra a Retro em investigação
    E a Retro em curso não ocupa Slot nem Capacidade de Triagem
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato

  Cenário: A Retro vence pelo relógio manual e a seguinte espera o período
    Dado a Retro está ligada
    E um Trabalho cancelado porque o desenvolvedor tirou a label do Ticket
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector termina sem registrar resultado
    Então a CLI mostra no status a última Retro falha, com o código "RETRO_RESULT_NOT_RECORDED", e a próxima em 7 dias
    E a CLI continua sem mostrar outra Retro em investigação
    Quando passam 7 dias
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato
    E a CLI mostra no status a última Retro concluída, e a próxima em 7 dias

  Cenário: O comando manual roda a Retro antes do vencimento
    Dado a Retro está ligada
    E um Trabalho cancelado porque o desenvolvedor tirou a label do Ticket
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector termina sem registrar resultado
    Então a CLI mostra no status a última Retro falha, com o código "RETRO_RESULT_NOT_RECORDED", e a próxima em 7 dias
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato

  Cenário: Um Work já tratado não gasta vaga de investigação
    Dado a Retro está ligada
    E uma instalação com uma vaga de investigação por Retro
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    Quando o operador pausa a fábrica pela CLI
    E o desenvolvedor tira a label do Ticket "A"
    Então a CLI mostra o Trabalho do Ticket "A" como Cancelado
    E o desenvolvedor tira a label do Ticket "B"
    Então a CLI mostra o Trabalho do Ticket "B" como Cancelado
    E a CLI mostra a Retro do repositório em espera na fila
    Quando o operador retoma a fábrica pela CLI
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector marca o Work do Ticket "A" como já tratado e investiga o Work do Ticket "B"
    Então a CLI mostra a Retro concluída com o Work do Ticket "A" já tratado e o do Ticket "B" investigado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro concluída sem Work entregue

  Cenário: O Work não alcançado volta na Retro seguinte
    Dado a Retro está ligada
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    Quando o operador pausa a fábrica pela CLI
    E o desenvolvedor tira a label do Ticket "A"
    Então a CLI mostra o Trabalho do Ticket "A" como Cancelado
    E o desenvolvedor tira a label do Ticket "B"
    Então a CLI mostra o Trabalho do Ticket "B" como Cancelado
    E a CLI mostra a Retro do repositório em espera na fila
    Quando o operador retoma a fábrica pela CLI
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector não alcança o Work do Ticket "A" e investiga o Work do Ticket "B"
    Então a CLI mostra a Retro concluída com o Work do Ticket "A" não alcançado e o do Ticket "B" investigado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação só com o Work do Ticket "A"
    Quando o Retrospector investiga o Work entregue
    Então a CLI mostra a Retro concluída com o Work investigado

  Cenário: A pausa segura a fila da Retro
    Dado a Retro está ligada
    E um Trabalho em execução
    Quando o operador pausa a fábrica pela CLI
    E o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado, sem Execução em curso
    E a CLI mostra a Retro do repositório em espera na fila
    E a CLI continua sem mostrar a Retro em investigação
    Quando o operador retoma a fábrica pela CLI
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato
