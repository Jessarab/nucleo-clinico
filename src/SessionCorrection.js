import { useRef, useState } from 'react';
import { supabase } from './authClient';

const fields = {
  fecha: ['Fecha', 'date'],
  tipo_sesion: ['Tipo de sesión', { medicion: 'Medición', seguimiento: 'Seguimiento' }],
  aplicacion_realizada: ['¿Se realizó una aplicación?', 'boolean'],
  dosis_mounjaro: ['Dosis registrada', 'text'],
  peso_kg: ['Peso (kg)', 'number'],
  cintura_cm: ['Cintura (cm)', 'number'],
  cadera_cm: ['Cadera (cm)', 'number'],
  inbody_realizado: ['Se realizó InBody', 'boolean'],
  inbody_musculo: ['Masa muscular (kg)', 'number'],
  inbody_grasa: ['Masa grasa (kg)', 'number'],
  inbody_agua: ['Agua corporal', 'number'],
  inbody_grasa_visceral: ['Grasa visceral', 'number'],
  adherencia: ['Adherencia', { 'Muy buena': 'Muy buena', Buena: 'Buena', Regular: 'Regular', Mala: 'Mala' }],
  evento_adverso: ['Evento adverso', 'boolean'],
  tipo_ea: ['Descripción del evento adverso', 'text'],
  malestar_gi: ['Malestar gastrointestinal', 'boolean'],
  tipo_gi: ['Descripción del malestar gastrointestinal', 'text'],
  ajuste_dosis: ['Ajuste de dosis', 'boolean'],
  nota_ajuste: ['Nota del ajuste', 'text'],
  notas: ['Notas de sesión', 'textarea'],
};

function formatValue(field, value) {
  if (value == null || value === '') return 'Sin registro';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  return typeof fields[field][1] === 'object' ? fields[field][1][value] ?? value : String(value);
}

export function SessionCorrection({ session, onSave, onCancel, styles }) {
  const [changes, setChanges] = useState({});
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(null);
  const lock = useRef(false);
  const changesApplication = Object.hasOwn(changes, 'aplicacion_realizada');

  function set(field, value) {
    setChanges(previous => {
      const next = { ...previous };
      if (String(value ?? '') === String(session[field] ?? '')) delete next[field];
      else next[field] = value;
      return next;
    });
  }

  async function save(event) {
    event.preventDefault();
    if (lock.current) return;
    if (!pending.current && changesApplication && !window.confirm(
      'Cambiar si hubo aplicación puede ajustar el saldo del paquete original. ¿Confirmar la corrección?'
    )) return;
    pending.current ||= {
      p_paciente: session.paciente_id, p_sesion: session.id, p_peticion: crypto.randomUUID(),
      p_anterior: session, p_cambios: changes, p_motivo: reason.trim(),
    };
    lock.current = true;
    setSaving(true);
    setError('');
    try {
      const { data, error: failure } = await supabase.rpc('corregir_sesion', pending.current);
      if (failure) throw failure;
      pending.current = null;
      onSave(data);
    } catch (failure) {
      if (failure.code) pending.current = null;
      setError(failure.message || 'No se pudo guardar la corrección. Reintenta.');
    } finally {
      lock.current = false;
      setSaving(false);
    }
  }

  return <form style={styles.card} onSubmit={save}>
    <h3>Corregir sesión #{session.num}</h3>
    {error && <p role="alert">{error}</p>}
    <fieldset disabled={saving || !!pending.current} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
      <div style={styles.grid(2)}>
        {Object.entries(fields).map(([field, [label, type]]) => {
          const value = Object.hasOwn(changes, field) ? changes[field] : session[field];
          const options = type === 'boolean' ? { true: 'Sí', false: 'No' } : type;
          return <label key={field} style={{ display: 'block', marginBottom: 10 }}>
            <span style={styles.label}>{label}</span>
            {typeof options === 'object'
              ? <select style={styles.select} value={String(value ?? '')} onChange={e => set(
                field, e.target.value === '' ? null : type === 'boolean' ? e.target.value === 'true' : e.target.value
              )}>
                <option value="">Sin registro</option>
                {Object.entries(options).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </select>
              : type === 'textarea'
                ? <textarea style={styles.textarea} value={value ?? ''} onChange={e => set(field, e.target.value || null)} />
                : <input style={styles.input} type={type} step={type === 'number' ? 'any' : undefined}
                  value={value ?? ''} onChange={e => set(field, e.target.value || null)} />}
          </label>;
        })}
      </div>
      <label style={{ display: 'block', marginBottom: 10 }}>
        <span style={styles.label}>Motivo de la corrección</span>
        <textarea style={styles.textarea} value={reason} required maxLength={500}
          onChange={e => setReason(e.target.value)} />
      </label>
    </fieldset>
    <button style={styles.btn('primary')} disabled={saving || !reason.trim() || Object.keys(changes).length === 0}>
      {saving ? 'Guardando…' : pending.current ? 'Reintentar corrección' : 'Guardar corrección'}
    </button>{' '}
    <button type="button" style={styles.btn('secondary')} disabled={saving} onClick={onCancel}>Cancelar</button>
  </form>;
}

export function SessionCorrectionHistory({ sessionId, styles }) {
  const [entries, setEntries] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function toggle() {
    if (entries) { setEntries(null); return; }
    setLoading(true);
    setError('');
    try {
      const { data, error: failure } = await supabase.from('correcciones_sesion')
        .select('id,fecha,responsable,motivo,anterior,posterior,cambios,ajuste_aplicaciones')
        .eq('sesion_id', sessionId).order('fecha', { ascending: false });
      if (failure) throw failure;
      setEntries(data);
    } catch (failure) {
      setError(failure.message || 'No se pudo cargar el historial.');
    } finally {
      setLoading(false);
    }
  }

  return <>
    <button type="button" style={styles.btn('secondary')} onClick={toggle} disabled={loading}>
      {entries ? 'Ocultar cambios' : 'Historial de cambios'}
    </button>
    {error && <p role="alert">{error}</p>}
    {entries && (entries.length === 0 ? <p>Sin correcciones registradas.</p> : <ul>
      {entries.map(entry => <li key={entry.id}>
        <p>{new Date(entry.fecha).toLocaleString('es-MX')} · {entry.motivo}</p>
        <p>Responsable {entry.responsable}</p>
        <ul>{Object.keys(entry.cambios).filter(field => entry.anterior[field] !== entry.posterior[field]).map(field => <li key={field}>
          {fields[field][0]} · {formatValue(field, entry.anterior[field])} → {formatValue(field, entry.posterior[field])}
        </li>)}</ul>
        {entry.ajuste_aplicaciones !== 0 && <p>{entry.ajuste_aplicaciones > 0 ? 'Se devolvió una aplicación' : 'Se descontó una aplicación'}.</p>}
      </li>)}
    </ul>)}
  </>;
}
