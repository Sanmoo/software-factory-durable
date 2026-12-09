# Instalação Daytona (adapter `daytona`)

O adapter `daytona` roda cada boot num Sandbox do Daytona v2, na organização do Operador, com a API key dele. Ele entra
como mais uma entrada de `sandboxes`, com o seu `concurrency`, ao lado do `lambda` ou sozinho: uma instalação só com o
Daytona não precisa de conta AWS. A escolha do adapter de cada Trabalho e a Migração seguem a
[ADR 0011](adr/0011-installation-combines-sandbox-adapters.md); a decisão do canal está na
[ADR 0019](adr/0019-daytona-adapter-ssh-over-preview-url.md).

Para o Developer nada muda: a mesma Declaração de ambiente (`.factory/Dockerfile`), o mesmo
[Contrato de ambiente](environment-contract.md), as mesmas ferramentas e os mesmos usuários `builder` e `reviewer`.

Os mesmos requisitos de repositório da [instalação Lambda](lambda-installation.md) valem aqui, a começar pela branch base
protegida: o Builder tem o token de escrita durante a Execução, e quem impede escrita fora da branch do Trabalho é a
proteção do repositório. O opt-out por repositório também vale aqui: com `requireBaseProtection: false`
([configuração](local-installation.md)), o Operador aceita que a branch base fique sem barreira, e o Builder no Daytona
consegue fazer push ou merge direto nela, como o token de publicação da App.
A Visual evidence (`visualEvidence`, ligada por padrão) funciona igual aqui: o comando de publicação traz o programa inline e roda com o
`python3` do guest.

## 1. Pré-requisitos

- Uma organização no Daytona v2 e uma API key dela, com permissão de criar, ler e apagar Sandboxes e imagens. A key vale
  para a organização inteira: ela fica no host, num arquivo privado, e **nunca entra num Sandbox**.
- **Tier 3 ou acima.** Os builds de imagem e os Trabalhos precisam de saída de rede sem restrição (registries, `git`,
  `gh`, gerenciadores de pacotes). O adapter não define limite de rede: vale o padrão da organização, e nos tiers menores
  a saída é restrita, o que faz builds e comandos falharem por rede. O `doctor` não testa a saída; um build que falha por
  rede aparece como `ENVIRONMENT_BUILD_FAILED`, com a causa lida do log do build.
- No host, `ssh` (cliente OpenSSH) e `websocat` no `PATH`: o canal das ferramentas é o mesmo do Lambda. O `doctor` confere
  se os dois podem ser executados (`host-ssh`, `host-websocat`), uma vez só mesmo quando a instalação também usa o Lambda.

## 2. Arquivo da API key

A key fica num arquivo sob `credentials/` da instalação, e a configuração nomeia o arquivo, nunca a key. O arquivo precisa
ser um arquivo comum do usuário da Factory, com modo `600`, dentro de `credentials/` (criado pelo `setup` com modo `700`):

```sh
(umask 077 && printf '%s\n' "$DAYTONA_API_KEY" > /caminho/privado/factory/credentials/daytona-api-key)
```

Um perfil com a key escrita num campo é recusado, e a recusa nunca repete o valor.

## 3. `config.yaml`

```yaml
sandboxes:
  - adapter: daytona
    concurrency: 2                          # Slots do Daytona, obrigatório
    schemaVersion: 1
    installation: acme                      # rotula os Sandboxes e prefixa as imagens, obrigatório
    apiKeyFile: credentials/daytona-api-key # obrigatório
```

| Campo | Default | Observação |
| --- | --- | --- |
| `cpu` | 2 | vCPUs de cada Sandbox (o Daytona conta núcleos de 2 vCPUs: 2 vCPUs são 1 núcleo). |
| `memoryGiB` | 4 | |
| `diskGiB` | 10 | |

O tamanho é fixo: a Factory pede ao Daytona cada limite (`cpuMax`, `memoryMax`, `diskMax`) igual ao pedido, porque o
Sandbox sobe com os limites, e não com os pedidos.
| `maxBootSeconds` | 28200 (7 h 50 min) | 1 a 28800. Acima de 3600 é aceito e marcado como **não provado**. |
| `rotationMarginSeconds` | 1800 (30 min) | Menor que a duração; a rotação é igual à do Lambda. |
| `observationIntervalSeconds` | 30 | |

