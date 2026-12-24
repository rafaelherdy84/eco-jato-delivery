(() => {
  const API_BASE = String(window.__ECOJATO_BASE__ || '').replace(/\/+$/, '');
  const PROFILE_STORAGE_KEY = 'ecojato_customer_profile_v1';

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
    settings: {
      allowBookingWithoutPrepayment: true,
      allowPostpaidForNewCustomers: true,
      autoChargeOnEnRoute: true,
    },
    selectedPaymentMode: 'antes_servico',
    postpaidEligible: true,
    activeOsCode: '',
    pollTimer: null,
    savedProfile: null,
    lookupPhone: '',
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
    returningBanner: document.getElementById('returning-customer-banner'),
    returningGreeting: document.getElementById('returning-greeting'),
    returningSubtitle: document.getElementById('returning-subtitle'),
    clearSavedProfileBtn: document.getElementById('clear-saved-profile-btn'),
    savedVehiclesWrap: document.getElementById('saved-vehicles-wrap'),
    savedVehiclesList: document.getElementById('saved-vehicles-list'),
    customerLookupBox: document.getElementById('customer-lookup-box'),
    toggleLookupBtn: document.getElementById('toggle-lookup-btn'),
    lookupPanel: document.getElementById('lookup-panel'),
    lookupPhoneStep: document.getElementById('lookup-phone-step'),
    lookupPhoneInput: document.getElementById('lookup-phone-input'),
    lookupRequestBtn: document.getElementById('lookup-request-btn'),
    lookupCodeStep: document.getElementById('lookup-code-step'),
    lookupCodePrompt: document.getElementById('lookup-code-prompt'),
    lookupCodeInput: document.getElementById('lookup-code-input'),
    lookupVerifyBtn: document.getElementById('lookup-verify-btn'),
    lookupResendBtn: document.getElementById('lookup-resend-btn'),
    lookupFeedback: document.getElementById('lookup-feedback'),
    couponInput: document.getElementById('coupon-input'),
    applyCouponBtn: document.getElementById('apply-coupon-btn'),
    couponFeedback: document.getElementById('coupon-feedback'),
    couponHint: document.getElementById('coupon-hint'),
    paymentModesList: document.getElementById('payment-modes-list'),
    postpaidEligibilityNote: document.getElementById('postpaid-eligibility-note'),
    formErrorBox: document.getElementById('form-error-box'),
    mobileSubmitWrap: document.getElementById('mobile-submit-wrap'),
    submitMobileBtn: document.getElementById('submit-booking-btn-mobile'),
    mobileSubmitSubnote: document.getElementById('mobile-submit-subnote'),
    submitDesktopBtn: document.getElementById('submit-booking-btn-desktop'),
    desktopSubmitSubnote: document.getElementById('desktop-submit-subnote'),
    mobileBarCta: document.getElementById('mobile-bar-cta'),
    mobileBarLabel: document.getElementById('mobile-bar-label'),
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
    confirmedTitle: document.getElementById('confirmed-title'),
    confirmedSubtitle: document.getElementById('confirmed-subtitle'),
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
        ? `<div class="service-badge"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l2.9 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l7.1-1.01L12 2z"/></svg><span>${service.highlightBadge}</span></div>`
        : '';

      card.innerHTML = `
        ${badgeHtml}
        <div class="service-top">
          <div class="service-title-wrap">
            <span class="radio-dot" aria-hidden="true"></span>
            <div class="service-title">${service.officialName}</div>
          </div>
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

  let selectDateSeq = 0;

  async function selectDate(isoDate) {
    const reqId = ++selectDateSeq;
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
      if (reqId !== selectDateSeq) return; // Ignora resposta atrasada de data anterior
      if (!res.ok) throw new Error(data.error || 'Erro ao consultar agenda.');
      state.availability = data;
      renderSlots(data);
    } catch (err) {
      if (reqId !== selectDateSeq) return;
      els.slotsGrid.innerHTML = `<p class="feedback-msg error">${escapeHtml(err.message || 'Erro ao consultar agenda.')}</p>`;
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
        btn.innerHTML = `<span class="slot-time-row"><span class="slot-dot" aria-hidden="true"></span><span>${slot}</span></span>`;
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
        btn.innerHTML = `<span>${slot}</span><span class="slot-reason">${shortReason}</span>`;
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
      const slotHtml = state.selectedSlot
        ? `<strong>${formatIsoToBr(state.selectedDate)} às ${state.selectedSlot}</strong>`
        : `<span class="slot-pending-pill">Escolha o horário</span>`;
      lines.push(
        `<div class="summary-schedule-row">
          <span class="summary-schedule-label">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
            <span>${state.selectedSlot ? 'Agendamento' : formatIsoToBr(state.selectedDate)}</span>
          </span>
          ${slotHtml}
        </div>`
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
  // Payment Modes (Agendar sem pagar / Pós-pago novos clientes / Pix agora)
  // =========================================================================

  function getSubmitButtonLabel(loading = false) {
    if (loading) {
      return state.selectedPaymentMode === 'antecipado'
        ? 'Gerando Pix...'
        : 'Confirmando agendamento...';
    }
    if (state.selectedPaymentMode === 'apos_lavagem') {
      return 'Confirmar 1ª lavagem';
    }
    if (state.selectedPaymentMode === 'antes_servico') {
      return 'Confirmar agendamento';
    }
    return 'Gerar Pix e reservar';
  }

  function getSubmitSubnote() {
    if (state.selectedPaymentMode === 'apos_lavagem') {
      return '1ª lavagem • Pague via Pix oficial somente após concluir';
    }
    if (state.selectedPaymentMode === 'antes_servico') {
      return 'Sem pagar agora • Pix oficial antes de iniciar o serviço';
    }
    return 'QR Code e código Pix Copia e Cola gerados imediatamente';
  }

  function updateSubmitButtonLabels(loading = false) {
    const label = getSubmitButtonLabel(loading);
    const subnote = getSubmitSubnote();
    els.submitMobileBtn.textContent = label;
    els.submitDesktopBtn.textContent = label;
    if (els.mobileSubmitSubnote) els.mobileSubmitSubnote.textContent = subnote;
    if (els.desktopSubmitSubnote) els.desktopSubmitSubnote.textContent = subnote;
    if (els.mobileBarLabel) {
      els.mobileBarLabel.textContent =
        state.selectedPaymentMode === 'antecipado'
          ? 'Pagar agora via Pix'
          : state.selectedPaymentMode === 'apos_lavagem'
            ? 'Pague após concluir'
            : 'Sem pagar agora';
    }
    els.mobileBarCta.textContent =
      state.selectedPaymentMode === 'antecipado' ? 'Gerar Pix →' : 'Confirmar →';
  }

  const PAY_ICONS = {
    antes_servico:
      '<svg class="pay-mode-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    apos_lavagem:
      '<svg class="pay-mode-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
    antecipado:
      '<svg class="pay-mode-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  };

  function renderPaymentModes() {
    if (!els.paymentModesList) return;
    const options = [];
    if (state.settings.allowBookingWithoutPrepayment) {
      options.push({
        id: 'antes_servico',
        title: 'Agendar agora e pagar antes de iniciar',
        badge: 'Recomendado • Sem pagar agora',
        badgeTone: '',
        desc: 'Reserve seu horário gratuitamente agora. Enviaremos o link e código Pix oficial da Eco Jato no seu WhatsApp quando o lavador sair a caminho ou chegar no local.',
        disabled: false,
      });
    }
    if (state.settings.allowPostpaidForNewCustomers) {
      options.push({
        id: 'apos_lavagem',
        title: 'Pagar somente após a lavagem concluída',
        badge: state.postpaidEligible ? 'Exclusivo 1ª lavagem' : 'Somente novos clientes',
        badgeTone: state.postpaidEligible ? 'leaf' : 'muted',
        desc: state.postpaidEligible
          ? 'Sua primeira lavagem com a Eco Jato? Confira o carro pronto e brilhando antes de pagar! O Pix oficial chega no seu WhatsApp após a conclusão.'
          : 'Este benefício é exclusivo para a primeira lavagem de novos clientes. Use "Pagar antes de iniciar" ou "Pagar agora via Pix".',
        disabled: !state.postpaidEligible,
      });
    }
    options.push({
      id: 'antecipado',
      title: 'Pagar agora via Pix',
      badge: '',
      badgeTone: '',
      desc: 'Prefere já deixar quitado agora? Geramos o QR Code e código Pix Copia e Cola imediatamente aqui na tela.',
      disabled: false,
    });

    // Ensure selectedPaymentMode is valid and enabled
    const currentOpt = options.find((o) => o.id === state.selectedPaymentMode && !o.disabled);
    if (!currentOpt) {
      const firstValid = options.find((o) => !o.disabled) || options[0];
      state.selectedPaymentMode = firstValid ? firstValid.id : 'antecipado';
    }

    els.paymentModesList.innerHTML = options
      .map(
        (opt) => `
        <button type="button"
          class="pay-mode-card ${state.selectedPaymentMode === opt.id ? 'selected' : ''} ${opt.disabled ? 'disabled' : ''}"
          data-payment-mode="${opt.id}"
          ${opt.disabled ? 'disabled' : ''}>
          <span class="radio-dot" aria-hidden="true"></span>
          <div class="pay-mode-body">
            <div class="pay-mode-top">
              <span class="pay-mode-title">${PAY_ICONS[opt.id] || ''}<span>${opt.title}</span></span>
              ${
                opt.badge
                  ? `<span class="pay-mode-badge ${opt.badgeTone}">${opt.badge}</span>`
                  : ''
              }
            </div>
            <p class="pay-mode-desc">${opt.desc}</p>
          </div>
        </button>
      `
      )
      .join('');

    els.paymentModesList.querySelectorAll('[data-payment-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        state.selectedPaymentMode = btn.dataset.paymentMode;
        renderPaymentModes();
      });
    });

    updateSubmitButtonLabels(false);
  }

  let eligibilityTimer = null;
  async function checkCustomerPostpaidEligibility(phoneRaw) {
    if (!state.settings.allowPostpaidForNewCustomers) return;
    const digits = String(phoneRaw || '').replace(/\D/g, '');
    if (digits.length < 10) {
      state.postpaidEligible = true;
      els.postpaidEligibilityNote?.classList.add('hidden');
      renderPaymentModes();
      return;
    }
    try {
      const res = await fetch(
        `${API_BASE}/api/customers/eligibility?phone=${encodeURIComponent(phoneRaw)}`
      );
      if (!res.ok) return;
      const data = await res.json();
      state.postpaidEligible = Boolean(data.postpaidEligible);
      if (!state.postpaidEligible && els.postpaidEligibilityNote) {
        els.postpaidEligibilityNote.textContent =
          '👋 Identificamos que você já é cliente da casa! O pós-pago é exclusivo da 1ª lavagem — você pode agendar sem pagar agora e quitar antes de iniciar.';
        els.postpaidEligibilityNote.className = 'feedback-msg success';
        els.postpaidEligibilityNote.classList.remove('hidden');
      } else {
        els.postpaidEligibilityNote?.classList.add('hidden');
      }
      renderPaymentModes();
    } catch {
      // ignore transient network error
    }
  }

  // =========================================================================
  // Booking Submission & Pix Polling
  // =========================================================================

  function setSubmitting(loading) {
    els.submitMobileBtn.disabled = loading;
    els.submitDesktopBtn.disabled = loading;
    els.mobileBarCta.disabled = loading;
    updateSubmitButtonLabels(loading);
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
      paymentMode: state.selectedPaymentMode,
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

      saveProfileToStorage({
        clienteNome: payload.clienteNome,
        clienteWhats: payload.clienteWhats,
        endereco: payload.endereco,
        veiculo: payload.veiculo,
        placa: payload.placa,
      });

      if (data.pix && data.paymentMode === 'antecipado') {
        openPixScreen(data);
      } else {
        openConfirmedScreen(data);
      }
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
      <div><strong>📅 Data:</strong> ${escapeHtml(formatIsoToBr(data.booking.Data_Servico))} às ${escapeHtml(data.booking.Horario)}</div>
      <div><strong>🚗 Veículo:</strong> ${escapeHtml(data.booking.Veiculo)} (${escapeHtml(data.booking.Placa)})</div>
      <div><strong>🧼 Serviço:</strong> ${escapeHtml(data.booking.Servico)}</div>
      ${data.booking.Extras_Adicionais ? `<div><strong>✨ Extras:</strong> ${escapeHtml(data.booking.Extras_Adicionais)}</div>` : ''}
      ${data.booking.Endereco ? `<div><strong>📍 Endereço:</strong> ${escapeHtml(data.booking.Endereco)}</div>` : ''}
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
      if (document.hidden) return;
      try {
        const res = await fetch(`${API_BASE}/api/bookings/${encodeURIComponent(osCode)}`);
        if (res.status === 404) {
          stopPaymentPolling();
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        const stOs = String(data.statusOs || '').toLowerCase();
        const stPay = String(data.statusPagamento || '').toLowerCase();
        const inactiveStatuses = ['cancelado', 'expirado', 'reembolsado', 'estornado'];
        if (inactiveStatuses.includes(stOs) || inactiveStatuses.includes(stPay)) {
          stopPaymentPolling();
          if (els.pixStatusPill) {
            els.pixStatusPill.textContent =
              stPay === 'expirado' || stOs === 'expirado'
                ? '⌛ Este Pix expirou. Clique abaixo para fazer um novo agendamento.'
                : '❌ Este agendamento foi cancelado.';
          }
          if (els.copyPixBtn) els.copyPixBtn.disabled = true;
          if (els.pixQrImg) els.pixQrImg.classList.add('hidden');
          return;
        }
        if (
          stPay === 'pago' ||
          stPay === 'approved' ||
          ['confirmado', 'em_deslocamento', 'concluido'].includes(stOs)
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
    const isPaid = b.Status_Pagamento === 'pago' || b.Status_Pagamento === 'approved';
    const isPostpaid =
      data.paymentMode === 'apos_lavagem' || b.Status_Pagamento === 'pos_pago_pendente';

    if (els.confirmedTitle) {
      els.confirmedTitle.textContent = isPaid
        ? 'Pagamento confirmado e lavagem agendada!'
        : isPostpaid
          ? '1ª Lavagem agendada! Você paga só ao concluir.'
          : 'Horário reservado! Sem pagamento antecipado.';
    }
    if (els.confirmedSubtitle) {
      els.confirmedSubtitle.innerHTML = isPaid
        ? `Tudo certo com a OS <strong id="confirmed-os-code">${escapeHtml(b.ID_OS)}</strong>. Enviamos o comprovante no seu WhatsApp e avisaremos quando o lavador sair a caminho!`
        : isPostpaid
          ? `Sua OS <strong id="confirmed-os-code">${escapeHtml(b.ID_OS)}</strong> está garantida! Enviaremos o Pix oficial da Eco Jato no seu WhatsApp <strong>somente após a lavagem concluída</strong>.`
          : `Sua OS <strong id="confirmed-os-code">${escapeHtml(b.ID_OS)}</strong> está garantida! Enviaremos o link e Pix oficial da Eco Jato no seu WhatsApp <strong>pouco antes de iniciarmos o serviço</strong>.`;
    } else {
      els.confirmedOsCode.textContent = b.ID_OS;
    }

    const payLabel = isPaid
      ? `✅ Pago via Pix (${formatBRL(b.Valor_Total)})`
      : isPostpaid
        ? `✨ Pós-pago 1ª lavagem (${formatBRL(b.Valor_Total)} via Pix ao concluir)`
        : `💳 Pix oficial enviado antes de iniciar (${formatBRL(b.Valor_Total)})`;

    const displayAddress = b.Endereco || els.endereco.value.trim();
    els.confirmedDetails.innerHTML = `
      <div><strong>📅 Data e Horário:</strong> ${formatIsoToBr(b.Data_Servico)} às ${escapeHtml(b.Horario)}</div>
      <div><strong>👤 Cliente:</strong> ${escapeHtml(b.Cliente_Nome)}</div>
      <div><strong>🚗 Veículo:</strong> ${escapeHtml(b.Veiculo)} (${escapeHtml(b.Placa)})</div>
      <div><strong>🧼 Serviço:</strong> ${escapeHtml(b.Servico)}</div>
      ${b.Extras_Adicionais ? `<div><strong>✨ Extras:</strong> ${escapeHtml(b.Extras_Adicionais)}</div>` : ''}
      ${displayAddress ? `<div><strong>📍 Local:</strong> ${escapeHtml(displayAddress)}</div>` : ''}
      <div><strong>💰 Pagamento:</strong> ${payLabel}</div>
      ${data.washer ? `<div><strong>🛵 Lavador:</strong> ${escapeHtml(data.washer.nome)} (${escapeHtml(data.washer.motoModelo)} ${escapeHtml(data.washer.cor)})</div>` : ''}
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
    let digits = e.target.value.replace(/\D/g, '');
    // Remove código do país +55 ou zero à esquerda (ex: 091...) ao colar/digitar
    if (digits.length >= 12 && digits.startsWith('55')) {
      digits = digits.slice(2);
    }
    if ((digits.length === 11 || digits.length === 12) && digits.startsWith('0')) {
      digits = digits.slice(1);
    }
    digits = digits.slice(0, 11);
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
  els.couponInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      validateCoupon(false);
    }
  });
  els.couponInput.addEventListener('input', () => {
    if (state.appliedCoupon && els.couponInput.value.trim().toUpperCase() !== state.appliedCoupon.codigo) {
      state.appliedCoupon = null;
      els.couponFeedback.classList.add('hidden');
      renderSummary();
    }
  });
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
  // Returning Customer Autofill (localStorage + Magic Link + 4-digit OTP)
  // =========================================================================

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatPhoneDisplay(raw) {
    let digits = String(raw || '').replace(/\D/g, '');
    if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
      digits = digits.slice(2);
    }
    if (digits.length === 11) {
      return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    }
    if (digits.length === 10) {
      return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
    }
    return raw || '';
  }

  function loadProfileFromStorage() {
    try {
      const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.clienteNome) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function saveProfileToStorage(incoming) {
    const prev = loadProfileFromStorage();
    const vehicles = [];
    const seen = new Set();

    const pushVehicle = (v) => {
      if (!v || (!v.veiculo && !v.placa)) return;
      const placa = String(v.placa || '').trim().toUpperCase();
      const veiculo = String(v.veiculo || '').trim();
      const key = placa.replace(/[^A-Z0-9]/g, '') || veiculo.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      vehicles.push({ veiculo, placa });
    };

    if (Array.isArray(incoming.veiculos)) {
      incoming.veiculos.forEach(pushVehicle);
    }
    if (incoming.veiculo || incoming.placa) {
      pushVehicle({ veiculo: incoming.veiculo, placa: incoming.placa });
    }
    if (prev && Array.isArray(prev.veiculos)) {
      prev.veiculos.forEach(pushVehicle);
    }

    const merged = {
      clienteNome: incoming.clienteNome || prev?.clienteNome || '',
      clienteWhats: formatPhoneDisplay(incoming.clienteWhats || prev?.clienteWhats || ''),
      endereco: incoming.endereco || prev?.endereco || '',
      veiculos: vehicles.slice(0, 5),
      updatedAt: new Date().toISOString(),
    };

    state.savedProfile = merged;
    try {
      localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // ignore storage quota errors
    }
    return merged;
  }

  function renderSavedVehicles(profile) {
    const vehicles = Array.isArray(profile?.veiculos) ? profile.veiculos : [];
    if (vehicles.length === 0) {
      els.savedVehiclesWrap.classList.add('hidden');
      return;
    }

    const currentPlate = els.placa.value.trim().toUpperCase();
    els.savedVehiclesList.innerHTML =
      vehicles
        .map((v, idx) => {
          const isSelected = currentPlate
            ? v.placa.toUpperCase() === currentPlate
            : idx === 0;
          return `<button type="button" class="vehicle-chip ${isSelected ? 'active' : ''}" data-vehicle-idx="${idx}">
            🚗 ${escapeHtml(v.veiculo)}${v.placa ? ` (${escapeHtml(v.placa)})` : ''}
          </button>`;
        })
        .join('') +
      `<button type="button" class="vehicle-chip" data-vehicle-new="1">+ Outro carro</button>`;

    els.savedVehiclesWrap.classList.remove('hidden');
  }

  function applyCustomerProfile(profile, sourceLabel = 'salvos neste aparelho') {
    if (!profile || !profile.clienteNome) return;
    const saved = saveProfileToStorage(profile);

    els.clienteNome.value = saved.clienteNome;
    els.clienteWhats.value = saved.clienteWhats;
    els.endereco.value = saved.endereco;

    if (saved.veiculos.length > 0) {
      els.veiculo.value = saved.veiculos[0].veiculo || '';
      els.placa.value = saved.veiculos[0].placa || '';
    }

    const firstName = saved.clienteNome.split(/\s+/)[0] || 'cliente';
    els.returningGreeting.textContent = `👋 Bem-vindo de volta, ${firstName}!`;
    els.returningSubtitle.textContent = `Preenchemos seus dados ${sourceLabel}. Confira ou altere o que precisar.`;
    els.returningBanner.classList.remove('hidden');
    els.customerLookupBox.classList.add('hidden');
    renderSavedVehicles(saved);
    if (saved.clienteWhats && saved.clienteWhats.replace(/\D/g, '').length >= 10) {
      void checkCustomerPostpaidEligibility(saved.clienteWhats);
    }
  }

  function clearSavedCustomerProfile() {
    state.savedProfile = null;
    try {
      localStorage.removeItem(PROFILE_STORAGE_KEY);
    } catch {
      // ignore
    }
    els.clienteNome.value = '';
    els.clienteWhats.value = '';
    els.endereco.value = '';
    els.veiculo.value = '';
    els.placa.value = '';
    els.returningBanner.classList.add('hidden');
    els.customerLookupBox.classList.remove('hidden');
    els.lookupPanel.classList.add('hidden');
    els.lookupFeedback.classList.add('hidden');
    state.postpaidEligible = Boolean(state.settings.allowPostpaidForNewCustomers);
    if (els.postpaidEligibilityNote) els.postpaidEligibilityNote.classList.add('hidden');
    renderPaymentModes();
    els.clienteNome.focus();
  }

  function showLookupFeedback(msg, isError = false) {
    els.lookupFeedback.textContent = msg;
    els.lookupFeedback.className = `feedback-msg ${isError ? 'error' : 'success'}`;
    els.lookupFeedback.classList.remove('hidden');
  }

  async function handleLookupRequestCode() {
    const phone = els.lookupPhoneInput.value.trim();
    if (phone.replace(/\D/g, '').length < 8) {
      showLookupFeedback('Digite seu WhatsApp completo com DDD (ex: 91 99999-9999).', true);
      return;
    }

    els.lookupRequestBtn.disabled = true;
    els.lookupRequestBtn.textContent = 'Enviando...';
    els.lookupFeedback.classList.add('hidden');

    try {
      const res = await fetch(`${API_BASE}/api/customers/request-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Não foi possível enviar o código.');
      }

      state.lookupPhone = phone;
      els.lookupPhoneStep.classList.add('hidden');
      els.lookupCodeStep.classList.remove('hidden');
      els.lookupCodePrompt.textContent = data.demoCode
        ? `Olá, ${data.maskedName}! (Modo Demo) Código gerado: ${data.demoCode}`
        : `Olá, ${data.maskedName}! Enviamos um código de 4 dígitos no seu WhatsApp.`;
      els.lookupCodeInput.value = '';
      els.lookupCodeInput.focus();
    } catch (err) {
      showLookupFeedback(err.message, true);
    } finally {
      els.lookupRequestBtn.disabled = false;
      els.lookupRequestBtn.textContent = 'Enviar código';
    }
  }

  async function handleLookupVerifyCode() {
    const code = els.lookupCodeInput.value.replace(/\D/g, '').trim();
    if (code.length !== 4) {
      showLookupFeedback('Digite os 4 dígitos do código recebido no WhatsApp.', true);
      return;
    }

    els.lookupVerifyBtn.disabled = true;
    els.lookupVerifyBtn.textContent = 'Verificando...';
    els.lookupFeedback.classList.add('hidden');

    try {
      const res = await fetch(`${API_BASE}/api/customers/verify-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: state.lookupPhone, code }),
      });
      const data = await res.json();
      if (!res.ok || !data.profile) {
        throw new Error(data.error || 'Código inválido.');
      }

      applyCustomerProfile(data.profile, 'recuperados pelo seu WhatsApp');
      els.lookupCodeStep.classList.add('hidden');
      els.lookupPhoneStep.classList.remove('hidden');
    } catch (err) {
      showLookupFeedback(err.message, true);
    } finally {
      els.lookupVerifyBtn.disabled = false;
      els.lookupVerifyBtn.textContent = 'Confirmar código';
    }
  }

  async function tryRestoreCustomerProfile() {
    const params = new URLSearchParams(window.location.search);
    const magicToken = params.get('c');
    if (magicToken) {
      try {
        const res = await fetch(`${API_BASE}/api/customers/magic?c=${encodeURIComponent(magicToken)}`);
        const data = await res.json();
        if (res.ok && data.profile) {
          applyCustomerProfile(data.profile, 'carregados pelo seu link exclusivo');
          const cleanUrl = `${window.location.pathname}${window.location.hash || ''}`;
          window.history.replaceState({}, '', cleanUrl);
          return;
        }
      } catch {
        // Fallback to localStorage below
      }
    }

    const stored = loadProfileFromStorage();
    if (stored) {
      applyCustomerProfile(stored, 'salvos neste aparelho');
    }
  }

  els.clearSavedProfileBtn.addEventListener('click', clearSavedCustomerProfile);
  els.savedVehiclesList.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.vehicleNew === '1') {
      els.veiculo.value = '';
      els.placa.value = '';
      els.veiculo.focus();
      els.savedVehiclesList.querySelectorAll('.vehicle-chip').forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      return;
    }
    const idx = Number(btn.dataset.vehicleIdx);
    const vehicle = state.savedProfile?.veiculos?.[idx];
    if (vehicle) {
      els.veiculo.value = vehicle.veiculo || '';
      els.placa.value = vehicle.placa || '';
      renderSavedVehicles(state.savedProfile);
    }
  });

  els.toggleLookupBtn.addEventListener('click', () => {
    els.lookupPanel.classList.toggle('hidden');
    if (!els.lookupPanel.classList.contains('hidden')) {
      if (els.clienteWhats.value.trim() && !els.lookupPhoneInput.value.trim()) {
        els.lookupPhoneInput.value = els.clienteWhats.value.trim();
      }
      els.lookupPhoneInput.focus();
    }
  });
  els.lookupRequestBtn.addEventListener('click', handleLookupRequestCode);
  els.lookupVerifyBtn.addEventListener('click', handleLookupVerifyCode);
  els.lookupResendBtn.addEventListener('click', () => {
    els.lookupCodeStep.classList.add('hidden');
    els.lookupPhoneStep.classList.remove('hidden');
    els.lookupFeedback.classList.add('hidden');
    els.lookupPhoneInput.focus();
  });
  els.lookupPhoneInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleLookupRequestCode();
    }
  });
  els.lookupCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleLookupVerifyCode();
    }
  });

  els.clienteWhats.addEventListener('input', () => {
    clearTimeout(eligibilityTimer);
    eligibilityTimer = setTimeout(() => {
      checkCustomerPostpaidEligibility(els.clienteWhats.value.trim());
    }, 450);
  });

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
      if (catalog.settings) {
        state.settings = {
          ...state.settings,
          ...catalog.settings,
        };
      }
      state.selectedPaymentMode = state.settings.allowBookingWithoutPrepayment
        ? 'antes_servico'
        : 'antecipado';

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

      // Usa firstAvailable já calculado no backend em 1 única requisição (elimina cascata de até 8 chamadas!)
      if (catalog.firstAvailable && catalog.firstAvailable.availability) {
        state.selectedDate = catalog.firstAvailable.selectedDate;
        state.selectedSlot = '';
        state.availability = catalog.firstAvailable.availability;
        els.serviceDateInput.value = state.selectedDate;
        renderQuickDates();
        renderSlots(state.availability);
      } else {
        await selectDate(state.todayBelem);
      }

      await tryRestoreCustomerProfile();
      renderPaymentModes();
      if (els.clienteWhats.value.trim().replace(/\D/g, '').length >= 10) {
        await checkCustomerPostpaidEligibility(els.clienteWhats.value.trim());
      }
      renderSummary();
    } catch (err) {
      els.baseServicesList.innerHTML =
        '<p class="feedback-msg error">Não foi possível conectar à API da Eco Jato Delivery.</p>';
    }
  }

  function initSmartMobileBar() {
    if (!els.mobileStickyBar) return;
    const agendarSection = document.getElementById('agendar');
    if (!agendarSection) return;

    const updateBarVisibility = () => {
      if (els.bookingView.classList.contains('hidden')) {
        els.mobileStickyBar.classList.add('is-hidden');
        return;
      }
      const agendarRect = agendarSection.getBoundingClientRect();
      const enteredBooking = agendarRect.top <= window.innerHeight - 120;
      let inlineSubmitVisible = false;
      if (els.mobileSubmitWrap) {
        const submitRect = els.mobileSubmitWrap.getBoundingClientRect();
        inlineSubmitVisible = submitRect.top < window.innerHeight - 24 && submitRect.bottom > 0;
      }
      const shouldShow = enteredBooking && !inlineSubmitVisible;
      els.mobileStickyBar.classList.toggle('is-hidden', !shouldShow);
    };

    window.addEventListener('scroll', updateBarVisibility, { passive: true });
    window.addEventListener('resize', updateBarVisibility, { passive: true });
    updateBarVisibility();
  }

  initSmartMobileBar();
  init();
})();
