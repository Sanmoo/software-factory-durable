# 0021. O Builder publica a Visual evidence numa ref oculta do repositório do produto

Status: aceita (spec de #678, 2026-12-09; implementada a partir de #680).

**Contexto.** Quando o repositório de um Work exige evidência visual no PR (um print ou um vídeo da mudança funcionando), o Builder
consegue produzi-la, mas não tem como fazê-la chegar ao PR: não sobe anexo, não cria gist, o corpo do PR só mostra imagem por URL
`https://` remota e o repositório proíbe commitar evidência. O Work parava numa Pergunta e o Developer anexava a evidência à mão. A prova
de #679 mostrou que, com exatamente o grant `builder-publish`, um push cria `refs/factory/evidence/<work>/<head>` em repositório público e
privado, que `https://github.com/<repo>/raw/<sha>/<arquivo>` serve o arquivo a quem tem acesso ao repositório, e que essa ref não vira
branch, não vem no `git clone` padrão e não dispara workflow `on: push`.

**Decisão.** O Builder publica a Visual evidence numa ref oculta do repositório do produto, por um comando exato da Control, ligada por
padrão.

- O Builder deixa os arquivos em `/artifacts/evidence/`. Na ativação de publicação, a instrução da Control traz, além do push da branch,
  um segundo comando exato que grava esses arquivos num commit órfão e faz o push dele para `refs/factory/evidence/<work>/<head>`. O
  comando imprime uma linha JSON com o commit, a ref e as listas de arquivos aceitos e recusados, cada recusa com o motivo. O Builder
  embute as imagens no corpo do PR por `https://github.com/<repo>/raw/<commit>/<arquivo>`.
- O programa é fixo, da fábrica, e vai **inline no próprio comando** (`/usr/bin/python3 -I -S -c '<programa>' <diretório> <checkout>
<remote> <ref>`): nada que o Builder possa escrever faz as vezes do programa, e ele funciona igual em todo adapter de Sandbox, sem
  semente nem arquivo no guest. O agente não escolhe o programa nem os parâmetros.
- A política de push do Host do Builder (`src/workers/push-policy.ts`, a única exceção sancionada à regra de "sem parser") é estendida,
  não duplicada: com o campo `visualEvidenceWork` (o id do Work), uma ativação de publicação aceita exatamente esse comando, para aquele Work e
  aquela ponta, além do push da branch. Qualquer variação dele contém um push e é recusada como qualquer outro push; sem o campo
  (funcionalidade desligada, ativação de trabalho em andamento ou fora da publicação), o comando é recusado.
- Depois de uma tentativa de publicação, a Control lê a ref de evidência da ponta verificada (`readVisualEvidence`, leitura sob
  `publication-read`) e registra na descoberta o que encontrou (`present` com o commit, `absent` ou `unknown`). A leitura não decide nada:
  a falta de evidência não bloqueia a publicação nem a prontidão. A ref fica fora da contabilidade de refs não explicadas, que só olha
  branches e tags.
- O campo `visualEvidence` de cada repositório da configuração vem `true` por padrão. Com `false`, nada muda em relação a antes: sem
  segundo comando, sem chave `visual-evidence=` no contexto da implementação, sem campo `visualEvidenceWork` na política de push e sem leitura da ref.
- Sem limpeza: as refs de evidência ficam depois do merge ou do fechamento do PR.

**Razão.** A evidência é a prova de que a mudança foi verificada antes do merge, e o Builder já sabe produzi-la. Publicá-la com o grant
que o Builder já recebe na publicação não amplia a credencial nem cria efeito novo da Control, e a ref oculta não polui branches, clones
nem CI. Um comando exato derivado pela Control mantém o guard de push como está: o Builder não escolhe para onde escrever.

**Opções consideradas.**

- **Branch órfã.** Aparece na lista de branches, vem no clone e dispara workflows: descartada pela prova de #679.
- **Upload feito pela Control, comentário próprio da fábrica ou espera da prontidão pelo upload.** Criam efeito novo e grant novo da
  Control: descartados no grilling da spec.
- **Gist, release asset ou bucket do Operador.** O GitHub App não cria gist; os outros pedem infraestrutura ou permissão nova.
- **Programa entregue como semente em `/artifacts/factory/`.** O comando ficaria curto, mas só o adapter Lambda envia sementes, e o
  arquivo fica num diretório que o Builder pode alterar: o comando exato passaria a executar o que estivesse lá.

**Consequências.**

- O risco de adulteração é o mesmo do guard de push: ele confere o texto do comando, **não é um sandbox**. Com o programa inline, um
  comando aceito executa exatamente o programa da fábrica; um Builder que escrevesse outro programa sem a palavra `push` escaparia do
  guard, como já escaparia hoje. Quem limita a escrita é o grant e a proteção do repositório.
- O comando tem várias linhas (o programa). O Builder precisa reproduzi-lo exatamente, como já reproduz o push com lease; uma cópia
  errada é recusada localmente e a recusa repete o comando exato.
- O repositório do produto cresce com cada rodada que publica evidência; os limites de quantidade e tamanho do programa contêm esse
  crescimento.
