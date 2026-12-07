# O contrato com o ChatGPT

A extensão depende de três chamadas HTTP que a interface web do chatgpt.com faz por baixo.
A OpenAI **não documenta** essas chamadas e pode mudá-las sem aviso. Este arquivo registra de onde
elas saíram, o que exatamente a extensão usa de cada uma e como conferir se ainda valem.

O código que conhece essas chamadas fica todo em `page-api.js` (`pageGetToken`, `pageList`,
`pageDelete` e, desde a v1.2.0, `pageProjects`). Quando o ChatGPT mudar, o conserto é ali e em nenhum outro lugar.

## De onde a especificação saiu

Ninguém leu documentação nem capturou tráfego antes de escrever o código. A extensão foi escrita
em 08/09/2026, numa sessão do Claude Code (`f8d97967-350b-4ebd-a29f-041a5dd14e6f`, cwd `~/lab`).
Os endpoints vieram do **conhecimento prévio do modelo** sobre a API interna do ChatGPT, que é
conhecida publicamente porque vários projetos abertos já a usam. O registro da sessão no ai-memory
mostra que ela não fez nenhuma busca na web nem leu nenhuma página. Ela só escreveu arquivos e
validou a sintaxe.

A validação foi **empírica**: o Eliezer carregou a extensão e apagou chats de verdade no mesmo
dia. Funcionou de primeira.

Na revisão de 07/12/2026, as três chamadas foram comparadas com fontes públicas (seção
"Referências" abaixo) e continuam iguais ao que dois projetos de setembro de 2026 descrevem. Essa
comparação **não foi feita contra o tráfego ao vivo**. Para isso existe o roteiro "Como conferir".

## As três chamadas

Todas rodam **dentro da aba do chatgpt.com** (`chrome.scripting.executeScript`, mundo `ISOLATED`).
Por isso os cookies da sessão vão junto (`credentials: 'include'`) e as URLs são relativas.

### 1. Token de acesso: `pageGetToken`

    GET /api/auth/session

- Sem header `authorization`, só com os cookies.
- **Usa da resposta:** `accessToken`, que vira `authorization: Bearer <token>` nas outras duas.
- Sem `accessToken` na resposta, a extensão entende que o usuário **não está logado**.
- O token expira. Se um lote recebe `401`, o service worker pede um token novo e refaz o lote
  (`background.js`, `runJob`).

### 2. Listar conversas: `pageList`

    GET /backend-api/conversations?offset=<n>&limit=<n>&order=updated[&is_archived=true]

- Paginação por `offset`/`limit`. O popup pede 50 por vez (`PAGE_SIZE` em `popup.js`).
- Com `&is_archived=true`, a lista traz as conversas arquivadas em vez das ativas.
- **Usa da resposta:** `items[].id`, `items[].title`, `items[].update_time` (cai para `create_time`
  se faltar), `items[].gizmo_id`/`gizmo_type` (para saber se o chat é de um Project, ver abaixo) e
  `total` (opcional, só para mostrar a contagem).
- A lista acaba quando uma página volta com menos de `limit` itens ou sem nada novo.

### 3. Apagar uma conversa: `pageDelete`

    PATCH /backend-api/conversation/<id>
    content-type: application/json
    authorization: Bearer <token>

    {"is_visible": false}

- É o que o botão **Delete** da própria interface envia.
- **Usa da resposta:** o status HTTP e, no `429`, o header `Retry-After`.
- A aba só faz **uma tentativa de um chat por chamada**, sem espera nenhuma. Todo o ritmo mora no
  service worker. Motivo (v1.2.1, hipótese ainda não medida): o Chrome estrangula os timers de aba em segundo plano (1 s ou
  mais por `setTimeout`). Na v1.2.0 a espera rodava dentro da aba, e o job chegou a ~3,3 s por
  chat (20 s a cada salto de 6), medido em uso real em 07/12/2026.
- Ritmo adaptativo (`TIMING` e `pace` em `background.js`): começa com **3 chats em paralelo e sem
  intervalo**, como na v1.1.0, que não teve problema de limite no uso real até onde se sabe.
