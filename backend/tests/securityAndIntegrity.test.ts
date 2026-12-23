import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.js';
import { sheetsService } from '../src/services/sheetsService.js';
import { resolveBaseService } from '../src/config/catalog.js';
import { confirmPaymentAndDispatch } from '../src/services/bookingOrchestrator.js';
import { isBrazilianBusinessDay, getLastBusinessDayOfMonth } from '../src/utils/billingCycle.js';
import { addDaysToIsoDate, getBelemNow } from '../src/utils/dateNormalizer.js';
import { signWasherMagicToken } from '../src/utils/washerAuth.js';
import { sendDailyWasherBriefings } from '../src/services/schedulerService.js';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('Feriados móveis brasileiros (Carnaval, Sexta-Feira Santa, Corpus Christi) no cálculo do ciclo mensal', () => {
  // 2026: Páscoa = 05/04/2026
  assert.equal(isBrazilianBusinessDay('2026-02-16'), false); // Segunda de Carnaval
  assert.equal(isBrazilianBusinessDay('2026-02-17'), false); // Terça de Carnaval
  assert.equal(isBrazilianBusinessDay('2026-04-03'), false); // Sexta-Feira Santa
  assert.equal(isBrazilianBusinessDay('2026-06-04'), false); // Corpus Christi
  assert.equal(isBrazilianBusinessDay('2026-04-02'), true);  // Quinta-feira útil normal

  // Abril 2026: 30/04/2026 é quinta-feira útil
  assert.equal(getLastBusinessDayOfMonth(2026, 4), '2026-04-30');
  // 2018: Sexta-Feira Santa foi em 30/03/2018 (31/03 sábado) -> último dia útil = 29/03/2018!
  assert.equal(isBrazilianBusinessDay('2018-03-30'), false);
  assert.equal(getLastBusinessDayOfMonth(2018, 3), '2018-03-29');
});

