# ChatGPT Chat Manager

Extensão Chrome (Manifest V3) para **selecionar vários chats do ChatGPT e apagar todos de uma vez**.

## Instalar

1. `chrome://extensions`
2. Ligue **Modo do desenvolvedor** (canto superior direito)
3. **Carregar sem compactação** → escolha esta pasta (`chatgpt-chat-manager`)
4. Fixe a extensão na barra (ícone da lixeira verde)

## Usar

1. Abra uma aba em `https://chatgpt.com` e esteja logado
2. Clique no ícone da extensão
3. Marque os chats → **Apagar N chats** → confirmar

Atalhos da lista:
- **Clique** na linha alterna a seleção (não precisa acertar o checkbox)
- **Shift + clique** seleciona um intervalo
- **Selecionar visíveis** marca tudo que está na lista no momento (respeita o filtro)
- **abrir** abre aquele chat numa aba nova, para conferir antes de apagar

Outros controles:
- **Filtrar por título** — filtra só entre os chats já carregados; use *Carregar todos* antes de filtrar a base inteira
- **Arquivados** — lista as conversas arquivadas em vez das ativas (dá para apagá-las também)
- **Carregar mais / Carregar todos** — a lista também carrega sozinha ao rolar até o fim

## A exclusão roda em segundo plano

Quem executa a exclusão é o **service worker**, não o popup. Consequências práticas:

- **Pode fechar o popup no meio.** O trabalho continua.
- O **badge do ícone** mostra quantos ainda faltam (verde). No fim vira `ok` verde, ou o número
  de falhas em vermelho.
- Reabrindo o popup, ele reencontra o job e volta a mostrar a barra de progresso.
- **Cancelar** interrompe depois do lote em andamento — o que já foi apagado permanece apagado.
- Se o Chrome encerrar o service worker no meio (ele faz isso quando acha que está ocioso), o job
  é marcado como **interrompido** e o popup oferece **Retomar** — os ids que faltavam ficam salvos
  em `chrome.storage.session`.

## Como funciona

A extensão não automatiza cliques no menu de cada chat. Ela chama a mesma API interna que a
própria interface do ChatGPT usa, executando o código **dentro da aba do chatgpt.com** via
`chrome.scripting.executeScript` — então a sessão (cookies) já está lá, e nenhum dado sai
do seu navegador.

    popup ──── lista ────────────────┐
      │                              ├──> aba chatgpt.com
      └── startDelete ──> service ───┘      GET   /api/auth/session          -> accessToken
                          worker             GET   /backend-api/conversations -> lista (paginada)
                            │                PATCH /backend-api/conversation/<id>  {is_visible:false}
                            └── jobUpdate ──> popup (se estiver aberto) + badge

O `PATCH ... is_visible:false` é exatamente o que o botão **Delete** da interface faz.

A exclusão roda em lotes de 6, com 3 requisições simultâneas e retry automático em `429`
(rate limit) e erros `5xx`. Um `401` no meio de um job longo dispara renovação do token e o
lote é refeito.

## Testes

    npm test

Não precisa de Chrome: `test/mock.js` simula as APIs `chrome.*` e o `fetch` da página, e os testes
importam o `background.js` **real**. Cobrem os três caminhos que importam:

- `delete.test.js` — lote com falha permanente (403), retry bem-sucedido em 429, badge e `ackJob`
- `recover.test.js` — service worker morto no meio → `interrupted` → **Retomar** conclui o resto
- `cancel.test.js` — cancelamento no meio, sem perder a conta (`ok + falhas + pendentes == total`)

## Limitações

- Depende de API interna e não documentada da OpenAI. Se ela mudar, o ponto de conserto são as três
  funções `pageGetToken` / `pageList` / `pageDelete` em `page-api.js`. De onde esse contrato saiu,
  o que a extensão usa de cada chamada e como conferir se ainda vale: [`docs/API-CHATGPT.md`](docs/API-CHATGPT.md).
- **Apagar é definitivo.** Não existe desfazer, nem lixeira.

## Arquivos

    manifest.json    permissões, popup e service worker
    page-api.js      as 3 funções injetadas na aba + helpers de injeção
    background.js    service worker: o job de exclusão (lotes, retry, cancelar, retomar, badge)
    popup.html/css   UI (tema claro/escuro automático)
    popup.js         lista, filtro, seleção; delega a exclusão ao service worker
    test/            mock das APIs do Chrome + 3 testes de integração
    docs/            o contrato com o ChatGPT (origem, chamadas, como reconferir)
    icons/           ícones gerados
