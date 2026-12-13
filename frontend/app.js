(() => {
  const API_BASE = String(window.__ECOJATO_BASE__ || '').replace(/\/+$/, '');

  const state = {
    demoMode: false,
    todayBelem: '',
    baseServices: [],
    extraServices: [],
    primaryWasher: null,
    selectedCategory: 'hatch_sedan',
    selectedServiceId: '',
    selectedExtraIds: new Set(),
    selectedDate: '',
    selectedSlot: '',
    availability: null,
    appliedCoupon: null,
    activeOsCode: '',
    pollTimer: null,
    chatPhone: `55919${Math.floor(80000000 + Math.random() * 19999999)}`,
  };

  // DOM Elements
  const els = {
    demoBadge: document.getElementById('demo-badge'),
    openChatBtn: document.getElementById('open-chat-btn'),
    bookingView: document.getElementById('booking-view'),
    pixView: document.getElementById('pix-view'),
    confirmedView: document.getElementById('confirmed-view'),
    mobileStickyBar: document.getElementById('mobile-sticky-bar'),
    bookingForm: document.getElementById('booking-form'),
    baseServicesList: document.getElementById('base-services-list'),
    extraServicesList: document.getElementById('extra-services-list'),
    quickDates: document.getElementById('quick-dates'),
    serviceDateInput: document.getElementById('service-date'),
    slotsStatusBanner: document.getElementById('slots-status-banner'),
    slotsGrid: document.getElementById('slots-grid'),
    clienteNome: document.getElementById('cliente-nome'),
    clienteWhats: document.getElementById('cliente-whats'),
    endereco: document.getElementById('endereco'),
    veiculo: document.getElementById('veiculo'),
    placa: document.getElementById('placa'),
    confirmUtilities: document.getElementById('confirm-utilities'),
    couponInput: document.getElementById('coupon-input'),
    applyCouponBtn: document.getElementById('apply-coupon-btn'),
    couponFeedback: document.getElementById('coupon-feedback'),
    couponHint: document.getElementById('coupon-hint'),
    formErrorBox: document.getElementById('form-error-box'),
    submitMobileBtn: document.getElementById('submit-booking-btn-mobile'),
    submitDesktopBtn: document.getElementById('submit-booking-btn-desktop'),
    mobileBarCta: document.getElementById('mobile-bar-cta'),
    mobileBarTotal: document.getElementById('mobile-bar-total'),
    summaryContent: document.getElementById('summary-content'),
    summarySubtotal: document.getElementById('summary-subtotal'),
    summaryDiscountRow: document.getElementById('summary-discount-row'),
    summaryCouponCode: document.getElementById('summary-coupon-code'),
    summaryDiscount: document.getElementById('summary-discount'),
    summaryTotal: document.getElementById('summary-total'),
    washerPreviewBox: document.getElementById('washer-preview-box'),
    previewWasherAvatar: document.getElementById('preview-washer-avatar'),
    previewWasherName: document.getElementById('preview-washer-name'),
    previewWasherMoto: document.getElementById('preview-washer-moto'),
    // Pix view
    pixOsCode: document.getElementById('pix-os-code'),
    pixQrImg: document.getElementById('pix-qr-img'),
    pixAmount: document.getElementById('pix-amount'),
    pixCodeTextarea: document.getElementById('pix-code-textarea'),
    copyPixBtn: document.getElementById('copy-pix-btn'),
    copyFeedback: document.getElementById('copy-feedback'),
    pixWasherAvatar: document.getElementById('pix-washer-avatar'),
    pixWasherName: document.getElementById('pix-washer-name'),
    pixWasherMoto: document.getElementById('pix-washer-moto'),
    pixBookingRecap: document.getElementById('pix-booking-recap'),
    demoConfirmWrap: document.getElementById('demo-confirm-wrap'),
    simulatePixPaidBtn: document.getElementById('simulate-pix-paid-btn'),
    newBookingFromPix: document.getElementById('new-booking-from-pix'),
    // Confirmed view
    confirmedOsCode: document.getElementById('confirmed-os-code'),
    confirmedDetails: document.getElementById('confirmed-details'),
    startAnotherBookingBtn: document.getElementById('start-another-booking-btn'),
    // Chat simulator
    chatDrawer: document.getElementById('chat-drawer'),
    closeChatBtn: document.getElementById('close-chat-btn'),
    chatMessages: document.getElementById('chat-messages'),
    chatForm: document.getElementById('chat-form'),
    chatInput: document.getElementById('chat-input'),
  };

  function formatBRL(value) {
    return Number(value || 0).toLocaleString('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    });
  }

  function formatIsoToBr(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  function addDaysIso(iso, days) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
      dt.getUTCDate()
    ).padStart(2, '0')}`;
  }

  function getInitials(name) {
    return String(name || 'EJ')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || '')
      .join('');
  }

  function getSelectedBaseService() {
    return state.baseServices.find((s) => s.id === state.selectedServiceId) || null;
  }

  function getSelectedExtras() {
    return state.extraServices.filter((e) => state.selectedExtraIds.has(e.id));
  }

  function computeSubtotal() {
    const base = getSelectedBaseService();
    const extras = getSelectedExtras();
    const basePrice = base ? base.price : 0;
    const extrasPrice = extras.reduce((sum, item) => sum + item.price, 0);
    return Math.round((basePrice + extrasPrice) * 100) / 100;
  }

  function computeFinalTotal() {
    const subtotal = computeSubtotal();
    if (!state.appliedCoupon || !state.appliedCoupon.valid) {
      return subtotal;
    }
    const discount =
      state.appliedCoupon.tipo === 'PORCENTAGEM'
        ? Math.round(((subtotal * state.appliedCoupon.rawPercentOrValue) / 100) * 100) / 100
        : state.appliedCoupon.valorDesconto;
    return Math.max(1, Math.round((subtotal - discount) * 100) / 100);
  }

  function showFormError(msg) {
    if (!msg) {
      els.formErrorBox.classList.add('hidden');
      els.formErrorBox.textContent = '';
      return;
    }
    els.formErrorBox.textContent = msg;
    els.formErrorBox.classList.remove('hidden');
    els.formErrorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // =========================================================================
  // Rendering
  // =========================================================================

  function renderBaseServices() {
    // Anchor price: show Cera option first!
    const filtered = state.baseServices
      .filter((s) => s.category === state.selectedCategory)
      .sort((a, b) => Number(b.includesWax) - Number(a.includesWax));

    if (!filtered.some((s) => s.id === state.selectedServiceId) && filtered.length > 0) {
      state.selectedServiceId = filtered[0].id;
    }

    els.baseServicesList.innerHTML = '';
    for (const service of filtered) {
      const card = document.createElement('div');
      card.className = `service-card ${service.id === state.selectedServiceId ? 'selected' : ''}`;
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', String(service.id === state.selectedServiceId));
      card.tabIndex = 0;

      const badgeHtml = service.highlightBadge
        ? `<div class="service-badge">⭐ ${service.highlightBadge}</div>`
        : '';

      card.innerHTML = `
        ${badgeHtml}
        <div class="service-top">
          <div class="service-title">${service.officialName}</div>
          <div class="service-price">${formatBRL(service.price)}</div>
        </div>
        <p class="service-desc">${service.shortDescription}</p>
      `;

      const selectThis = () => {
        state.selectedServiceId = service.id;
        renderBaseServices();
        revalidateCouponIfNeeded();
        renderSummary();
      };

      card.addEventListener('click', selectThis);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectThis();
        }
      });

      els.baseServicesList.appendChild(card);
    }
  }

  function renderExtras() {
    els.extraServicesList.innerHTML = '';
    for (const extra of state.extraServices) {
      const checked = state.selectedExtraIds.has(extra.id);
      const label = document.createElement('label');
      label.className = `extra-item ${checked ? 'checked' : ''}`;
      label.innerHTML = `
        <input type="checkbox" ${checked ? 'checked' : ''} value="${extra.id}" />
        <div class="extra-info">
          <div class="extra-header">
            <span class="extra-name">${extra.officialName}</span>
            <span class="extra-price">+ ${formatBRL(extra.price)}</span>
          </div>
          <span class="extra-desc">${extra.shortDescription}</span>
        </div>
      `;

      const checkbox = label.querySelector('input');
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          state.selectedExtraIds.add(extra.id);
        } else {
          state.selectedExtraIds.delete(extra.id);
        }
        label.classList.toggle('checked', checkbox.checked);
        revalidateCouponIfNeeded();
        renderSummary();
      });

      els.extraServicesList.appendChild(label);
    }
  }

  function renderQuickDates() {
    const today = state.todayBelem;
    const tomorrow = addDaysIso(today, 1);
    const dayAfter = addDaysIso(today, 2);

    const presets = [
      { label: `Hoje (${formatIsoToBr(today).slice(0, 5)})`, iso: today },
      { label: `Amanhã (${formatIsoToBr(tomorrow).slice(0, 5)})`, iso: tomorrow },
      { label: formatIsoToBr(dayAfter).slice(0, 5), iso: dayAfter },
    ];

    els.quickDates.innerHTML = '';
    for (const preset of presets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `quick-date-btn ${state.selectedDate === preset.iso ? 'active' : ''}`;
      btn.textContent = preset.label;
      btn.addEventListener('click', () => selectDate(preset.iso));
      els.quickDates.appendChild(btn);
    }
  }

  async function selectDate(isoDate) {
    state.selectedDate = isoDate;
    state.selectedSlot = '';
    els.serviceDateInput.value = isoDate;
    renderQuickDates();
    renderSummary();

    els.slotsGrid.innerHTML = '<p class="muted">Consultando horários disponíveis...</p>';
    els.slotsStatusBanner.classList.add('hidden');

    try {
      const res = await fetch(`${API_BASE}/api/availability?date=${encodeURIComponent(isoDate)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao consultar agenda.');
      state.availability = data;
      renderSlots(data);
    } catch (err) {
      els.slotsGrid.innerHTML = `<p class="feedback-msg error">${err.message}</p>`;
    }
  }

  function renderSlots(availability) {
    els.slotsGrid.innerHTML = '';

    if (availability.dayBlockedReason) {
      els.slotsStatusBanner.textContent = `⚠️ ${availability.dayBlockedReason}`;
      els.slotsStatusBanner.classList.remove('hidden');
    } else if (availability.availableSlots.length === 0) {
      els.slotsStatusBanner.textContent =
        'Todos os horários desta data estão indisponíveis ou fora da janela mínima de 2 horas. Escolha outro dia!';
      els.slotsStatusBanner.classList.remove('hidden');
    } else {
      els.slotsStatusBanner.classList.add('hidden');
    }

    const blockedMap = new Map(
      (availability.blockedSlots || []).map((b) => [b.slot, b.reason])
    );

    const allSlots = ['08:00', '09:30', '11:00', '13:30', '15:00', '16:30', '18:00'];
    for (const slot of allSlots) {
      const isAvailable = availability.availableSlots.includes(slot);
      const reason = blockedMap.get(slot);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `slot-btn ${state.selectedSlot === slot ? 'selected' : ''}`;
      btn.disabled = !isAvailable;

      if (isAvailable) {
        btn.innerHTML = `${slot}<span class="slot-reason">Livre</span>`;
        btn.addEventListener('click', () => {
          state.selectedSlot = slot;
          renderSlots(availability);
          renderSummary();
        });
      } else {
        const shortReason = reason?.includes('2 horas')
          ? 'Mín. 2h'
          : reason?.includes('reservado')
            ? 'Ocupado'
            : 'Bloqueado';
        btn.title = reason || 'Indisponível';
        btn.innerHTML = `${slot}<span class="slot-reason">${shortReason}</span>`;
      }

      els.slotsGrid.appendChild(btn);
    }
  }

  function renderSummary() {
    const base = getSelectedBaseService();
    const extras = getSelectedExtras();
    const subtotal = computeSubtotal();
    const finalTotal = computeFinalTotal();
    const discount = Math.max(0, Math.round((subtotal - finalTotal) * 100) / 100);

    const lines = [];
    if (base) {
      lines.push(
        `<div class="summary-item"><span>${base.officialName}</span><strong>${formatBRL(base.price)}</strong></div>`
      );
    }
    for (const ex of extras) {
      lines.push(
        `<div class="summary-item"><span>+ ${ex.officialName}</span><strong>${formatBRL(ex.price)}</strong></div>`
      );
    }
    if (state.selectedDate) {
      lines.push(
        `<div class="summary-item muted"><span>📅 Data / Horário</span><strong>${formatIsoToBr(state.selectedDate)}${state.selectedSlot ? ` às ${state.selectedSlot}` : ' (selecione horário)'}</strong></div>`
      );
    }

    els.summaryContent.innerHTML = lines.join('');
    els.summarySubtotal.textContent = formatBRL(subtotal);

    if (state.appliedCoupon && state.appliedCoupon.valid && discount > 0) {
      els.summaryDiscountRow.classList.remove('hidden');
      els.summaryCouponCode.textContent = state.appliedCoupon.codigo;
      els.summaryDiscount.textContent = `- ${formatBRL(discount)}`;
    } else {
      els.summaryDiscountRow.classList.add('hidden');
    }

    els.summaryTotal.textContent = formatBRL(finalTotal);
    els.mobileBarTotal.textContent = formatBRL(finalTotal);
  }

  // =========================================================================
  // Coupon Validation
  // =========================================================================

  async function validateCoupon(silent = false) {
    const code = els.couponInput.value.trim().toUpperCase();
    if (!code) {
      state.appliedCoupon = null;
      els.couponFeedback.classList.add('hidden');
      renderSummary();
      return;
    }

    const subtotal = computeSubtotal();
    try {
      const res = await fetch(`${API_BASE}/api/coupons/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codigo: code, valorBruto: subtotal }),
      });
      const data = await res.json();

      if (data.valid) {
        state.appliedCoupon = {
          ...data,
          rawPercentOrValue:
            data.tipo === 'PORCENTAGEM'
              ? Math.round((data.valorDesconto / subtotal) * 10000) / 100
              : data.valorDesconto,
        };
        els.couponFeedback.textContent = `✅ ${data.message}`;
        els.couponFeedback.className = 'feedback-msg success';
      } else {
        state.appliedCoupon = null;
        if (!silent) {
          els.couponFeedback.textContent = `❌ ${data.message}`;
          els.couponFeedback.className = 'feedback-msg error';
        }
      }
      renderSummary();
    } catch {
      if (!silent) {
        els.couponFeedback.textContent = 'Erro ao validar cupom. Tente novamente.';
        els.couponFeedback.className = 'feedback-msg error';
      }
    }
  }

  function revalidateCouponIfNeeded() {
    if (state.appliedCoupon && els.couponInput.value.trim()) {
      validateCoupon(true);
    }
  }

  // =========================================================================
  // Booking Submission & Pix Polling
  // =========================================================================

  function setSubmitting(loading) {
    const label = loading ? 'Gerando Pix...' : 'Gerar Pix e Reservar Horário';
    els.submitMobileBtn.disabled = loading;
    els.submitDesktopBtn.disabled = loading;
    els.mobileBarCta.disabled = loading;
    els.submitMobileBtn.textContent = label;
    els.submitDesktopBtn.textContent = label;
  }

  async function handleSubmitBooking(e) {
    if (e) e.preventDefault();
    showFormError('');

    const base = getSelectedBaseService();
    if (!base) return showFormError('Selecione um serviço base.');
    if (!state.selectedDate || !state.selectedSlot) {
      return showFormError('Escolha uma data e um horário disponível antes de continuar.');
    }

    const payload = {
      clienteNome: els.clienteNome.value.trim(),
      clienteWhats: els.clienteWhats.value.trim(),
      endereco: els.endereco.value.trim(),
      veiculo: els.veiculo.value.trim(),
      placa: els.placa.value.trim().toUpperCase(),
      servico: base.officialName,
      extras: getSelectedExtras().map((ex) => ex.officialName),
      data: state.selectedDate,
      horario: state.selectedSlot,
      cupom: state.appliedCoupon?.valid ? state.appliedCoupon.codigo : undefined,
    };

    if (payload.clienteNome.length < 2) return showFormError('Informe seu nome completo.');
    if (payload.clienteWhats.replace(/\D/g, '').length < 10) {
      return showFormError('Informe seu WhatsApp completo com DDD (ex: 91 99999-9999).');
    }
    if (payload.endereco.length < 5) {
      return showFormError('Informe o endereço completo em Belém ou Ananindeua.');
    }
    if (payload.veiculo.length < 2) return showFormError('Informe o modelo do veículo.');
    if (payload.placa.replace(/[^A-Z0-9]/g, '').length < 7) {
      return showFormError('Informe a placa completa do veículo (7 caracteres).');
    }
    if (!els.confirmUtilities.checked) {
      return showFormError(
        'Confirme que há 1 ponto de água (torneira) e 1 tomada 110V acessíveis no local.'
      );
    }

    setSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/api/bookings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Não foi possível criar o agendamento.');
      }

      openPixScreen(data);
    } catch (err) {
      showFormError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  function openPixScreen(data) {
    state.activeOsCode = data.osCode;
    els.bookingView.classList.add('hidden');
    els.mobileStickyBar.classList.add('hidden');
    els.confirmedView.classList.add('hidden');
    els.pixView.classList.remove('hidden');

    els.pixOsCode.textContent = data.osCode;
    els.pixAmount.textContent = formatBRL(data.booking.Valor_Total);
    els.pixCodeTextarea.value = data.pix.pixCopiaCola;
    els.pixQrImg.src = `data:image/png;base64,${data.pix.qrCodeBase64}`;
    els.copyFeedback.classList.add('hidden');

    els.pixWasherAvatar.textContent = getInitials(data.washer.nome);
    els.pixWasherName.textContent = data.washer.nome;
    els.pixWasherMoto.textContent = `${data.washer.motoModelo} ${data.washer.cor} • ${data.washer.placa}`;

    els.pixBookingRecap.innerHTML = `
      <div><strong>📅 Data:</strong> ${formatIsoToBr(data.booking.Data_Servico)} às ${data.booking.Horario}</div>
      <div><strong>🚗 Veículo:</strong> ${data.booking.Veiculo} (${data.booking.Placa})</div>
      <div><strong>🧼 Serviço:</strong> ${data.booking.Servico}</div>
      ${data.booking.Extras_Adicionais ? `<div><strong>✨ Extras:</strong> ${data.booking.Extras_Adicionais}</div>` : ''}
      <div><strong>📍 Endereço:</strong> ${data.booking.Endereco}</div>
    `;

    if (data.pix.isDemo || state.demoMode) {
      els.demoConfirmWrap.classList.remove('hidden');
    } else {
      els.demoConfirmWrap.classList.add('hidden');
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
    startPaymentPolling(data.osCode);
  }

  function stopPaymentPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function startPaymentPolling(osCode) {
    stopPaymentPolling();
    state.pollTimer = setInterval(async () => {
      try {
        const res = await fetch(`${API_BASE}/api/bookings/${encodeURIComponent(osCode)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (
          data.statusPagamento === 'pago' ||
          ['confirmado', 'em_deslocamento', 'concluido'].includes(data.statusOs)
        ) {
          stopPaymentPolling();
          openConfirmedScreen(data);
        }
      } catch {
        // Keep polling quietly on transient network blips
      }
    }, 4000);
  }

  function openConfirmedScreen(data) {
    els.pixView.classList.add('hidden');
    els.bookingView.classList.add('hidden');
    els.mobileStickyBar.classList.add('hidden');
    els.confirmedView.classList.remove('hidden');

    const b = data.booking || data.record;
    els.confirmedOsCode.textContent = b.ID_OS;
    els.confirmedDetails.innerHTML = `
      <div><strong>📅 Data e Horário:</strong> ${formatIsoToBr(b.Data_Servico)} às ${b.Horario}</div>
      <div><strong>👤 Cliente:</strong> ${b.Cliente_Nome}</div>
      <div><strong>🚗 Veículo:</strong> ${b.Veiculo} (${b.Placa})</div>
      <div><strong>🧼 Serviço:</strong> ${b.Servico}</div>
      ${b.Extras_Adicionais ? `<div><strong>✨ Extras:</strong> ${b.Extras_Adicionais}</div>` : ''}
      <div><strong>📍 Local:</strong> ${b.Endereco}</div>
      <div><strong>💰 Total Pago:</strong> ${formatBRL(b.Valor_Total)}</div>
      ${data.washer ? `<div><strong>🛵 Lavador:</strong> ${data.washer.nome} (${data.washer.motoModelo} ${data.washer.cor})</div>` : ''}
    `;

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function resetToBookingForm() {
    stopPaymentPolling();
    els.pixView.classList.add('hidden');
    els.confirmedView.classList.add('hidden');
    els.bookingView.classList.remove('hidden');
    els.mobileStickyBar.classList.remove('hidden');
    if (state.selectedDate) {
      selectDate(state.selectedDate);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // =========================================================================
  // WhatsApp Simulator Drawer (Demo Mode)
  // =========================================================================

  function appendChatBubble(text, type = 'bot') {
    const div = document.createElement('div');
    div.className = `chat-bubble ${type}`;
    div.textContent = text;
    els.chatMessages.appendChild(div);
    els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
  }

  async function handleChatSend(e) {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;

    els.chatInput.value = '';
    appendChatBubble(text, 'user');

    try {
      const res = await fetch(`${API_BASE}/api/demo/whatsapp-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: state.chatPhone,
          text,
          profileName: els.clienteNome.value.trim() || 'Visitante',
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro no simulador.');

      for (const bubble of data.bubbles || []) {
        appendChatBubble(bubble, 'bot');
      }
      if (data.isolatedPixCode) {
        appendChatBubble(data.isolatedPixCode, 'pix');
      }
    } catch (err) {
      appendChatBubble(`Erro: ${err.message}`, 'bot');
    }
  }

  // =========================================================================
  // Input Masks & Events
  // =========================================================================

  els.clienteWhats.addEventListener('input', (e) => {
    let digits = e.target.value.replace(/\D/g, '').slice(0, 11);
    if (digits.length > 6) {
      digits = `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    } else if (digits.length > 2) {
      digits = `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
    }
    e.target.value = digits;
  });

  els.placa.addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 8);
  });

  document.querySelectorAll('.cat-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.cat-btn').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      state.selectedCategory = btn.dataset.category;
      renderBaseServices();
      revalidateCouponIfNeeded();
      renderSummary();
    });
  });

  els.serviceDateInput.addEventListener('change', (e) => {
    if (e.target.value) selectDate(e.target.value);
  });

  els.applyCouponBtn.addEventListener('click', () => validateCoupon(false));
  els.bookingForm.addEventListener('submit', handleSubmitBooking);
  els.submitDesktopBtn.addEventListener('click', handleSubmitBooking);
  els.mobileBarCta.addEventListener('click', handleSubmitBooking);

  els.copyPixBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.pixCodeTextarea.value);
      els.copyFeedback.classList.remove('hidden');
    } catch {
      els.pixCodeTextarea.select();
      document.execCommand('copy');
      els.copyFeedback.classList.remove('hidden');
    }
  });

  els.simulatePixPaidBtn.addEventListener('click', async () => {
    if (!state.activeOsCode) return;
    els.simulatePixPaidBtn.disabled = true;
    els.simulatePixPaidBtn.textContent = 'Confirmando pagamento...';
    try {
      const res = await fetch(
        `${API_BASE}/api/demo/confirm-pix/${encodeURIComponent(state.activeOsCode)}`,
        { method: 'POST' }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao confirmar Pix.');
      stopPaymentPolling();
      openConfirmedScreen({
        booking: data.record,
        washer: {
          nome: els.pixWasherName.textContent,
          motoModelo: els.pixWasherMoto.textContent,
          cor: '',
        },
      });
    } catch (err) {
      alert(err.message);
    } finally {
      els.simulatePixPaidBtn.disabled = false;
      els.simulatePixPaidBtn.textContent = '⚡ Simular Pagamento Pix Confirmado';
    }
  });

  els.newBookingFromPix.addEventListener('click', resetToBookingForm);
  els.startAnotherBookingBtn.addEventListener('click', resetToBookingForm);

  els.openChatBtn.addEventListener('click', () => els.chatDrawer.classList.toggle('hidden'));
  els.closeChatBtn.addEventListener('click', () => els.chatDrawer.classList.add('hidden'));
  els.chatForm.addEventListener('submit', handleChatSend);

  // =========================================================================
  // Bootstrap
  // =========================================================================

  async function init() {
    try {
      const res = await fetch(`${API_BASE}/api/catalog`);
      const catalog = await res.json();

      state.demoMode = Boolean(catalog.demoMode);
      state.todayBelem = catalog.todayBelem;
      state.baseServices = catalog.baseServices || [];
      state.extraServices = catalog.extraServices || [];
      state.primaryWasher = catalog.primaryWasher || null;

      if (state.demoMode) {
        els.demoBadge.classList.remove('hidden');
        els.openChatBtn.classList.remove('hidden');
        els.couponHint.textContent =
          'Modo Demo: experimente os cupons ECO10 (10% OFF) ou BELEM15 (R$ 15 OFF).';
      }

      if (state.primaryWasher) {
        const fullName = `${state.primaryWasher.Nome} ${state.primaryWasher.Sobrenome}`.trim();
        els.previewWasherAvatar.textContent = getInitials(fullName);
        els.previewWasherName.textContent = fullName;
        els.previewWasherMoto.textContent = `${state.primaryWasher.Moto_Modelo} ${state.primaryWasher.Cor}`;
        els.washerPreviewBox.classList.remove('hidden');
      }

      els.serviceDateInput.min = state.todayBelem;
      renderBaseServices();
      renderExtras();
      await selectDate(state.todayBelem);

      // If today has no slots left (e.g. evening / 2h rule), auto-select tomorrow for smooth UX
      if (state.availability && state.availability.availableSlots.length === 0) {
        await selectDate(addDaysIso(state.todayBelem, 1));
      }

      renderSummary();
    } catch (err) {
      els.baseServicesList.innerHTML =
        '<p class="feedback-msg error">Não foi possível conectar à API da Eco Jato Delivery.</p>';
    }
  }

  init();
})();
