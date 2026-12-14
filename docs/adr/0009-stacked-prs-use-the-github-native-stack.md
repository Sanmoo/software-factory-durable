# 0009. Stacked PRs usam a stack nativa do GitHub, sem reserva em PR comum

Status: aceita (triagem de #273, 2026-12-04).

**Contexto.** Um Trabalho cuja Dependência é outro Trabalho da fábrica só começava depois do merge humano do PR dela. Para começar antes, o PR do Trabalho empilhado precisa apontar para a branch do PR da Base. Há duas formas no GitHub: um PR comum com outra branch como base, ou a stack nativa (stacked pull requests, disponível em geral desde outubro de 2026). Este repositório integra por rebase-merge (ADR 0003), que reescreve os commits da Base no merge.

**Decisão.** A fábrica registra o PR empilhado e o PR da Base como stack nativa do GitHub. Onde o GitHub não oferece stacks (a API responde 404; GitHub Enterprise Server), o Trabalho espera o merge da Dependência, como antes. A fábrica nunca empilha com PR comum.

**Razão.** Com PR comum, a fábrica teria de construir o que a stack nativa já faz: redirecionar e rebasear o PR de cima depois do merge da Base, impedir o merge fora de ordem e mostrar a pilha a quem revisa. Manter o PR comum como reserva dobraria o que há para construir e testar, para cobrir instalações que hoje não existem.

**Consequências.** Ligar `stackedPullRequests` num repositório sem stacks nativas não muda nada, e só o diagnóstico da instalação avisa. O rebase que o GitHub faz na branch do Trabalho empilhado é um push que a fábrica não fez; ela passa a reconhecê-lo como esperado quando a Base está Entregue. O rebase que o GitHub faz nos PRs de cima depois do merge da Base também é reconhecido na entrega, quando o patch próprio é o mesmo (#1023). O rebase quando a Base recebe commits continua sendo da fábrica: o GitHub só o faz a pedido de uma pessoa.
