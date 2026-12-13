import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.js';
import { sheetsService } from '../src/services/sheetsService.js';

test('Fluxo E2E completo da API: Frontend + Catálogo + Agendamento Pix + Confirmação + Link Lavador + Agente WhatsApp', async () => {
  const prevDbPath = sheetsService.getDemoDbPath();
  const tempDbFile = path.join(os.tmpdir(), `ecojato-api-test-${process.pid}-${Date.now()}.json`);
  sheetsService.setDemoDbPath(tempDbFile);

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // 1. Frontend HTML
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /Eco Jato Delivery/);
    assert.doesNotMatch(htmlText, /220V/i);

    // 2. Health & Catalog
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Record<string, any>;
    assert.equal(health.status, 'ok');
    assert.equal(health.demoMode, true);

    const catalogRes = await fetch(`${base}/api/catalog`);
    const catalog = (await catalogRes.json()) as Record<string, any>;
    assert.equal(catalog.baseServices.length, 4);
    assert.equal(catalog.extraServices.length, 4);
    assert.equal(
      catalog.extraServices.some((e: Record<string, any>) => e.id === 'remocao_chuva_acida'),
      false
    );

    // 3. Availability for tomorrow
    const availRes = await fetch(`${base}/api/availability?date=amanha`);
    assert.equal(availRes.status, 200);
    const avail = (await availRes.json()) as Record<string, any>;
    assert.ok(avail.availableSlots.length > 0);
    const chosenSlot = avail.availableSlots[0];

    // 4. Coupon validation
    const couponRes = await fetch(`${base}/api/coupons/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codigo: 'ECO10', valorBruto: 180 }),
    });
    const coupon = (await couponRes.json()) as Record<string, any>;
    assert.equal(coupon.valid, true);
    assert.equal(coupon.valorFinal, 162);

    // 5. Create booking + Pix
    const bookingRes = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Ana Beatriz Costa',
        clienteWhats: '(91) 98765-4321',
        endereco: 'Tv. Quintino Bocaiúva, 1200 - Nazaré, Belém',
        veiculo: 'Jeep Compass Cinza',
        placa: 'QVB-8E90',
        servico: 'Lavagem Padrão + Aspiração + Cera – SUV / Picape',
        extras: ['Limpeza e Hidratação de Couro'],
        data: avail.date,
        horario: chosenSlot,
        cupom: 'ECO10',
      }),
    });
    assert.equal(bookingRes.status, 201);
    const created = (await bookingRes.json()) as Record<string, any>;
    assert.ok(created.osCode.startsWith('EJ-'));
    assert.equal(created.booking.Valor_Total, 162);
    assert.equal(created.booking.Comissao_Lavador, 0);
    assert.ok(created.pix.pixCopiaCola.includes('ECO JATO DELIVERY'));
    assert.ok(created.pix.qrCodeBase64.length > 100);

    // 6. Confirm Pix (first time)
    const confirm1Res = await fetch(
      `${base}/api/demo/confirm-pix/${encodeURIComponent(created.osCode)}`,
      { method: 'POST' }
    );
    assert.equal(confirm1Res.status, 200);
    const confirm1 = (await confirm1Res.json()) as Record<string, any>;
    assert.equal(confirm1.alreadyConfirmed, false);
    assert.equal(confirm1.record.Status_Pagamento, 'pago');
    assert.equal(confirm1.record.Status_OS, 'confirmado');
    assert.match(confirm1.calendarEvent.description, /Lavagem #1 de 50 - Salário Fixo/);

    // 7. Confirm Pix (second time -> anti-duplicity!)
    const confirm2Res = await fetch(
      `${base}/api/demo/confirm-pix/${encodeURIComponent(created.osCode)}`,
      { method: 'POST' }
    );
    const confirm2 = (await confirm2Res.json()) as Record<string, any>;
    assert.equal(confirm2.alreadyConfirmed, true);

    // 8. Extract shielded "A Caminho" link from Calendar description and invoke it
    const desc: string = confirm1.calendarEvent.description;
    const matchLink = desc.match(/<(https?:\/\/[^>]+status=em_deslocamento[^>]+)>/);
    assert.ok(matchLink, 'Evento da Agenda deve conter link blindado <...> para A Caminho');
    const actionUrl = new URL(matchLink[1]);
    const actionRes = await fetch(`${base}${actionUrl.pathname}${actionUrl.search}`);
    assert.equal(actionRes.status, 200);
    const actionHtml = await actionRes.text();
    assert.match(actionHtml, /A Caminho/i);

    // Verify status updated to em_deslocamento
    const statusRes = await fetch(`${base}/api/bookings/${encodeURIComponent(created.osCode)}`);
    const statusData = (await statusRes.json()) as Record<string, any>;
    assert.equal(statusData.statusOs, 'em_deslocamento');

    // 9. WhatsApp Consultative Sales Agent simulator (anchoring + leather upsell + status lookup)
    const chatRes1 = await fetch(`${base}/api/demo/whatsapp-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '5591987654321',
        profileName: 'Ana',
        text: 'Oi, quero lavar meu Creta com bancos de couro no Umarizal',
      }),
    });
    const chat1 = (await chatRes1.json()) as Record<string, any>;
    assert.ok(chat1.bubbles.length >= 2);
    assert.match(chat1.bubbles.join(' '), /130,00/);
    assert.match(chat1.bubbles.join(' '), /Hidratação de Couro/i);

    const chatRes2 = await fetch(`${base}/api/demo/whatsapp-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '5591987654321',
        profileName: 'Ana',
        text: `Qual o status do meu pedido ${created.osCode}?`,
      }),
    });
    const chat2 = (await chatRes2.json()) as Record<string, any>;
    assert.ok(chat2.toolCallsExecuted.includes('consultar_status_pedido'));
    assert.match(chat2.bubbles.join(' '), /em_deslocamento/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sheetsService.setDemoDbPath(prevDbPath);
    if (fs.existsSync(tempDbFile)) {
      fs.unlinkSync(tempDbFile);
    }
  }
});
