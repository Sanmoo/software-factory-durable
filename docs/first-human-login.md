# Primeiro login humano: a credencial OAuth do Pi

`<raiz>/factory login --root <raiz>` é o login do **Pi**: uma operação humana, feita pelo Operador no host da
Instalação, que cria a credencial OAuth lida pelos papéis que rodam o modelo da Release (`openai` / `gpt-6-luna`). Não é uma Execução, um Trabalho nem uma qualificação de modelo: o login não fala com o
controlador, não abre o storage operacional e não escreve fora de `credentials/`.

Num checkout de desenvolvimento, o mesmo login é `node dist/src/entrypoints/cli.js login --root <raiz>`.

## 1. Antes de começar

- A raiz `R` é canônica e absoluta, do UID da instalação, modo `0700`, sem symlink no caminho. O login não descobre
  instalação: a raiz vem só de `--root`, o launcher de uma Release aceita somente a raiz da própria instalação
  (`RELEASE_ROOT_MISMATCH`), e argumento a mais é `INVALID_ARGUMENTS`.
- `R/credentials` pode faltar (o login cria, `0700`) ou já existir privado e do mesmo UID. `R/credentials/chatgpt.json`
  não pode existir, **nem vazio**: um alvo existente recusa o login antes de qualquer atividade de rede, e nada é
  sobrescrito.
- Use um terminal humano. O login exige um terminal: sem ele, nada é impresso e a saída é 2. Não é para sessão de
  agente, transcrição, redirecionamento, chat nem CI. Este login não tem flag de provedor, de arquivo de credencial nem
  saída JSON; `--harness claude-code` e `--provider opencode-go` são outros logins.

## 2. Autorizar num navegador do mesmo host

O programa entrega a URL de autorização do provedor direto no terminal (`/dev/tty`), nunca na saída capturada, nos
Records ou numa sessão. O Operador abre essa URL no navegador do mesmo host e entra com a conta ChatGPT escolhida para
a instalação, completando a tela de consentimento do provedor.

- O retorno é direto para `http://127.0.0.1:1455/auth/callback`, sem outra porta nem outro endereço de escuta. Se ele
  estiver ocupado ou bloqueado, o login falha fechado: não há troca para código colado à mão.
- A URL aparece só no terminal; não a cole no chat nem numa transcrição. A senha, o código, o redirecionamento e os
  tokens não passam pelo terminal, pela saída capturada, pelos Records nem por uma sessão. O programa não abre navegador
  nem executa comando do sistema.
- Ctrl-C ou SIGTERM cancelam o login, e um prazo de dez minutos o encerra sozinho. Cancelado, ele não deixa credencial.

## 3. O que fica gravado

- `R/credentials/chatgpt.json`, criado exclusivamente, modo `0600`, arquivo regular de uma única ligação, com o
  documento `{ "openai": { … } }` da credencial OAuth. Nenhum bearer é devolvido à CLI, gravado em argv, ambiente, log,
  sessão ou resultado.
- `R/credentials/setup/device-id`, `0600`: um UUID da instalação, gerado localmente, nunca importado de estado pessoal.
- O catálogo de modelos do Pi fica em memória. O caminho reservado `R/credentials/setup/models-store.json` é conferido,
  mas o login não o escreve.
- No fim, o terminal mostra `Factory OAuth credential created. Model access and runtime operation are not qualified.`

## O que o login não prova

O check `credential-file:factory-oauth` do [doctor](local-installation.md#o-que-doctor-prova-e-o-que-não-prova) só
confere que o arquivo existe e é privado: ele não lê nem testa a credencial. Assinatura, cobrança, renovação, uma
requisição real ao modelo, boot de guest, admissão no controlador e o primeiro Trabalho continuam provas separadas; o
acesso ao modelo é provado pela primeira Execução.

## Falha e retenção

- Um alvo existente recusa antes de qualquer atividade do provedor. Um arquivo que aparece no meio do caminho faz a
  criação exclusiva falhar, sem sobrescrever.
- Diretórios `credentials/` e `credentials/setup/` ausentes podem ser criados privados; um objeto existente fora das
  regras (modo, dono, symlink) recusa, sem reparo. O UUID e os diretórios próprios podem ficar depois de um
  cancelamento, mas nenhuma reserva de credencial existe antes de o login dar certo.
- O backend nativo grava no lugar, sem substituição atômica: uma falha pode deixar o arquivo privado vazio ou parcial,
  e o login não desfaz, não apaga, não renomeia nem tenta de novo. Um consumidor posterior recusa o conteúdo inválido.
  Recuperar é uma decisão separada do Operador; não peça a um agente para ler ou imprimir o conteúdo da credencial.
- Uma falha sai com 2 e, com o terminal aberto, imprime só `Factory OAuth login unavailable. No automatic repair or
  retry.`: nada de corpo do provedor, causa, pilha ou URL de erro.
- Valem as premissas do host: o UID da instalação e os ancestrais confiáveis. As conferências e os locks nativos não são
  confinamento atômico contra um sistema de arquivos hostil; gravar o terminal e confiar no navegador e na conta são
  obrigações do Operador.
