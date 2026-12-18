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

Uma spec (issue-mãe com sub-issues) não recebe label de triagem depois de triada: fica só com `bug` ou
`enhancement`. `ready-for-agent` vai só para as sub-issues.

## Labels da Factory

As labels que fazem a Factory agir têm o prefixo `factory:`, para que a triagem do tracker de
desenvolvimento não admita nem peça triagem na Factory por engano.

| Label | Campo da configuração da Factory | Efeito |
| --- | --- | --- |
| `factory:ready-for-agent` | `repositories[].label` | Admite o Ticket |
| `factory:needs-triage` | `triage.needsTriage` da fonte | Pede uma Triage |

`needs-info`, `ready-for-human` e `wontfix` não ganham prefixo: só descrevem estado, e uma Triage da
Factory os publica com o mesmo significado da tabela acima. Neste repositório, a instalação da Factory
configura `repositories[].label` com `factory:ready-for-agent`; é essa a label de admissão dos Tickets
delegados a ela. Enquanto a instalação não apontar para este repositório, as labels `factory:` não fazem
nada.

Uma issue tem `ready-for-agent` ou `factory:ready-for-agent`, nunca as duas: com as duas, um agente do
tracker de desenvolvimento e a Factory podem trabalhar no mesmo ticket ao mesmo tempo. Delegar à Factory
é trocar `ready-for-agent` por `factory:ready-for-agent`; tirar da Factory é a troca inversa.

Estados que antes ficavam na linha `Status:` do tracker local: `claimed` virou assignee, e `resolved`
virou issue fechada. `bug` e `enhancement` continuam disponíveis como categoria, fora da triagem.
