import {currentWeek,bogotaDate,periodLabel} from './reporting-period.js';
const labels={ingredients:'Ingredientes',packaging:'Empaques',delivery:'Domiciliarios',labor:'Personal',rent:'Arriendo',utilities:'Servicios',equipment:'Equipos',refund:'Devoluciones',other_expense:'Otros gastos',capital:'Aporte de capital',other_income:'Otros ingresos'};
const money=new Intl.NumberFormat('es-CO',{style:'currency',currency:'COP',maximumFractionDigits:0});
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function initFinances({root,api,toast}){
 const $=s=>root.querySelector(s);let data=null,request=0,all=false,entryId=null,saving=false;
 root.innerHTML=`<div class="section-title"><div><p class="eyebrow">Dinero real · COP</p><h2>Finanzas</h2><p>Entradas y salidas por fecha de movimiento.</p></div><button class="button primary" id="finance-add">+ Registrar movimiento</button></div>
 <div class="filter-bar"><label>Desde<input type="date" id="finance-from"></label><label>Hasta<input type="date" id="finance-to"></label><button class="button secondary" id="finance-week">Esta semana</button><button class="button secondary" id="finance-month">Este mes</button><button class="button secondary" id="finance-all">Todo el historial</button><button class="button secondary" id="finance-refresh">Actualizar</button></div>
 <p id="finance-period" role="status"></p><p id="finance-error" role="alert"></p>
 <section class="kpi-grid finance-kpis"><article class="kpi-card accent"><span>Dinero recibido</span><strong id="finance-in">—</strong><small id="finance-in-note"></small></article><article class="kpi-card"><span>Salidas registradas</span><strong id="finance-out">—</strong><small>Marketing + gastos que registres</small></article><article class="kpi-card"><span>Flujo neto registrado</span><strong id="finance-net">—</strong><small>Entradas menos salidas · no es utilidad ni saldo bancario</small></article></section>
 <p class="truth-note">Los cobros de pedidos y la inversión de Marketing se incluyen automáticamente. Registra aquí los demás gastos, devoluciones y aportes reales. No vuelvas a ingresar cobros de pedidos, marketing ni el efectivo entregado por un domiciliario si ya está registrado como pago del cliente. Los costos de recetas y las liquidaciones de rutas no se descuentan automáticamente.</p>
 <div id="finance-refunds" class="truth-note" hidden></div>
 <div class="analytics-grid"><article class="panel finance-breakdown"><h3>Por categoría</h3><div id="finance-categories"></div></article><article class="panel finance-breakdown"><h3>Entradas y salidas por día</h3><div id="finance-days"></div></article></div>
 <article class="panel table-panel"><div class="panel-head"><div><h3>Movimientos</h3><p id="finance-count"></p></div><label>Buscar<input type="search" id="finance-search" placeholder="Concepto, pedido o referencia"></label></div><div class="table-scroll"><table><thead><tr><th>Fecha</th><th>Concepto / referencia</th><th>Categoría / fuente</th><th class="numeric">Entrada</th><th class="numeric">Salida</th><th>Registro</th></tr></thead><tbody id="finance-rows"></tbody></table></div></article>
 <dialog id="finance-dialog"><form id="finance-form" class="dialog-card"><div class="dialog-head"><h2>Registrar movimiento</h2><button class="icon-button" id="finance-close" type="button" aria-label="Cerrar">×</button></div><p>Solo movimientos ya realizados. Esto registra el dinero; no hace transferencias ni confirma pedidos.</p><div class="form-row"><label>Categoría<select name="category" required>${Object.entries(labels).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></label><label>Monto COP<input name="amountCop" type="number" min="1" max="2000000000" step="1" required></label></div><label>Fecha del movimiento<input name="date" type="date" required></label><label>Concepto<input name="description" maxlength="500" placeholder="Ej. Compra de mariscos" required></label><label>Referencia o comprobante (opcional)<input name="reference" maxlength="150"></label><p id="finance-save-status" role="status">Borrador · sin guardar</p><button class="button primary" id="finance-save" type="submit">Guardar movimiento</button></form></dialog>`;
 function setPeriod(period){$('#finance-from').value=period.from;$('#finance-to').value=period.to;all=false;}
 setPeriod(currentWeek());
 async function load(){const id=++request;$('#finance-error').textContent='';const from=$('#finance-from').value,to=$('#finance-to').value;if(!all&&(!from||!to||from>to)){$('#finance-error').textContent='Selecciona un rango de fechas válido.';return;}
  $('#finance-period').textContent='Actualizando movimientos…';
  try{const result=await api('/api/admin/finances?'+new URLSearchParams(all?{period:'all'}:{from,to}));if(id!==request)return;data=result;render();}catch(e){if(id!==request)return;$('#finance-error').textContent=e.message;$('#finance-period').textContent='No se pudo actualizar. Los valores anteriores pueden estar desactualizados.';}
 }
 function render(){const {totals:t}=data;$('#finance-period').textContent=periodLabel(data.period.from,data.period.to);$('#finance-in').textContent=money.format(t.inCop);$('#finance-in-note').textContent=`${money.format(t.orderPaymentsCop)} de pedidos · ${money.format(t.otherIncomeCop)} de otros ingresos`;$('#finance-out').textContent=money.format(t.outCop);$('#finance-net').textContent=money.format(t.netCop);
  $('#finance-categories').innerHTML=data.categories.length?data.categories.map(c=>`<div class="finance-line"><span>${esc(c.label)}</span><strong>${money.format(c.amountCop)}</strong></div>`).join(''):'<p>Sin movimientos en estas fechas.</p>';
  $('#finance-days').innerHTML=data.daily.length?`<div class="table-scroll"><table><thead><tr><th>Día</th><th>Entrada</th><th>Salida</th></tr></thead><tbody>${data.daily.map(d=>`<tr><td>${esc(d.date)}</td><td>${money.format(d.inCop)}</td><td>${money.format(d.outCop)}</td></tr>`).join('')}</tbody></table></div>`:'<p>Sin movimientos en estas fechas.</p>';
  const refunds=$('#finance-refunds');
  refunds.hidden=!data.refunds.length;
  refunds.replaceChildren('Devoluciones pendientes de revisión · todo el historial');
  for(const r of data.refunds){
    const line=document.createElement('div');
    line.textContent=r.public_id+' · '+money.format(r.received_cop);
    if(r.provider_payment_id){
      line.append(' · Pago '+r.provider_payment_id+' · ');
      const link=document.createElement('a');
      link.href='/delivery-groups?date='+encodeURIComponent(r.service_date)+'#refunds';
      link.textContent='Revisar movimiento';
      line.append(link);
    }
    refunds.append(line);
  }
  renderRows();
 }
 function renderRows(){if(!data)return;const q=$('#finance-search').value.toLocaleLowerCase();const rows=data.records.filter(r=>`${r.description} ${r.reference} ${labels[r.category]||r.category}`.toLocaleLowerCase().includes(q));$('#finance-count').textContent=`${rows.length} movimientos · ${data.totals.voidedCount} anulados excluidos de los totales${data.totals.estimatedDateCount?' · Hay pagos antiguos sin fecha de confirmación; se indica la fecha de registro.':''}`;
  $('#finance-rows').innerHTML=rows.length?rows.map(r=>`<tr class="${r.voided?'finance-voided':''}"><td>${esc(r.date)}${r.date_estimated?'<small>Fecha de registro</small>':''}</td><td><strong>${esc(r.description)}</strong><small>${esc(r.reference)}</small>${['cancelled','expired'].includes(r.order_status)?'<small>Pedido cancelado o expirado · cobro recibido</small>':''}</td><td>${esc(labels[r.category]||({orders:'Cobros de pedidos',review:'Pagos web sin aplicar',marketing:'Marketing'})[r.category])}<small>${({payment:'Pagos verificados',review:'Pago recibido',receipt:'Comprobante registrado',marketing:'Inversión de Marketing',manual:'Registro manual'})[r.source]}</small></td><td class="numeric">${r.direction==='in'?money.format(r.amount_cop):'—'}</td><td class="numeric">${r.direction==='out'?money.format(r.amount_cop):'—'}</td><td>${r.source==='manual'?`<button class="table-action" data-entry="${esc(r.id)}" data-void="${!r.voided}">${r.voided?'Restaurar':'Anular'}</button>`:'Automático'}${r.voided?'<small>Anulado</small>':''}</td></tr>`).join(''):'<tr><td colspan="6">No hay movimientos con estos filtros.</td></tr>';
 }
 $('#finance-search').addEventListener('input',renderRows);
 for(const id of ['finance-from','finance-to'])$('#'+id).addEventListener('change',()=>{all=false;load();});
 $('#finance-week').onclick=()=>{setPeriod(currentWeek());load();};$('#finance-month').onclick=()=>{const today=bogotaDate();setPeriod({from:today.slice(0,7)+'-01',to:today});load();};$('#finance-all').onclick=()=>{all=true;$('#finance-from').value='';$('#finance-to').value='';load();};$('#finance-refresh').onclick=load;
 $('#finance-add').onclick=()=>{if(!entryId){entryId=crypto.randomUUID();$('#finance-form').reset();$('#finance-form').elements.date.value=bogotaDate();$('#finance-form').elements.date.max=bogotaDate();$('#finance-save-status').textContent='Borrador · sin guardar';}$('#finance-dialog').showModal();};
 $('#finance-close').onclick=()=>{if(!saving)$('#finance-dialog').close();};$('#finance-dialog').addEventListener('cancel',e=>{if(saving)e.preventDefault();});
 $('#finance-form').addEventListener('input',()=>{if(!saving)$('#finance-save-status').textContent='Borrador · sin guardar';});
 $('#finance-form').onsubmit=async e=>{e.preventDefault();if(saving)return;saving=true;$('#finance-save').disabled=true;const values=Object.fromEntries(new FormData(e.currentTarget));$('#finance-save-status').textContent='Guardando…';try{await api('/api/admin/finances/entries',{method:'POST',body:JSON.stringify({...values,id:entryId,amountCop:Number(values.amountCop)})});entryId=null;$('#finance-save-status').textContent='Guardado en Finanzas';$('#finance-dialog').close();toast('Movimiento guardado');await load();}catch(error){$('#finance-save-status').textContent='No se confirmó el guardado. '+error.message+' Tu borrador sigue aquí.';}finally{saving=false;$('#finance-save').disabled=false;}};
 $('#finance-rows').onclick=async e=>{const b=e.target.closest('[data-entry]');if(!b)return;b.disabled=true;try{await api('/api/admin/finances/entries/'+b.dataset.entry,{method:'PATCH',body:JSON.stringify({voided:b.dataset.void==='true'})});await load();toast(b.dataset.void==='true'?'Movimiento anulado. Puedes restaurarlo.':'Movimiento restaurado.');}catch(error){toast(error.message);b.disabled=false;}};
 return {load};
}
