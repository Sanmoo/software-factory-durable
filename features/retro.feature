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
