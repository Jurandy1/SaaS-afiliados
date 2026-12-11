# Deploy — Shopylitcs (Jurandy)

## Conta demonstração

Após `npm run seed:demo` (local) ou seed no ambiente:

- Email: `teste@gmail.com`
- Senha: `123456789`
- Admin: `/admin`

## Railway (recomendado)

1. Em [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub** → repo `Jurandy1/SaaS-afiliados`.
2. O `railway.toml` já define:
   - **Build:** `npm run build`
   - **Start:** `npm start` (Node escuta `PORT` do Railway)
3. Em **Variables**, cole as chaves de `railway.env.example` (valores reais do seu `.env` / Supabase / Stripe).
4. Gere o domínio público (Settings → Networking → Generate Domain).
5. Ajuste `PUBLIC_BASE_URL` para essa URL (ex.: `https://….up.railway.app`).
6. No Stripe, webhook → `https://SEU-DOMINIO/api/billing/webhook`.
7. No Supabase Auth → Site URL / Redirect URLs → mesma URL do Railway.

### Variáveis obrigatórias no Railway

| Variável | Uso |
|---|---|
| `SUPABASE_URL` | Projeto Supabase |
| `SUPABASE_ANON_KEY` | Auth cliente |
| `SUPABASE_SERVICE_ROLE_KEY` | Backend |
| `SUPABASE_DB_PASSWORD` | `npm run setup:db` / migrations |
| `PUBLIC_BASE_URL` | Stripe + push + links |
| `ADMIN_EMAIL` | Acesso `/admin` |
| `STRIPE_SECRET_KEY` | Billing |
| `STRIPE_WEBHOOK_SECRET` | Webhook Stripe |
| `STRIPE_PRICE_MONTHLY` / `_6M` / `_12M` | Planos |
| `CRON_SECRET` | Auth do sync externo |

Opcionais: `VAPID_*` (push), `CLAUDE_API_KEY` (fallback), Pinterest.

### Emissão fiscal

| Variável | Uso |
|---|---|
| `FISCAL_RESTRICTED_ENABLED` | `1` = testes na Sefin (produção restrita). Use `1` até homologar |
| `FISCAL_LAYOUT_VERSION` | `1.01` (default no código se ausente) |
| `FISCAL_PRODUCTION_ENABLED` | `0` até homologar; `1` libera emissão real |
| `FISCAL_CERT_ENCRYPTION_KEY` | Opcional (≥16). Sem ela usa `WHATSAPP_TOKEN_ENCRYPTION_KEY` / `WUZAPI_ADMIN_TOKEN` |
| `FISCAL_ICP_ROOTS_PEM` | Opcional: ACs ICP-Brasil (PEM ou caminho). Vazio usa `certs/icp-brasil.pem`, o pacote oficial do ITI |
| `FISCAL_XSD_PATH` | Opcional: zip do pacote XSD oficial; sem ele o servidor baixa do gov.br |
| `FISCAL_PARAMS_SERVICE` / `FISCAL_PARAMS_PREFIX` | Opcional: caminho da consulta de parâmetros municipais, se o padrão não responder |

Emissão: o afiliado importa o Relatório Mensal da Shopee, corrige pendências, emite o lote e **baixa** XML/PDF/ZIP no painel. E-mail automático à loja fica desligado por padrão (opt-in em Configurações).

Rode `npm run setup:db` para criar `fiscal_profiles`, `fiscal_imports`,
`fiscal_drafts` e `fiscal_events` (auditoria). Não habilite produção apenas por ter configurado as variáveis:
o cadastro de cada emitente, o tratamento de IBS/CBS e o certificado A1 também
precisam passar nas validações do módulo.

**Não** crie `PORT` — o Railway injeta sozinho.

Lista completa para colar: [`railway.env.example`](railway.env.example).

### Sync Shopee/Meta

O painel no Railway **serve a app**. O sync pesado continua via **Google Cloud** (Cloud Run + Scheduler) ou cron externo batendo em `/api/cron/sync` com `CRON_SECRET`.

```powershell
gcloud auth login
gcloud config set project SEU_PROJECT_ID
.\gcp\deploy.ps1 -ProjectId SEU_PROJECT_ID
```

Detalhes: `gcp/README.md`.

## Vercel (alternativa)

1. Importe o repo no Vercel (Framework: **Other**).
2. Configure as mesmas variáveis de ambiente.
3. App sobe como função serverless (`api/index.js` + `vercel.json`).

## Local

```bash
cp .env.example .env
# ou use railway.env.example como checklist
npm install
npm run setup:db
npm run seed:demo
npm start
```

http://localhost:3790
# WhatsApp em grupos (WuzAPI)

O módulo de disparos usa um segundo serviço no mesmo projeto Railway. Faça fork de
`https://github.com/asternic/wuzapi`, crie um serviço Railway a partir desse fork e
adicione um PostgreSQL exclusivo para ele. O serviço principal `SaaS AFILIADOS`
continua usando Supabase.

No serviço WuzAPI, configure pelo menos:

```env
WUZAPI_ADMIN_TOKEN=<token longo e aleatório>
WUZAPI_GLOBAL_ENCRYPTION_KEY=<chave de 32 bytes>
WUZAPI_GLOBAL_HMAC_KEY=<chave com 32 ou mais caracteres>
WEBHOOK_FORMAT=json
TZ=America/Sao_Paulo
```

Conecte `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` e `DB_NAME` ao PostgreSQL
desse serviço. Gere um domínio privado Railway para o WuzAPI; não exponha o
dashboard administrativo publicamente.

No serviço `SaaS AFILIADOS`, configure:

```env
WUZAPI_BASE_URL=http://NOME-DO-SERVICO.railway.internal:8080
WUZAPI_ADMIN_TOKEN=<o mesmo token administrativo do WuzAPI>
WHATSAPP_TOKEN_ENCRYPTION_KEY=<chave exclusiva para criptografar tokens no Supabase>
WUZAPI_WEBHOOK_HMAC_KEY=<o mesmo WUZAPI_GLOBAL_HMAC_KEY do WuzAPI>
WUZAPI_WEBHOOK_URL=https://SEU-DOMINIO/api/webhooks/wuzapi
WHATSAPP_SEND_INTERVAL_MS=30000
```

O deploy do SaaS executa a criação idempotente das tabelas no Supabase. O afiliado
então abre **Disparos WhatsApp**, conecta o número por QR Code e sincroniza os grupos.
O worker do serviço Node processa a fila persistente e o disparo automático; mantenha
ao menos uma réplica sempre ativa e configure `WUZAPI_BASE_URL` no serviço SaaS. No log
de inicialização, confirme `[whatsapp] worker de disparos iniciado` e
`[disparo automático] robô iniciado`. Se o disparo automático não for desejado nesse
serviço, defina `AUTO_POST_WORKER=0`.

**Persistência da sessão:** depois do QR, as chaves do "aparelho conectado" ficam no
PostgreSQL do WuzAPI, e ele reconecta sozinho após restart/deploy. Se esse banco for
apagado, todos os afiliados precisam ler o QR de novo. Os eventos `Connected`,
`Disconnected`, `LoggedOut` etc. chegam em `/api/webhooks/wuzapi` e atualizam o
status no Supabase; `LoggedOut` marca a instância como "Precisa de novo QR".

> WuzAPI/whatsmeow é uma integração não oficial. Use somente com consentimento,
> evite spam e informe o risco de bloqueio ou desconexão do número.
