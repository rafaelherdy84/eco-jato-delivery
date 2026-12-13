# 📋 BLUEPRINT DE PROJETO — ECO JATO DELIVERY (WEB + AGENTE IA WHATSAPP)

## 1. Visão Geral e Objetivo do Projeto

Migrar e evoluir a plataforma operacional da **Eco Jato Delivery** (lavagem automotiva ecológica a domicílio em Belém e Ananindeua, PA) para uma arquitetura moderna, mantendo 100% de compatibilidade com a base de dados existente no **Google Sheets**, pagamentos **Pix via Mercado Pago**, **Google Agenda** e adicionando um **Agente de IA Conversacional no WhatsApp** com técnicas consultivas de vendas, quebra de objeções e fechamento direto de pedidos com geração de link/código Pix.

---

## 2. Arquitetura do Sistema e Stack Tecnológico

```text
[Cliente Web (Frontend Moderno)] ──┐
                                   ├──▶ [Backend API / Orquestrador] ──▶ [Google Sheets (DB)]
[Cliente WhatsApp (Evolution/Z-API)] ──▶ [Agente IA (Gemini + Tools)] ──▶ [Mercado Pago Pix API]
                                                                     ──▶ [Google Calendar API]
```

* **Frontend Web:** Aplicação responsiva mobile-first (substituindo o embed do Google Sites para eliminar travamentos de scroll e iframe) hospedada em Cloudflare Pages / Vercel ou servida diretamente pelo container do backend.
* **Backend & Webhooks:** API RESTful (Node.js + TypeScript + Express) com integração nativa à Google Sheets API v4 + ponte de compatibilidade com o **Google Apps Script** legado (`LEGACY_GAS_WEBHOOK_URL`).
* **Banco de Dados:** Planilha Google Sheets **"Eco Jato - Gestão Operacional"** com as 4 abas existentes (`Agendamentos`, `Bloqueios`, `Cupons`, `Lavadores`).
* **Gateway de Pagamento:** Mercado Pago API (`/v1/payments` - método `pix`, com Webhook para confirmação automática e trava anti-duplicidade).
* **Canal WhatsApp & IA:** Evolution API ou Z-API conectada a um motor de IA (Gemini 2.5 Flash/Pro com *Function Calling / Tools*) para atendimento humanizado, vendas e agendamento autônomo.

---

## 3. Regras de Negócio Consolidadas (Obrigatórias)

### 3.1. Catálogo de Serviços Base

| Nome Oficial do Serviço | Preço Base | Comissão Tabela (Pós-Meta) |
| --- | --- | --- |
| `Lavagem Padrão + Aspiração – Hatch / Sedan` | R$ 70,00 | R$ 24,00 |
| `Lavagem Padrão + Aspiração – SUV / Picape` | R$ 80,00 | R$ 28,00 |
| `Lavagem Padrão + Aspiração + Cera – Hatch / Sedan` | R$ 110,00 | R$ 38,00 |
| `Lavagem Padrão + Aspiração + Cera – SUV / Picape` | R$ 130,00 | R$ 45,00 |

### 3.2. Serviços Adicionais (Upsell / Cross-sell)

| Serviço Adicional | Preço Extra | Comissão Extra (Pós-Meta) |
| --- | --- | --- |
| `Limpeza e Hidratação de Couro` | + R$ 50,00 | + R$ 15,00 |
| `Cristalização de Vidros` | + R$ 40,00 | + R$ 12,00 |
| `Revitalização / Proteção de Plásticos` | + R$ 30,00 | + R$ 10,00 |
| `Remoção de Piche da Pintura` | + R$ 30,00 | + R$ 10,00 |

### 3.3. Regra de Remuneração e Comissão do Lavador

* **Meta Mensal (Salário Fixo):** Do **1º ao 50º** atendimento confirmado no mês corrente (`pago`, `confirmado`, `em_deslocamento` ou `concluido`), o valor gravado na coluna `Comissao_Lavador` deve ser **`0.00`**, pois a produtividade está coberta pelo salário fixo.
* **Comissão Liberada:** A partir do **51º** atendimento confirmado no mesmo mês (`AAAA-MM`), aplica-se a comissão integral (Serviço Base + Extras selecionados).
* **Exibição Operacional:** E-mails e eventos da Agenda devem exibir o progresso mensal (`Lavagem #X de 50 - Salário Fixo` até a 50ª; e o valor em R$ a partir da 51ª).

### 3.4. Grade de Horários, Antecedência e Bloqueios

