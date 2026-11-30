# Pagamentos — assinatura no cartão (Mercado Pago + Cloudflare)

```
membros.html ──ASSINAR──▶ Worker /assinar ──▶ Mercado Pago (cria assinatura) ──▶ checkout
Mercado Pago ──aviso──▶ Worker /webhook ──consulta MP──▶ Firebase members/<uid> (level, paidUntil, sub)
```

- **worker.js** é o programa inteiro (um arquivo, sem instalar nada). Preços ficam nele (`PLANOS`).
- O site só guarda o endereço do Worker (`PAGAMENTOS_URL` em `membros.html`). Nenhum segredo vai para o site.
- Acesso: nível sobe quando há cobrança aprovada; `paidUntil` = próxima cobrança + 3 dias.
  Cancelou ou o cartão falhou: não há novas cobranças e o acesso acaba sozinho em `paidUntil`.

## 1. Mercado Pago — aplicação e credenciais

1. Entre em **mercadopago.com.br/developers** → **Suas integrações → Criar aplicação**.
2. Tipo **Pagamentos online**; quando perguntar o produto, escolha **Assinaturas**.
3. Para testar: dentro da aplicação, **Contas de teste → Criar conta de teste**: crie uma **Vendedor** e uma **Comprador** (país Brasil).
   - Entre no painel de desenvolvedor **com a conta Vendedor de teste**, crie uma aplicação nela e copie o
     **Access Token** dela (começa com `APP_USR-`). É este que vai no Worker durante os testes.
   - Anote o **e-mail da conta Comprador de teste** (vai em `MP_PAYER_EMAIL_TESTE`).
4. Para valer de verdade: na sua aplicação real, **Credenciais de produção** (o Mercado Pago pede dados do negócio)
   e copie o **Access Token** de produção.

**O Access Token é secreto.** Ele só vai no painel da Cloudflare (passo 3). Nunca no site, no GitHub ou em conversas.

## 2. Firebase — conta de serviço

console.firebase.google.com → projeto **comunidade-preppers-br** → ⚙️ **Configurações do projeto → Contas de serviço**
→ **Gerar nova chave privada**. Baixa um arquivo `.json`: guarde com cuidado (dá acesso total ao banco).

## 3. Cloudflare — criar o Worker

1. Crie a conta grátis em **dash.cloudflare.com**.
2. **Workers & Pages → Create → Start with Hello World** → nome **`preppers-pagamentos`** → **Deploy**.
3. **Edit code** → apague tudo, cole o conteúdo de `pagamentos/worker.js` → **Deploy**.
4. **Settings → Variables and Secrets → Add** (tipo **Secret** nos três primeiros):

| Nome | Valor |
|---|---|
| `MP_ACCESS_TOKEN` | Access Token do Mercado Pago (de teste no passo 1.3, depois o de produção) |
| `MP_WEBHOOK_SECRET` | "Assinatura secreta" dos webhooks (passo 4) |
| `FIREBASE_SERVICE_ACCOUNT` | o conteúdo **inteiro** do arquivo `.json` do passo 2 |
| ou, se o painel disser *too large*: `FIREBASE_CLIENT_EMAIL` | o valor de `"client_email"` do `.json` (sem aspas) |
| e `FIREBASE_PRIVATE_KEY` | o valor de `"private_key"` do `.json`, de `-----BEGIN PRIVATE KEY-----` até `-----END PRIVATE KEY-----\n` (sem as aspas) |
| `MP_PAYER_EMAIL_TESTE` (Text) | só durante o teste: e-mail do Comprador de teste. **Apague ao ir para produção.** |

5. Abra o endereço do Worker (`https://preppers-pagamentos.<sua-conta>.workers.dev`). Deve mostrar algo como
   `{"mercado_pago":"configurado ...","webhook_assinatura":"configurada","firebase":"configurado"}`.

## 4. Mercado Pago — webhooks

Na aplicação (a de teste ou a de produção) → **Webhooks → Configurar notificações**:
- URL: `https://preppers-pagamentos.<sua-conta>.workers.dev/webhook`
- Eventos: **Planos e assinaturas** (assinaturas e pagamentos recorrentes)
- **Salvar** → copie a **Assinatura secreta** e coloque em `MP_WEBHOOK_SECRET` (passo 3.4).

## 5. Ligar no site

Passe o endereço do Worker para colocar em `PAGAMENTOS_URL` (`membros.html`). O endereço não é segredo.

## 6. Testar

Com as credenciais de teste: entre no site com uma conta, **Membros → Operador → Mensal → Pagar com cartão**.
No checkout, entre com a **conta Comprador de teste** e use um cartão de teste do Mercado Pago
(developers → Cartões de teste; nome do titular `APRO` = aprovado). Volte ao site: em segundos o nível muda para Operador.
Teste também **Cancelar assinatura**.

