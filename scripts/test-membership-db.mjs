import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const migration = await readFile(new URL('../migrations/20261124_cancelar_membresia.sql', import.meta.url), 'utf8');
const patient = randomUUID();
const actor = randomUUID();

try {
  // Minimal schema for the existing RPC, using synthetic records.
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${actor}'::uuid $$;
    CREATE FUNCTION public.es_admin_clinico() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE TABLE public.pacientes (
      id uuid PRIMARY KEY, plan text, apps_total int, apps_usadas int, fecha_inicio_plan date
    );
    CREATE TABLE public.paquetes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      paciente_id uuid REFERENCES public.pacientes, aplicaciones int, nutricion int, fisioterapia int,
      iniciado timestamptz DEFAULT now(), cerrado timestamptz, fecha_original date, importado boolean DEFAULT false
    );
    CREATE UNIQUE INDEX paquete_activo ON public.paquetes(paciente_id) WHERE cerrado IS NULL;
    CREATE TABLE public.sesiones (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), paciente_id uuid REFERENCES public.pacientes,
      fecha date, num int, peso_kg numeric, cintura_cm numeric, cadera_cm numeric, inbody_realizado boolean,
      inbody_grasa numeric, inbody_musculo numeric, inbody_agua numeric, evento_adverso boolean,
      tipo_ea text, malestar_gi boolean, tipo_gi text, adherencia text, ajuste_dosis text,
      nota_ajuste text, notas text, dosis_mounjaro numeric, inbody_grasa_visceral numeric
    );
    CREATE TABLE public.movimientos_membresia (
      paquete_id uuid REFERENCES public.paquetes, responsable uuid, tipo text,
      detalle jsonb DEFAULT '{}', sesion_id uuid REFERENCES public.sesiones
    );
    CREATE TABLE public.operaciones_membresia (
      id uuid PRIMARY KEY, responsable uuid, paciente_id uuid REFERENCES public.pacientes,
      solicitud jsonb, resultado jsonb
    );
  `);
  await db.exec(migration);
  await db.query('INSERT INTO public.pacientes(id) VALUES ($1)', [patient]);

  async function operate(action, pack = null, request = randomUUID(), data = {}) {
    const { rows } = await db.query('SELECT public.operar_membresia($1,$2,$3,$4,$5) AS result', [
      patient, action, pack, request, JSON.stringify(data),
    ]);
    return rows[0].result;
  }

  const initial = (await operate('renovar')).paquete;
  const before = await operate('sesion', initial.id, randomUUID(), { num: 1, notas: 'Historial ficticio' });
  await operate('fisioterapia', initial.id);
  await assert.rejects(operate('renovar', initial.id), /No se puede renovar con aplicaciones pendientes/);
  await assert.rejects(operate('sin_membresia', randomUUID()), /La membresia cambio/);

  const request = randomUUID();
  const balance = { aplicaciones: 3, nutricion: 1, fisioterapia: 0 };
  for (const stale of [
    { ...balance, aplicaciones: 4 },
    { ...balance, nutricion: 0 },
    { ...balance, fisioterapia: 1 },
  ]) {
    await assert.rejects(operate('sin_membresia', initial.id, request, stale), {
      code: 'P4090', message: /Actualiza los saldos y vuelve a confirmar/,
    });
  }
  await assert.rejects(operate('sin_membresia', initial.id), /Consume las aplicaciones pendientes/);
  const { rows: active } = await db.query('SELECT cerrado FROM public.paquetes WHERE id=$1', [initial.id]);
  assert.equal(active[0].cerrado, null);
  const { rows: rejected } = await db.query('SELECT id FROM public.operaciones_membresia WHERE id=$1', [request]);
  assert.deepEqual(rejected, []);

  const cancelled = await operate('sin_membresia', initial.id, request, balance);
  assert.equal(cancelled.paciente.plan, 'sin_plan');
  assert.equal(cancelled.paciente.apps_total, 0);
  assert.equal(cancelled.paciente.apps_usadas, 0);
  assert.equal(cancelled.paciente.fecha_inicio_plan, null);
  assert.equal(cancelled.paquete, null);
  assert.deepEqual(await operate('sin_membresia', initial.id, request, balance), cancelled);
  await assert.rejects(operate('sin_membresia'), /No hay membresia activa/);

  const { rows: closed } = await db.query('SELECT aplicaciones, cerrado FROM public.paquetes WHERE id=$1', [initial.id]);
  assert.equal(closed[0].aplicaciones, 3);
  assert.ok(closed[0].cerrado);
  const { rows: history } = await db.query('SELECT tipo, responsable, detalle, sesion_id FROM public.movimientos_membresia WHERE paquete_id=$1', [initial.id]);
  assert.deepEqual(history.map(move => move.tipo).sort(), ['alta', 'aplicacion', 'cierre_sin_membresia', 'fisioterapia']);
  assert.equal(history.find(move => move.tipo === 'aplicacion').sesion_id, before.sesion.id);
  const close = history.find(move => move.tipo === 'cierre_sin_membresia');
  assert.equal(close.responsable, actor);
  assert.deepEqual(close.detalle, { aplicaciones_perdidas: 3, nutricion_perdida: 1, fisioterapia_perdida: 0 });

  const { rows: sessions } = await db.query('SELECT id, notas FROM public.sesiones WHERE paciente_id=$1', [patient]);
  assert.deepEqual(sessions, [{ id: before.sesion.id, notas: 'Historial ficticio' }]);
  assert.equal((await operate('sesion', null, randomUUID(), { num: 2 })).paquete, null);
  const next = (await operate('renovar')).paquete;
  assert.notEqual(next.id, initial.id);
  assert.equal(next.aplicaciones, 4);

  // Also cover older packages whose included services have yet to be confirmed.
  await db.query('UPDATE public.paquetes SET aplicaciones=0, nutricion=NULL, fisioterapia=NULL, importado=true WHERE id=$1', [next.id]);
  await operate('sin_membresia', next.id, randomUUID(), { aplicaciones: 0, nutricion: null, fisioterapia: null });
  const { rows: legacy } = await db.query("SELECT detalle FROM public.movimientos_membresia WHERE paquete_id=$1 AND tipo='cierre_sin_membresia'", [next.id]);
  assert.deepEqual(legacy[0].detalle, { aplicaciones_perdidas: 0, nutricion_perdida: null, fisioterapia_perdida: null });

  const current = (await operate('renovar')).paquete;
  await db.query('UPDATE public.paquetes SET aplicaciones=0 WHERE id=$1', [current.id]);
  const renewed = (await operate('renovar', current.id)).paquete;
  assert.equal(renewed.aplicaciones, 4);
  const { rows: renewal } = await db.query("SELECT detalle FROM public.movimientos_membresia WHERE paquete_id=$1 AND tipo='cierre_por_renovacion'", [current.id]);
  assert.deepEqual(renewal[0].detalle, { nutricion_perdida: 1, fisioterapia_perdida: 1 });

  // The deployed app still cancels exhausted packages without sending the balance.
  await db.query('UPDATE public.paquetes SET aplicaciones=0 WHERE id=$1', [renewed.id]);
  assert.equal((await operate('sin_membresia', renewed.id)).paciente.plan, 'sin_plan');

  await db.exec(await readFile(new URL('../migrations/20261214_tipo_sesion_aplicacion.sql', import.meta.url), 'utf8'));
  const { rows: historical } = await db.query('SELECT tipo_sesion, aplicacion_realizada FROM public.sesiones WHERE id=$1', [before.sesion.id]);
  assert.deepEqual(historical[0], { tipo_sesion: null, aplicacion_realizada: null });

  const individual = await operate('registrar_sesion', null, randomUUID(), {
    num: 3, tipo_sesion: 'seguimiento', aplicacion_realizada: true,
  });
  assert.equal(individual.paquete, null);
  assert.equal(individual.sesion.aplicacion_realizada, true);

  const visitPack = (await operate('renovar')).paquete.id;
  await assert.rejects(operate('registrar_sesion', visitPack, randomUUID(), {
    num: 4, tipo_sesion: 'medicion', aplicacion_realizada: 'false',
  }), /indica si se realizo/);
  const visit = await operate('registrar_sesion', visitPack, randomUUID(), {
    num: 4, tipo_sesion: 'medicion', aplicacion_realizada: false, cintura_cm: 90,
  });
  assert.equal(visit.paquete.aplicaciones, 4);
  assert.equal(visit.sesion.tipo_sesion, 'medicion');
  assert.equal(visit.sesion.aplicacion_realizada, false);
  assert.equal(Number(visit.sesion.cintura_cm), 90);

  const chargedData = { num: 5, tipo_sesion: 'seguimiento', aplicacion_realizada: true };
  const chargedId = randomUUID();
  const charged = await operate('registrar_sesion', visitPack, chargedId, chargedData);
  assert.equal(charged.paquete.aplicaciones, 3);
  assert.deepEqual(await operate('registrar_sesion', visitPack, chargedId, chargedData), charged);
  assert.equal((await operate('sesion', visitPack, randomUUID(), { num: 6 })).paquete.aplicaciones, 2);

  await db.query('UPDATE public.paquetes SET aplicaciones=0 WHERE id=$1', [visitPack]);
  await assert.rejects(operate('registrar_sesion', visitPack, randomUUID(), { ...chargedData, num: 7 }), /Renueva la membresia/);
  assert.equal((await operate('registrar_sesion', visitPack, randomUUID(), {
    num: 7, tipo_sesion: 'seguimiento', aplicacion_realizada: false,
  })).paquete.aplicaciones, 0);
  const { rows: debits } = await db.query("SELECT sesion_id FROM public.movimientos_membresia WHERE paquete_id=$1 AND tipo='aplicacion'", [visitPack]);
  assert.equal(debits.length, 2);
  assert.ok(debits.some(move => move.sesion_id === charged.sesion.id));
  assert.ok(debits.every(move => move.sesion_id !== visit.sesion.id));

  await db.exec(await readFile(new URL('../migrations/20261220_corregir_sesiones.sql', import.meta.url), 'utf8'));
  async function correct(session, changes, id = randomUUID(), reason = 'Corrección ficticia') {
    const { rows } = await db.query('SELECT public.corregir_sesion($1,$2,$3,$4,$5,$6) AS result', [
      patient, session.id, id, JSON.stringify(session), JSON.stringify(changes), reason,
    ]);
    return rows[0].result;
  }

  await assert.rejects(correct(visit.sesion, { aplicacion_realizada: true }), /fuera del rango/);
  await assert.rejects(correct(charged.sesion, { paciente_id: randomUUID() }), /campos no editables/);
  await assert.rejects(correct(charged.sesion, { notas: 'Cambio' }, randomUUID(), ' '), /motivo/);
  const correctionId = randomUUID();
  const changes = { aplicacion_realizada: false, notas: 'Aplicación registrada por error' };
  const refund = await correct(charged.sesion, changes, correctionId);
  assert.equal(refund.correccion.ajuste_aplicaciones, 1);
  assert.equal(refund.correccion.paquete_id, visitPack);
  assert.equal(refund.correccion.responsable, actor);
  assert.equal(refund.correccion.anterior.aplicacion_realizada, true);
  assert.equal(refund.correccion.posterior.aplicacion_realizada, false);
  assert.equal(refund.paciente.apps_usadas, 3);
  assert.deepEqual(await correct(charged.sesion, changes, correctionId), refund);
  await assert.rejects(correct(charged.sesion, { notas: 'Conflicto' }), { code: 'P4091' });

  const debit = await correct(visit.sesion, { aplicacion_realizada: true });
  assert.equal(debit.correccion.ajuste_aplicaciones, -1);
  assert.equal(debit.paciente.apps_usadas, 4);
  const individualCorrection = await correct(individual.sesion, { aplicacion_realizada: false });
  assert.equal(individualCorrection.correccion.ajuste_aplicaciones, 0);

  await operate('sin_membresia', visitPack, randomUUID(), { aplicaciones: 0, nutricion: 1, fisioterapia: 1 });
  const replacement = (await operate('renovar')).paquete.id;
  await assert.rejects(correct(debit.sesion, { aplicacion_realizada: false }), /paquete original está cerrado/);
  const note = await correct(debit.sesion, { notas: 'Nota corregida', peso_kg: 91 });
  assert.equal(note.correccion.ajuste_aplicaciones, 0);
  assert.equal(Number(note.sesion.peso_kg), 91);
  const { rows: untouched } = await db.query('SELECT aplicaciones FROM public.paquetes WHERE id=$1', [replacement]);
  assert.equal(untouched[0].aplicaciones, 4);
  const { rows: permissions } = await db.query(`SELECT
    has_function_privilege('anon','public.corregir_sesion(uuid,uuid,uuid,jsonb,jsonb,text)','EXECUTE') AS anon_execute,
    has_table_privilege('authenticated','public.correcciones_sesion','UPDATE') AS direct_update`);
  assert.deepEqual(permissions[0], { anon_execute: false, direct_update: false });

  await db.exec(await readFile(new URL('../migrations/20261221_anular_sesiones.sql', import.meta.url), 'utf8'));
  async function annul(session, id = randomUUID(), reason = 'Anulación ficticia') {
    const { rows } = await db.query('SELECT public.anular_sesion($1,$2,$3,$4,$5) AS result', [
      patient, session.id, id, JSON.stringify(session), reason,
    ]);
    return rows[0].result;
  }

  const appliedVisit = (await operate('registrar_sesion', replacement, randomUUID(), {
    num: 8, tipo_sesion: 'seguimiento', aplicacion_realizada: true,
  })).sesion;
  const annulId = randomUUID();
  const annulled = await annul(appliedVisit, annulId);
  assert.equal(annulled.anulacion.aplicacion_devuelta, true);
  assert.equal(annulled.anulacion.paquete_id, replacement);
  assert.equal(annulled.anulacion.motivo, 'Anulación ficticia');
  assert.equal(annulled.anulacion.responsable, actor);
  assert.equal(annulled.paciente.apps_usadas, 0);
  assert.deepEqual(await annul(appliedVisit, annulId), annulled);
  await assert.rejects(annul(appliedVisit), /ya fue anulada/);
  await assert.rejects(correct(appliedVisit, { notas: 'Editar después de anular' }), /está anulada/);
  const { rows: preserved } = await db.query('SELECT num FROM public.sesiones WHERE id=$1', [appliedVisit.id]);
  assert.equal(preserved[0].num, 8);
  await assert.rejects(operate('registrar_sesion', replacement, randomUUID(), {
    num: 8, tipo_sesion: 'seguimiento', aplicacion_realizada: false,
  }), /ya fue registrada/);

  const closedAnnulment = await annul(note.sesion);
  assert.equal(closedAnnulment.anulacion.aplicacion_devuelta, false);
  assert.equal(closedAnnulment.anulacion.paquete_id, visitPack);
  assert.equal((await annul(individualCorrection.sesion)).anulacion.aplicacion_devuelta, false);
  const correctedVisit = (await operate('registrar_sesion', replacement, randomUUID(), {
    num: 9, tipo_sesion: 'seguimiento', aplicacion_realizada: true,
  })).sesion;
  const correctedVisitRefund = await correct(correctedVisit, { aplicacion_realizada: false });
  assert.equal(correctedVisitRefund.correccion.ajuste_aplicaciones, 1);
  await assert.rejects(annul(correctedVisit), { code: 'P4091' });
  assert.equal((await annul(correctedVisitRefund.sesion)).anulacion.aplicacion_devuelta, false);
  const { rows: balances } = await db.query('SELECT aplicaciones FROM public.paquetes WHERE id=$1', [replacement]);
  assert.equal(balances[0].aplicaciones, 4);

  await db.exec('CREATE OR REPLACE FUNCTION public.es_admin_clinico() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$');
  await assert.rejects(operate('sin_membresia'), /Acceso no autorizado/);
  await assert.rejects(correct(note.sesion, { notas: 'No autorizado' }), /Acceso no autorizado/);
  await assert.rejects(annul(appliedVisit, annulId), /Acceso no autorizado/);
  await db.exec('SET ROLE authenticated');
  assert.deepEqual((await db.query('SELECT id FROM public.correcciones_sesion')).rows, []);
  assert.deepEqual((await db.query('SELECT sesion_id FROM public.anulaciones_sesion')).rows, []);
  console.log('PASS: cancelación, sesiones, correcciones, anulaciones, ajustes, reintentos y permisos');
} finally {
  await db.close();
}
