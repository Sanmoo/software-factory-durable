# 0017. A Declaração de ambiente segue a base de cada Execução

Status: aceita (2026-12-06).

**Contexto.** A Declaração de ambiente de um Trabalho era lida na admissão e fixada (`environment-pinned:<commit>:<sha256>`); nenhuma Execução a relia. Um Trabalho que esperava uma Dependência podia começar dias depois, com um checkout do `main` novo e um guest montado com a declaração antiga. É justamente a Dependência que costuma mudar o ambiente. O checkout trazia o `.factory/` novo, e o guest não tinha nada do que ele declarava.

A fixação tinha uma razão de desenho que vale guardar: uma Recuperação ou uma retomada continua o trabalho de uma Execução anterior. Se a declaração dela mudasse a cada Recuperação, o mesmo trabalho poderia rodar em ambientes diferentes sem que o checkout mudasse. Com isso se perde a reprodutibilidade entre Recuperações.

**Decisão.** A regra passa de "fixa para sempre" a "fixa por Execução, refixa quando a base muda".

- Antes de cada preparação (primeira Execução, Recuperação, retomada), a fábrica lê a declaração no commit da base em que o checkout daquela Execução é montado e a registra no Trabalho. Esse commit é a ponta da base para uma primeira Execução e para um Trabalho que recomeça da base. Para uma Execução que continua a branch do Trabalho, é a base em que o Trabalho começou, a mesma da revisão.
- Um checkout que parte da base parte exatamente do commit em que a declaração foi lida. A declaração e o checkout nunca divergem.
- Enquanto um Trabalho espera, o polling relê a declaração da base do próximo checkout, e o `factory show` mostra a que está em vigor. Uma troca fica no histórico, com commit e sha256 antes e depois.
- Uma declaração nova ausente ou inválida gera o Bloqueio de ambiente de sempre, e uma leitura que não conclui não inicia a Execução. Nunca há volta à declaração fixada antes.
- Uma mudança do `.factory/` feita na própria branch do Trabalho nunca define o guest: o conteúdo escrito pelo agente não decide o seu próprio ambiente.

**Razão.** A reprodutibilidade entre Recuperações continua valendo, porque uma Recuperação que continua a branch mantém a base e, com ela, a declaração. O que muda é que a base em vigor passa a ser a do checkout de cada Execução, e não a do dia da admissão.

**Consequência.** Cada preparação lê a declaração de novo quando a base do checkout não é a da declaração fixada; uma leitura indisponível adia a Execução em vez de usar a antiga. Uma Recuperação de uma branch que nunca chegou ao `origin` recomeça da base em que o Trabalho começou, não da ponta atual. Um Trabalho que já começou só recebe uma declaração nova da base quando recomeça dela.
