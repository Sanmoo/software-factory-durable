# Triage labels

O estado de triagem é uma label da issue no GitHub. Cada issue aberta tem no máximo uma delas.

| Papel | Label | Significado |
| --- | --- | --- |
| needs-triage | `needs-triage` | Precisa de avaliação |
| needs-info | `needs-info` | Precisa de esclarecimentos |
| ready-for-agent | `ready-for-agent` | Especificado para implementação por agente |
| ready-for-human | `ready-for-human` | Requer implementação humana |
| wontfix | `wontfix` | Não será implementado |

Quando uma skill pedir uma label de triagem, usar a label correspondente desta tabela.

## Labels da Factory

As labels que fazem a Factory agir têm o prefixo `factory:`, para que a triagem do tracker de
desenvolvimento não admita nem peça triagem na Factory por engano.

| Label | Campo da configuração da Factory | Efeito |
| --- | --- | --- |
| `factory:ready-for-agent` | `repositories[].label` | Admite o Ticket |
| `factory:needs-triage` | `triage.needsTriage` da fonte | Pede uma Triage |

`needs-info`, `ready-for-human` e `wontfix` não ganham prefixo: só descrevem estado, e uma Triage da
Factory os publica com o mesmo significado da tabela acima. Enquanto a Factory não estiver configurada
para este repositório, as labels `factory:` não fazem nada.

Estados que antes ficavam na linha `Status:` do tracker local: `claimed` virou assignee, e `resolved`
virou issue fechada. `bug` e `enhancement` continuam disponíveis como categoria, fora da triagem.