Não há `region` nem `architecture`: os Sandboxes são amd64, na região que o catálogo de CPU do Daytona dá. O Controle recebe
do perfil só a duração e a margem do boot. O template do `setup` continua só com `lambda`.

## 4. `factory doctor`

Não cria nada no Daytona. Checks:

| Check | Bloqueia quando |
| --- | --- |
| `host-ssh` | `ssh` (cliente OpenSSH) não pode ser executado a partir do `PATH` do processo. |
| `host-websocat` | `websocat` não pode ser executado a partir do `PATH` do processo. |
| `daytona-api-key-file` | O arquivo da key não existe, não é legível, está vazio ou não é privado. |
| `daytona-api` | A API não responde com a key (key recusada ou API inalcançável). |
| `daytona-region` | O catálogo de CPU não tem região que rode amd64. |

`daytona-boot-duration` sai `unverified` acima de 3600 s, como no Lambda.

## 5. Imagens (Preparar)

Igual ao Lambda: uma imagem por chave de ambiente (repositório, hash de `.factory/` e pin da release), construída pelo
Daytona com `.factory/` como contexto e o `factory-agent` copiado em `/opt/factory`, agora no papel `boot` como comando da
imagem. A imagem se chama `factory-<instalação>-<32 hex da chave>`. Uma imagem nova é verificada uma vez, num Sandbox
descartável que roda o doctor do agente e é apagado. Build que falha vira `ENVIRONMENT_BUILD_FAILED` com a causa do log;
contrato não atendido vira `ENVIRONMENT_CONTRACT_UNMET` com todos os itens; o retry do Operador
(`factory resume <trabalho> --retry-blocked-start <código>`) apaga a imagem recusada e a constrói de novo. Um build que o
Daytona não consegue alocar fica pendente: o adapter recusa depois de 30 min.

## 6. Boots (Iniciar, Observar, Parar)

- **Iniciar** cria sempre um Sandbox novo, não persistente, da imagem do Trabalho, na região da imagem, com o tamanho do
  perfil, as labels `software-factory-installation`, `software-factory-work` e `software-factory-boot`, o timeout de
  ociosidade desligado e um limite de tempo total de `maxBootSeconds` mais 300 s, depois do qual o Daytona o apaga
  sozinho: um Sandbox órfão de um host morto custa no máximo cerca de um boot. O ambiente do Sandbox leva só o payload do
  boot (a chave pública de sessão e a identidade do boot); nenhum segredo vai na criação. Depois, como no Lambda: o
  Sandbox em `started`, a host key do guest fixada no primeiro contato, o `dockerd` de pé, o clone do commit de partida
  dentro do guest, o pacote de skills e os artefatos restaurados. Qualquer falha apaga o Sandbox e confirma o fim.
- **Canal:** o OpenSSH do host com `websocat` como ProxyCommand para a preview URL da porta da ponte do agente (8022),
  com um token de preview curto, restrito àquela porta, pedido ao Daytona e renovado quando recusado. O Daytona não vê
  credenciais nem o conteúdo dos comandos em claro. Revisores, credenciais do Builder, interrupção por grupo de processos e
  quedas de canal são os do Lambda.
- **Observar** lê o Sandbox no Daytona: `started` é ativo; apagado, sendo apagado (`destroying`) ou não encontrado sem
  stop pedido é Perda, e o fim só é confirmado quando o Daytona não o encontra mais; parado ou em erro sem stop pedido é
  Perda, e a Factory o apaga e confirma o fim antes de relatar; transição ou falha da API é indeterminado.
- **Parar** coleta evidências e artefatos pelo canal, apaga o Sandbox e só confirma quando o Daytona o relata inexistente.
  Nada do disco é guardado: a Execution seguinte parte da branch do Trabalho.
