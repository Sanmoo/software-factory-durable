# 0022. A conversa da fábrica tem uma regra de publicação só, e o estado de cada comentário fica no artefato

Status: aceita (spec de #668, 2026-12-09; implementação começa em #718).

**Contexto.** A fábrica conversa pelo Ticket e pelo PR do Trabalho com Perguntas, Avisos, Reivindicações, Relatos de incorporação, Relatos de entrega, respostas de orientação e Avisos de recusa de admissão. Cada tracker tinha o seu caminho. No GitHub, o estado de publicação ficava em cada artefato, com a regra do ticket 27: um envio incerto só é confirmado por uma descoberta, e nunca é repetido; uma Pergunta incerta sem cópia encontrada ficava em `unconfirmed` para sempre, e um comentário desistia depois de 5 falhas. No Jira, um documento durável próprio guardava os efeitos de comentário, donos copiavam o estado para o Trabalho, e o mesmo caso era reenviado com a mesma referência, sem nunca desistir. As duas regras divergiam sem motivo visível, e todo artefato ou política nova era escrito duas vezes.

**Decisão.** A conversa passa por um seam dentro da Control, ao lado do `TriagePublisher`, com uma regra de publicação única para os dois trackers.

- Um adapter por destinação (Ticket do GitHub, PR do GitHub, Card do Jira) só relata fatos (as cópias próprias de uma referência, exatas ou editadas; se a leitura foi completa; a espera pedida pelo tracker; o tamanho que o tracker aceita; o formato do conteúdo) e envia escritas. Uma regra pura decide o passo seguinte. Um envio só é confirmado por uma leitura, nunca pela resposta da escrita.
- Os estados são os mesmos nos dois trackers: `intended`, `attempting`, `uncertain`, `conflict`, `failed`, `published` e `withdrawn`.
- Depois de um envio incerto, uma cópia própria confirma, uma leitura incompleta não decide nada e uma leitura completa sem cópia permite reenviar com a **mesma referência**, depois da espera. Várias cópias, uma cópia editada ou uma leitura negada deixam o comentário em `conflict`, sem envio.
- Nenhum comentário devido é abandonado: a espera entre envios cresce, 0, 1, 3, 7 e depois 15 minutos. A espera pedida pelo tracker vale antes e não conta como falha. O limite de 5 falhas do GitHub deixa de existir.
- O estado de publicação de cada comentário fica no artefato que o publica. O documento de efeitos de comentário do Jira é aposentado.
- O formato de armazenamento 9 traz os estados novos, com migração explícita pelo `factory upgrade` (`factory-storage-8-to-9`). Os estados antigos são convertidos sem perda: `ambiguous` e o `unconfirmed` da Pergunta viram `uncertain`, e a referência, as falhas, a espera, o comentário e o código são mantidos. As tentativas de uma Pergunta viram a contagem de falhas (a espera do GitHub fora), e uma Pergunta que tinha desistido depois de 5 falhas volta a `failed` e é reenviada. Uma release anterior recusa o formato 9.

**Razão.** Uma regra só é escrita, testada e mudada num lugar, e o operador lê os mesmos estados qualquer que seja o tracker. Reenviar depois de uma leitura completa sem cópia aceita, no pior caso, uma cópia visual duplicada, nunca um segundo efeito lógico: a referência é a mesma, e a leitura seguinte vê as duas cópias e para em `conflict`. Já um comentário parado para sempre deixa o Trabalho esperando uma Pergunta que ninguém vê.

**Opções consideradas.**

- **Manter a regra do ticket 27 nos dois trackers.** Nunca duplica, mas deixa o comentário parado sem saída quando o envio incerto não criou nada, que é o caso comum de uma resposta perdida.
- **Manter um documento de efeitos neutro, como o do Jira, para os dois trackers.** Separa o estado do artefato que o publica, e os donos voltam a copiar um para o outro.

**Consequências.**

- No GitHub, a mudança é visível: um envio incerto sem cópia é reenviado, e um comentário recusado nunca desiste. Isso reverte a decisão do ticket 27 de nunca repetir um envio incerto.
- A retenção não esquece um Trabalho enquanto um comentário dele está em `attempting`, `uncertain`, `conflict` ou `failed`.
- Os artefatos entram no seam um a um, na mesma migração do formato 9. A Reivindicação do GitHub é o primeiro, e a Pergunta do GitHub vem em seguida. A Reivindicação do Jira vem com o adapter Jira, e a migração move cada efeito de comentário de Reivindicação de `factory.jira-comment` para a sua Reivindicação, com estado, tentativas, espera e diagnóstico.
- No GitHub, o Aviso (no Ticket ou no PR do Trabalho, de qualquer tracker), a resposta de orientação, o Relato de incorporação e o Aviso de recusa de admissão entram em seguida (#719). A destinação de um Relato pode ser o PR próprio do Trabalho, e o Aviso de recusa, que não tem Trabalho, guarda o estado no registro de recusas, que o formato 9 também converte (`factory.admission-refusal` v2).
- O contador de referências curtas (`Q-n`, `A-n`, `R-n`, `I-n`) sai de `factory.jira-comment` para a instalação e continua do valor que tinha. Um adapter que encabeça o comentário com a referência curta (o do Jira) a recebe no commit que começa o primeiro envio: um comentário retirado antes disso não gasta número.
- No Jira, um envio que não saiu por falta do arquivo do token conta como qualquer recusa e espera como ela; antes, era tentado de novo a cada passe sem contar.
- A Pergunta do Jira entra pelo seam como a do GitHub (#723): a referência `Q-n` é fixada antes do primeiro envio, e a leitura que confirma a cópia guarda o instante em que o Jira a criou, a partir do qual um comentário pode respondê-la. A migração move cada efeito de comentário de Pergunta de `factory.jira-comment` para a Pergunta que o nomeia (`factory.question` v3), com estado, tentativas, espera e diagnóstico, e mantém a referência e o instante de publicação.
