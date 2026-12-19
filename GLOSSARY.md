# Software Factory

Fábrica local que transforma tickets autorizados em PRs revisáveis, com agentes, controle durável, validação e merge humano.

Este glossário registra o vocabulário de produto do [PRD](.scratch/software-factory/prd.md) e o identificador inglês que o código usa para cada termo; não cria um modelo de domínio novo nem importa sentidos de outros projetos ([mapa](.scratch/software-factory/map.md)). Para nomes, ele prevalece sobre o código: o código é corrigido.

## Papéis

Papéis das pessoas que trabalham com a fábrica; a mesma pessoa pode ter os dois.

**Developer** (Desenvolvedor):
Pessoa que trabalha com a fábrica pelo issue tracker e pelo GitHub: autoriza Tickets, responde Perguntas, pede Reparos, revisa o PR e faz o merge.

**Operator** (Operador):
Pessoa que cuida da instalação da fábrica: instala, configura e resolve bloqueios de infraestrutura.

## control

Dono do ciclo de vida do Trabalho: admissão, filas e Slots, orçamentos, prontidão, reparos, recuperação e cleanup.

**Work** (Trabalho):
Unidade lógica persistente da fábrica, associada a um Ticket e ao seu ciclo de entrega.
_Avoid_: job

**Execution** (Execução):
O trabalho do Builder num Work, do início ao fim, para implementar, retomar, reparar ou publicar; nele a fábrica ativa o Builder uma ou mais vezes.

**Activation** (Ativação):
Uma vez em que a fábrica dá a vez ao Builder numa Execution, com um prompt e as suas políticas: as ferramentas, o push permitido, o handoff e a Question.

**Migration** (Migração):
Execution de um Work em um Sandbox adapter diferente do da Execution anterior, retomando do trabalho preservado na branch.

**Slot**:
Capacidade de um Sandbox adapter para uma Execution ativa de Builder; não inclui esperas externas. A capacidade da Installation é a soma dos Slots dos seus adapters.
_Avoid_: seat

**Triage request** (Pedido de Triagem):
Registro durável de um pedido de Triage de um Ticket, feito com a label de triagem da Ticket source por um desenvolvedor ou pela fábrica, ao publicar um Candidato; distinto da Triage, que é a avaliação.

**Triage capacity** (Capacidade de Triagem):
Máximo de Triagers investigando ao mesmo tempo na instalação; não é um Slot.

**Difficult Work** (Work difícil):
Work encerrado com ao menos um sinal de que os agentes sofreram nele, como uma Correção, uma Perda, uma Pergunta ou um Orçamento esgotado. São os únicos Works que uma Retro lê.

**Retro report** (Relatório da Retro):
Registro de uma Retro para o operador: o que ela concluiu de cada Work difícil, os Candidatos publicados, os não publicados com o motivo e os Candidatos da fábrica. Fica na Installation e nunca sai dela por ato da fábrica. Não é um Relato, que é um comentário publicado.

**Repair** (Reparo):
Execution motivada por conflito, check obrigatório, review humano ou comando autorizado de correção.
_Avoid_: hotfix

**Correction** (Correção):
Pedido de Reparo aberto num Work, com os seus motivos; começa com o primeiro Reparo, qualquer que seja o orçamento que ele gaste, e fecha publicada, não publicável ou retirada. Uma Correção que só move um Stacked Work para a sua nova base não gasta orçamento de correções.
_Avoid_: Reparo aberto, Reparo não cobrado

**Budget** (Orçamento):
Limites de um Work, fixados na sua admissão: correções, recuperações, continuações e o custo, a estimativa do SDK das atividades já observadas do Work (a Triage fica de fora). Quando um deles acaba, o Work espera a decisão de um desenvolvedor.

**Execution timeout** (Tempo limite):
Duração máxima de uma Execution, configurada por repositório: 4 h quando ele não declara outro valor. Uma Execution que a ultrapassa é interrompida.

