import {pointMapsLink} from './location-utils.js';

const date = document.querySelector('#date');
const notice = document.querySelector('#notice');
const groups = document.querySelector('#groups');
const zone = 'America/Bogota';
date.value = new URLSearchParams(location.search).get('date') || '';
if (!date.value) date.value = new Date().toLocaleDateString('en-CA',{timeZone:zone});
const time = s => new Date(s).toLocaleTimeString('es-CO',{timeZone:zone,hour:'numeric',minute:'2-digit'});
const cop = amount => new Intl.NumberFormat('es-CO',{style:'currency',currency:'COP',maximumFractionDigits:0}).format(amount);
function element(tag, text = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

function report(error) {
  notice.className = 'error';
  notice.textContent = error.message;
}

async function request(url, body, recover = true) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, {cache:'no-store',signal:AbortSignal.timeout(15000),
        ...(body && {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)})});
      if (response.status === 401) {
        location.assign('/login');
        throw Error('Inicia sesión.');
      }
      if (response.ok) return await response.json();
      if (response.status < 500) throw Error((await response.json()).error || 'No se pudo guardar.');
    } catch (error) {
      if (response && !response.ok && response.status < 500) throw error;
    }
    if (!recover) return;
    notice.textContent = 'Reconectando…';
    await new Promise(resolve => setTimeout(resolve, Math.min(30000, 1000 * 2 ** attempt)));
  }
}

function deliveryCard(group) {
  const card = element('article');
  const state = {planned:'Programado', out:'En ruta', returned:'Regresó'}[group.state];
  card.append(element('h2',`Conductor ${group.driver} · ${group.area}`),
    element('p',`Ruta ${time(group.starts_at)}–${time(group.ends_at)} · ${group.orders.length}/3 pedidos · ${state}`));
  for (const order of group.orders) {
    const status = {confirmed:'Pagado / confirmado', awaiting_payment:'Pendiente de pago',
      payment_review:'Pago en revisión', fulfilled:'Entregado'}[order.status] ?? order.status;
    const stop = element('section');
    stop.append(element('h3', `${order.public_id} · ${order.display_name || order.phone_e164}`),
      element('strong', `Entrega ${time(order.starts_at)}–${time(order.promised_end)}`),
      element('p', order.delivery_address), element('p', items(order)), element('small', status));
    if (order.pinConfirmed) {
      const link = element('a', 'Ver punto de entrega en Google Maps');
      link.href = pointMapsLink(order);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      stop.append(link);
    } else stop.append(element('strong', 'Verifica la ubicación antes de salir.'));
    card.append(stop);
  }
  if (group.state !== 'returned') {
    const dispatch = group.state === 'planned';
    const button = element('button',dispatch ? 'Pedidos listos: despachar' : 'Conductor regresó');
    button.disabled = dispatch && group.orders.some(o => o.requiresPin && !o.pinConfirmed);
    button.onclick = async () => {
      button.disabled = true;
      try {
        // Dispatch is a state transition. Re-read the group after a lost
        // response rather than repeating an irreversible action.
        await request('/api/admin/delivery-groups/'+group.id, {action:dispatch?'dispatch':'return', ready:dispatch}, false);
        await refresh();
      } catch (error) { report(error); button.disabled = false; }
    };
    card.append(button);
  }
  return card;
}

function items(order) {
  return (order.items || []).map(l => l.quantity+' × '+l.name).join(' · ');
}

function field(form, label, name, options) {
  const control = element(options ? 'select' : 'input');
  control.name = name;
  control.required = true;
  if (options) {
    control.add(new Option('Selecciona…',''));
    for (const [value, text] of options) control.add(new Option(text, value));
  } else control.maxLength = name === 'reference' ? 160 : 500;
  const wrapper = element('label',label);
  wrapper.append(control);
  form.append(wrapper);
}

function decisionForm(order, record = false) {
  const form = element('form');
  if (record) {
    form.append(element('p', 'Registra únicamente una devolución ya realizada por el proveedor. La salida aparecerá automáticamente en Finanzas.'));
    field(form,'Referencia de la devolución','reference');
  } else {
    form.append(element('h3','Solicitud de cancelación'));
    field(form,'Preparación','prepared',[['no','Sin preparar'],['yes','Ya preparado']]);
    field(form,'Decisión','refund',[['yes','Cancelar con reembolso'],['no','Cancelar sin reembolso']]);
    field(form,'Motivo','reason');
  }
  const submit = element('button', record ? 'Registrar devolución' : 'Resolver cancelación');
  form.append(submit);
  form.onsubmit = async e => {
    e.preventDefault();
    const data = new FormData(form);
    const action = record ? {
      action:order.provider_payment_id ? 'recordMovementRefund' : 'recordRefund',
      providerPaymentId:order.provider_payment_id || undefined, reference:data.get('reference')
    } : {
      action:'decidePickup',prepared:data.get('prepared')==='yes',refund:data.get('refund')==='yes',reason:data.get('reason')
    };
    submit.disabled = true;
    try {
      await request('/api/admin/scheduled-cancellations/'+encodeURIComponent(order.public_id), {...action,amountCop:order.total_cop});
      await refresh();
    } catch (error) { report(error); submit.disabled = false; }
  };
  return form;
}

let sequence = 0;
async function refresh() {
  const current = ++sequence;
  notice.className = '';
  notice.textContent = 'Consultando…';
  try {
    const data = await request('/api/admin/delivery-groups?date='+encodeURIComponent(date.value));
    if (current !== sequence) return;
    groups.replaceChildren();
    notice.textContent = `${data.nightly} de ${data.limit} domicilios reservados o confirmados`;
    for (const group of data.groups) groups.append(deliveryCard(group));
    if (!data.groups.length) groups.append(element('p','No hay grupos activos para esta fecha.'));
    if (data.pickups.length) groups.append(element('h2','Recogidas en el local'));
    for (const order of data.pickups) {
      const card = element('article');
      card.append(element('h3', `${order.public_id} · ${time(order.starts_at)} · ${order.display_name || order.phone_e164}`),
        element('p', items(order)), element('p', cop(order.total_cop)),
        element('small', order.status === 'confirmed' ? 'Pagado / confirmado' : 'Pendiente de verificar pago'));
      if (order.disposition === 'pickup_review' && order.status === 'confirmed') card.append(decisionForm(order));
      groups.append(card);
    }
    if (data.refunds?.length) {
      const heading = element('h2','Devoluciones pendientes');
      heading.id = 'refunds';
      groups.append(heading);
      for (const order of data.refunds) {
        const card = element('article');
        card.append(element('h3',order.public_id+' · '+time(order.starts_at)+' · '+cop(order.total_cop)));
        if (order.provider_payment_id) {
          const reason = {additional_payment:'Pago adicional',expired:'Reserva vencida',cancelled:'Pedido cancelado',
            amount_mismatch:'Valor diferente al pedido',payment_review:'Pago en revisión'}[order.review_reason];
          card.append(element('p',reason+' · Movimiento Bold '+order.provider_payment_id));
          if (order.review_reason === 'additional_payment') card.append(element('small','El pago original se conserva.'));
          if (['amount_mismatch','payment_review'].includes(order.review_reason))
            card.append(element('small','Al registrar la devolución se libera la reserva en revisión.'));
        } else card.append(element('p','Devolución del pedido original'));
        card.append(decisionForm(order, true));
        groups.append(card);
      }
      if (current === 1 && location.hash === '#refunds') heading.scrollIntoView();
    }
  } catch (error) { if (sequence === current) report(error); }
}
document.querySelector('#refresh').onclick = refresh;
date.onchange = refresh;
refresh();
