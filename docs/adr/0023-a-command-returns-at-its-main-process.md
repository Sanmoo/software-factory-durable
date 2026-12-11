# 0023. Um comando volta quando o processo principal termina, e o único teto é a vida do ambiente

Status: aceita (ticket #788, 2026-12-11).

**Contexto.** Um comando `bash` do Builder que subia um processo em segundo plano não devolvia resultado no adapter Lambda. O processo principal terminava, mas o processo em segundo plano herdava o descritor de saída e o canal só fechava quando todos os escritores fechavam; sem um `timeout` declarado, nada interrompia a chamada. A sessão do Builder ficava parada esperando um resultado que já existia — 1h50 no caso real registrado no ticket, até o Operador encerrar a conexão à mão —, e a fábrica devolvia `BASH_RESULT_INDETERMINATE` com o servidor no ar o tempo todo. O redirecionamento de saída vale só para o programa, não para o subshell criado pelo `&`, e o modelo não tem como perceber a diferença.

**Decisão.**

- O script fixo que o Host escreve para o guest deixa de `exec`ar o programa: ele roda o comando, espera o término e escreve no stdout um trailer de **uma só escrita**, com o identificador da chamada e o código de saída. Uma escrita pequena é atômica no pipe, então um processo em segundo plano que continua escrevendo não a corrompe.
- O dono do canal varre o fluxo procurando o trailer — guardando o resto do chunk anterior, porque ele pode chegar partido entre dois chunks — e o retira **antes** do record, do truncamento e da saída que o modelo lê. Ao encontrá-lo, resolve o resultado como um término com aquele código, sem esperar o fechamento da conexão.
- Uma chamada resolvida deixa de ser chamada em curso: sai do registro de interrupts no momento em que o trailer a resolve, não no fechamento da conexão. É o que impede a rotação de interromper uma conexão cuja chamada já voltou — encerrar ali daria EPIPE ao processo de fundo.
- A conexão que sobra fica viva: depois do resultado, os bytes que continuam chegando são lidos e descartados, e ela morre quando o último escritor sai ou quando o boot termina, porque o `close()` do boot aborta toda conexão aberta. Não há prazo próprio para essa conexão.
- **Nenhum limite padrão.** O relógio do boot (`marginAtMs`, `interruptAtMs`, `endAtMs`) já interrompe a chamada em curso e devolve um Efeito incerto contido na chamada, e a invocação continua: a vida do ambiente é o único teto de um comando que não declara `timeout`. Nenhuma constante e nenhuma configuração entram, e o schema de `timeout` fica como está.
- O `timeout` é do Builder, declarado na chamada. Um valor maior que o que resta do ambiente não é recusado nem truncado: o ambiente corta de qualquer forma, e recusar transformaria uma declaração inofensiva em erro. `BASH_TIMEOUT_TERMINATED` continua sendo o resultado de um `timeout` declarado que vence, com o grupo de processos encerrado por `end-call`.
- Nenhuma mudança de imagem ou de artefato do guest: o texto do script é do Host, e o guest continua com `sshd` puro e os mesmos programas fixos. Os dois Sandbox adapters (`lambda` e `daytona`) são cobertos pelo mesmo canal, sem código por adapter.

**Razão.** O processo em segundo plano continua rodando e continua podendo escrever na saída herdada; o que muda é que o Host deixa de esperar por ele para conhecer o fim do comando. A tolerância que já existia para o resto da saída depois do fim do processo principal passa a valer, e o trabalho do comando volta no mesmo instante em que ele termina. Um teto padrão teria custado uma constante e uma configuração para cortar comandos legítimos, quando a vida do ambiente já corta a chamada com um Efeito incerto e sem matar a invocação.

**Alternativas descartadas.**

- **Encerrar a conexão quando o processo principal termina.** Mata o processo de fundo por EPIPE/SIGPIPE no primeiro registro que ele escrever, justamente o que o Builder quer manter vivo.
- **Uma bomba de saída no guest**, que copie a saída para outro descritor e feche a captura no fim do processo principal: exige um binário novo no guest e reintroduz o sinal de fim de comando que o trailer evita.
- **Um servidor de execução próprio no guest:** muda a decisão de não ter um (ticket 04 da spec) e exige republicar a imagem do guest.
- **Um limite padrão por chamada:** mudaria o contrato do `bash` em todos os adapters e cortaria builds e suítes longas por um número que o Builder não pediu.

**Riscos residuais.**

- O comportamento de um `sshd` real com um processo segurando o descritor nunca foi provado em guest real.
- O custo de dois processos ociosos no Host (`ssh` e `websocat`) por conexão viva não foi medido. Se incomodar, a resposta é encurtar a vida do boot, não encerrar a conexão.
- A saída de erro de um programa fixo do guest chega ao canal no fim da conexão, então uma chamada que voltou pelo trailer não a lê. O comando do Builder não muda, porque o prelude do guest junta a saída de erro na captura; nos programas de leitura e escrita, o código de saída continua sendo a resposta.
