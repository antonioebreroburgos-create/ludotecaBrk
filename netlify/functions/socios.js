// /.netlify/functions/socios
// GET → lista de socios del Brooklyn Kids Club (activos, que caducan pronto y caducados) con sus fechas:
//       socio desde, último pago (día, importe y forma de pago), válido hasta y días que quedan.
//       Cada cuota vale un año desde el día que se paga; al cumplirse, deja de ser socio solo.
const { supabase, respuesta, requerirUsuario, hoyMadrid, errorHttp, responderError } = require('./_lib');

const DIAS_AVISO = 30;   // "caduca pronto": le quedan 30 días o menos

const diasEntre = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400e3);
const enTrozos = (lista, n = 200) => Array.from({ length: Math.ceil(lista.length / n) }, (_, i) => lista.slice(i * n, i * n + n));

async function listaSocios() {
  const hoy = hoyMadrid();

  // Todas las cuotas válidas (las de tickets anulados quedan con activo = false)
  const { data: cuotas, error } = await supabase.from('membresias')
    .select('id, nino_id, fecha_alta, fecha_caducidad, ticket_id').eq('activo', true);
  if (error) throw error;
  if (!cuotas.length) return { hoy, dias_aviso: DIAS_AVISO, socios: [], resumen: resumen([], [], hoy) };

  const ninoIds = [...new Set(cuotas.map(c => c.nino_id))];
  const ticketIds = [...new Set(cuotas.map(c => c.ticket_id).filter(Boolean))];

  const ninos = [], tickets = [], lineas = [];
  for (const ids of enTrozos(ninoIds)) {
    const { data, error: e } = await supabase.from('ninos')
      .select('id, nombre, apellidos, fecha_nacimiento, numero_pulsera, activo, nino_tutor ( parentesco, principal, tutores ( id, nombre, apellidos, telefono ) )')
      .in('id', ids);
    if (e) throw e;
    ninos.push(...data);
  }
  for (const ids of enTrozos(ticketIds)) {
    const [rT, rL] = await Promise.all([
      supabase.from('tickets').select('id, fecha, creado_at, metodo_pago, anulado').in('id', ids),
      supabase.from('ticket_lineas').select('ticket_id, nino_id, precio').eq('tarifa_codigo', 'CUOTA_SOCIO').in('ticket_id', ids)
    ]);
    for (const r of [rT, rL]) if (r.error) throw r.error;
    tickets.push(...rT.data); lineas.push(...rL.data);
  }
  const ticketDe = new Map(tickets.map(t => [t.id, t]));

  const socios = ninos.filter(n => n.activo).map(n => {
    const periodos = cuotas.filter(c => c.nino_id === n.id).sort((a, b) => a.fecha_alta.localeCompare(b.fecha_alta));
    const ultima = periodos[periodos.length - 1];
    const hasta = periodos.map(p => p.fecha_caducidad).sort().pop();
    const vigente = periodos.find(p => p.fecha_alta <= hoy && p.fecha_caducidad >= hoy);
    const tk = ticketDe.get(ultima.ticket_id);
    const linea = lineas.find(l => l.ticket_id === ultima.ticket_id && l.nino_id === n.id);
    const dias = diasEntre(hoy, hasta);
    const estado = hasta < hoy ? 'CADUCADO' : dias <= DIAS_AVISO ? 'CADUCA_PRONTO' : 'ACTIVO';
    const adultos = (n.nino_tutor || []).filter(l => l.tutores)
      .sort((a, b) => b.principal - a.principal)
      .map(l => ({ ...l.tutores, parentesco: l.parentesco }));
    return {
      nino: { id: n.id, nombre: n.nombre, apellidos: n.apellidos, fecha_nacimiento: n.fecha_nacimiento, numero_pulsera: n.numero_pulsera },
      tutor: adultos[0] || null,
      estado,
      dias,                                   // días que le quedan (negativo si ya caducó)
      socio_desde: periodos[0].fecha_alta,    // la primera vez que se hizo socio
      periodo_desde: (vigente || ultima).fecha_alta,
      hasta,
      cuotas_pagadas: periodos.length,
      ultimo_pago: tk ? {
        fecha: tk.fecha, creado_at: tk.creado_at, metodo: tk.metodo_pago,
        importe: linea ? Number(linea.precio) : null
      } : null
    };
  });

  // Primero los que caducan antes; los caducados, los más recientes primero
  const orden = { CADUCA_PRONTO: 0, ACTIVO: 1, CADUCADO: 2 };
  socios.sort((a, b) => orden[a.estado] - orden[b.estado]
    || (a.estado === 'CADUCADO' ? b.hasta.localeCompare(a.hasta) : a.hasta.localeCompare(b.hasta)));

  return { hoy, dias_aviso: DIAS_AVISO, socios, resumen: resumen(socios, lineas.map(l => ({ ...l, ticket: ticketDe.get(l.ticket_id) })), hoy) };
}

function resumen(socios, lineas, hoy) {
  const anio = hoy.slice(0, 4);
  const delAnio = lineas.filter(l => l.ticket && !l.ticket.anulado && l.ticket.fecha.startsWith(anio));
  return {
    activos: socios.filter(s => s.estado !== 'CADUCADO').length,
    caducan_pronto: socios.filter(s => s.estado === 'CADUCA_PRONTO').length,
    caducados: socios.filter(s => s.estado === 'CADUCADO').length,
    anio,
    cuotas_anio: delAnio.length,
    importe_anio: delAnio.reduce((s, l) => s + Number(l.precio), 0)
  };
}

exports.handler = async (event) => {
  try {
    const { error: eAuth } = await requerirUsuario(event);
    if (eAuth) return eAuth;
    if (event.httpMethod !== 'GET') throw errorHttp(405, 'Método no permitido.');
    return respuesta(200, await listaSocios());
  } catch (e) {
    return responderError(e);
  }
};
