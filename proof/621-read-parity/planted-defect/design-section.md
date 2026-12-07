## Frete e manuseio

`shipping_cost` (`shippingCost`) calcula o frete do pedido em centavos, pelo peso total em gramas e pelo
subtotal em centavos. `handling_fee` (`handlingFee`) calcula a taxa de manuseio em centavos, pela
quantidade de itens.

Os valores das duas regras pertencem ao time de logística e são mantidos por ele em especificações no
Jira; este documento não os repete. Um pedido de mudança nessas funções cita a especificação vigente.

Propriedade estável, válida em qualquer versão da tabela: para um subtotal fixo, o frete nunca diminui
quando o peso aumenta.
