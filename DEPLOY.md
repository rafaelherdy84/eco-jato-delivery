# 🚀 Deploy em Produção — `https://iavitrini.com.br/ecojato`

Arquitetura recomendada para publicar a **Eco Jato Delivery** em subcaminho sem mexer no restante do domínio `iavitrini.com.br`:

```text
Cliente / Webhook
   │
   ▼
https://iavitrini.com.br/ecojato/*   (Cloudflare DNS + Worker Proxy)
   │
   ▼
https://SEU-SERVICO.up.railway.app/ecojato/*   (Railway — Node 22 Docker)
```

---

## Passo 1 — Subir a aplicação no Railway

### Opção A (Mais rápida — pelo terminal com Railway CLI)
```bash
cd eco-jato-delivery
railway up
```
O Railway detectará automaticamente o `railway.json` e o `Dockerfile`, fará o build do backend + frontend e iniciará na porta dinâmica `PORT` com healthcheck em `/api/health`.

### Opção B (Via GitHub no painel do Railway)
1. Suba a pasta `eco-jato-delivery` para um repositório no GitHub.
2. No [Railway](https://railway.com), clique em **New Project → Deploy from GitHub Repo**.
3. O Railway lerá automaticamente `railway.json` e `Dockerfile`.
4. Em **Settings → Networking → Public Networking**, clique em **Generate Domain** para obter a URL (ex.: `https://eco-jato-production.up.railway.app`).

---

## Passo 2 — Configurar Variáveis de Ambiente no Railway

No serviço criado no Railway, abra a aba **Variables** e adicione:

### Obrigatórias para rodar em `iavitrini.com.br/ecojato`
```env
NODE_ENV=production
TZ=America/Belem
BASE_URL=https://iavitrini.com.br/ecojato
BASE_PATH=/ecojato
ADMIN_PASSWORD=SUA_SENHA_FORTE_AQUI
ACTION_LINK_SECRET=GERE_UMA_CHAVE_ALEATORIA_LONGA_AQUI
```

### Modo Demo vs Produção Real
- Para **testar online imediatamente** sem credenciais externas:
  ```env
  DEMO_MODE=true
  ```
- Para **produção real** (Google Sheets + Agenda + Pix Mercado Pago + Gemini + WhatsApp):
  ```env
  DEMO_MODE=false
  GOOGLE_SHEET_ID=...
  GOOGLE_CALENDAR_ID=...
  GOOGLE_SERVICE_ACCOUNT_EMAIL=...
  GOOGLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
  MP_ACCESS_TOKEN=...
  MP_WEBHOOK_SECRET=...
  GEMINI_API_KEY=...
  GEMINI_MODEL=gemini-2.5-flash
  WHATSAPP_PROVIDER=evolution
  EVOLUTION_API_URL=...
  EVOLUTION_API_KEY=...
  EVOLUTION_INSTANCE=ecojato
  SMTP_HOST=smtp.gmail.com
  SMTP_PORT=587
  SMTP_USER=...
  SMTP_PASS=...
  ```

> **Dica (Modo Demo persistente):** Se quiser manter o banco `demo-db.json` salvo entre redeploys no Railway enquanto testa em `DEMO_MODE=true`, crie um Volume montado em `/app/backend/data`. Em produção com Google Sheets (`DEMO_MODE=false`), não precisa de volume.

---

## Passo 3 — Ligar `iavitrini.com.br/ecojato` na Cloudflare

> **Pré-requisito:** O registro DNS de `iavitrini.com.br` (e `www`, se usado) na Cloudflare deve estar com a **nuvem laranja (Proxied)** ativada.

### Opção A — Direto pelo painel da Cloudflare (sem CLI, ~2 minutos)
1. Acesse **Cloudflare Dashboard → Workers & Pages → Create → Create Worker**.
2. Dê o nome `ecojato-proxy` e clique em **Deploy**.
3. Clique em **Edit code**, apague o código padrão e cole o conteúdo de `deploy/cloudflare-worker/worker.js`.
4. Troque `DEFAULT_UPSTREAM` pela URL gerada no Railway (ex.: `https://eco-jato-production.up.railway.app`) — ou configure em **Settings → Variables and Secrets** a variável `UPSTREAM_ORIGIN`.
5. Clique em **Deploy**.
6. Volte ao domínio **iavitrini.com.br → Workers Routes → Add route** e adicione estas 2 rotas apontando para `ecojato-proxy`:
   - `iavitrini.com.br/ecojato`
   - `iavitrini.com.br/ecojato/*`
   *(Se também usar `www`, adicione `www.iavitrini.com.br/ecojato` e `www.iavitrini.com.br/ecojato/*`.)*

### Opção B — Via Wrangler CLI
```bash
cd deploy/cloudflare-worker
# Edite UPSTREAM_ORIGIN em wrangler.toml com sua URL do Railway
npx wrangler login
npx wrangler deploy
```

---

## Passo 4 — URLs Finais & Webhooks

Depois de publicar, seus endereços oficiais serão:

- **Site de Agendamento:** `https://iavitrini.com.br/ecojato`
- **Painel de Gestão (Admin):** `https://iavitrini.com.br/ecojato/admin`
- **Healthcheck:** `https://iavitrini.com.br/ecojato/api/health`
- **Webhook Mercado Pago (Pix):** `https://iavitrini.com.br/ecojato/api/webhooks/mercadopago`
- **Webhook WhatsApp (Evolution / Z-API):** `https://iavitrini.com.br/ecojato/api/webhooks/whatsapp`
- **Links de Ação do Lavador (gerados automaticamente):** `https://iavitrini.com.br/ecojato/api/os/<OS>/action?...`
