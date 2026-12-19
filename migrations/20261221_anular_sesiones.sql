CREATE TABLE public.anulaciones_sesion (
  sesion_id uuid PRIMARY KEY REFERENCES public.sesiones(id),
  peticion uuid NOT NULL UNIQUE,
  responsable uuid NOT NULL,
  fecha timestamptz NOT NULL DEFAULT clock_timestamp(),
  motivo text NOT NULL,
  paquete_id uuid REFERENCES public.paquetes(id),
  aplicacion_devuelta boolean NOT NULL
);

ALTER TABLE public.anulaciones_sesion ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.anulaciones_sesion FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.anulaciones_sesion TO authenticated;
CREATE POLICY anulaciones_sesion_lectura ON public.anulaciones_sesion
  FOR SELECT TO authenticated USING ((SELECT public.es_admin_clinico()));

CREATE FUNCTION public.impedir_edicion_sesion_anulada() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM public.anulaciones_sesion WHERE sesion_id = OLD.id) THEN
    RAISE EXCEPTION 'La sesión está anulada y se conserva en el historial';
  END IF;
  RETURN NEW;
END $function$;

REVOKE EXECUTE ON FUNCTION public.impedir_edicion_sesion_anulada() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER sesiones_anuladas_inmutables BEFORE UPDATE ON public.sesiones
  FOR EACH ROW EXECUTE FUNCTION public.impedir_edicion_sesion_anulada();

CREATE FUNCTION public.anular_sesion(
  p_paciente uuid, p_sesion uuid, p_peticion uuid, p_anterior jsonb, p_motivo text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  paciente public.pacientes%ROWTYPE;
  sesion public.sesiones%ROWTYPE;
  anulacion public.anulaciones_sesion%ROWTYPE;
  paquete public.paquetes%ROWTYPE;
  paquete_original uuid;
  movimiento_paquete uuid;
  devolver boolean := false;
BEGIN
  IF public.es_admin_clinico() IS NOT TRUE OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Acceso no autorizado';
  END IF;
  IF p_peticion IS NULL OR p_anterior IS NULL
    OR nullif(btrim(p_motivo), '') IS NULL OR length(p_motivo) > 500 THEN
    RAISE EXCEPTION 'Indica el motivo de la anulación';
  END IF;

  SELECT * INTO paciente FROM public.pacientes WHERE id = p_paciente FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Paciente no encontrado'; END IF;
  SELECT * INTO sesion FROM public.sesiones WHERE id = p_sesion AND paciente_id = p_paciente FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sesión no encontrada'; END IF;
  SELECT * INTO anulacion FROM public.anulaciones_sesion WHERE sesion_id = p_sesion;
  IF FOUND THEN
    IF anulacion.peticion IS DISTINCT FROM p_peticion OR anulacion.responsable IS DISTINCT FROM auth.uid()
      OR anulacion.motivo IS DISTINCT FROM btrim(p_motivo) OR to_jsonb(sesion) IS DISTINCT FROM p_anterior THEN
      RAISE EXCEPTION 'La sesión ya fue anulada. Actualiza el expediente.';
    END IF;
    RETURN jsonb_build_object('anulacion',to_jsonb(anulacion),'paciente',to_jsonb(paciente));
  END IF;
  IF to_jsonb(sesion) IS DISTINCT FROM p_anterior THEN
    RAISE EXCEPTION USING ERRCODE='P4091', MESSAGE='La sesión cambió. Actualiza el expediente antes de anularla.';
  END IF;

  SELECT (resultado->'paquete'->>'id')::uuid INTO paquete_original
    FROM public.operaciones_membresia
    WHERE paciente_id = p_paciente AND solicitud->>'accion' IN ('sesion','registrar_sesion')
      AND resultado->'sesion'->>'id' = p_sesion::text;
  SELECT paquete_id INTO movimiento_paquete FROM public.movimientos_membresia
    WHERE sesion_id = p_sesion AND tipo = 'aplicacion';
  paquete_original := coalesce(paquete_original,movimiento_paquete);

  IF paquete_original IS NOT NULL AND coalesce(sesion.aplicacion_realizada,movimiento_paquete IS NOT NULL) THEN
    SELECT * INTO paquete FROM public.paquetes WHERE id = paquete_original AND paciente_id = p_paciente FOR UPDATE;
    IF FOUND AND paquete.cerrado IS NULL THEN
      IF paquete.aplicaciones >= 4 THEN RAISE EXCEPTION 'La devolución superaría el saldo máximo del paquete'; END IF;
      UPDATE public.paquetes SET aplicaciones = aplicaciones + 1
        WHERE id = paquete_original RETURNING * INTO paquete;
      UPDATE public.pacientes SET apps_usadas = 4 - paquete.aplicaciones
        WHERE id = p_paciente RETURNING * INTO paciente;
      devolver := true;
    END IF;
  END IF;

  INSERT INTO public.anulaciones_sesion (sesion_id,peticion,responsable,motivo,paquete_id,aplicacion_devuelta)
    VALUES (p_sesion,p_peticion,auth.uid(),btrim(p_motivo),paquete_original,devolver)
    RETURNING * INTO anulacion;

  RETURN jsonb_build_object('anulacion',to_jsonb(anulacion),'paciente',to_jsonb(paciente));
END $function$;

REVOKE EXECUTE ON FUNCTION public.anular_sesion(uuid,uuid,uuid,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.anular_sesion(uuid,uuid,uuid,jsonb,text) TO authenticated;