- `429`: cai para 1 por vez com intervalo (250 ms, dobrando a cada 429, até 5 s) e pausa o job
  pelo `Retry-After` (sem o header: 2 s dobrando até 2 min). Depois de 20 acertos seguidos,
  acelera um degrau: corta o intervalo pela metade e, sem intervalo, volta a pôr mais um em
  paralelo. Seis pausas seguidas sem nenhum chat apagado param o job como **interrompido**, e o
  popup oferece Retomar.
- `401`: o token é renovado e o job segue de onde parou.
- `5xx` e erro de rede: 3 tentativas por chat, com espera crescente, contadas no service worker.
  Qualquer outro erro (`403`, `404`...) marca aquele chat como falha e segue.

**Apagar marca o chat como invisível.** Pelo nome do campo e pelas fontes abaixo,
`is_visible:false` é uma exclusão lógica: o chat some da conta e a interface não oferece como
trazê-lo de volta. O que o servidor faz com o registro depois disso não é visível daqui. Para o
usuário, apagar é definitivo.

### 4. Nomes dos Projects: `pageProjects` (v1.2.0, **não verificada**)

    GET /backend-api/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0[&cursor=<c>]

- Serve só para pôr o **nome** do projeto no selo que aparece ao lado do chat. "snorlax" é o nome
  interno dos Projects no ChatGPT.
- Diferente das outras três, esta chamada **também veio do conhecimento do modelo, e nenhuma fonte
  pública conferida em 07/12/2026 a cita**. Por isso o código não depende do formato da resposta:
  ele varre o JSON inteiro atrás de objetos com `id` começando em `g-p-` e um `display.name` ou
  `name`. Pagina pelo `cursor` (até 10 páginas).
- Se a chamada falhar, a extensão procura os links de projeto (`/g/g-p-...`) que já estão na
  barra lateral da aba. Se nada der certo, o selo aparece só como "Projeto", sem o nome. Nunca
  impede de listar nem de apagar.

## Chats dentro de Projects

O chat é de um Project quando `gizmo_id` começa com `g-p-` (ou quando `gizmo_type` é `snorlax`).
GPTs comuns também usam `gizmo_id`, mas com prefixo `g-` sem o `p-`, e não ganham selo. Na lista,
o chat de projeto mostra um selo discreto com o nome do projeto. A confirmação de exclusão diz
quantos chats selecionados estão em projetos e em quais. O filtro também procura pelo nome do
projeto.

**Ainda não sabemos se `/backend-api/conversations` devolve os chats de Projects.** A interface
mostra esses chats só dentro do projeto, e pelo menos um projeto público os deixa de fora. Se a
lista não os trouxer, o selo simplesmente nunca aparece. Incluir esses chats exigiria uma chamada
por projeto, que ninguém verificou ainda. Para conferir, veja o passo 2b do roteiro abaixo.

## O que a extensão não cobre

- **Exclusão em massa num request só.** Uma fonte de 2023 cita `PATCH /backend-api/conversations`
  (plural) com `{"is_visible": false}`, que seria o "apagar tudo" das configurações. A extensão não
  usa esse endpoint, porque ele apaga **tudo** e não uma seleção.

## Como conferir se o contrato ainda vale

Faça isso quando a extensão parar de funcionar ou antes de mexer em `page-api.js`. Leva uns 5
minutos.

1. Abra https://chatgpt.com logado e abra o DevTools (F12), aba **Network**, filtro `backend-api`.
2. **Listar:** recarregue a página. Procure a chamada `conversations?offset=...` e confira três
   coisas: o caminho, os parâmetros e se a resposta ainda tem `items[]` com `id`, `title` e
   `update_time`.
2b. **Projects:** abra um chat que está dentro de um projeto e veja se ele aparece na extensão com
   o selo do projeto. Se não aparecer, a lista principal não traz chats de projeto. Na aba
   Network, ao abrir o projeto, veja qual chamada traz os chats dele e se a
   `gizmos/snorlax/sidebar` existe (e com que formato).