**Preservation gate** (Gate de preservação):
Checagem que a fábrica faz antes de um Sandbox acabar, para confirmar no repositório todo o trabalho do Builder; o que ela recusa volta ao Builder para correção, ou vira Checkpoint quando já não há sessão do Builder, e três recusas seguidas são uma Perda.

**Description gate** (Gate de descrição):
Checagem que a fábrica faz da descrição do PR do Work logo depois de o Builder publicá-la; o que ela recusa volta ao Builder para correção, e três recusas seguidas param o Work com uma Pergunta.

**Loss** (Perda):
Fim de um Sandbox sem que a fábrica tenha confirmado no repositório todo o trabalho do Builder; o que não estava confirmado é dado como perdido e fica registrado no Work. Não é um Impediment.

**Contact loss** (Perda de contato):
Perda em que a fábrica não conseguiu observar o workspace do Sandbox nem manter o canal de ferramentas com ele, seja por queda do provedor, seja porque o próprio guest caiu. Não conta como boot sem progresso; o Work espera antes do próximo boot.

**Lost commit** (Commit perdido):
Commit que a sessão perdida de uma Perda fez e que não chegou ao `origin`; a Sessão substituta o recebe como dado, para refazer ou declarar por que não refaz.

**Cessation** (Cessação):
Confirmação de que o Builder de uma Execution parou e não escreve mais; só ela libera o Slot de uma Execution que começou.

**Hold** (Execução segurada):
Execution parada à espera de uma decisão ou de uma prova de cessação; mantém o Slot enquanto a cessação não é confirmada. Nunca é retomada sozinha, exceto o Início não confirmado: quando o inventário do adapter prova que o Sandbox não começou, a fábrica libera o Slot e tenta o boot de novo, sem cobrar. Não é um Impediment.

**Unconfirmed start** (Início não confirmado):
Pedido de boot a que o adapter não deu resposta legível, de modo que a fábrica não sabe se o Sandbox começou. A Execution fica num Hold até o inventário do adapter provar que o Sandbox não começou.

**Recovery** (Recuperação):
Execution que a fábrica começa sozinha depois de uma falha que não pede o julgamento de ninguém, como uma Perda; cada uma gasta uma unidade do orçamento de recuperações do Work. A retomada depois de um reinício feito pelo operador não é uma Recovery.

**Checkpoint**:
Publicação que a própria fábrica faz na branch do Work, num Sandbox ainda vivo quando já não há sessão do Builder para corrigir o workspace, do trabalho que o Builder deixou sem commit (num commit com a identidade fixa dela, marcado como automático) ou commitado e não publicado. Evita uma Perda; a Recovery seguinte é avisada do que ele publicou: um commit automático e possivelmente incompleto, ou commits do Builder que nenhuma rodada de revisão aprovou. O commit automático não deve chegar ao PR do Work como está: a Recovery confere o conteúdo dele e o reescreve com uma mensagem que diz o que ele muda, e o Gate de preservação devolve uma vez ao Builder a ponta que ainda o traz. Um stash que não se aplica sobre ele fica de fora e é registrado como Perda, com o motivo.

**Impediment** (Bloqueio):
Condição explícita que impede o avanço de um Work, com a sua saída e com quem a resolve: o desenvolvedor, pelo issue tracker ou pelo GitHub; o operador, na instalação; ou ninguém, quando ela se resolve sozinha.

**Question** (Pergunta):
Pedido de informação ou aprovação a uma pessoa, publicado no Ticket, que o Work espera para avançar. Pergunta o Builder, durante uma Execution, que então cessa e libera o Slot; ou a fábrica, quando o Work não avança sem uma decisão. Uma mudança humana na branch do Work não gera Pergunta: a fábrica a incorpora sozinha e a conta num Relato de incorporação, e o descarte de commits humanos é um ato nativo do desenvolvedor (revert ou force push). Não é um Impediment.

