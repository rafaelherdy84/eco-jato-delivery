# 🚗 Eco Jato Delivery — Plataforma Web + Agente IA WhatsApp

Plataforma completa da **Eco Jato Delivery** (Belém e Ananindeua, PA), mantendo 100% de compatibilidade com a planilha **Google Sheets** (`Agendamentos`, `Bloqueios`, `Cupons`, `Lavadores`), pagamentos **Pix via Mercado Pago**, **Google Agenda** com links blindados e **Agente Consultivo de Vendas via WhatsApp** (Gemini + Function Calling + Evolution API / Z-API).

---

## 📁 Estrutura do Projeto

```text
eco-jato-delivery/
├── SPEC.md                          # Blueprint mestre de regras de negócio e arquitetura
├── .env.example                     # Modelo de variáveis de ambiente
├── backend/
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   │   ├── server.ts                # API REST Express + Webhooks (Mercado Pago & WhatsApp)
│   │   ├── config/
│   │   │   ├── env.ts               # Carregamento e validação de variáveis de ambiente
│   │   │   └── catalog.ts           # Catálogo oficial de serviços, extras, slots e meta 50
│   │   ├── services/
│   │   │   ├── sheetsService.ts     # Google Sheets API v4 + Meta 50 + Bloqueios + Anti-duplicidade
│   │   │   ├── mercadopago.ts       # Geração de Pix dinâmico + verificação de Webhook
│   │   │   ├── calendarService.ts   # Google Agenda (UTC-3 Belém) + links <...> blindados
│   │   │   ├── notificationService.ts # E-mail SMTP ao lavador + WhatsApp (Evolution / Z-API)
│   │   │   ├── bookingOrchestrator.ts # Orquestração atômica de agendamento e pós-pagamento
│   │   │   └── whatsappAgent.ts     # Agente IA Gemini + Memória + Playbook 5 Etapas + 4 Tools
│   │   └── utils/
│   │       ├── dateNormalizer.ts    # Normalização estrita AAAA-MM-DD e trava de 2h (UTC-3)
│   │       └── actionLinks.ts       # Links assinados (HMAC) para A Caminho / Concluir
│   └── tests/
│       └── businessRules.test.ts    # Testes automatizados das regras de negócio e API
├── frontend/
│   ├── index.html                   # Web App mobile-first (zero iframe / scroll fluido)
│   ├── styles.css
│   └── app.js
└── legacy-apps-script/
    └── Code.gs                      # Referência de compatibilidade do Apps Script legado
```

---

## 🚀 Como Rodar Localmente (Modo Demo Instantâneo)

Por padrão, se `GOOGLE_SHEET_ID` não estiver configurado (ou `DEMO_MODE=true`), o sistema sobe em **Modo Demo** usando banco local JSON (`backend/data/demo-db.json`), QR Code Pix de teste, simulador de confirmação Pix e drawer de teste do Agente WhatsApp.

```bash
cd eco-jato-delivery/backend
npm install
npm run dev
```

Acesse:
- **Site de Agendamento:** http://localhost:3000
- **Painel de Gestão (Dashboard Admin):** http://localhost:3000/admin (senha padrão no Modo Demo: `ecojato2026`, configurável via `ADMIN_PASSWORD`)

---

## 🔧 Configuração para Produção

1. Copie `.env.example` para `.env` na raiz do projeto e defina `DEMO_MODE=false`.
2. **Google Sheets & Google Agenda:**
   - Crie uma Service Account no Google Cloud com acesso às APIs **Google Sheets** e **Google Calendar**.
   - Compartilhe a planilha **"Eco Jato - Gestão Operacional"** e a **Agenda** com o e-mail da Service Account como *Editor*.
   - Preencha `GOOGLE_SHEET_ID`, `GOOGLE_CALENDAR_ID`, `GOOGLE_SERVICE_ACCOUNT_EMAIL` e `GOOGLE_PRIVATE_KEY`.
3. **Mercado Pago (Pix):**
   - Preencha `MP_ACCESS_TOKEN` e `MP_WEBHOOK_SECRET`.
   - Cadastre o webhook apontando para `https://SEU_DOMINIO/api/webhooks/mercadopago` (tópico `payment`).
4. **WhatsApp + Gemini:**
   - Preencha `GEMINI_API_KEY` (recomendado `GEMINI_MODEL=gemini-2.5-flash`).
   - Escolha `WHATSAPP_PROVIDER=evolution` (ou `zapi`) e configure a URL/chaves correspondentes.
   - Aponte o webhook de mensagens recebidas da Evolution API (`messages.upsert`) ou Z-API para `https://SEU_DOMINIO/api/webhooks/whatsapp`.

---

## 🧪 Testes Automatizados

```bash
cd eco-jato-delivery/backend
npm run typecheck
npm test
npm run build
```
