# 0011. Uma instalação combina adapters de Sandbox, e a branch é a fonte da verdade do trabalho em andamento

Status: aceita (grilling sobre #254, 2026-12-05). Substitui a decisão V2-01 da spec v2 (`.scratch/software-factory-v2/spec.md`) e aplica V2-04 por adapter. Emendada pela [ADR 0017](0017-gondolin-removed-lambda-only-adapter.md) (#549, 2026-12-06): o Gondolin saiu e o `lambda` é o único adapter, o filtro por capacidade e o impedimento de V2-04 saíram, e a combinação de adapters espera o Daytona.

**Contexto.** V2-01 fixou um único adapter de Sandbox por instalação, sem Slots por adapter nem política híbrida. Isso impede somar capacidades de providers diferentes, por exemplo 2 Slots no Gondolin e 2 no Lambda.

**Decisão.**

- A configuração lista os adapters em `sandboxes`, cada um com o seu `concurrency` (obrigatório) e o seu perfil. Cada tipo de adapter aparece no máximo uma vez. A forma antiga (objeto `sandbox` e `concurrency` no topo) é recusada com diagnóstico, sem conversão.
- Um Trabalho novo começa no primeiro adapter da lista com Slot livre. Toda Execution seguinte volta ao adapter da anterior se houver Slot lá; se não houver, migra para qualquer adapter com Slot livre, sem esperar.
- As capacidades exigidas por um Trabalho filtram em quais adapters ele pode rodar, mas não ordenam a escolha. Sem adapter elegível, o Trabalho tem o impedimento de V2-04.
- Todo adapter preserva o trabalho em andamento na branch ao fim de cada Execution e começa a próxima a partir dela, inclusive o Gondolin. O disco que um adapter preserva é cache, não o trabalho.
- A Execution registra o adapter em que roda no mesmo commit da reserva do Slot. Esse registro é a única fonte para rotear as operações do Sandbox, recuperar e escolher a preferência.

**Razão.** Fazer a branch ser a fonte da verdade em todos os adapters torna a Migração uma regra só, nos dois sentidos, e evita que um Trabalho que volta a um adapter reaproveite um disco desatualizado. Migrar em vez de esperar troca um cold start por tempo de fila. Manter uma só forma de configuração evita sustentar duas.

**Opções consideradas.**

- **Amarrar o Trabalho ao adapter da primeira Execution.** Preserva o disco, mas faz o Trabalho esperar com Slot livre em outro adapter.
- **Push do WIP só em instalações com mais de um adapter.** Não muda nada para quem tem um adapter, mas mantém dois caminhos no Gondolin.
- **`concurrency` do topo como padrão ou teto de cada adapter.** Esconde quantos Slots a instalação tem.

**Consequências.**

- Uma Migração custa o cold start no destino: dependências, imagens e caches preparados de novo.
- Os ambientes deixados num adapter depois de uma Migração ficam como cache até o cleanup do Trabalho, que passa por todos os adapters.
- Um adapter indisponível fecha só os Slots dele. Um adapter retirado da configuração com boot vivo impede a instalação de subir.
- Atualizar o formato durável exige a fábrica sem Slot ocupado, porque as Executions anteriores não registram adapter.
