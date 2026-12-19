CREATE TABLE public.correcciones_sesion (
  id uuid PRIMARY KEY,
  sesion_id uuid NOT NULL REFERENCES public.sesiones(id),
  responsable uuid NOT NULL,
  fecha timestamptz NOT NULL DEFAULT clock_timestamp(),
  motivo text NOT NULL,
  anterior jsonb NOT NULL,
  posterior jsonb NOT NULL,
  cambios jsonb NOT NULL,
  paquete_id uuid REFERENCES public.paquetes(id),
  ajuste_aplicaciones integer NOT NULL CHECK (ajuste_aplicaciones BETWEEN -1 AND 1)
);

ALTER TABLE public.correcciones_sesion ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.correcciones_sesion FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.correcciones_sesion TO authenticated;
CREATE POLICY correcciones_sesion_lectura ON public.correcciones_sesion
  FOR SELECT TO authenticated USING ((SELECT public.es_admin_clinico()));
CREATE INDEX correcciones_sesion_historial ON public.correcciones_sesion (sesion_id, fecha DESC);
CREATE INDEX operaciones_membresia_sesion_origen ON public.operaciones_membresia
  (paciente_id, (resultado->'sesion'->>'id'))
  WHERE solicitud->>'accion' IN ('sesion','registrar_sesion');

