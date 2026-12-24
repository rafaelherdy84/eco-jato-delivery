import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.js';
import { sheetsService } from '../src/services/sheetsService.js';
import { resolveBaseService } from '../src/config/catalog.js';
import {
  confirmExtraPaymentAndDispatch,
  confirmPaymentAndDispatch,
  handleWasherOperationalAction,
} from '../src/services/bookingOrchestrator.js';
import { isBrazilianBusinessDay, getLastBusinessDayOfMonth } from '../src/utils/billingCycle.js';
import {
  addDaysToIsoDate,
  formatBelemIsoOffset,
  getBelemNow,
  normalizePhoneBR,
} from '../src/utils/dateNormalizer.js';
import { signWasherMagicToken } from '../src/utils/washerAuth.js';
import { sendDailyWasherBriefings } from '../src/services/schedulerService.js';
import { getBillingCycleKeyForDate } from '../src/utils/billingCycle.js';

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

test('Regressões críticas: MP -03:00, ephemeralMessage, @lid, OTP lavador excluído, concorrência extras, reativação OS e analytics', async () => {
  // 1. Formato Mercado Pago -03:00 (sem 'Z') e normalizePhoneBR com 0 na frente
  const mpDate = formatBelemIsoOffset(new Date('2026-12-24T15:30:00Z'));
  assert.equal(mpDate, '2026-12-24T12:30:00.000-03:00');
  assert.equal(mpDate.endsWith('Z'), false);
  assert.equal(normalizePhoneBR('091 98407-6853'), '5591984076853');
  assert.equal(normalizePhoneBR('09184076853'), '559184076853');

  const prevDbPath = sheetsService.getDemoDbPath();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecojato-reg2-test-'));
  const tempDbFile = path.join(tempDir, 'demo-db.json');
  sheetsService.setDemoDbPath(tempDbFile);

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const tomorrow = addDaysToIsoDate(getBelemNow().isoDate, 2);

    // 2. Redirect /*.html preserva query string (?c=magicToken)
    const redirQs = await fetch(`${base}/index.html?c=meuToken123`, { redirect: 'manual' });
    assert.equal(redirQs.status, 301);
    assert.equal(redirQs.headers.get('location'), '/?c=meuToken123');

    // 3. WhatsApp Disappearing Messages (ephemeralMessage) são desembrulhadas; @lid puro sem alt é ignorado
    const ephRes = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'messages.upsert',
        data: {
          key: { id: 'EPH-1', fromMe: false, remoteJid: '5591981119999@s.whatsapp.net' },
          message: {
            ephemeralMessage: {
              message: { conversation: 'oi, quanto custa a lavagem?' },
            },
          },
        },
      }),
    });
    assert.equal(ephRes.status, 200);
    const ephData = (await ephRes.json()) as Record<string, any>;
    assert.equal(ephData.mode, 'customer');
    assert.ok(ephData.bubblesSent > 0);

    const lidOnlyRes = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'messages.upsert',
        data: {
          key: { id: 'LID-ONLY-1', fromMe: false, remoteJid: '78971597271125@lid' },
          message: { conversation: 'oi' },
        },
      }),
    });
    assert.equal(lidOnlyRes.status, 200);
    const lidData = (await lidOnlyRes.json()) as Record<string, any>;
    assert.equal(lidData.ignored, true);

    // Login Admin
    const loginRes = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD || 'ecojato2026' }),
    });
    const { token: adminToken } = (await loginRes.json()) as { token: string };
    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    };

    // 4. Deleted washer OTP verify MUST NOT fall back to MOTO-01 (account takeover fix!)
    const addM2Res = await fetch(`${base}/api/admin/washers`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        Nome: 'Lavador',
        Sobrenome: 'Temporario',
        Telefone: '(91) 99999-0077',
        Email: 'temp@ecojatodelivery.com.br',
        Moto_Modelo: 'Honda Fan',
        Cor: 'Branca',
        Placa: 'QVG-7A77',
        Status: 'ativo',
      }),
    });
    assert.equal(addM2Res.status, 201);
    const m2OtpReq = (await fetch(`${base}/api/washer/auth/request-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '(91) 99999-0077' }),
    }).then((r) => r.json())) as Record<string, any>;
    assert.equal(m2OtpReq.idMoto, 'MOTO-02');
    // Delete MOTO-02 before OTP verify
    const delM2 = await fetch(`${base}/api/admin/washers/MOTO-02`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delM2.status, 200);
    const takeoverAttempt = await fetch(`${base}/api/washer/auth/verify-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '(91) 99999-0077', code: m2OtpReq.demoCode }),
    });
    assert.equal(takeoverAttempt.status, 403);

    // 5. GET /api/washer/schedule excludes unpaid aguardando_pagamento prepaid checkouts
    const unpaidPrepaid = (await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Cliente Abandono',
        clienteWhats: '(91) 98222-4444',
        endereco: 'Av. Almirante Barroso, 100 - Marco, Belém',
        veiculo: 'Polo Branco',
        placa: 'QVH-1C11',
        servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
        extras: [],
        data: tomorrow,
        horario: '08:00',
        paymentMode: 'antecipado',
      }),
    }).then((r) => r.json())) as Record<string, any>;

    const magicToken = signWasherMagicToken('MOTO-01');
    const washerAuth = (await fetch(`${base}/api/washer/auth/magic?w=${encodeURIComponent(magicToken)}`).then((r) =>
      r.json()
    )) as Record<string, any>;
    const washerHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${washerAuth.token}`,
    };
    const sched = (await fetch(`${base}/api/washer/schedule`, { headers: washerHeaders }).then((r) =>
      r.json()
    )) as Record<string, any>;
    const allSchedOs = [...sched.today, ...sched.upcoming, ...sched.recentPast].map((b: any) => b.ID_OS);
    assert.equal(allSchedOs.includes(unpaidPrepaid.osCode), false);

    // 6. Concurrent field extra payments on unpaid OS do NOT overwrite Valor_Total & update analytics accurately
    const deferred = (await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Cliente Extras Paralelos',
        clienteWhats: '(91) 98333-5555',
        endereco: 'Rua Boaventura da Silva, 500 - Umarizal, Belém',
        veiculo: 'Compass Preto',
        placa: 'QVI-2D22',
        servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
        extras: [],
        data: tomorrow,
        horario: '09:30',
        paymentMode: 'antes_servico',
      }),
    }).then((r) => r.json())) as Record<string, any>;

    const ex1 = (await fetch(`${base}/api/washer/os/${deferred.osCode}/extras`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ extras: ['Cristalização de Vidros'] }), // R$ 40
    }).then((r) => r.json())) as Record<string, any>;
    const ex2 = (await fetch(`${base}/api/washer/os/${deferred.osCode}/extras`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ extras: ['Limpeza e Hidratação de Couro'] }), // R$ 50
    }).then((r) => r.json())) as Record<string, any>;

    // Pay both concurrently!
    await Promise.all([
      confirmExtraPaymentAndDispatch({ extraId: ex1.extraCharge.id, mpPaymentId: 'MP-CONC-1' }),
      confirmExtraPaymentAndDispatch({ extraId: ex2.extraCharge.id, mpPaymentId: 'MP-CONC-2' }),
    ]);

    const osAfterExtras = await sheetsService.findAgendamentoByOsCode(deferred.osCode);
    assert.equal(osAfterExtras?.Valor_Total, 160); // 70 base + 40 + 50!
    assert.match(osAfterExtras?.Extras_Adicionais || '', /Cristalização de Vidros/);
    assert.match(osAfterExtras?.Extras_Adicionais || '', /Limpeza e Hidratação de Couro/);

    // Analytics counts R$ 90 paid extras in confirmed revenue and ONLY R$ 70 (+ 70 unpaidPrepaid = 140) in pending!
    const analytics = await sheetsService.getDashboardAnalytics(getBillingCycleKeyForDate(tomorrow));
    assert.equal(analytics.kpis.faturamentoConfirmadoMes, 90);
    assert.equal(analytics.kpis.receitaPendentePix, 140);

    // 7. handleWasherOperationalAction blocks cancelled OS & blocks concluido -> em_deslocamento
    await sheetsService.updateAgendamento(deferred.osCode, { Status_OS: 'concluido' });
    await assert.rejects(
      () => handleWasherOperationalAction({ osCode: deferred.osCode, status: 'em_deslocamento' }),
      /já foi concluída/i
    );
    // Photo upload on concluded OS returns 400
    const photoOnConcluded = await fetch(`${base}/api/washer/os/${deferred.osCode}/photos`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ stage: 'after', imageDataUrl: TINY_PNG_DATA_URL }),
    });
    assert.equal(photoOnConcluded.status, 400);

    // 8. Reactivating a cancelled OS when another OS occupies the slot is blocked; on free slot restores Status_Pagamento
    await sheetsService.cancelAgendamento(unpaidPrepaid.osCode);
    await assert.rejects(
      () => handleWasherOperationalAction({ osCode: unpaidPrepaid.osCode, status: 'em_deslocamento' }),
      /cancelado/i
    );
    // Reactivate on free slot -> Status_Pagamento must NOT remain zombie 'cancelado'!
    const reactivated = await sheetsService.rescheduleOrUpdateAgendamento(unpaidPrepaid.osCode, {
      statusOs: 'confirmado',
    });
    assert.equal(reactivated.Status_OS, 'confirmado');
    assert.notEqual(reactivated.Status_Pagamento, 'cancelado');

    // 9. Expired field extra Pix automatically regenerates on public payment lookup
    const ex3 = (await fetch(`${base}/api/washer/os/${reactivated.ID_OS}/extras`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ extras: ['Cristalização de Vidros'] }),
    }).then((r) => r.json())) as Record<string, any>;
    assert.ok(ex3.extraCharge?.id);
    const oldExRecord = await sheetsService.getWasherExtraChargeById(ex3.extraCharge.id);
    const oldPixCode = oldExRecord?.mpPaymentId || '';
    await sheetsService.updateWasherExtraChargePix({
      extraId: ex3.extraCharge.id,
      mpPaymentId: oldPixCode,
      pixCopiaCola: oldExRecord?.pixCopiaCola || 'OLD',
      qrCodeBase64: oldExRecord?.qrCodeBase64 || '',
      pixExpiresAt: '2020-01-01T00:00:00.000-03:00',
      pixAttempt: 1,
    });
    const freshExRes = await fetch(`${base}/api/public/extras/${ex3.extraCharge.id}`);
    assert.equal(freshExRes.status, 200);
    const updatedExRecord = await sheetsService.getWasherExtraChargeById(ex3.extraCharge.id);
    assert.equal(updatedExRecord?.pixAttempt, 2);
    assert.notEqual(updatedExRecord?.mpPaymentId, oldPixCode);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sheetsService.setDemoDbPath(prevDbPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