**Notice** (Aviso):
Comentário que a fábrica publica no Ticket quando um Work para à espera de uma pessoa e não há o que responder, ou quando recusa a admissão do Ticket por um motivo que uma pessoa levanta no GitHub, ou cancela o Work porque o Ticket ganhou sub-issues: diz o que aconteceu, quem resolve e qual é o ato. Quando o ato é no PR do Work, o Aviso sai no PR, também num Work do Jira: um commit humano que a ponta da fábrica perdeu e que o GitHub já não entrega pelo SHA, cujo ato é o desenvolvedor fazer o push dele de novo; e um PR que conflita com a base num repositório que só aceita rebase, com um commit humano na branch, cujo ato é o desenvolvedor fazer o rebase da branch. Também sai no PR, sem ato de ninguém, o Aviso de um Stacked Work cujo PR conflita só com o tronco: explica o conflito que o GitHub mostra; quando ele é herdado da Base, a fábrica o resolve depois do merge da Base, uma vez por Base; quando é próprio, a fábrica atualiza a pilha com o tronco, uma vez por head do PR. Sai uma vez por motivo; um Aviso que ainda não foi enviado quando o motivo some é retirado e nunca é enviado, e o que já foi enviado fica onde saiu.

**Claim** (Reivindicação):
Registro que a fábrica publica no Ticket ao assumir um Work, dizendo que ela trabalha nele, para que pessoas e outros agentes não o peguem também. A fábrica não o lê de volta: o estado do Work está no Work. Não é um Aviso.

**Incorporation report** (Relato de incorporação):
Comentário que a fábrica publica no PR do Work, ou no Ticket quando ainda não há PR, quando incorpora sozinha uma mudança humana feita na branch do Work: os commits humanos incorporados, a ponta publicada, a estratégia usada e os conflitos que ela resolveu. Sai uma vez por incorporação. Não é um Aviso, porque o Work não para, nem uma Pergunta, porque não espera resposta.

**Delivery report** (Relato de entrega):
Comentário que a fábrica publica no Ticket quando o PR do Work é integrado, onde a integração não fecha o Ticket sozinha. Sai uma vez por Work e nunca é retirado, porque a entrega é um fato. Não é um Aviso, porque nada espera uma pessoa, nem uma Pergunta, porque não espera resposta.
_Avoid_: aviso de entrega

**Builder note** (Nota do Builder):
Texto que o Builder registra durante uma Execution e que a fábrica publica no Ticket do Work quando a Execution termina, um comentário por nota, salvo quando o Work é Cancelado. Não é um Aviso nem uma Pergunta, porque nada espera uma pessoa.
_Avoid_: observação, comentário do Builder

**Publication** (Publicação):
A branch própria de um Work e o PR próprio dele no repositório.
_Avoid_: entrega, que é o merge (Delivered)

**Publication Execution** (Execution de Publicação):
Execution que só publica um head que uma Execution anterior verificou: nela o Builder não edita e só faz o push da Publicação.

**Discovery** (Descoberta):
Leitura que a fábrica faz da Publication de um Work no repositório, com a decisão do próximo passo dela. Uma Discovery que não consegue ler ou que falha fica incompleta: não decide nada, fica no history do Work e é tentada de novo, cada vez mais espaçada enquanto o resultado se repete.
_Avoid_: reconciliação

**Visual evidence** (Evidência visual):
Imagem ou vídeo que o Builder produz para mostrar o comportamento da sua Proposta e que a fábrica publica no PR do Work. Não é uma Validação: não impede a publicação.
_Avoid_: evidência (sozinha), anexo

**Workflow patch** (Patch de workflow):
Mudança em arquivos de workflow do repositório que a fábrica não pode publicar na branch do Work, porque o repositório não permite que ela altere workflows. A fábrica a publica no PR do Work para o desenvolvedor aplicar com um push dele, ou para um Reparo aplicar depois que o operador permitir workflows; até lá, o PR fica em rascunho.