3. **Apagar:** apague um chat descartável pelo menu `⋯ → Delete` da interface. Procure a chamada
   `PATCH conversation/<id>` e confira o método, o caminho e o corpo (`is_visible`).
4. Em cada chamada, clique com o botão direito → **Copy → Copy as fetch**. Compare os **headers**
   com os que a extensão manda (só `authorization`, `content-type` e `accept`). Se a interface
   passou a mandar algo que parece obrigatório (`oai-device-id`, `oai-client-version`, token
   "sentinel"...), isso é o primeiro suspeito quando a extensão recebe `403`.
5. Anote o resultado na tabela "Verificações" abaixo, com a data, mesmo que nada tenha mudado.

Sintoma por sintoma:

| O que a extensão mostra | Suspeito |
|---|---|
| "Você não está logado" estando logado | `/api/auth/session` mudou de caminho ou de formato (`accessToken`) |
| Lista vazia ou erro HTTP ao listar | caminho/parâmetros de `conversations` ou formato de `items` |
| Toda exclusão falha com `403`/`400` | header novo obrigatório, ou corpo do PATCH mudou |
| Exclusão "dá certo" mas o chat volta | o `is_visible:false` deixou de ser o que o Delete faz |
| Pausas longas ("Pausado pelo ChatGPT") ou job interrompido por 429 | rate limit mais apertado: baixar `TIMING.maxConcurrency` ou subir `TIMING.minGapMs` em `background.js` |
| Exclusão lenta sem nenhuma pausa | espera voltou a rodar dentro da aba (timers estrangulados), ou o `PATCH` ficou lento |
| Selo de projeto sem nome ("Projeto") | `gizmos/snorlax/sidebar` mudou ou não existe; o resto segue funcionando |

## Verificações

| Data | Como | Resultado |
|---|---|---|
| 08/09/2026 | Uso real: carregar a extensão e apagar chats | As três chamadas funcionaram |
| 07/12/2026 | Comparação com fontes públicas (sem tráfego ao vivo) | Iguais às fontes de set/2026; nenhuma cita header extra |
| 07/12/2026 | v1.2.0 escrita: ritmo sequencial e selo de projeto | `pageProjects` e o `gizmo_id` nos itens da lista ainda não foram vistos ao vivo |
| 07/12/2026 | v1.2.0 em uso real | ~20 s a cada 6 chats, sem pausa por 429: causa provável: a espera rodando dentro da aba em segundo plano. Tratado na v1.2.1; falta medir |

## Referências

Todas são engenharia reversa de terceiros, e nenhuma é da OpenAI. O peso de cada uma depende da
data.

- [iamnishantgaharwar/bulk-delete-for-chatgpt](https://github.com/iamnishantgaharwar/bulk-delete-for-chatgpt):
  commits de set/2026. É a mais detalhada e bate com a extensão: lista com `offset&limit&order=updated`,
  `&is_archived=true`, PATCH com `is_visible:false`, token de `/api/auth/session`. Pagina de 100 em
  100, apaga um por vez com 500 ms de intervalo, respeita `Retry-After` e deixa chats de Projects
  fora da lista. O ritmo sequencial da v1.2.0 foi copiado daqui e trocado pelo adaptativo na v1.2.1.
- [learnerLj/ai-chat-bulk-manager, `spec.md`](https://github.com/learnerLj/ai-chat-bulk-manager/blob/master/spec.md):
  atualizado em 30/09/2026. Mesmo PATCH e mesmo token, só `Authorization` + `Content-Type` como
  headers. Chama a operação de "soft delete".
- [terminalcommandnewsletter/everything-chatgpt](https://github.com/terminalcommandnewsletter/everything-chatgpt):
  último commit em 08/2023. É o mapeamento original da API interna, com `offset`/`limit`, `total` e
  o PATCH plural do "apagar tudo". Está velho, então serve como histórico e não como fonte atual.
