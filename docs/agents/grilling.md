# Sessões de grilling

Vale para toda sessão de grilling deste repositório, seja qual for a skill que a começou. As regras abaixo já foram
decididas (#1255): aplicar direto, sem perguntar de novo à pessoa se ela as prefere. O que a sessão deixa no tracker
está em [Fim de uma sessão de grilling](../../AGENTS.md#fim-de-uma-sessão-de-grilling).

## Planejar fundo antes de dividir

O leitor de um ticket é o modelo menos capaz que o Builder usa na Factory. Ele recebe a spec e o ticket, e nada da
conversa. O raciocínio caro fica na sessão; o Builder recebe um problema delimitado.

- **A sessão decide** tudo o que é de produto e de arquitetura. O ticket fixa o comportamento e os contratos; o Builder
  escolhe a forma no código.
- **Custo de implementação.** Em cada recomendação de produto ou arquitetura, comparar o benefício para o usuário com
  o custo de implementar, testar e manter. Apresentar a alternativa mais simples que atende à necessidade, explicitar
  seus limites e justificar a complexidade adicional. Se a incerteza sobre o custo puder mudar a decisão, investigar
  antes de recomendar. Não exigir estimativas numéricas sem fundamento. Preservar a segurança e a integridade dos dados.
- **A spec diz** as responsabilidades, os contratos e as invariantes, e traz uma tabela de decisão quando a reação muda
  por caso. Ela responde aos cenários que se aplicam: falha, concorrência, reinício do controlador, mudança da
  Definição da fábrica no meio do caminho, registro gravado antes da mudança.
- **Cada ticket diz** o comportamento de hoje e o esperado, as decisões já tomadas, o precedente no código a
  reaproveitar, o que preservar e o que fica fora. Os critérios de aceitação trazem cenários concretos, com valores,
  horários e a ordem dos eventos.
- **Dividir vem depois de detalhar.** O teste de cada ticket: um Builder o implementa numa janela de contexto nova, sem
  tomar decisão de produto ou de arquitetura? Se falta uma decisão, detalhar o plano. Se sobra volume de contexto ou
  há mecanismos independentes, dividir o ticket. O número de tickets sai desse teste.

## Revisão adversarial

Roda uma vez por sessão, sobre o artefato mais completo que ela produz, antes de pedir à pessoa a confirmação ou a
aprovação de publicação: a spec e os tickets com as arestas de bloqueio, ou as decisões consolidadas quando a sessão
termina só com elas.

1. **Rascunhar** o artefato num diretório temporário, fora do repositório.
2. **Lançar dois revisores em paralelo**, cada um num subagente com contexto novo e só de leitura. Eles são subagentes
   da sessão, não os Revisores da Factory.
   - **Desenho** tenta provar que a solução não funciona ou não resolve o pedido: contradição entre decisões, premissa
     que o código desmente, cenário de falha sem resposta, ADR, invariante ou contrato violado, requisito do pedido
     que ficou de fora. Aponta requisitos de custo desproporcional ao benefício e propõe alternativas mais simples.
   - **Implementabilidade** lê como o Builder que vai implementar: decisão que sobrou para o Builder, critério ambíguo
     ou sem como verificar, aresta de bloqueio que falta ou sobra, ticket que não cabe numa janela de contexto,
     entrega intermediária que deixa a fábrica inconsistente, lacuna entre tickets. Uma informação que só existe na
     conversa é um achado.

   | Material                       | Desenho | Implementabilidade |
   | ------------------------------ | :-----: | :----------------: |
   | Pedido original                |   sim   |        sim         |
   | Decisões humanas consolidadas  |   sim   |        não         |
   | Rascunho da spec e dos tickets |   sim   |        sim         |
   | Código e documentação          |   sim   |        sim         |
   | Histórico da conversa          |   não   |        não         |
   | Relatório do outro revisor     |   não   |        não         |

   Cada achado traz o problema, a evidência (a frase do rascunho ou o trecho de código), um cenário concreto, a menor
   correção e se pede decisão humana. "Sem achados" é uma resposta válida.

3. **Tratar cada achado**, depois de conferi-lo no código ou no rascunho. Quem conduz a sessão responde pelo plano; um
   revisor desafia, e uma decisão humana só muda por outra decisão humana.

   | Achado                                    | Tratamento                              |
   | ----------------------------------------- | --------------------------------------- |
   | Erro factual                              | Corrigir                                |
   | Decisão já tomada que faltou no texto     | Completar o texto                       |
   | Critério de aceitação insuficiente        | Melhorar o critério                     |
   | Decisão nova de produto ou de arquitetura | Levar à pessoa, como rodada de grilling |
   | Sugestão sem benefício demonstrado        | Descartar, com o motivo                 |
   | Aumento de escopo                         | Só entra com aprovação da pessoa        |

4. **Verificar**, só quando a primeira rodada mudou o desenho, os contratos ou a divisão: os mesmos dois eixos, em
   contexto novo, conferem três coisas e mais nada. Os achados foram resolvidos? As correções criaram contradição ou
   lacuna? As decisões humanas novas entraram certas? Uma decisão aprovada só reabre com evidência nova.
5. **Encerrar.** Depois da verificação não há outra rodada. O que sobrar vai para a pessoa no pedido de aprovação, e
   nada é publicado com um bloqueador conhecido.

### Modelos dos revisores

Na revisão e na verificação, usar estes modelos fixos, independentemente do Builder ou do modelo da sessão:

- **Desenho:** `claude-opus-5-6`, nível `high`.
- **Implementabilidade:** `claude-sonnet-5-6`, nível `high`.
- **Modelo pedido indisponível:** parar e relatar à pessoa. Ela decide como a sessão continua.