test('Segurança, Privacidade, Integridade Financeira, Revogação de Lavador e Comandos WhatsApp', async () => {
  const prevDbPath = sheetsService.getDemoDbPath();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecojato-sec-test-'));
  const tempDbFile = path.join(tempDir, 'demo-db.json');
  sheetsService.setDemoDbPath(tempDbFile);

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const tomorrow = addDaysToIsoDate(getBelemNow().isoDate, 1);

    // 1. Security headers + 404 on missing .map + redirect on .html
    const mapRes = await fetch(`${base}/app.js.map`);
    assert.equal(mapRes.status, 404);
    assert.equal(mapRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(mapRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(mapRes.headers.get('x-powered-by'), null);

    const htmlRedirect = await fetch(`${base}/admin.html`, { redirect: 'manual' });
    assert.equal(htmlRedirect.status, 301);
    assert.equal(htmlRedirect.headers.get('location'), '/admin');

    // 2. Public /api/catalog strips washer phone/email and includes firstAvailable
    const catalogRes = await fetch(`${base}/api/catalog`);
    assert.equal(catalogRes.status, 200);
    const catalog = (await catalogRes.json()) as Record<string, any>;
    assert.ok(catalog.primaryWasher);
    assert.equal(catalog.primaryWasher.Telefone, undefined);
    assert.equal(catalog.primaryWasher.Email, undefined);
    assert.ok(catalog.firstAvailable?.selectedDate);
    assert.ok(Array.isArray(catalog.firstAvailable?.availability?.availableSlots));

    // Admin login
    const loginRes = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD || 'ecojato2026' }),
    });
    assert.equal(loginRes.status, 200);
    const { token: adminToken } = (await loginRes.json()) as { token: string };
    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    };

    // Enable postpaid for new customers
    await fetch(`${base}/api/admin/settings`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        allowBookingWithoutPrepayment: true,
        allowPostpaidForNewCustomers: true,
        autoChargeOnEnRoute: true,
      }),
    });

    // 3. Create postpaid booking for Customer A
    const createRes = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Mariana Souza Lima',
        clienteWhats: '(91) 98888-1111',
        endereco: 'Rua Oliveira Belo, 300 - Umarizal, Belém',
        veiculo: 'HB20 Branco',
        placa: 'QVD-1A23',
        servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
        extras: [],
        data: tomorrow,
        horario: '08:00',
        paymentMode: 'apos_lavagem',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as Record<string, any>;
    const osCode: string = created.osCode;
    assert.equal(created.booking.Valor_Total, 70);

    // 4. GET /api/bookings/:osCode strips PII and rejects phone lookup
    const statusRes = await fetch(`${base}/api/bookings/${encodeURIComponent(osCode)}`);
    assert.equal(statusRes.status, 200);
    const statusData = (await statusRes.json()) as Record<string, any>;
    assert.equal(statusData.booking.Cliente_Nome, 'Mariana');
    assert.equal(statusData.booking.Cliente_Whats, undefined);
    assert.equal(statusData.booking.Endereco, undefined);
    assert.equal(statusData.booking.Comissao_Lavador, undefined);
    assert.equal(statusData.booking.MP_Payment_ID, undefined);

    const byPhoneRes = await fetch(`${base}/api/bookings/5591988881111`);
    assert.equal(byPhoneRes.status, 404);

    // 5. Customer B cannot query Customer A's OS via WhatsApp webhook
    const crossCustRes = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'messages.upsert',
        data: {
          key: {
            id: `CROSS-${Date.now()}`,
            fromMe: false,
            remoteJid: '5591977779999@s.whatsapp.net',
          },
          message: {
            conversation: `qual o status da OS ${osCode}?`,
          },
        },
      }),
    });
    assert.equal(crossCustRes.status, 200);
    const crossCust = (await crossCustRes.json()) as Record<string, any>;
    assert.equal(crossCust.ignored, undefined);
    assert.doesNotMatch(JSON.stringify(crossCust), /Mariana|Oliveira Belo|QVD-1A23/i);

    // 6. Washer login + Magic bytes photo rejection + Field extra paid on unpaid postpaid OS (NO double charge!)
    const magicToken = signWasherMagicToken('MOTO-01');
    const washerAuthRes = await fetch(`${base}/api/washer/auth/magic?w=${encodeURIComponent(magicToken)}`);
    assert.equal(washerAuthRes.status, 200);
    const washerAuth = (await washerAuthRes.json()) as Record<string, any>;
    const washerHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${washerAuth.token}`,
    };

    // Fake image data URL (text payload disguised as PNG) MUST be rejected with 400
    const fakePhotoRes = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/photos`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({
        stage: 'before',
        imageDataUrl: `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`,
      }),
    });
    assert.equal(fakePhotoRes.status, 400);

    // Real PNG passes
    const goodPhotoRes = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/photos`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({
        stage: 'before',
        imageDataUrl: TINY_PNG_DATA_URL,
      }),
    });
    assert.equal(goodPhotoRes.status, 201);

    // Washer creates field extra (Cristalização de Vidros = R$ 40) on unpaid postpaid OS
    const extraRes = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/extras`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ extras: ['Cristalização de Vidros'] }),
    });
    assert.equal(extraRes.status, 201);
    const extraData = (await extraRes.json()) as Record<string, any>;
    const extraId: string = extraData.extraCharge.id;

    // Customer pays the R$ 40 field extra
    const confirmExtraRes = await fetch(`${base}/api/demo/confirm-extra-pix/${encodeURIComponent(extraId)}`, {
      method: 'POST',
    });
    assert.equal(confirmExtraRes.status, 200);

    // OS Valor_Total is now 110 (70 base + 40 extra), BUT remaining OS charge MUST be R$ 70 (NOT R$ 110)!
    const publicPayRes = await fetch(`${base}/api/public/bookings/${encodeURIComponent(osCode)}/payment`);
    assert.equal(publicPayRes.status, 200);
    const publicPay = (await publicPayRes.json()) as Record<string, any>;
    assert.equal(publicPay.booking.valorTotal, 70);
    assert.match(String(publicPay.booking.pixCopiaCola || ''), /540570\.00/);

    // Confirming OS payment should NOT double-credit the field extra commission even if washer is above Meta 50
    const paidBaseRes = await confirmPaymentAndDispatch({
      idOs: osCode,
      mpPaymentId: 'MP-BASE-CHECK-1',
    });
    assert.equal(paidBaseRes.alreadyConfirmed, false);
    const hatchBase = resolveBaseService('Lavagem Padrão + Aspiração – Hatch / Sedan')!;
    // fullTableCommission must equal ONLY the base service commission (excluding the R$ 12 extra already paid via washerExtraCharges!)
    assert.equal(paidBaseRes.commission.fullTableCommission, hatchBase.commission);

    // 7. Washer WhatsApp command precedence: "estou a caminho da lavagem de hoje" MUST trigger en_route (NOT agenda)
    const waEnRouteRes = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'messages.upsert',
        data: {
          key: {
            id: `WASHER-ENROUTE-${Date.now()}`,
            fromMe: false,
            remoteJid: '5591999990001@s.whatsapp.net',
          },
          message: {
            conversation: 'estou a caminho da lavagem de hoje',
          },
        },
      }),
    });
    assert.equal(waEnRouteRes.status, 200);
    const waEnRoute = (await waEnRouteRes.json()) as Record<string, any>;
    assert.equal(waEnRoute.mode, 'washer');
    assert.equal(waEnRoute.action, 'en_route');

    const afterEnRoute = await sheetsService.findAgendamentoByOsCode(osCode);
    assert.equal(afterEnRoute?.Status_OS, 'em_deslocamento');

    // Mark OS concluded directly and verify "a caminho" does NOT revert a concluded OS!
    await sheetsService.updateAgendamento(osCode, { Status_OS: 'concluido' });
    const waRevertRes = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'messages.upsert',
        data: {
          key: {
            id: `WASHER-REVERT-${Date.now()}`,
            fromMe: false,
            remoteJid: '5591999990001@s.whatsapp.net',
          },
          message: {
            conversation: 'a caminho',
          },
        },
      }),
    });
    assert.equal(waRevertRes.status, 200);
    const stillConcluded = await sheetsService.findAgendamentoByOsCode(osCode);
    assert.equal(stillConcluded?.Status_OS, 'concluido');

    // 8. Late Pix payment on a CANCELLED OS MUST NOT resurrect it!
    const create2Res = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Pedro Cancelado',
        clienteWhats: '(91) 98666-2222',
        endereco: 'Av. Nazaré, 100 - Nazaré, Belém',
        veiculo: 'Argo Cinza',
        placa: 'QVE-2B34',
        servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
        extras: [],
        data: tomorrow,
        horario: '11:00',
        paymentMode: 'antecipado',
      }),
    });
    assert.equal(create2Res.status, 201);
    const created2 = (await create2Res.json()) as Record<string, any>;
    const cancelRes = await fetch(`${base}/api/admin/bookings/${encodeURIComponent(created2.osCode)}/status`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'cancelado' }),
    });
    assert.equal(cancelRes.status, 200);

    const latePay = await confirmPaymentAndDispatch({
      idOs: created2.osCode,
      mpPaymentId: 'MP-LATE-CANCELLED-1',
    });
    assert.equal(latePay.alreadyConfirmed, true);
    assert.equal(latePay.latePaymentOnInactive, true);
    const checkCancelled = await sheetsService.findAgendamentoByOsCode(created2.osCode);
    assert.equal(checkCancelled?.Status_OS, 'cancelado');

    // 9. Daily washer briefing idempotency (second non-forced run skips already sent washer)
    const brief1 = await sendDailyWasherBriefings({ dateIso: tomorrow, force: false });
    assert.equal(brief1.sentCount, 1);
    const brief2 = await sendDailyWasherBriefings({ dateIso: tomorrow, force: false });
    assert.equal(brief2.sentCount, 0);

    // 10. Admin Backup endpoint works & returns valid backup payload
    const backupRes = await fetch(`${base}/api/admin/backup`, { headers: adminHeaders });
    assert.equal(backupRes.status, 200);
    const backupJson = (await backupRes.json()) as Record<string, any>;
    assert.ok(backupJson.exportedAt);
    assert.ok(Array.isArray(backupJson.data?.agendamentos));

    // 11. Deactivating washer IMMEDIATELY revokes existing washer JWT token!
    // (Create MOTO-02 first so MOTO-01 isn't the sole active washer)
    const addM2Res = await fetch(`${base}/api/admin/washers`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        Nome: 'Rafael',
        Sobrenome: 'Reserva',
        Telefone: '(91) 99999-0099',
        Email: 'reserva@ecojatodelivery.com.br',
        Moto_Modelo: 'Honda CG 160',
        Cor: 'Azul',
        Placa: 'QVF-9Z99',
        Status: 'ativo',
      }),
    });
    assert.equal(addM2Res.status, 201);

    const toggleRes = await fetch(`${base}/api/admin/washers/MOTO-01/toggle`, {
      method: 'PATCH',
      headers: adminHeaders,
    });
    assert.equal(toggleRes.status, 200);

    const revokedRes = await fetch(`${base}/api/washer/me`, { headers: washerHeaders });
    assert.equal(revokedRes.status, 403);
    const revokedBody = (await revokedRes.json()) as Record<string, any>;
    assert.equal(revokedBody.code, 'WASHER_INACTIVE');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sheetsService.setDemoDbPath(prevDbPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