CREATE FUNCTION public.corregir_sesion(
  p_paciente uuid, p_sesion uuid, p_peticion uuid, p_anterior jsonb, p_cambios jsonb, p_motivo text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  paciente public.pacientes%ROWTYPE;
  sesion public.sesiones%ROWTYPE;
  editada public.sesiones%ROWTYPE;
  correccion public.correcciones_sesion%ROWTYPE;
  paquete public.paquetes%ROWTYPE;
  paquete_original uuid;
  movimiento_paquete uuid;
  origen_conocido boolean;
  aplicada boolean;
  ajuste integer := 0;
BEGIN
  IF public.es_admin_clinico() IS NOT TRUE OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Acceso no autorizado';
  END IF;
  IF p_peticion IS NULL OR p_anterior IS NULL
    OR jsonb_typeof(p_cambios) IS DISTINCT FROM 'object'
    OR p_cambios = '{}'::jsonb
    OR nullif(btrim(p_motivo), '') IS NULL OR length(p_motivo) > 500 THEN
    RAISE EXCEPTION 'Indica los cambios y el motivo de la corrección';
  END IF;
  IF (p_cambios - ARRAY['fecha','tipo_sesion','aplicacion_realizada','dosis_mounjaro',
    'peso_kg','cintura_cm','cadera_cm','inbody_realizado','inbody_musculo',
    'inbody_grasa','inbody_agua','inbody_grasa_visceral','adherencia','evento_adverso',
    'tipo_ea','malestar_gi','tipo_gi','ajuste_dosis','nota_ajuste','notas']) <> '{}'::jsonb THEN
    RAISE EXCEPTION 'La corrección contiene campos no editables';
  END IF;

  SELECT * INTO paciente FROM public.pacientes WHERE id = p_paciente FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Paciente no encontrado'; END IF;
  SELECT * INTO sesion FROM public.sesiones WHERE id = p_sesion AND paciente_id = p_paciente FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sesión no encontrada'; END IF;
  SELECT * INTO correccion FROM public.correcciones_sesion WHERE id = p_peticion;
  IF FOUND THEN
    IF correccion.sesion_id IS DISTINCT FROM p_sesion OR correccion.responsable IS DISTINCT FROM auth.uid()
      OR correccion.anterior IS DISTINCT FROM p_anterior OR correccion.cambios IS DISTINCT FROM p_cambios
      OR correccion.motivo IS DISTINCT FROM btrim(p_motivo) THEN
      RAISE EXCEPTION 'Identificador de corrección reutilizado con otros datos';
    END IF;
    RETURN jsonb_build_object('sesion',to_jsonb(sesion),'paciente',to_jsonb(paciente),'correccion',to_jsonb(correccion));
  END IF;
  IF to_jsonb(sesion) IS DISTINCT FROM p_anterior THEN
    RAISE EXCEPTION USING ERRCODE='P4091', MESSAGE='La sesión cambió. Actualiza el expediente antes de corregirla.';
  END IF;

  editada := jsonb_populate_record(sesion,p_cambios);
  IF (p_cambios ? 'fecha' AND editada.fecha IS NULL)
    OR (editada.tipo_sesion IS NULL) <> (editada.aplicacion_realizada IS NULL)
    OR editada.tipo_sesion NOT IN ('medicion','seguimiento')
    OR (sesion.tipo_sesion IS NOT NULL AND editada.tipo_sesion IS NULL) THEN
    RAISE EXCEPTION 'Indica una fecha válida y, al clasificar, el tipo de sesión y si hubo aplicación';
  END IF;

  IF editada.aplicacion_realizada IS DISTINCT FROM sesion.aplicacion_realizada THEN
    SELECT (resultado->'paquete'->>'id')::uuid INTO paquete_original
      FROM public.operaciones_membresia
      WHERE paciente_id = p_paciente AND solicitud->>'accion' IN ('sesion','registrar_sesion')
        AND resultado->'sesion'->>'id' = p_sesion::text;
    origen_conocido := FOUND;
    SELECT paquete_id INTO movimiento_paquete FROM public.movimientos_membresia
      WHERE sesion_id = p_sesion AND tipo = 'aplicacion';
    IF NOT origen_conocido AND movimiento_paquete IS NULL THEN
      RAISE EXCEPTION 'No se pudo confirmar el origen de la aplicación en esta sesión. El saldo queda sin cambios.';
    END IF;

    paquete_original := coalesce(paquete_original,movimiento_paquete);
    aplicada := coalesce(sesion.aplicacion_realizada,movimiento_paquete IS NOT NULL);
    IF paquete_original IS NOT NULL AND editada.aplicacion_realizada IS DISTINCT FROM aplicada THEN
      SELECT * INTO paquete FROM public.paquetes WHERE id = paquete_original AND paciente_id = p_paciente FOR UPDATE;
      IF NOT FOUND OR paquete.cerrado IS NOT NULL THEN
        RAISE EXCEPTION 'El paquete original está cerrado o no está disponible. No se puede ajustar otra membresía.';
      END IF;
      ajuste := CASE WHEN editada.aplicacion_realizada THEN -1 ELSE 1 END;
      IF paquete.aplicaciones + ajuste NOT BETWEEN 0 AND 4 THEN
        RAISE EXCEPTION 'El ajuste deja el saldo del paquete fuera del rango permitido';
      END IF;
      UPDATE public.paquetes SET aplicaciones = aplicaciones + ajuste
        WHERE id = paquete_original RETURNING * INTO paquete;
      UPDATE public.pacientes SET apps_usadas = 4 - paquete.aplicaciones
        WHERE id = p_paciente RETURNING * INTO paciente;
    END IF;
  END IF;

  IF to_jsonb(editada) = to_jsonb(sesion) THEN RAISE EXCEPTION 'No hay cambios para guardar'; END IF;

  UPDATE public.sesiones SET
    fecha = editada.fecha, tipo_sesion = editada.tipo_sesion, aplicacion_realizada = editada.aplicacion_realizada,
    dosis_mounjaro = editada.dosis_mounjaro, peso_kg = editada.peso_kg, cintura_cm = editada.cintura_cm,
    cadera_cm = editada.cadera_cm, inbody_realizado = editada.inbody_realizado, inbody_musculo = editada.inbody_musculo,
    inbody_grasa = editada.inbody_grasa, inbody_agua = editada.inbody_agua, inbody_grasa_visceral = editada.inbody_grasa_visceral,
    adherencia = editada.adherencia, evento_adverso = editada.evento_adverso, tipo_ea = editada.tipo_ea,
    malestar_gi = editada.malestar_gi, tipo_gi = editada.tipo_gi, ajuste_dosis = editada.ajuste_dosis,
    nota_ajuste = editada.nota_ajuste, notas = editada.notas
    WHERE id = p_sesion RETURNING * INTO editada;

  INSERT INTO public.correcciones_sesion
    (id,sesion_id,responsable,motivo,anterior,posterior,cambios,paquete_id,ajuste_aplicaciones)
    VALUES (p_peticion,p_sesion,auth.uid(),btrim(p_motivo),to_jsonb(sesion),to_jsonb(editada),p_cambios,
      paquete_original,ajuste)
    RETURNING * INTO correccion;

  RETURN jsonb_build_object('sesion',to_jsonb(editada),'paciente',to_jsonb(paciente),'correccion',to_jsonb(correccion));
END $function$;

REVOKE EXECUTE ON FUNCTION public.corregir_sesion(uuid,uuid,uuid,jsonb,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.corregir_sesion(uuid,uuid,uuid,jsonb,jsonb,text) TO authenticated;