**Admission refusal** (Recusa de admissão):
A fábrica não admite um Ticket com a label de admissão enquanto um PR que não é dela o fecha por uma palavra de fechamento ou o vincula em Development e não foi abandonado (fechado sem merge; reaberto, volta a contar). Um PR que só cita o Ticket não recusa a admissão, em nenhum estado, porque a citação fica na timeline para sempre. Um PR mergeado que fecha ou vincula o Ticket continua recusando: o que fazer é decisão de uma pessoa. Também não admite um Ticket com sub-issues, abertas ou fechadas: a fábrica trabalha nas sub-issues, nunca na issue mãe, e um Work aberto cujo Ticket ganha sub-issues é cancelado como na retirada da label. A recusa é dita no Ticket por um Aviso e aparece em `status`, com o código e o próximo passo, enquanto durar; uma leitura incompleta das associações ou das sub-issues não admite nada e não é uma recusa dita.

**Draft** (Rascunho):
PR de um Work do qual nenhuma pessoa precisa olhar ainda; sai de rascunho quando o Work fica Pronto para revisão humana. Uma Validação que não passou não mantém o PR em rascunho. Não é um Impediment. Volta para rascunho quando o Work recebe uma Correção, também quando foi uma pessoa que o marcou como pronto, porque o Reparo só publica num PR em rascunho.

**Ready for human review** (Pronto para revisão humana):
Work cujo PR saiu de rascunho, com reviews dos agentes concluídos, o conteúdo final revisado, integrável por um método de merge que o repositório aceita e sem Impediment conhecido; as Validações são a declaração do Builder e não impedem nada, e uma Validação que não passou aparece como rótulo no PR. Num Stacked Work que já contém a sua Base, um conflito só com o tronco herdado da Base, que também está em conflito, não conta; o conflito próprio, com a Base limpa, conta.

**Delivered** (Entregue):
Work cujo merge foi confirmado no GitHub.

**Cancelled** (Cancelado):
Work encerrado sem entrega por decisão de uma pessoa: o desenvolvedor tirou a label de admissão, fechou o Ticket ou respondeu `end`, ou o operador o cancelou na instalação.

**Stacked Work** (Trabalho empilhado):
Work que está sobre o PR aberto da sua Dependency pendente, em vez de esperar o merge dela, e entra na pilha dela pelo topo: ao começar sobre esse PR ou, já publicado sobre o tronco, quando a Dependency é ligada depois. Empilhar não satisfaz a Dependency. Quando a Base é entregue, ele sai da pilha: sem PR, é publicado sobre o tronco; com PR, o PR segue contra o tronco.
_Avoid_: stacked PR, que é só o efeito visível no GitHub

**Base**:
Work logo abaixo de um Stacked Work na pilha; antes de ele entrar na pilha, a Dependency sobre cujo PR ele começou ou para cuja pilha ele foi movido. Pode não ser a sua Dependency: um Work que entrou na pilha antes dele. Não é a branch `base` do repositório nem o tronco da stack no GitHub.

**Cleanup** (Limpeza):
Remoção dos recursos próprios de um Work encerrado: o ambiente e a branch. Não inclui o histórico do Work, que tem retenção própria.

## workers

Dono das sessões de agente que implementam e revisam um Work.

**Builder**:
Agente principal que implementa e decide se acata cada Achado dos Reviewers: as revisões ajudam a decidir, mas não impedem a publicação.

**Substitute session** (Sessão substituta):
Sessão nova do Builder que continua um Work depois de uma Perda; recebe da fábrica o que se perdeu, os Commits perdidos e os Efeitos incertos, e não recebe a conversa da sessão anterior.

**Reviewers** (Revisores):
Subagentes paralelos de Standards e Spec, sem escrita na worktree do Builder. Têm `read` e, num adapter que declara, `bash` como um usuário que só lê.

**Proposal** (Proposta):
Conteúdo que o Builder entrega para revisão numa Execution; um conteúdo diferente é outra Proposta.

