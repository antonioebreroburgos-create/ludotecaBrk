// /.netlify/functions/entradas
// GET                                              → tickets de hoy + tipo de día (LJ / FINDE) + si la caja está cerrada
// GET ?tarifas=1                                    → entradas que se pueden elegir al cobrar (normales, socio, invitación...)
//                                                     y el precio de la cuota de socio (cuota_socio)
// POST { tutor_id, nino_ids, metodo_pago, llegada_id?, tarifas?, nota?, tutor_apellidos? } → cobra la entrada y devuelve el ticket
//      Los niños que no son de la familia del adulto van "representados": entonces el adulto tiene que tener apellidos
//      (tutor_apellidos los guarda si aún no los tenía).
//      tarifas: una por niño (null = la que toca). Si el total baja de lo que tocaba, la nota (motivo) es obligatoria.
//                                                     (si viene de una llegada del enlace, la marca como cobrada)
//      cuotas: [{ nino_id, numero_pulsera }] → además los hace socios del Kids Club (o renueva), en el mismo ticket.
//      La entrada de hoy ya sale a precio de socio.
// POST { accion:'anular', ticket_id, motivo }       → anula un ticket
// POST { accion:'marcar_enviado', ticket_id }       → apunta que se envió por WhatsApp
// POST { accion:'servicio', nino_id, tutor_id, codigo, metodo_pago, numero_pulsera } → cuota de socio o reposición de pulsera
const {
  supabase, respuesta, leerBody, requerirUsuario, hoyMadrid, texto, errorHttp, responderError
} = require('./_lib');

const SELECT_TICKET = `
  id, numero, fecha, creado_at, total, metodo_pago, anulado, anulado_motivo, enviado_whatsapp, nota,
  tutores ( id, nombre, apellidos, telefono, consentimiento_marketing ),
  usuarios ( nombre ),
  ticket_lineas ( id, descripcion, precio, tarifa_codigo, tarifa_manual, representado, ninos ( id, nombre, apellidos, numero_pulsera ) ),
  membresias ( fecha_alta, fecha_caducidad, activo )
`;

function formato(t, cajaCerrada = false) {
  return {
    id: t.id, numero: t.numero, fecha: t.fecha, creado_at: t.creado_at,
    total: Number(t.total), metodo_pago: t.metodo_pago,
    anulado: t.anulado, anulado_motivo: t.anulado_motivo, enviado_whatsapp: t.enviado_whatsapp,
    nota: t.nota || null,
    tutor: t.tutores, usuario: t.usuarios?.nombre || null,
    socio_desde: t.membresias?.[0]?.fecha_alta || null,
    socio_hasta: t.membresias?.[0]?.fecha_caducidad || null,
    caja_cerrada: cajaCerrada,
    lineas: (t.ticket_lineas || [])
      .sort((a, b) => a.id - b.id)
      .map(l => ({ descripcion: l.descripcion, precio: Number(l.precio), tarifa_codigo: l.tarifa_codigo, tarifa_manual: !!l.tarifa_manual, representado: !!l.representado, nino: l.ninos }))
  };
}

async function leerTicket(id) {
  const { data, error } = await supabase.from('tickets').select(SELECT_TICKET).eq('id', id).single();
  if (error) throw error;
  return formato(data);
}

const ERRORES_SQL = {
  SIN_NINOS: 'No hay niños seleccionados.',
  TARIFA_NO_ENCONTRADA: 'Falta una tarifa en Configuración. Avisa al administrador.',
  METODO_NO_VALIDO: 'Elige efectivo o tarjeta.',
  CONCEPTO_NO_VALIDO: 'Concepto de cobro no válido.',
  NINO_NO_EXISTE: 'Ese niño ya no existe.',
  FALTA_PULSERA: 'Escribe el número de la pulsera.',
  PULSERA_EN_USO: 'Esa pulsera ya está asignada a otro niño.',
  CAJA_CERRADA: 'La caja de hoy ya está cerrada: no se puede cobrar ni anular. Pide al administrador que la reabra.',
  TARIFA_NO_VALIDA: 'Esa entrada ya no está disponible. Vuelve a abrir el cobro.',
  NOTA_OBLIGATORIA: 'Escribe el motivo de la invitación o del descuento.',
  APELLIDOS_OBLIGATORIOS: 'Trae a niños que no son de su familia: escribe sus apellidos.'
};

function errorSql(error) {
  const clave = Object.keys(ERRORES_SQL).find(k => (error.message || '').includes(k));
  return clave ? errorHttp(400, ERRORES_SQL[clave]) : error;
}