* **Slots Padrão:** `["08:00", "09:30", "11:00", "13:30", "15:00", "16:30", "18:00"]`.
* **Trava de Antecedência:** Para agendamentos no próprio dia, bloquear horários com menos de **2 horas** de antecedência em relação ao horário atual (fuso `America/Belem`, UTC-3).
* **Normalização de Datas:** Todas as datas devem ser normalizadas para o padrão ISO estrito `AAAA-MM-DD` antes de qualquer consulta ou gravação (evitando falhas entre `DD/MM/AAAA` do desktop/WhatsApp e ISO).
* **Bloqueios Administrativos (Aba `Bloqueios`):** Suportar bloqueios por data (`AAAA-MM-DD`) com períodos `DIA_TODO`, `MANHA` (`08:00`–`11:00`), `TARDE` (`13:30`–`18:00`) ou **horário individual** (`08:00`, `09:30`, `11:00`, `13:30`, `15:00`, `16:30`, `18:00`), além de slots já ocupados na aba `Agendamentos`.

---

## 4. Schema do Banco de Dados (Google Sheets)

* **Aba `Agendamentos` (Colunas A a R):**
  `ID_OS` | `Data_Criacao` | `Data_Servico` | `Horario` | `Cliente_Nome` | `Cliente_Whats` | `Endereco` | `Veiculo` | `Placa` | `Servico` | `Valor_Total` | `Status_Pagamento` | `Unidade_Moto` | `Comissao_Lavador` | `Status_OS` | `MP_Payment_ID` | `Cupom_Aplicado` | `Extras_Adicionais`
* **Aba `Bloqueios`:**
  `Data (AAAA-MM-DD)` | `Periodo` (`DIA_TODO`, `MANHA`, `TARDE`) | `Motivo`
* **Aba `Cupons`:**
  `Codigo` | `Tipo` (`PORCENTAGEM` ou `FIXO`) | `Valor` | `Status` (`ativo` ou `inativo`)
* **Aba `Lavadores`:**
  `ID_Moto` (`MOTO-01`) | `Nome` | `Sobrenome` | `Telefone` | `Moto_Modelo` | `Cor` | `Placa` | `Foto_URL` | `Status` | `Email`

---

## 5. Especificação do Agente de Vendas e Pedidos no WhatsApp

### 5.1. Persona e Tom de Voz

* **Identidade:** Consultor(a) de Atendimento da **Eco Jato Delivery** (ex.: *Camila* ou *Léo*, configurável via `.env`).
* **Estilo:** Humanizado, próximo, ágil, educado e com leve toque regional paraense sem exageros. Mensagens curtas, quebradas em 2 ou 3 balões naturais, com emojis moderados.
* **Requisito Técnico no Local:** Sempre lembrar de forma gentil e natural que o cliente precisa ter **1 ponto de água (torneira) e 1 tomada 110V** acessíveis no local (garagem, condomínio ou trabalho).

### 5.2. Playbook de Vendas Consultivas (Funil em 5 Etapas)

1. **Acolhimento e Qualificação Rápida:** Cumprimentar pelo nome e perguntar **modelo do carro** e **bairro** em Belém/Ananindeua.
2. **Ancoragem e Oferta Direcionada:** Identificar Hatch/Sedan vs SUV/Picape e apresentar a opção com **Cera** primeiro (proteção contra sol e chuva forte de Belém) ao lado da **Lavagem Padrão + Aspiração**.
3. **Upsell Contextual:** Couro → *Limpeza e Hidratação de Couro (+R$ 50)*; chuva/estrada/Mosqueiro/Salinas → *Cristalização de Vidros (+R$ 40)*.
4. **Quebra de Objeções:** Preço vs lava-jato comum (economia de tempo/combustível, zero fila, produtos Vonixx/Cadillac, lavagem técnica sem riscar); condomínio/prédio (atendimento diário em área de lavagem/garagem autorizada com ponto de água e tomada 110V).
5. **Fechamento e Pagamento Pix:** Coletar Nome Completo, Endereço completo, Data, Horário disponível e Placa → chamar `criar_agendamento_pix` → enviar resumo + dados do lavador e, em uma **segunda mensagem isolada**, apenas o código **Pix Copia e Cola**.

### 5.3. Tools (Function Calling) do Agente IA

1. `consultar_horarios_disponiveis(data: string)`
2. `validar_cupom(codigo: string, valor_bruto: number)`
3. `criar_agendamento_pix(dados_cliente, servico, extras, data, horario, cupom)`
4. `consultar_status_pedido(os_code_ou_telefone: string)`
