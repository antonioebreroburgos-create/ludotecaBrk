-- =====================================================================
--  LUDOTECA BROOKLYN · ETAPA 16 · Hacer socio al cobrar y apartado de Socios
--  Ejecutar completo en Supabase > SQL Editor
-- =====================================================================

-- Cobro de entrada + cuotas de socio en UN SOLO ticket (todo o nada).
--   · Primero se crean las cuotas, así la entrada de hoy ya sale a precio de socio.
--   · Cada cuota vale un año desde hoy (o desde el día siguiente al fin de la cuota que tenga).
--   · Cada niño que se hace socio necesita su número de pulsera.
--   p_cuotas: niños que se hacen socios (o renuevan) · p_pulseras: su pulsera, en el mismo orden
create or replace function cobrar_entrada_y_cuotas(
  p_tutor_id bigint, p_ninos bigint[], p_metodo text, p_usuario_id bigint,
  p_tarifas text[], p_nota text,
  p_cuotas bigint[], p_pulseras text[]
) returns bigint language plpgsql as $$
declare
  v_ticket  bigint;
  v_cuota   tarifas%rowtype;
  v_nino    bigint;
  v_i       int := 0;
  v_pulsera text;
  v_periodo record;
  v_ids     bigint[] := '{}';
  v_mids    bigint[] := '{}';
  v_mid     bigint;
  v_total   numeric := 0;
begin
  if p_cuotas is null or array_length(p_cuotas, 1) is null then
    -- Sin cuotas: es un cobro normal
    return crear_ticket_entrada(p_tutor_id, p_ninos, p_metodo, p_usuario_id, p_tarifas, p_nota);
  end if;

  select * into v_cuota from tarifas where codigo = 'CUOTA_SOCIO';
  if not found then raise exception 'TARIFA_NO_ENCONTRADA'; end if;
  if v_cuota.precio > 0 and coalesce(p_metodo, '') not in ('EFECTIVO', 'TARJETA') then
    raise exception 'METODO_NO_VALIDO';
  end if;

  -- 1. Pulseras y cuotas (aún sin ticket)
  foreach v_nino in array p_cuotas loop
    v_i := v_i + 1;
    perform 1 from ninos where id = v_nino and activo for update;
    if not found then raise exception 'NINO_NO_EXISTE'; end if;

    v_pulsera := nullif(trim(coalesce(p_pulseras[v_i], '')), '');
    if v_pulsera is not null then
      if exists (select 1 from ninos where lower(numero_pulsera) = lower(v_pulsera) and id <> v_nino) then
        raise exception 'PULSERA_EN_USO';
      end if;
      update ninos set numero_pulsera = v_pulsera where id = v_nino;
    end if;
    if (select numero_pulsera from ninos where id = v_nino) is null then
      raise exception 'FALTA_PULSERA';
    end if;

    select * into v_periodo from periodo_cuota(v_nino);
    insert into membresias (nino_id, fecha_alta, fecha_caducidad)
    values (v_nino, v_periodo.desde, v_periodo.hasta)
    returning id into v_mid;
    v_ids := v_ids || v_nino;
    v_mids := v_mids || v_mid;
  end loop;

  -- 2. La entrada (ya con precio de socio para los que lo acaban de hacer)
  v_ticket := crear_ticket_entrada(p_tutor_id, p_ninos, p_metodo, p_usuario_id, p_tarifas, p_nota);

  -- 3. Las cuotas, en el mismo ticket
  foreach v_nino in array v_ids loop
    insert into ticket_lineas (ticket_id, nino_id, tarifa_codigo, descripcion, precio)
    values (v_ticket, v_nino, v_cuota.codigo, v_cuota.nombre, v_cuota.precio);
    v_total := v_total + v_cuota.precio;
  end loop;
  update membresias set ticket_id = v_ticket where id = any(v_mids);

  update tickets
     set total = total + v_total,
         metodo_pago = case when total + v_total = 0 then 'SIN_COSTE' else p_metodo end
   where id = v_ticket;

  return v_ticket;
end;
$$;

-- Solo el servidor (service_role) puede ejecutar funciones
revoke execute on all functions in schema public from public, anon, authenticated;
grant  execute on all functions in schema public to service_role;