exports.handler = async (event) => {
  const { usuario, error: errAuth } = await requerirUsuario(event);
  if (errAuth) return errAuth;

  try {
    // ---------- Tickets de hoy ----------
    if (event.httpMethod === 'GET' && event.queryStringParameters?.tarifas) {
      const { data, error } = await supabase.from('tarifas').select('codigo, nombre, precio, orden')
        .eq('tipo', 'ENTRADA').eq('activo', true).order('orden');
      if (error) throw error;
      const { data: cuota } = await supabase.from('tarifas').select('precio').eq('codigo', 'CUOTA_SOCIO').maybeSingle();
      return respuesta(200, { tarifas: data.map(t => ({ ...t, precio: Number(t.precio) })), cuota_socio: cuota ? Number(cuota.precio) : null });
    }

    if (event.httpMethod === 'GET') {
      const hoy = hoyMadrid();
      const [rT, rD, rC] = await Promise.all([
        supabase.from('tickets').select(SELECT_TICKET).eq('fecha', hoy).order('creado_at', { ascending: false }),
        supabase.rpc('tipo_dia', { p_fecha: hoy }),
        supabase.from('cierres_caja').select('fecha').eq('fecha', hoy).maybeSingle()
      ]);
      for (const r of [rT, rD, rC]) if (r.error) throw r.error;
      const cerrada = !!rC.data;
      return respuesta(200, { fecha: hoy, tipoDia: rD.data, cajaCerrada: cerrada, tickets: rT.data.map(t => formato(t, cerrada)) });
    }

    if (event.httpMethod !== 'POST') return respuesta(405, { error: 'Método no permitido' });
    const body = leerBody(event);

    // ---------- Marcar como enviado por WhatsApp ----------
    if (body.accion === 'marcar_enviado') {
      const id = Number(body.ticket_id);
      if (!id) throw errorHttp(400, 'Falta el ticket.');
      const { error } = await supabase.from('tickets').update({ enviado_whatsapp: true }).eq('id', id);
      if (error) throw error;
      return respuesta(200, { ticket: await leerTicket(id) });
    }

    // ---------- Anular ----------
    if (body.accion === 'anular') {
      const id = Number(body.ticket_id);
      const motivo = texto(body.motivo, 200);
      if (!id) throw errorHttp(400, 'Falta el ticket.');
      if (!motivo || motivo.length < 3) throw errorHttp(400, 'Escribe por qué se anula.');

      const { data: t } = await supabase.from('tickets').select('id, fecha, anulado').eq('id', id).maybeSingle();
      if (!t) throw errorHttp(404, 'El ticket no existe.');
      if (t.anulado) throw errorHttp(400, 'Este ticket ya estaba anulado.');
      if (t.fecha !== hoyMadrid() && usuario.rol !== 'ADMIN') {
        throw errorHttp(403, 'Solo se pueden anular tickets de hoy. Pídeselo al administrador.');
      }

      const { error } = await supabase.from('tickets')
        .update({ anulado: true, anulado_motivo: `${motivo} (${usuario.nombre})`, anulado_at: new Date().toISOString() })
        .eq('id', id);
      if (error) throw errorSql(error);
      // Si era una cuota de socio, ese periodo deja de valer
      const { error: eM } = await supabase.from('membresias').update({ activo: false }).eq('ticket_id', id);
      if (eM) throw eM;
      return respuesta(200, { ticket: await leerTicket(id) });
    }

    // ---------- Cuota de socio / reposición de pulsera ----------
    if (body.accion === 'servicio') {
      const ninoId = Number(body.nino_id), tutorId = Number(body.tutor_id);
      if (!ninoId) throw errorHttp(400, 'Falta el niño.');
      if (!tutorId) throw errorHttp(400, 'Elige quién paga.');
      const { data: ticketId, error } = await supabase.rpc('cobrar_servicio', {
        p_nino_id: ninoId,
        p_tutor_id: tutorId,
        p_codigo: body.codigo,
        p_metodo: body.metodo_pago || null,
        p_usuario_id: usuario.id,
        p_pulsera: texto(body.numero_pulsera, 30)
      });
      if (error) throw errorSql(error);
      return respuesta(200, { ticket: await leerTicket(ticketId) });
    }

    // ---------- Cobrar ----------
    const tutorId = Number(body.tutor_id);
    const ninoIds = [...new Set((body.nino_ids || []).map(Number).filter(Boolean))];
    if (!tutorId) throw errorHttp(400, 'Elige quién trae a los niños.');
    if (!ninoIds.length) throw errorHttp(400, 'No hay niños seleccionados.');

    // Si trae a niños que no son suyos hacen falta sus apellidos: se guardan si aún no los tenía
    const apellidos = texto(body.tutor_apellidos, 80);
    if (apellidos && apellidos.length >= 2) {
      const { error: eA } = await supabase.from('tutores').update({ apellidos })
        .eq('id', tutorId).or('apellidos.is.null,apellidos.eq.');
      if (eA) throw eA;
    }

    // Tarifa elegida para cada niño (en el mismo orden); null = la que le toca
    const elegidas = Array.isArray(body.tarifas) ? body.tarifas : [];
    const tarifas = ninoIds.map((_, i) => (typeof elegidas[i] === 'string' && /^[A-Z0-9_]{2,40}$/.test(elegidas[i])) ? elegidas[i] : null);
    // Niños que se hacen socios en este mismo cobro (uno por niño, con su pulsera)
    const cuotas = [];
    for (const c of Array.isArray(body.cuotas) ? body.cuotas : []) {
      const id = Number(c?.nino_id);
      if (id && !cuotas.some(x => x.id === id)) cuotas.push({ id, pulsera: texto(c.numero_pulsera, 30) || null });
    }
    const { data: ticketId, error } = await supabase.rpc('cobrar_entrada_y_cuotas', {
      p_tutor_id: tutorId,
      p_ninos: ninoIds,
      p_metodo: body.metodo_pago || null,
      p_usuario_id: usuario.id,
      p_tarifas: tarifas,
      p_nota: texto(body.nota, 200),
      p_cuotas: cuotas.length ? cuotas.map(c => c.id) : null,
      p_pulseras: cuotas.length ? cuotas.map(c => c.pulsera) : null
    });
    if (error) throw errorSql(error);

    const llegadaId = Number(body.llegada_id);
    if (llegadaId) {
      await supabase.from('llegadas')
        .update({ estado: 'COBRADA', ticket_id: ticketId, resuelta_at: new Date().toISOString(), resuelta_por: usuario.id })
        .eq('id', llegadaId).eq('estado', 'PENDIENTE');
    }
    return respuesta(200, { ticket: await leerTicket(ticketId) });
  } catch (e) {
    return responderError(e, 'entradas');
  }
};
