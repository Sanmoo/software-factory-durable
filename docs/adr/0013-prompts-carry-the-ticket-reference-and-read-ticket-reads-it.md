# 0013. O prompt carrega a referência do Ticket e um resumo, e o Builder e os Revisores o leem inteiro pela ferramenta `read_ticket`

Status: aceita (2026-12-06, #450).

**Contexto.** Os prompts do Builder levavam o texto inteiro do Ticket, com os comentários, e o orçamento de um prompt é de 15 000 bytes (`promptBudgetBytes`). Um Ticket de cerca de 10,5 KB, com a spec que a Triagem gerou num comentário, coube na primeira Execução e não coube na Recuperação, que soma ao Ticket o contexto da Execução substituída. A Recuperação nunca começou (`PROMPT_TOO_LARGE`), e a fábrica pediu ao desenvolvedor que encurtasse o Ticket: o tamanho do Ticket decidia se a fábrica conseguia se recuperar justamente quando algo já tinha dado errado. O Jira ainda tinha a regra contrária, com a descrição do Card limitada a 8 000 caracteres para caber no prompt. Os Revisores recebiam o texto do Ticket do mesmo jeito, e o `bash` deles roda sem token do GitHub, por desenho.

**Decisão.**

- O prompt do Builder e o dos Revisores, em todo modo de ativação (primeira, substituta, Recuperação, continuação, Reparo), levam do Ticket só a **referência** (repositório e número, ou chave do Card, com a URL) e um **resumo** de até 1500 bytes (`ticketSummaryBytes`): o título e o começo do corpo, citados como dado. Nenhum prompt traz o texto integral nem os comentários, e o tamanho do Ticket deixa de levar a `PROMPT_TOO_LARGE`. O impedimento continua para o que a fábrica ainda injeta e não controla: as respostas às Perguntas, as mudanças de escopo e o contexto do Trabalho.
- Uma ferramenta da fábrica, `read_ticket`, só de leitura, entrega o Ticket inteiro, comentários inclusive, ao Builder e aos dois Revisores, nos dois Harnesses e nos dois trackers. Ela lê pelo Host: o worker pergunta ao dono do boot, que repassa ao controlador pelo mesmo canal que já leva as Perguntas. Nenhuma credencial de tracker entra no guest, e o Revisor continua sem token do GitHub.
- A ferramenta responde com o texto que o controlador guardou com a requisição da Execução. Os comentários, e o título e o corpo de uma issue do GitHub, são os que ele leu com a **primeira Execução** do Trabalho (a versão v1 do Ticket), os mesmos em toda Execução: uma edição ou um comentário posterior nunca entra, e um comentário posterior não é mudança de escopo. O resumo e a descrição de um Card do Jira ele lê de novo quando cada Execução começa, como já lia. Um Trabalho que começou antes desta entrega recebe uma resposta que diz isso, nunca uma resposta vazia.
- O texto vem em **páginas** de 24 000 bytes, e cada página diz de onde começa a seguinte. O Claude Code grava num arquivo, fora da vista do modelo, o resultado de ferramenta acima de cerca de 50 000 caracteres, e o frame do protocolo do dono do boot tem 64 KiB.
- Os limites do texto guardado sobem de 8 000 para 32 000 caracteres (o corpo de uma issue e a descrição de um Card), ao lado dos 32 000 bytes de comentários, para que a leitura entregue o Ticket de verdade e não só o começo dele. O que passa disso é cortado e a leitura diz que cortou.
- O Builder de um Ticket do GitHub também pode ler a issue com o `gh`, pela credencial `builder-start`, que já pede `issues: read`, num repositório privado inclusive. Só vale como Ticket o que a ferramenta entrega: os comentários da fábrica e de quem tem permissão de escrita.
- O skill pack passa a dizer ao Builder que leia o Ticket completo com a ferramenta antes de qualquer coisa, e deixa de dizer que ele não tem acesso ao Jira. O Revisor recebe a mesma instrução no prompt.

**Razão.** O tamanho que a fábrica mesma impõe ao prompt é um limite dela, não uma propriedade do Ticket do desenvolvedor, e deve caber no que a fábrica escreve. O texto do Ticket é dado de terceiros: lê-lo por uma ferramenta, como o Triador já lê Cards, mantém a credencial do tracker fora do guest e dá aos Revisores o único caminho que o desenho deles permite. Guardar o texto com a requisição da Execução, e não ler o tracker a cada chamada da ferramenta, preserva o que a fábrica já garantia (a versão v1 dos comentários e da issue do GitHub, e o Card do Jira lido quando cada Execução começa) e faz as chamadas de uma Execução lerem o mesmo Ticket.

**Opções consideradas.**

- **Subir `promptBudgetBytes`.** Adia o problema: um Ticket mais longo ou um contexto de Recuperação maior o traz de volta, e o prompt fica maior para todos.
- **Resumir o Ticket com um modelo.** Gasta uma chamada, perde a fidelidade justamente no texto que o Builder precisa seguir e não resolve o prompt dos Revisores.
- **Dar `gh` aos Revisores.** O `bash` do Revisor roda sem token por desenho, e dar um token ao Revisor amplia o acesso dele.
- **Ler o tracker pela ferramenta a cada chamada.** Mostra ao Builder e aos Revisores a edição e os comentários posteriores, que a fábrica já tratava como fora da v1 do Ticket, e dá a cada chamada de uma mesma Execução um texto que pode ser outro.

**Consequências.**

- O prompt de uma Execução já não varia com o tamanho do Ticket. A primeira Execução e a Recuperação de um Ticket de 10 KB ou mais, no GitHub e no Jira, começam, e um cenário E2E cobre a Recuperação de um Ticket longo.
- O Builder salva o que leu como a versão preservada do pedido (skill pack `factory-skills-v18`); o Revisor de Spec confere o Ticket pela ferramenta, que prevalece onde a cópia preservada diverge dela.
- Uma sessão do Builder preservada antes desta entrega não tem a ferramenta, e o conjunto de ferramentas faz parte do perfil que a continuação compara. Ela não é continuada: a Execução seguinte começa numa sessão nova (`SESSION_INCOMPATIBLE`), com o contexto recuperável do Trabalho, como em qualquer outra mudança de ferramentas.
- O Builder e os Revisores pagam uma chamada de ferramenta a mais por sessão, e uma por página de um Ticket longo.