**Required source** (Fonte obrigatória):
Documento que um agente precisa ler por inteiro: para o Builder, o Ticket e o que ele cita explicitamente; para um Revisor, o que a rodada de review lista como obrigatório.
_Avoid_: fonte necessária, entrada obrigatória, insumo obrigatório

**Review context** (Contexto da revisão):
Arquivo que a fábrica escreve em `/artifacts` a cada tentativa de uma rodada de revisão, o mesmo para os dois Revisores: os pedidos dos desenvolvedores, as mudanças incorporadas, as Validações declaradas que não passaram (`failed` ou `not-run`, na ordem da declaração, com id, resultado e motivo), os commits e os arquivos alterados, com o texto de terceiros e o motivo do Builder citados como dado. Uma Validação `passed` não entra. O pedido do Revisor leva só o caminho dele, como Fonte obrigatória, e o sha256 fica registrado no plano do Revisor. Nunca é sobrescrito: uma nova tentativa tem o seu; se não pode ser escrito, o Revisor não é lançado.

**Opinion** (Opinião):
Resultado que um Revisor registra para uma tentativa de uma rodada de revisão: conclusão, cobertura, Achados e limitações. Uma Opinião fora do formato não conta.
_Avoid_: veredito, parecer (do Revisor)

**Resubmission request** (Pedido de reenvio):
Mensagem que a fábrica manda ao Revisor ou ao Retrospector, na mesma sessão, quando o resultado dele está fora do formato: diz o erro e pede só o reenvio do resultado inteiro, sem refazer a revisão ou a investigação.
_Avoid_: pedido de correção (a correção é a do Preservation gate)

**Finding** (Achado):
Problema que um Reviewer aponta numa Proposta, com a sua base e o seu local.

**Limitation** (Limitação):
O que impediu um Revisor de julgar a Proposta por inteiro, como uma fonte ilegível, uma leitura truncada ou contexto insuficiente. Torna a Opinião incompleta. Um arquivo de fora do repositório e dos artefatos da rodada que não pôde ser lido não é Limitação.

**Reviewer note** (Observação):
Ressalva de um Revisor que não o impede de julgar a Proposta, como não ter rodado as Validações. Vai para o Builder e para o PR, não pede Tratamento e não bloqueia nada.

**Treatment** (Tratamento):
Decisão que o Builder declara sobre um Achado (corrigido ou não adotado), com justificativa. É informativa e não bloqueia a publicação: vai para o PR, onde um Achado sem Tratamento aparece como "sem tratamento declarado".

**Declared gate** (Validação):
O gate do repositório tal como o Builder o declara ao entregar a sua Proposta: o que rodou e o resultado que declara (`passed`), o que rodou e falhou, ou o que não rodou, estes dois com o motivo. É `gate` no identificador e nos textos da fábrica (`DeclaredGate`, os `gates` da entrega, a seção "Gates declarados" do PR) e "Validação" em português. A fábrica confia na declaração e não confere se o comando foi executado: uma Validação `failed` ou `not-run` não impede a publicação nem a prontidão; vai para a sua seção do PR, põe o rótulo de aviso `factory:gate-not-passed` no PR e chega aos Revisores no Contexto da revisão, e quem faz o merge decide. A qualidade é do quality gate do próprio projeto (a CI e os checks do PR) e da revisão humana do PR.
_Avoid_: evidência de gate, prova de execução

**Triager** (Triador):
Agente que avalia sozinho um Ticket ainda não especificado e decide seu estado de triagem.

**Triage** (Triagem):
Avaliação de um Ticket pelo Triager, anterior a qualquer Work e distinta de uma Execution.

**Harness**:
Runtime de agente substituível em que Builder, Revisores, Triager e Retrospector rodam, escolhido pelo **Perfil de modelo** do papel: Pi ou Claude Code. As ferramentas executam no Sandbox, não no Harness.

