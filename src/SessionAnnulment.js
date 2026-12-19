import { useRef, useState } from 'react';
import { supabase } from './authClient';

export default function SessionAnnulment({ session, styles, onCancel, onSave }) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(null);
  const lock = useRef(false);

  async function submit(event) {
    event.preventDefault();
    if (lock.current || !reason.trim()) return;
    pending.current ||= {
      p_paciente: session.paciente_id, p_sesion: session.id, p_peticion: crypto.randomUUID(),
      p_anterior: session, p_motivo: reason.trim(),
    };
    lock.current = true;
    setSaving(true);
    setError('');
    try {
      const { data, error: failure } = await supabase.rpc('anular_sesion', pending.current);
      if (failure) throw failure;
      pending.current = null;
      onSave(data);
    } catch (failure) {
      if (failure.code) pending.current = null;
      setError(failure.message || 'No se pudo anular la sesión. Reintenta.');
    } finally {
      lock.current = false;
      setSaving(false);
    }
  }

  return <form style={styles.card} onSubmit={submit}>
    <h3>Anular sesión #{session.num}</h3>
    <p>La sesión pasará al historial de anulaciones. Si descontó una aplicación de su paquete original y este sigue activo, se devolverá al mismo paquete.</p>
    {error && <p role="alert">{error}</p>}
    <label style={{ display: 'block', marginBottom: 10 }}>
      <span style={styles.label}>Motivo de la anulación</span>
      <textarea style={styles.textarea} value={reason} required maxLength={500}
        disabled={saving || !!pending.current} onChange={e => setReason(e.target.value)} />
    </label>
    <button style={styles.btn('primary')} disabled={saving || !reason.trim()}>
      {saving ? 'Anulando…' : pending.current ? 'Reintentar anulación' : 'Confirmar anulación'}
    </button>{' '}
    <button type="button" style={styles.btn('secondary')} disabled={saving} onClick={onCancel}>Cancelar</button>
  </form>;
}
