# 0028. A Retro propõe e a Triagem decide: Candidatos viram Tickets sem aprovação humana

Status: aceita (spec #952, 2026-12-13).

## Contexto

Quando um Work é difícil, a causa costuma estar no ambiente dos agentes: as instruções do repositório, os checks, a Declaração de ambiente ou as ferramentas da fábrica. A fábrica guarda os registros e as sessões de cada Work, mas nada os lê em conjunto, e a retenção os apaga 30 dias depois do merge. O Work seguinte encontra o mesmo obstáculo.

As sessões dos agentes ficam só no host e nunca foram montadas num guest. Elas trazem texto de terceiros: o Ticket, os comentários e o que o agente leu.

## Decisão

A fábrica faz uma **Retro** periódica por repositório. Um agente próprio, o Retrospector, lê os Works difíceis encerrados e registra Candidatos: mudanças de ambiente, cada uma com os Works e os momentos que a sustentam.

- **O ciclo não tem aprovação humana antes do PR.** Um Candidato do repositório vira um Ticket que a fábrica cria já com o Pedido de Triagem. O Triador decide: "pronto para agente" admite o Ticket e o Work nasce sozinho; "não será implementado" encerra a proposta. O único ato humano é o merge do PR.
- **As sessões saem do host para um ambiente isolado.** O Retrospector roda num Ambiente de Investigação, sem rede e sem credencial de tracker. Recebe as sessões, um índice de cada Work e o clone do repositório, tudo só para leitura. Ele só propõe: a fábrica valida cada Candidato e é ela quem publica.
- **O que é da fábrica não sai da Instalação sozinho.** Um Candidato para a fábrica fica no Relatório da Retro. O operador o lê e, se quiser, o encaminha ao mantenedor à mão.

## Alternativas recusadas

- **Caixa de sugestões durante a sessão** (a "agent suggestion box" do Technology Radar da Thoughtworks, novembro de 2026): o agente relata o obstáculo na hora em que o encontra. Daria um sinal que os registros não mostram, mas pede uma ferramenta nova em todos os papéis e um segundo agente para juntar relatos repetidos. A revisão periódica lê o que a fábrica já grava e junta as repetições por construção.
- **Aprovação humana antes da Triagem**: a fábrica criaria o Ticket sem label, e um desenvolvedor pediria a Triagem. Recusada porque o Triador já é um juiz separado do autor da proposta e o merge continua humano; um passo manual a mais deixaria as propostas paradas no tracker.
- **Relatório só de métricas, sem agente**: contar Correções, Perdas e custo é barato, mas não liga o sintoma à causa no repositório.
- **Rodar o Retrospector no host, sem isolamento**: recusada porque as sessões trazem texto de terceiros.

## Consequências

- **Injeção por texto de terceiros.** Um texto malicioso num Ticket pode chegar a uma sessão, virar Candidato e ser admitido. Seguram isso o ambiente sem rede, a validação de cada Candidato, o teto de Tickets por Retro, o Triador e o merge humano. É um risco aceito, não eliminado.
- **Falsos positivos custam Triagens e Works.** O teto de Tickets por Retro e por repositório limita esse custo.
- **A Retro depende da Triagem.** Um repositório sem Ticket source com Triagem ligada não recebe Tickets de Retro.
- **O Retrospector não vê o tracker.** Tudo o que ele sabe de propostas anteriores é o que a fábrica lhe entrega, e um PR aberto por uma pessoa pode duplicar uma proposta dele.