**Model profile** (Perfil de modelo):
Combinação nomeada de **Harness**, provedor, modelo, nível de raciocínio e, quando aplicável, referência à credencial que o agente usa. O Operador a declara uma vez, em `modelProfiles` da **Factory definition**, e cada papel a cita pelo nome em `models`; o mesmo Perfil serve a papéis diferentes, mas cada papel mantém as restrições dele (um Perfil válido no Builder pode não valer no Triager). Sem herança nem sobrescrita por papel. A CLI e o Painel mostram o nome efetivo; um registro anterior aos nomes não o tem e continua legível.

**Model queue** (Fila de modelos):
Sequência ordenada de **Perfis de modelo** que expressa a preferência do **Operador** para um papel quando a cota ou os créditos acabam. Hoje cada papel resolve um único Perfil, dado como um nome ou como uma lista de um nome; uma lista com alternativas é recusada pela validação até o papel passar a executá-las, para nunca aceitar uma alternativa e ignorá-la.

**MCP Profile** (Perfil MCP):
Seleção nomeada de ferramentas de um servidor MCP que um agente usa depois de ativada: o Triager numa Triage, o Builder numa Execution.

**Verdict** (Parecer):
Conclusão que o Triager registra para uma Triage, com o desfecho recomendado e sua justificativa.

**Triage outcome** (Desfecho):
Estado que um Parecer recomenda para o Ticket: pronto para agente, precisa de esclarecimentos, requer implementação humana ou não será implementado.

**Motivating case** (Caso motivador):
O caso real e concreto que um Ticket de bug cita como origem do relato: na fábrica, um Work, um PR ou uma Pergunta; em outro produto, um pedido, uma requisição ou um registro. O verbo é resolver o caso motivador (_resolve the motivating case_); não é uma Recovery, um Repair nem uma Correction.
_Avoid_: recuperar o caso (Recovery é outra coisa), caso de origem

**Recorded state** (Estado gravado):
O registro inteiro de um Caso motivador, como o sistema o guarda ou mostra. Uma descrição dele não é o estado gravado.
_Avoid_: estado descrito, resumo do estado

**Retrospector**:
Agente que faz uma Retro sozinho e registra os Candidatos dela.

**Retro** (Retrospectiva):
Avaliação periódica, pelo Retrospector, dos Works encerrados de um repositório, que propõe mudanças no ambiente em que os agentes trabalham, nunca no código do produto. Não é uma Triage nem uma Execution, e não pertence a um Work.
_Avoid_: post-mortem, review periódica

**Candidate** (Candidato):
Mudança de ambiente que uma Retro propõe, para o repositório ou para a fábrica, com os Works e os momentos que a sustentam. O do repositório vira um Ticket com Pedido de Triagem; o da fábrica fica no Relatório da Retro. Não é um Achado.
_Avoid_: achado (da Retro), sugestão

**Retro memory** (Memória da Retro):
O que a fábrica entrega ao Retrospector sobre as Retros anteriores do repositório, só para leitura: os 50 Tickets de retro mais recentes da Ticket source (título, estado, motivo do fechamento e o texto do Parecer quando guardado), o último Relatório da Retro e as sobras dele, os Candidatos que o último relatório deixou não publicados, cada um com o código, o motivo e os Works e momentos que já citava. Não é uma fonte de confiança nem uma instrução.

## sandbox

Dono dos ambientes isolados em que os agentes trabalham.

**Sandbox**:
Ambiente isolado em que um Builder executa código e testes de um Work.

**Environment** (Ambiente):
O ambiente de uma vida do Sandbox: o que um Sandbox adapter prepara a partir da Declaração de ambiente e de que cada boot nasce. A vida do ambiente é o teto de um comando que não declara `timeout`: quando o Sandbox chega na rotação planejada, a chamada em curso é interrompida e recebe um Efeito incerto, e a invocação continua.

**Indeterminate effect** (Efeito incerto):
Ação do Builder cujo resultado a fábrica não chegou a conhecer, porque o Sandbox acabou durante ela.

