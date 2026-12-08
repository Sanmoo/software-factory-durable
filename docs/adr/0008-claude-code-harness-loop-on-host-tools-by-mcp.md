# 0008. O Claude Code entra como Harness com o loop no host e as ferramentas da fábrica por MCP

Status: aceita (2026-12-03, grilling de #258). Implementada em parte: desde #280 a configuração, o perfil do worker, a referência de sessão e o recibo de partida dizem o Harness, e só o Pi é aceito; desde #281 a release traz o binário fixado, e os testes falam com ele por uma API da Anthropic roteirizada em loopback; desde #282 o worker de um Builder com perfil `claude-code` roda um turno com as ferramentas da fábrica por MCP, exercitado só por testes, e a configuração ainda recusa o Harness; desde #283 esse Builder passa pelas rodadas de revisão (o turno termina no handoff e os pareceres são o turno seguinte da mesma sessão) e pode fazer uma Pergunta; desde #286 a sessão nativa é preservada no diretório de sessões do worker, conferida e copiada pelo dono, e retomada pelo caminho do arquivo na troca de boot, depois de uma Pergunta e no Reparo, com a versão do binário no perfil da sessão; desde #284 o orçamento da sessão limita esse Builder com os números do Pi, e o consumo vem de um registro que o próprio worker grava a partir do fluxo de eventos, sem ler a sessão nativa; desde #357 o mesmo orçamento, com os números do `reviewer-v1`, e o mesmo registro de consumo valem para um Revisor no Claude Code, que também não mede bytes de contexto, bytes do fluxo do provedor nem os retries internos do binário; desde #279 o Triager roda no Claude Code: o agente de cada tentativa, na unidade do Ambiente de Investigação, sobe o binário fixado com as mesmas ferramentas do Pi e as dos Perfis MCP ativos por MCP, o orçamento `triager-v1` e o mesmo registro de consumo, e a configuração e o `doctor` aceitam `claude-code` na entrada `triager`, ainda sem aceite real; desde #669: o Builder no Claude Code recebe as ferramentas dos Perfis MCP ativos, como no Pi. Cessação e falhas de credencial entram nos tickets seguintes de #258.

**Contexto.** O Pi era o único Harness, e a produção aceitava um único perfil: um modelo da OpenAI pela assinatura do ChatGPT. Um operador com assinatura da Anthropic não podia usá-la, nem escolher Harness por papel. As garantias do Builder no Pi já estavam provadas: as ferramentas executam no Sandbox, o Host decide o conjunto de ferramentas, o orçamento limita a sessão e nenhum segredo entra no ambiente. A Control guarda a referência da sessão nativa para continuá-la na troca de boot, na retomada depois de uma Pergunta e no Reparo.

**Decisão.**

- **O loop do agente roda no host**, no processo worker de cada ativação, como o do Pi. O worker usa o Agent SDK, que sobe o binário oficial e inalterado do Claude Code como subprocesso.
- **As ferramentas da fábrica são expostas por um servidor MCP no próprio worker.** As ferramentas nativas do Claude Code são removidas da sessão e nenhum outro servidor MCP é carregado. As definições são as que o Pi usa, atrás de um adaptador para MCP, e o conjunto continua derivado pelo Host por papel e política.
- **O binário é fixado na release.** A versão do pacote do Agent SDK é a da release, com o binário que ele traz; a atualização automática fica desligada e o `claude` do operador nunca é usado.
- **A sessão nativa é opaca.** A fábrica a preserva e confere por hash e tamanho, e nunca a interpreta. A continuação exige o mesmo perfil, Harness incluído; um Harness diferente abre sessão substituta, sem conversão.
- **Workers continua sendo a costura com a Control.** O perfil do worker é discriminado pelo campo `harness`, e o worker decide por ele qual sessão executar. Os dois caminhos devolvem o mesmo resultado ao dono do boot. Fora de Workers mudam só dados: o campo `harness` em cada entrada de `models` (ausente, `pi`), o Harness no perfil da sessão que a Control guarda e no recibo de partida. Um registro gravado antes, sem o campo, é lido como `pi`, sem migração.

**Razão.** O caminho do Pi já está provado e não deve ser reescrito; as garantias que importam vivem no Host e no Sandbox, e o MCP permite que o Claude Code use as mesmas ferramentas sem que nada de novo entre no Sandbox. Alternativas descartadas:

- **Claude Code com as ferramentas nativas.** Elas leem e escrevem no host, fora do Sandbox, e escapam da política de push, do filtro de segredos e dos limites de saída.
- **Claude Code dentro do Sandbox.** A credencial do operador entraria no guest, e o loop ficaria fora do alcance do Host: orçamento, perguntas, handoff e preservação da sessão teriam de ser refeitos do outro lado.
- **Uma interface de Harness nova sobre Workers.** Obrigaria a reescrever o caminho do Pi para caber numa abstração desenhada antes de existir o segundo Harness. Um ramo dentro de Workers, escolhido por um campo do perfil, entrega o mesmo resultado sem tocar no que já funciona.

**Riscos residuais.**

- Uma atualização do Agent SDK pode voltar a expor uma ferramenta nativa; a sessão confere o inventário anunciado contra o conjunto derivado antes da primeira inferência, e a validação por mudança precisa cobrir essa conferência. O binário fixado
  em #281 já faz isso: para um id de modelo que ele não conhece, anuncia ao modelo a ferramenta nativa `DeferredToolPlaceholder`,
  da busca de ferramentas, que o ambiente fixo de Workers desliga.
- O binário acrescenta ao pedido, fora do prompt de sistema, uma linha de identidade do Agent SDK e uma seção de ambiente (diretório
  de trabalho privado do worker, plataforma, shell e versão do sistema do host). Nenhuma opção do binário fixado as remove com um
  prompt de sistema próprio. Não há segredo nelas, e o diretório que citam não é alcançável: a sessão não tem ferramenta nativa.
- A sessão nativa é um formato do Claude Code que a fábrica não controla. Uma versão nova do binário torna a sessão anterior incompatível, e o Trabalho segue em sessão substituta.
- No Claude Code o handoff não precisa vir sozinho na resposta, ao contrário do Pi. O binário roda as chamadas de uma resposta em
  ordem, e toda chamada depois de um handoff aceito é recusada antes do Sandbox; a captura vê exatamente os efeitos anteriores a ele.
  Contar o lote pela mensagem do modelo não é confiável aqui: o binário pode começar a executar uma chamada antes de emitir as
  seguintes. A descrição da ferramenta continua pedindo a chamada sozinha.

**Nota (spec #544).** As ferramentas servidas por MCP passam a ser as do Pi sem patch: o Pi roda como é publicado
([ADR 0017](0017-pi-runs-as-published-without-sdk-patches.md)), e o teto de saída do `bash` vale igual nos dois Harnesses.
