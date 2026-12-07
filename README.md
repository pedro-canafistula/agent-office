# Escritório de agentes

Escritório local onde um agente **gerente** conversa com você e delega o trabalho para agentes especialistas.
Cada especialista é o Claude Code rodando numa pasta sua, com o próprio `CLAUDE.md`. Tudo roda no seu computador,
usa o login da sua assinatura do Claude e aparece numa página web com um mapa em pixel art no estilo do Gather.

Serve para qualquer conjunto de projetos: trabalho, estudos, finanças, casa. Você descreve seus agentes num arquivo
(`agents.json`) e o mapa monta as salas sozinho.

## Requisitos

- Windows com PowerShell (o código deve rodar em macOS/Linux, mas só foi testado no Windows).
- [Node.js](https://nodejs.org) 24 ou mais novo no PATH.
- [Claude Code](https://claude.com/claude-code) instalado e com login feito uma vez (`claude` → entrar com a assinatura).
  O escritório **não** usa chave de API: se `ANTHROPIC_API_KEY` ou `ANTHROPIC_AUTH_TOKEN` estiverem definidas, ele
  avisa na inicialização, porque a cobrança iria para a chave e não para o plano.
- No PowerShell use `npm.cmd` em vez de `npm` se a política de execução bloquear o `npm.ps1`.

## Instalação

1. Clone o repositório **ao lado** das pastas dos seus agentes. Por padrão o escritório procura as pastas dos agentes
   na pasta de cima (`root: ".."`):

   ```
   meus-projetos\
     agent-office\   ← este repositório
     estudos\        ← um agente
     financas\       ← outro agente
   ```

2. Instale as dependências:

   ```powershell
   cd agent-office
   npm.cmd install
   ```

3. Crie sua configuração a partir do exemplo e ajuste os agentes (veja [Configurar os agentes](#configurar-os-agentes-agentsjson)):

   ```powershell
   Copy-Item agents.example.json agents.json
   ```

   Cada pasta de agente precisa existir. Um `CLAUDE.md` dentro dela, dizendo o que o agente sabe e como trabalha,
   deixa o especialista muito melhor.

4. (Opcional) Para mudar o jeito do gerente, copie `manager/CLAUDE.example.md` para `manager/CLAUDE.md` e edite.
   Sem esse arquivo, vale o exemplo.

`agents.json` e `manager/CLAUDE.md` são só seus: ficam fora do git, então um `git pull` nunca apaga a sua configuração.

## Como usar

### Página web (normal)

```powershell
npm.cmd start
```

Abra http://127.0.0.1:4317. Para mudar a porta, defina `OFFICE_PORT` antes de iniciar.

**Início automático (opcional)**: crie um atalho para `iniciar-office.cmd` na pasta Inicializar do Windows
(`Win+R` → `shell:startup`). Para rodar sem janela, salve um arquivo `agent-office.vbs` nessa pasta com a linha abaixo
(troque o caminho):

```vb
CreateObject("WScript.Shell").Run """C:\caminho\para\agent-office\iniciar-office.cmd""", 0, False
```

A saída vai para `data\server.log`. Se o Node for portátil (fora do PATH), defina a variável `NODE_DIR` com a pasta dele.
Para parar o servidor, encerre o processo `node.exe` que escuta na porta 4317 (`Get-NetTCPConnection -LocalPort 4317`).

- **Escritório** (`/`): o mapa, com o chat do gerente e os cartões de aprovação ao lado. Topo, mapa e chats ocupam
  exatamente a janela; o mural de tarefas fica abaixo, e só aparece se você rolar a página.
  A barra de cima é uma linha só: à esquerda o nome e a conexão; no meio o **Caso** (lista e **+ Novo caso**); à
  direita a pílula de tarefas, o botão **Auto** e o menu **⋯**, com a capacidade (casos e especialistas por vez),
  **Ativar notificações**, **Mural embaixo do mapa** (liga/desliga), **Log completo** e, separado e em vermelho,
  **Excluir caso…**. O menu fecha com clique fora ou Esc.
  Arraste o cabeçalho do chat para a metade esquerda ou direita da janela para encaixá-lo daquele lado do mapa
  (ou use o botão ⇄). Arraste a borda interna do chat para mudar a largura (duplo clique volta ao padrão).
  O botão ⧉ abre um **2º chat** com outro caso ao lado (de preferência um que esteja rodando): dá para conversar,
  aprovar e parar os dois casos sem trocar. Os cartões de aprovação desse caso aparecem só no 2º chat.
  Abrir no chat principal o caso que está no 2º chat troca os dois de lugar. Lado, largura e o caso do 2º chat ficam
  salvos neste navegador.
  O botão ↗ ("Abrir em janela"), no chat principal e no 2º chat, abre o chat do gerente daquele caso em **outra
  janela** (`/chat?case=<id>`), que dá para pôr em outro monitor: conversa, aprovações, imagens, ditado e Parar
  funcionam lá também. É uma janela por caso (clicar de novo só a traz para a frente). Enquanto ela estiver aberta,
  o caso sai do 2º chat e não aparece na lista dele; ao fechar a janela, ele volta para a lista. Os cartões de
  aprovação desse caso continuam aparecendo também como pop-up no canto inferior esquerdo do escritório, para não passarem despercebidos. Se o navegador
  bloquear a janela, libere os pop-ups para o endereço do escritório.
  Você é o boneco laranja ("Você"): ande com as setas ou WASD, ou clique no chão para ir até lá. Uma seta ou tecla
  WASD no meio do trajeto de um clique cancela o trajeto e segue a tecla. Chegue perto de
  um agente e aperte **X** (ou clique nele ou no nome dele) para ver o que ele faz e falar direto com ele.
  A gaveta tem dois modos, sempre indicados numa faixa no topo dela:
  - **Dentro do caso** (padrão): conversa na mesma sessão que o gerente usa com esse especialista no caso aberto; ele
    conhece a investigação e o gerente enxerga a conversa. Os cartões de aprovação dessas conversas ficam na gaveta; no
    chat do gerente aparece só uma linha "ESPECIALISTA (conversa direta) pede aprovação… [Abrir conversa]".
  - **Conversa direta**: um caso próprio, titulado `🔧 ESPECIALISTA: <primeira mensagem>`, sem o gerente. A primeira
    mensagem abre o caso; **Levar o resumo do caso atual** manda junto o resumo e as últimas mensagens do caso aberto.
    **Nova conversa** começa outra, **Auto** liga o modo auto só dela e **Excluir conversa** apaga o histórico. Esses
    casos aparecem na lista de casos com 🔧; escolher um abre a gaveta do especialista (o chat do gerente não muda).
    O `read_case` do gerente não os acha pelo título, só pelo id.
  **Ocultar detalhes** esconde Função, Quando usar, Pode alterar e Permissão (a escolha fica neste navegador).
  O mapa tem duas linhas de salas iguais com um corredor no meio: em cima a Recepção e as salas dos agentes, embaixo
  a Zeladoria e as salas vazias **Sala 1** e **Sala 2** (em `EXTRA_ROOMS` no `world.js`).
  À esquerda, na altura toda do mapa, fica a **Minha sala**, só sua: parede de vidro e porta para o corredor, janelas
  do chão ao teto, mesa grande, sofá, poltronas, bar e mesa de reunião. Nenhum agente senta ou passa por lá (o caminho
  dos agentes desvia dela; um agente com `"room": "Minha sala"` no `agents.json` fica fora do mapa, com aviso no
  console). Chegue perto da sua cadeira e aperte **X** (ou clique na cadeira ou na mesa) para sentar; o
  monitor acende. Para levantar, aperte **X**, uma seta ou WASD, ou clique no chão.
  Quando o gerente delega, ele anda até a mesa do especialista levando um envelope e volta quando recebe a resposta.
  O ícone acima de cada agente mostra o estado: `z` parado, `…` pensando, engrenagem usando ferramenta,
  `!` amarelo piscando pedindo aprovação, ✓ concluído, ✕ erro, ampulheta na fila.
  Para gastar pouco do computador, o mapa só redesenha enquanto alguém anda ou algum agente está trabalhando,
  e para de desenhar quando a aba não está visível.
  Enquanto algum agente trabalha, aparece o botão **Parar** ao lado de Enviar (ou aperte **Esc** no campo do chat):
  ele interrompe o gerente e todos os especialistas do pedido, inclusive os que estão na fila, e nega as aprovações
  pendentes. As sessões continuam salvas, então dá para mandar outra mensagem e seguir o caso.
- **Tabelas nas respostas**: tabelas markdown (cabeçalho, linha `|---|---|` e linhas de dados) viram tabela de verdade no
  chat, na gaveta e na janela do chat (↗): grade, cabeçalho em negrito e rolagem horizontal quando a tabela é larga.
  Aceita linhas coladas ao texto anterior (sem linha em branco) e alinhamento `:--`/`:-:`/`--:`; `|` dentro de `crases`
  ou escrito `|` fica na célula. Linhas com `|` sem linha separadora, de mesma largura, também viram tabela (a primeira
  é o cabeçalho); o resto continua como texto pré-formatado. As células entram só como texto, nunca como HTML.
- **Mural de tarefas (opcional)**: se o `agents.json` tiver `tasksFile`, aparece um quadro de cortiça na Recepção
  e um **mural compacto abaixo do escritório** (role a página para ver), com as mesmas colunas e a mesma visão
  (Quadro, Hoje, Semana e "Mostrar concluídas") do mural completo, só para ver. Clicar num cartão abre o mural
  completo com a tarefa já escolhida; **⤢ Abrir completo** abre sem escolher. **✕ Ocultar** (ou o item **Mural
  embaixo do mapa** no menu ⋯) esconde o mural compacto; o mesmo item do menu traz de volta. A escolha fica guardada
  no navegador (`localStorage`, chave `office.board.dock`). Setas e WASD só andam com o mapa visível na tela; com o
  mural na tela, as setas rolam a página.
  Chegue perto do quadro e aperte **X** (ou clique em "Mural") para abrir o kanban, uma tela sobre o escritório com as colunas
  **A fazer** e **Em andamento**; as **Concluídas** (as últimas 100, só leitura) ficam escondidas até você marcar
  **Mostrar concluídas** no topo (a escolha fica guardada no navegador). Cada coluna rola sozinha; os cartões mostram
  prioridade, prazo, ref e notas, com as atrasadas em destaque (fundo avermelhado, borda vermelha, selo "⚠ atrasada há N dias" e coluna "Atrasadas" em vermelho) e as de segurança marcadas. Fecha com ✕, Esc ou clique fora.
  No topo, o resumo **Hoje** (como o `/hoje`, calculado sem IA): quantas abertas, em andamento, atrasadas, vencendo em
  até 7 dias, P1 e de segurança, e por onde começar (atrasadas primeiro, depois prazo mais próximo, depois prioridade).
  Se houver aprovação pendente, o topo mostra um aviso; clicar nele fecha o mural para você responder no chat.
  **Visões** (botões no topo, a escolha também fica no navegador): **Quadro** (o kanban acima), **Hoje** (colunas
  Atrasadas, Vencem hoje, Em andamento e, com o filtro ligado, Concluídas hoje) e **Semana** (segunda a domingo, uma
  coluna por dia pelo prazo, com o dia de hoje destacado; à esquerda as atrasadas e à direita "Depois da semana ou sem
  prazo"; as concluídas aparecem no dia de `concluída em`, só com o filtro ligado).
  Clique numa tarefa aberta para ver a barra de ações, escreva uma observação se quiser e clique em **Iniciar com o gerente**:
  a tarefa passa de "A fazer" para "Em andamento" no arquivo (a linha não muda) e o gerente recebe o pedido.
  Por padrão abre um caso novo com o nome da tarefa; os botões de opção **Caso novo** / **Continuar neste caso** escolhem onde.
  **Continuar de onde parei**: se a tarefa já foi iniciada num caso (pelo mural ou pelo `start_task` do gerente), a barra
  de ações mostra esse botão, que só abre o caso (não manda nada ao gerente). Pedir **Caso novo** para essa tarefa pede
  confirmação antes, para não espalhar a mesma tarefa em vários casos. O vínculo fica em `data/task-cases.json` (título
  da tarefa → caso, o mais recente vale; nada é gravado no caderno). Casos antigos chamados `Tarefa: <título>` também
  são reconhecidos. Excluir o caso desfaz o vínculo.
  **Avisos de tarefas**: com o mural ativo, uma pílula no topo mostra "N pendente(s)" (ou "⚠ N atrasada(s)" em vermelho),
  o rótulo "Mural" no mapa ganha o mesmo selo e o título da aba leva o prefixo `(N⚠)` quando há atrasadas. Clicar na
  pílula abre o mural. O mural não abre sozinho ao carregar a página.
  A contagem é atualizada quando o caderno muda, quando a aba volta a ficar visível e na virada do dia. O botão **Concluir** (pede confirmação) move a tarefa escolhida
  para o fim de "Concluídas" como `- [x] (P#) Título — concluída em AAAA-MM-DD — ...` (nada é apagado).
  **Editar** (na barra de ações, só para tarefas abertas; as concluídas continuam só leitura) abre um formulário com
  título, prioridade, prazo (`AAAA-MM-DD`, ou "Sem prazo" para remover) e observações, uma por linha (a `ref:` é uma
  delas). Pede confirmação e reescreve só aquela linha, no mesmo lugar do arquivo; nenhuma outra linha, nem o histórico
  de concluídas, é tocada. Título de 3 a 200 caracteres, até 12 observações, e vale a mesma recusa de segredo e IP
  interno. Como a identidade da tarefa é um hash da linha, a tarefa editada ganha outro id (a barra de ações continua nela).
  O prazo de uma tarefa só pode ser alterado **2 vezes** (definir um prazo onde não havia não conta); a nova data
  precisa ser hoje ou futura. Cada alteração fica na linha como `— adiada: 1x` / `— adiada: 2x` e o cartão mostra
  "postergada 1x/2x". Com a data nova no futuro a tarefa deixa de aparecer como atrasada (o atraso é calculado pela data).
  **+ Nova tarefa** abre um formulário (título, prioridade, prazo, seção, ref, notas) e grava a linha no fim de
  "A fazer" (ou "Em andamento"); sem prioridade vale P2. Se já houver tarefa parecida, a página pergunta antes.
  Texto com cara de segredo (chave, token, senha) ou IP interno é recusado: escreva uma versão genérica.
  Os botões do mural gravam direto no arquivo, sem chamar agente nem gastar tokens; a confirmação é o próprio clique.
  **Excluir** (na barra da tarefa escolhida, com confirmação) apaga a linha do caderno de vez; só o mural exclui, o
  gerente não tem essa ferramenta. O mural compacto abaixo do mapa também cria tarefas: **+ Nova tarefa** abre uma linha
  (título, prioridade, prazo, seção) e grava direto, com as mesmas regras do mural completo.
  O gerente também mexe no caderno (veja "Caderno de tarefas pelo gerente"). Formato do arquivo:

  ```markdown
  ## Em andamento
  - [ ] (P1) Revisar o orçamento do mês — prazo: 2026-11-05 — ver planilha nova

  ## A fazer
  - [ ] (P2) Estudar capítulo 3

  ## Concluídas
  - [x] (P3) Organizar a pasta de notas
  ```

- **Caderno de tarefas pelo gerente**: com `tasksFile`, o próprio gerente cuida do caderno, sem agente de tarefas.
  Peça no chat ("cria uma tarefa P1 para...", "conclui a do certificado", "anota na tarefa X...", "o que tenho hoje?").
  Ferramentas: `list_tasks` e `today_tasks` (só leitura; `today_tasks` é a mesma visão do bloco Hoje) e
  `add_task`, `start_task`, `complete_task`, `note_task`. Cada gravação mostra um cartão de aprovação no gerente com a
  linha exata; no modo auto do caso ela passa sozinha (e fica no log). As regras são as do caderno: concluir move para
  "Concluídas" com a data, nada é apagado nem reescrito; anotar só acrescenta ` — nota` no fim da linha; se mais de uma
  tarefa combinar, o gerente pergunta qual; sem prioridade vale P2; texto com segredo ou IP interno é recusado.
  O mural se atualiza sozinho quando o gerente grava.

- **Jira pelo gerente (fase 1, só leitura)**: se existir `%LOCALAPPDATA%\agent-office\.env.jira`, o gerente ganha
  `jira_search` e `jira_get_issue` (Jira Cloud, API v3). O arquivo fica fora do projeto e do OneDrive, com as linhas
  `JIRA_SITE=https://<site>.atlassian.net`, `JIRA_EMAIL=...` e `JIRA_TOKEN=...` (token de API criado em
  id.atlassian.com); o nome casa com a regra de arquivos de segredo, então nenhum agente o lê. Só aparecem chamados
  **atribuídos ao usuário**: toda JQL é combinada com `assignee = currentUser()` (JQL com parênteses desbalanceados é
  recusada) e o resultado é conferido de novo pelo `accountId`. O conteúdo volta ao modelo marcado como dado não
  confiável, passa pela máscara de segredos e é truncado. Sem o arquivo, as ferramentas não existem. Reinicie o
  servidor depois de criar ou trocar o arquivo. Comentar, criar e fechar chamados ficam para a fase 2.

- **Imagens no chat**: cole com Ctrl+V, arraste para o campo de texto ou use o botão 📎 (PNG, JPEG, GIF ou WebP, até 5
  por mensagem). A página reduz o lado maior a 1600 px antes de enviar; as miniaturas aparecem acima do campo, com ✕ para
  remover. Vale no chat do gerente, no 2º chat e na gaveta de cada agente. A imagem vai só para o agente que recebe a
  mensagem (o gerente não repassa imagens aos especialistas: ele descreve o que viu na delegação) e não é gravada no
  histórico, que guarda só "N imagem(ns) anexada(s)".

- **Ditado**: o botão 🎤 ao lado do 📎 liga o ditado em pt-BR (clique de novo, ou envie, para parar). O texto cai no campo e
  você ainda aperta Enter para enviar. Usa o reconhecimento de voz do navegador (Chrome/Edge), que **envia o áudio ao
  serviço de voz do fabricante do navegador**: não dite dados sensíveis (segredos, IPs internos, nomes de clientes). Na
  primeira vez o navegador pede permissão do microfone; sem suporte (ex.: Firefox) o botão nem aparece.

- **Log simples** (`/log`): a linha do tempo de tudo o que aconteceu (mensagens, ferramentas, aprovações).

O servidor só aceita conexões do próprio computador (`127.0.0.1`) e de páginas servidas por ele mesmo.

### Terminal

```powershell
npm.cmd run cli
```

Fale com o gerente digitando normalmente. Comandos: `@ID <msg>` fala direto com um agente, `/new` abre um caso novo,
`/cases` lista os casos, `/case <n>` retoma um caso, `/exit` sai.

Não rode o terminal e a página web ao mesmo tempo: os dois gravam em `data/sessions.json`.

## Aprovações

Toda ferramenta que um agente quer usar passa por uma política (`src/permissions.ts`) antes de rodar:

| Resultado | Quando | Exemplos |
|---|---|---|
| Liberado | só leitura | `Read`, `Grep`, `ls`, `git status`, `aws ... describe/list/get` |
| Pede aprovação | pode mudar algo | comandos de shell em geral, `ssh`/`scp`, POST/PUT/DELETE, AWS CLI que não seja describe/list/get, serviços, registro do Windows, apagar arquivos, regras `alwaysAsk` |
| Bloqueado | nunca | ler `.env`, `secrets.env`, chaves `.pem`/`.key`; imprimir variáveis com KEY/TOKEN/SECRET/PASSWORD; escrever arquivos num agente `readonly`; regras `deny` do agente |

Quando precisa de aprovação, aparece um cartão no chat com o caso, o agente, a ferramenta, o motivo e o comando
só no chat do caso a que ele pertence. Aprovações de um caso que não está aberto em nenhum chat da página aparecem
como pop-up no canto inferior esquerdo, com o nome do caso, o agente e os botões Aprovar/Negar (e "Abrir caso").
**Aprovar** deixa rodar. **Negar** bloqueia; o texto opcional do campo vai para o agente como explicação.
Nos cartões de escrita de arquivo há também **Aprovar e liberar esta pasta**: aprova e passa a permitir, para aquele
agente, qualquer escrita dentro da pasta do arquivo (e subpastas), sem perguntar de novo, mesmo depois de reiniciar. A lista
fica em `data/writeGrants.json` (`{ "AGENTE": ["pasta", ...] }`); para tirar uma pasta, apague a linha e reinicie o
servidor. Segredos, agentes `readonly`, `writeOnly`, a regra de "só escreve na própria pasta" dos agentes `ask-local` e os
arquivos de segurança do escritório continuam valendo; raiz de disco não pode ser liberada.
Sem resposta em 50 minutos, o pedido é negado. A aba do navegador mostra quantas aprovações estão pendentes.

### Notificações do Windows

O item **Ativar notificações** (menu ⋯ da barra de cima) liga avisos do sistema (toast do Windows 11, no Edge/Chrome):

- **Aprovação pendente**: título com o caso e uma linha com agente · ferramenta · comando/alvo (já com segredos
  mascarados por `src/redact.ts`, truncado). A notificação traz os botões **Aprovar** e **Negar**, valem para todas as
  aprovações, inclusive as que continuam pedindo no modo auto (produção do Elastic, destrutivo...). Ela some quando a
  aprovação é resolvida em outro lugar. Clicar no corpo abre a página no caso.
- **Caso concluído**: quando o gerente termina um pedido (ou termina com erro).

Como funciona: a página abre o aviso e o service worker (`public/sw.js`) só repassa o clique do botão para a página
aberta, que responde pelo mesmo WebSocket do cartão de aprovação. Não há endpoint HTTP novo nem dado guardado.
Por isso a página (aba ou app instalado) **precisa ficar aberta**; sem ela, o clique em Aprovar só abre a página e
nada é decidido.

Dicas:
- Só avisa com a página escondida ou sem foco; com ela na frente você já vê o cartão.
- O Windows não mostra toast em "Não incomodar"/Assistência de foco.
- O Edge pode "dormir" abas em segundo plano (`edge://settings/system`, "Abas em repouso"): exclua este site ou
  instale como app (menu ⋯ > Aplicativos > Instalar este site como um aplicativo).
- Para desligar: clique no botão de novo (ou bloqueie o site nas configurações do navegador).

### Modo auto (por caso)

O botão **Auto** na barra de cima liga e desliga o modo auto do caso aberto (pede confirmação para ligar).
Começa sempre desligado. Ligado, aparece em destaque: botão laranja, "⚡ AUTO" no chat
e ⚡ na lista de casos. Vale só para aquele caso.

- As aprovações comuns do caso passam sozinhas, sem cartão: escritas de arquivo dentro da pasta do agente (agentes
  `ask`), comandos de shell sem regra especial e consultas `query_kiro` (leitura na AWS). Cada uma fica registrada no
  log do caso como "⚡ Aprovado pelo modo auto" (no chat, na gaveta do agente e no `/log`). Ao ligar, os cartões
  desse tipo que já estavam esperando são aprovados.
- **Continuam pedindo aprovação** (proteções):
  - produção do Elastic: chave admin, escritas pelo proxy do Kibana e objetos de cluster (regras do `policy.local.ts`;
    toda regra "pedir" de um `policy.local.ts` continua pedindo, a menos que ela diga `strict: false`);
  - comandos destrutivos (apagar, POST/PUT/DELETE/PATCH, ssh/scp, serviços, git destrutivo, registro, AWS CLI de escrita)
    e as regras `alwaysAsk`;
  - escrita de arquivo fora da pasta do agente;
  - mudanças nas configurações de segurança do escritório (`permissions.ts`, `policy.local.ts`, `redact.ts`,
    `server.ts`, `agents.json`, `.claude/settings*.json`);
  - ferramentas MCP que podem escrever (Jira, Notion etc.) e ferramentas desconhecidas;
  - comandos de shell que gravam arquivos (`>`, `Set-Content`, `cp`, `mv`...) em agentes somente leitura.
- O que é bloqueado continua bloqueado (segredos, regras `deny`, escrita em agente `readonly`).
- Trocar de caso não desliga: o caso continua em modo auto (e as aprovações comuns dele seguem passando sozinhas)
  enquanto você olha outro, e continua ligado quando você volta. Os casos em auto aparecem com ⚡ na lista.
- Desliga sozinho: com **Parar**, ao excluir o caso, ao reiniciar o servidor e quando nenhuma página do escritório
  fica aberta por 1 minuto.

## AWS pelo kiro (opcional)

Para ambientes onde a AWS só pode ser consultada pelo [kiro-cli](https://kiro.dev) no WSL, e só para leitura.
Um agente com o bloco `kiro` no `agents.json` ganha a ferramenta `query_kiro` e um painel **Credenciais AWS** na gaveta.
O shell desse agente continua sem acesso a `aws`, `wsl` e `kiro` (regra `deny`).

**Usar**
1. No access portal do IAM Identity Center, escolha a conta e o permission set (de preferência só leitura) e copie o
   bloco `export ...` da aba Linux/macOS.
2. Na gaveta do agente, cole no painel **Credenciais AWS** e clique em **Usar credenciais**. O campo é limpo na hora.
   Se souber quanto tempo a credencial dura, preencha **Expira em** (horas).
3. O escritório confirma a identidade pelo kiro (`sts get-caller-identity`) e mostra conta, permission set e ARN.
   Se o permission set não parecer só leitura, o painel avisa em vermelho.
4. Cada `query_kiro` mostra um cartão com a pergunta: **Aprovar só esta consulta**, **Permitir todas neste caso**
   (vale só para o caso do cartão, até a sessão AWS acabar) ou **Negar**.

**Credenciais**: só aceita credencial temporária (`ASIA`); `AKIA` é recusada. Uma role por vez (colar outra substitui).
Ficam só na memória do servidor (`src/awsSession.ts`): não passam pelo barramento de eventos, pelo histórico do caso,
pelo `/log` nem pelo disco, e a página nunca as recebe de volta. Vão para o kiro só no ambiente do processo filho
(`WSLENV`), nunca na linha de comando. São apagadas quando: o prazo informado acaba (sem prazo, no máximo 12 h), o kiro
recebe `ExpiredToken` ou a AWS recusa a credencial, você clica em **Encerrar**, ou o servidor reinicia.

**Só leitura, em camadas**
- o permission set que você escolhe no portal (a proteção real);
- o perfil do kiro `~/.kiro/agents/office-readonly.json` (no WSL): só a ferramenta `use_aws`, com `autoAllowReadonly`
  e `deniedServices` (`secretsmanager`, `ssm`, `sso`, `sso-oidc`, `cognito-identity`);
- o kiro roda com `--no-interactive`: o que não é leitura precisaria de aprovação e é negado. **Nunca** use
  `--trust-tools=` (no kiro 2.24, a lista vazia libera tudo) nem `-a`/`--trust-all-tools`;
- uma rede no escritório (`src/kiro.ts`) lê o `stream-json` do kiro: se aparecer uma chamada que não é leitura, ou
  que lê segredo/credencial (ex.: `ecr get-authorization-token`, `ec2 get-password-data`), o kiro é encerrado, a resposta
  descartada, a sessão encerrada e um alerta aparece no chat. Passam sem alarme só as chamadas que o AWS CLI responde
  sozinho, sem chamar a AWS: `help` como operação (`aws help`, `aws inspector2 help`, `… list-findings help`) e
  `--generate-cli-skeleton` como parâmetro de verdade (nunca como valor de outro parâmetro, nem junto de `help`
  com outros parâmetros). O kiro 2.24 ainda recusa `help` e escrita com skeleton por conta própria, sem encerrar nada;
- a sua aprovação de cada consulta (ou da sessão).

**Depois de atualizar o kiro**, rode `npm.cmd run kiro:selftest`. Ele usa credenciais falsas (nada autentica), cria e
apaga um perfil de teste e confere que leitura chega à AWS e que escrita e leitura de segredo são negadas pelo próprio kiro.
Saída 0 = passou, 1 = falhou (não use a integração), 2 = inconclusivo (rode de novo).

Configuração no `agents.json`: `"kiro": { "profile": "office-readonly", "distro": "Ubuntu", "region": "sa-east-1" }`
(`region` é a padrão quando o bloco colado não traz `AWS_REGION`). O `kiro-cli` e o `aws` precisam estar em
`~/.local/bin` no WSL, e o kiro já logado (`kiro-cli whoami`).

## Casos

Um caso agrupa uma sessão por agente, então dá para parar um assunto e retomar depois com o contexto.
O caso recebe o nome da primeira mensagem. Use **+ Novo caso** para começar do zero, ou escolha um caso antigo na lista
para continuar. A lista mostra primeiro o caso em que você mandou mensagem por último. **Excluir caso…** (menu ⋯) apaga o caso selecionado da lista e o chat salvo dele (clique duas vezes para confirmar;
as conversas guardadas pelo Claude Code em `~/.claude/projects` não são apagadas). Só dá para excluir um caso
quando nenhum agente estiver trabalhando nele.

**Vários casos ao mesmo tempo.** Cada caso tem a sua própria sessão do gerente, e trocar de caso na lista só muda o
que a tela mostra: o que está rodando nos outros casos continua.
- Até `maxManagers` casos (padrão 2) com o gerente trabalhando ao mesmo tempo. O próximo entra na fila com um aviso
  e começa quando um gerente terminar.
- Cada especialista atende um caso por vez (é a mesma pasta e os mesmos arquivos). Se ele estiver ocupado em outro
  caso, o pedido espera na fila, por ordem de chegada, com o aviso "Aguardando X (ocupado no caso Y)". Depois de
  30 minutos na fila, desiste e o gerente avisa. A sessão do especialista continua sendo uma por caso, então ele não
  mistura as conversas (os arquivos da pasta, sim, são os mesmos).
- Na Recepção há um boneco de gerente por vaga (GERENTE 1, GERENTE 2...). É só visual: continua existindo um único
  gerente, com uma sessão por caso. O nome embaixo do boneco mostra o caso que aquela vaga está atendendo (ou
  "livre", com o boneco parado). Clicar no boneco abre o caso dele. Cada boneco anda até os especialistas quando o
  gerente do seu caso delega.
- Na lista, ● marca os casos com agentes trabalhando. A faixa de atividade mostra também os outros casos
  (clique para abrir). Quando o gerente de outro caso responde, aparece um aviso no chat aberto.
- **Parar** e Esc param só o caso aberto e negam só as aprovações dele.
- Os gerentes não conversam entre si. Um caso aproveita outro só lendo (veja abaixo). Quando um caso chega a uma
  conclusão (ou você pede), o gerente grava o resumo final com `save_case_summary` em `data/cases/<id>.summary.md`;
  só o gerente daquele caso escreve esse arquivo.
- O mural e o gerente gravam no caderno uma alteração por vez (dentro do servidor elas não se cruzam), e nenhum
  dos dois grava se o arquivo mudou por fora enquanto isso (ex.: editado no Claude Code); aí é só tentar de novo.
O chat de cada caso fica salvo em `data/cases/<id>.jsonl`: depois de reiniciar o servidor, ou ao trocar de caso na lista,
a conversa volta como estava, já rolada até a última mensagem (aprovações que ficaram pendentes aparecem como expiradas).
Os casos ficam em `data/sessions.json` (fora do git); as conversas completas ficam em `~/.claude/projects`.

**Aproveitar outro caso:** no caso em que você quer continuar, peça ao gerente algo como "leia o caso *orçamento* e
continue daqui". Ele usa a ferramenta `read_case`, que procura pelo id ou por um trecho do título entre os 20 casos mais
recentes e devolve um resumo só de leitura daquele caso (mensagens suas, respostas do gerente e resultados dos
especialistas; sem chamadas de ferramenta nem aprovações; segredos mascarados; até ~6000 caracteres, ficando com a
parte mais recente), com o resumo final do caso no topo, se ele tiver sido gravado. Se mais de um caso combinar, o gerente mostra a lista e pergunta qual. Nada é movido nem copiado:
o outro caso continua como estava, e a leitura aparece como aviso no chat.

## Caretaker (o zelador)

O agente **CARETAKER** fica na Zeladoria, a primeira sala da linha de baixo do mapa. É um Claude rodando na pasta do próprio
escritório com as instruções do `CLAUDE.md` daqui. Peça a ele (direto ou pelo gerente) para explicar como algo
funciona, corrigir um problema, criar um agente novo ou mudar o visual. Toda escrita de arquivo dele pede aprovação,
e ele não reinicia o servidor: avisa quando a mudança precisa de reinício.
No exemplo, o `folder` dele é `agent-office`; se você clonou com outro nome de pasta, ajuste.

## Limite de uso do plano

- `maxConcurrent` em `agents.json` (1 a 4) limita quantos especialistas trabalham ao mesmo tempo, somando todos os
  casos; os outros esperam na fila. `maxManagers` (1 a 4, padrão 2) limita quantos casos têm o gerente trabalhando.
  Cada caso em paralelo consome o plano por conta própria, e o limite é da conta: quando bate, todos os casos param.
- Se o plano bater no limite de uso, o escritório para de aceitar pedidos e mostra quando libera.
  O botão **Tentar de novo** remove o bloqueio na hora (se o limite continuar ativo, ele volta no próximo pedido).

### Modelo (Sonnet ou Opus)

- O escritório define o modelo de cada sessão. O `"model"` do seu `~/.claude/settings.json` não vale aqui.
- O gerente roda em `managerModel` (padrão `sonnet`).
- A cada delegação, o gerente escolhe o modelo do especialista (`model` do `ask_agent`): sempre `sonnet`; `opus`
  só quando o usuário pedir explicitamente (o gerente nunca escala sozinho). O cartão de delegação no chat mostra uma etiqueta `sonnet`/`opus`.
- Conversa direta pela gaveta usa o `model` do agente, se tiver, senão `defaultModel` (padrão `sonnet`).
- Uma sessão retomada pode trocar de modelo de um turno para o outro.

## Configurar os agentes (`agents.json`)

| Campo | Para quê |
|---|---|
| `root` | pasta base das pastas dos agentes (padrão `..`, a pasta de cima do escritório). Aceita caminho absoluto |
| `maxConcurrent` | especialistas ao mesmo tempo, somando todos os casos (1 a 4) |
| `maxManagers` | casos com o gerente trabalhando ao mesmo tempo (1 a 4, padrão 2) |
| `managerModel` | modelo do gerente: `sonnet` (padrão) ou `opus` |
| `defaultModel` | modelo das conversas diretas pela gaveta: `sonnet` (padrão) ou `opus` |
| `tasksFile` | opcional: caderno de tarefas do mural e das ferramentas de tarefas do gerente (relativo a `root`). Sem ele, não há mural nem essas ferramentas |
| `alwaysAsk` (no topo) | expressões regulares que sempre pedem aprovação, para todos os agentes |
| `id` | sigla em maiúsculas usada pelo gerente e no `@ID` (até 12 caracteres) |
| `name`, `room` | nome e sala no mapa. Agentes com a mesma `room` ficam juntos; as salas aparecem na ordem do arquivo (3 por linha, Zeladoria e salas vazias por último). `"Minha sala"` é reservada para você |
| `folder` | pasta do agente dentro de `root` (precisa existir) |
| `purpose`, `whenToUse`, `canChange` | o que o gerente sabe sobre o agente para decidir a quem delegar |
| `protocol` | opcional: formato obrigatório das tarefas para esse agente (o gerente é avisado) |
| `mode` | `readonly`: não escreve arquivos. `ask`: toda escrita pede aprovação. `auto-local`: edita a própria pasta sem pedir. `ask-local`: grava só dentro da própria pasta, pelo `Write`/`Edit`, pedindo aprovação a cada vez (até no modo auto); fora da pasta e gravação pelo shell (`>`, `Set-Content`, `mkdir`…) são bloqueadas. O caminho é conferido de verdade: `..`, maiúsculas/minúsculas, links simbólicos e junções não escapam da pasta, e arquivos com hard link são recusados |
| `model` | opcional: `sonnet` ou `opus` nas conversas diretas com esse agente (troca o `defaultModel`). Nas delegações, quem escolhe é o gerente |
| `alwaysAsk` | expressões regulares extras que sempre pedem aprovação para esse agente (ex.: `main\\.py`) |
| `deny` | lista de `{ "pattern": "...", "reason": "..." }`: comandos de shell sempre bloqueados para esse agente, com o motivo que ele recebe |
| `autoWrite` | só com `ask-local`: subpastas da pasta do agente (relativas, sem `..`, ex.: `["securityHub/coleta"]`) onde `Write`/`Edit` gravam sem cartão. O resto da pasta continua pedindo. Não vale se houver link (junção/symlink) no caminho até a subpasta, nem para pastas irmãs (`coleta2`) |
| `writeOnly` | só com `ask-local`: os únicos arquivos (relativos à pasta do agente, ex.: `["tarefas.md"]`) que ele pode gravar, com aprovação a cada vez. Qualquer outro arquivo, dentro ou fora da pasta, é bloqueado. O caminho real precisa ser idêntico: nomes parecidos (`tarefas.md.bak`, `tarefas2.md`), links e junções não passam |
| `kiro` | opcional: `{ "profile", "distro", "region" }` liga a consulta à AWS pelo kiro para esse agente (veja "AWS pelo kiro") |

Comece com tudo em `readonly` e vá liberando. Depois de mudar o `agents.json`, reinicie o servidor.

## Estrutura

```
agents.example.json        exemplo de agentes (copie para agents.json)
CLAUDE.md                  instruções do Caretaker
manager/CLAUDE.example.md  instruções do gerente (copie para manager/CLAUDE.md para mudar)
iniciar-office.cmd         sobe o servidor em segundo plano (início automático)
src/server.ts              servidor web + WebSocket, aprovações, casos
src/cli.ts                 versão de terminal
src/runner.ts              roda o gerente e os especialistas pelo Claude Agent SDK
src/askAgentTool.ts        ferramentas ask_agent, read_case e save_case_summary do gerente
src/permissions.ts         política de aprovação
src/redact.ts              tira segredos dos eventos antes de mostrar
src/awsSession.ts          credenciais AWS coladas no painel (só em memória)
src/kiro.ts                roda o kiro-cli no WSL e encerra se ele tentar algo proibido
src/kiroTool.ts            ferramenta query_kiro e verificação da identidade
src/kiroSelftest.ts        autoteste do kiro (npm.cmd run kiro:selftest)
src/tasks.ts               caderno de tarefas (tasksFile): lê, cria, inicia, anota, edita (mural), conclui e o resumo Hoje
src/tasksTool.ts           ferramentas de tarefas do gerente (list/today/add/start/complete/note_task)
src/sessions.ts            casos (data/sessions.json)
src/caseLog.ts             histórico de cada caso (data/cases/)
src/usage.ts               filas (gerentes, cada especialista, vagas) e bloqueio por limite
public/world.js            mapa em pixel art (salas, bonecos, caminhada)
public/                    página do escritório e log simples
```

Checagem de tipos: `npm.cmd run typecheck`.

## Problemas comuns

- **"No Claude Code login found"**: rode `claude` uma vez e entre com a assinatura.
- **`npm` não roda no PowerShell**: use `npm.cmd`.
- **"agents.json not found"** ou **"folder for X not found"**: crie o `agents.json` a partir do exemplo e confira `root` e `folder`.
- **Servidor caiu sozinho**: costuma ser falta de memória com muitos agentes abertos. Feche programas pesados ou deixe
  `maxConcurrent` e `maxManagers` em 1. As aprovações pendentes se perdem, mas os casos continuam em `data/sessions.json`.
- **Credenciais AWS: "O WSL está parado… HCS 0x80070569"** (antes aparecia como "kiro saiu com código 4294967295"):
  a VM do WSL estava desligada e o Windows não deixou o escritório ligá-la. Abra o Ubuntu num terminal (`wsl`), deixe
  aberto e cole as credenciais de novo. Enquanto a sessão AWS estiver ativa, o escritório mantém a VM acordada sozinho
  (um `sleep` no WSL, encerrado junto com a sessão). Se nem o terminal abrir o Ubuntu, é política do Windows (direito
  "Fazer logon como serviço" para `NT VIRTUAL MACHINE\Virtual Machines`): fale com o suporte.
- **Página não conecta**: abra pelo endereço `127.0.0.1` ou `localhost` com a porta certa; outros nomes são recusados.