## 7. Produção

Troque `MP_ACCESS_TOKEN` pelo de produção, **apague `MP_PAYER_EMAIL_TESTE`**, configure o webhook na aplicação de
produção e troque `MP_WEBHOOK_SECRET` pela assinatura secreta dela.

## Mudar preços

Edite `PLANOS` no `worker.js` (e o texto/`PRECOS` em `membros.html`). Vale para assinaturas novas; as existentes
continuam com o valor contratado.

## Publicação das aulas pagas (opcional)

Com o secret `ADMIN_TOKEN` (mín. 32 caracteres, gere com `openssl rand -hex 32`), o Worker aceita
`POST /admin/cursos` com `Authorization: Bearer <ADMIN_TOKEN>` e corpo `{ "<slug>": { "title", "html" } }`:
grava só em `cursos/<slug>` no Firebase. `GET /admin/cursos` lista o que está publicado. Sem o secret a rota não existe.

## Alertas push (todos os membros, desde Sentinela)

O mesmo Worker envia os alertas push (notificações no celular e no computador, mesmo com o site fechado).
Não precisa de chave nova nem de serviço extra: a chave dos alertas é criada sozinha na primeira vez e fica
no banco, num lugar que o site não consegue ler (`segredos/vapid`).

**Para ligar (uma vez):**
1. Cloudflare → **Workers & Pages → preppers-pagamentos → Edit code** → apague tudo, cole o `pagamentos/worker.js`
   atualizado → **Deploy**.
2. **Settings → Triggers → Cron Triggers → Add** → em *Cron expression* coloque `* * * * *` (a cada minuto) → **Add**.

Pronto: a cada minuto o Worker confere terremotos (USGS) e tempestades solares (NOAA) e entrega os alertas.
O endereço do Worker deve mostrar `"alertas_push": "ligados (versão 2)"`.

- **Automáticos:** tremor no Brasil (M3+), terremoto forte na América do Sul (M6.5+), grande no mundo (M7+, com
  aviso de tsunami), tempestade geomagnética G3/G4/G5 e explosão solar classe X. No máximo 3 eventos novos por minuto.
- **Manuais:** Admin → 🔔 ALERTAS PUSH (todos ou só um estado). A lista do INMET aparece ali, vinda do seu navegador
  (o INMET não responde a servidores fora do Brasil), com o botão "USAR NO ALERTA".
- **Sala de Mentoria:** o fundador recebe aviso quando um Comando escreve (no máximo um a cada 5 min por membro) e o
  membro recebe aviso quando o fundador responde.
- Quem recebe: qualquer conta do site (Sentinela grátis, Operador e Comando) que ativar os alertas, e o admin.
  Os avisos da Sala de Mentoria continuam só para Comando em dia. Cada membro escolhe os tipos e o estado em
  **Membros → Alertas push**.
- iPhone/iPad: só com o site adicionado à Tela de Início (iOS 16.4+); a página Membros mostra o passo a passo.
- Plano grátis da Cloudflare: cada execução entrega até 28 aparelhos; com mais gente, o resto sai nos minutos seguintes.

## E-mails (Brevo)

O Worker envia os e-mails pelo Brevo: campanhas pelo Admin (📧 E-MAILS) e uma sequência automática.

**Secrets / variáveis no Worker**

| Nome | Tipo | Valor |
|---|---|---|
| `BREVO_API_KEY` | Secret | Brevo → Configurações → SMTP & API → Chaves de API (começa com `xkeysib-`) |
| `EMAIL_REMETENTE` | Text (opcional) | remetente autorizado no Brevo; padrão `contato@preppersbr.com` |
| `EMAIL_NOME` | Text (opcional) | nome do remetente; padrão `Julio · PREPPERS BR` |
| `EMAIL_LIMITE_DIA` | Text (opcional) | máximo por dia; padrão 280 (plano grátis do Brevo = 300) |
| `HOTMART_HOTTOK` | Secret (opcional) | Hotmart → Ferramentas → Webhook → o "hottok" da sua conta |

- Modelos: `emails/auto/*.html` no site (`{{ params.NOME }}` e `{{ params.DESCADASTRO }}`).
- Automático (minuto 7 de cada hora): oferta do Guia 2 dias após o cadastro (só contas criadas depois de ligar),
  lembrete 5 dias depois para quem não comprou, pedido de depoimento 7 dias após a compra no Hotmart.
- Descadastro: link assinado no rodapé e botão "cancelar inscrição" do Gmail/Outlook → `emails/bloqueados`.
- Hotmart: Ferramentas → Webhook → URL `https://<seu-worker>/hotmart`, versão 2.0.0, eventos
  Compra aprovada, Compra completa, Compra reembolsada, Chargeback e Compra cancelada.