- **Sem loss marker:** o Daytona não tem hook de término e um delete não avisa o guest. As paradas planejadas continuam
  cobertas pelo preservation gate e pelo Checkpoint; numa morte inesperada se perde o que não foi publicado.
- **Registros:** `<raiz>/daytona/works/<ambiente>/boots/<boot>/boot.json`, com a mesma forma dos do Lambda.

## 7. Reconciliação na partida do controller

Na partida, depois do lock exclusivo e antes de abrir o storage, o controller busca os Sandboxes pela label
`software-factory-installation` da instalação. A busca do Daytona é eventualmente consistente (um Sandbox recém-apagado ainda
aparece, um recém-criado pode faltar), então cada Sandbox achado é confirmado por uma leitura direta antes de qualquer decisão:

- não encontrado ou `destroyed` na leitura direta: nada a fazer;
- detido por um registro de boot não encerrado: listado para o Control, que para o boot de toda Execution que não está
  viva (e só confirma quando o Daytona relata o Sandbox inexistente);
- sem dono (um host que morreu antes de gravar o id, o Sandbox de verificação de um Preparar interrompido): apagado, com o
  fim confirmado por uma leitura direta;
- não verificável (a leitura direta falhou): deixado em paz e relatado como recurso desconhecido, que mantém o despacho
  fechado.

Um início sem resposta (o host não leu o id do Sandbox) só é encerrado quando nada achado ficou rodando nem sem
verificação. Toda rodada que achou algo grava um registro em `<raiz>/daytona/reconciliations/`. Uma busca que falha (key
ilegível, API fora) deixa o inventário do Daytona **desconhecido** (`SANDBOX_INVENTORY_UNAVAILABLE`), nunca vazio: os Slots
dele ficam fechados. Um Sandbox de outra instalação nunca é lido nem alterado.

Não provado em organização real: quanto tempo a busca leva para mostrar um Sandbox recém-criado. Um Sandbox criado
instantes antes de um crash e ainda ausente da busca só é achado na partida seguinte, ou apagado pelo próprio Daytona no
limite de tempo do boot.

## 8. Cleanup explícito de imagens

`factory cleanup-images` cobre também as imagens Daytona da instalação (com os dois adapters configurados, o relatório
junta as respostas e cada imagem diz o seu adapter):

```sh
factory cleanup-images                  # plano: lista as imagens da instalação e o que as detém
factory cleanup-images --yes            # apaga toda imagem removível
factory cleanup-images <nome> --yes     # apaga uma imagem; recusa se estiver em uso
```

Só imagens com o nome `factory-<instalação>-<32 hex>` são consideradas (imagens Daytona não têm labels). Uma imagem está
**em uso**, e nunca é apagada, enquanto o ambiente de algum Trabalho a registra, algum boot não encerrado roda dela, ou ela
ainda está `pending` ou `building`. Pedir pelo nome uma imagem em uso é recusado com `IMAGE_IN_USE` (saída 1). Sem
`--yes` nada muda. O comando roda ao lado do controlador, sem lock: use-o para imagens de Trabalhos encerrados.

## 9. Consumo

A Factory mede **Sandbox-segundos** por boot e não usa a API de gastos do Daytona: não há preço nem valor em dinheiro.

- **Por boot:** do `createdAt` que o Daytona dá ao Sandbox até o instante em que a Factory confirmou o Sandbox inexistente
  (o Daytona não guarda instante de um Sandbox apagado). É um teto: passa do real no máximo uma leitura do fim, e numa
  Perda observada depois de o controller ficar parado, o tempo parado. Um boot sem um dos dois instantes (por exemplo, um
  Sandbox que falhou antes de ser lido em `started`) é **desconhecido**, nunca 0; um boot que o Daytona recusou criar é
  `not-run`.
- **Builds:** contados por chave de ambiente em `<raiz>/daytona/image-builds.jsonl` (pedido, criado, falhou), com quantos
  Trabalhos usam cada chave.

`factory usage` mostra os dois, como no Lambda.

## 10. Limites desta release

Um Sandbox órfão de um host morto é apagado na partida seguinte do controller ou, antes disso, pelo próprio Daytona no
limite de tempo do boot.