**Investigation Environment** (Ambiente de Investigação):
Ambiente isolado e descartável em que o Ocupante lê o material que a fábrica lhe entrega; não é um Sandbox e não pertence a um Work. O Triager lê código ali durante uma Triage, e o Retrospector lê código e sessões durante uma Retro.

**Investigation occupant** (Ocupante):
O que vive num Ambiente de Investigação, com o identificador das suas tentativas e o nome das suas unidades próprio do seu tipo: hoje o Triager de um Pedido de Triagem. Unidades e diretórios de Ocupantes de tipos diferentes nunca colidem, e parar ou fechar a tentativa de um nunca alcança o outro.

**Sandbox adapter** (Adapter de Sandbox):
Mecanismo que cria e opera Sandboxes: `lambda` (Lambda MicroVMs), `daytona` (Sandboxes do Daytona) e `lizard` (Sandboxes da Lizard). Uma Installation lista os seus, cada um com os seus Slots.

**Environment declaration** (Declaração de ambiente):
O diretório `.factory/` de um repositório, que descreve o ambiente em que os Trabalhos dele rodam.

**Environment contract** (Contrato de ambiente):
O que toda Declaração de ambiente precisa prover para servir de Sandbox, verificado no preparo.

## issue-tracker

Dono da leitura de tickets e de suas dependências nativas no GitHub e no Jira.

**Ticket**:
Pedido e referência de especificação em um único repositório, composto pelo corpo e por seus comentários.

**Dependency** (Dependência):
Ticket que bloqueia outro pela relação nativa do tracker; satisfeita quando Done no tracker (no GitHub, fechada como concluída; no Jira, na categoria Done). Não é um Impediment.
_Avoid_: bloqueio, bloqueador

**Ready for agent** (Pronto para agente):
Ticket aberto com a label de admissão da sua Ticket source. A fábrica só trabalha num Ticket enquanto ele está Pronto para agente, e ela mesma tira a label quando o ciclo termina.

**Ticket source**:
Origem configurada de onde a instalação recebe Tickets: um repositório do GitHub ou um projeto do Jira. As Ticket sources de um repositório são todas do mesmo tracker.

## dashboard

Dono da interface web que mostra o estado da fábrica.

**Dashboard** (Painel):
Interface web só de leitura do estado da fábrica e dos seus Trabalhos, servida por `factory web`; não é "UI", "console" nem "portal".

## entrypoints

Dono da composição de produção, dos comandos `factory` e do empacotamento da fábrica.

**Release**:
Artefato verificável a partir do qual a Factory é instalada e roda, sobre o Node do host.

**Installation** (Instalação):
Uma Factory instalada num host a partir de uma Release. Reúne, sob um diretório raiz, a Release selecionada, a Installation configuration, a Factory definition (o `factory.yaml` local ou a cópia aplicada), as credenciais e os dados.

**Installation configuration** (Configuração da Instalação):
O que depende do host, das contas e do custo de uma Installation: o GitHub App, os Sandbox adapters com os seus Slots, o Painel, o webhook de alerta, o intervalo de polling e a retenção. Vive no `config.yaml` da Installation.

**Factory definition** (Definição da fábrica):
O comportamento da fábrica: os **Perfis de modelo** e o Perfil de cada papel, os repositórios atendidos e os só de dependência, as Ticket sources, os MCP servers e os MCP Profiles, e o Triager. Vive num `factory.yaml` e cita credenciais só pelo caminho, sob `credentials/` da Installation. O `factory.yaml` fica na raiz da Installation ou na raiz de um repositório GitHub que a Installation configuration declara; com o repositório, a Installation guarda a **cópia aplicada** (_applied copy_): a última Factory definition válida da branch, com o commit que a aplicou. Um commit que não muda o texto do `factory.yaml` não é uma Factory definition nova. Uma definição nova vale a partir da aplicação; cada Execution e cada Triage usa a definição em vigor no seu início e a mantém até o fim, com o Perfil que o papel citava então. O `factory.yaml` tem versão de schema própria (hoje a 2, que exige `modelProfiles`), independente da versão da Installation configuration.
