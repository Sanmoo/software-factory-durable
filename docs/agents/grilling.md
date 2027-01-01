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

Antes de publicar uma spec ou tickets, e antes de pedir à pessoa a aprovação deles, rodar a skill `spec-review` sobre o
rascunho. Ela diz os revisores, o material de cada um e o que fazer com os achados, e os revisores recebem este arquivo
como as regras de planejamento do repositório. Eles são subagentes da sessão, não os Revisores da Factory. Sem a
skill instalada, parar e avisar a pessoa.
