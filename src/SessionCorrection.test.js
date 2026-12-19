import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { randomUUID } from 'crypto';
import { SessionCorrection, SessionCorrectionHistory } from './SessionCorrection';
import { supabase } from './authClient';

jest.mock('./authClient', () => ({ supabase: { rpc: jest.fn(), from: jest.fn() } }));

const styles = { grid: () => ({}), btn: () => ({}) };
const session = { id: 'session', paciente_id: 'patient', num: 1, aplicacion_realizada: true, tipo_sesion: 'medicion' };

beforeEach(() => { global.crypto = { randomUUID }; });
afterEach(() => { delete global.crypto; jest.restoreAllMocks(); jest.clearAllMocks(); });

test('pide motivo y confirmación antes de corregir una aplicación', async () => {
  const onSave = jest.fn();
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const result = { sesion: { ...session, aplicacion_realizada: false } };
  supabase.rpc.mockResolvedValue({ data: result });
  render(<SessionCorrection session={session} styles={styles} onSave={onSave} />);

  const save = screen.getByRole('button', { name: 'Guardar corrección' });
  fireEvent.change(screen.getByLabelText('¿Se realizó una aplicación?'), { target: { value: 'false' } });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Motivo de la corrección'), { target: { value: 'Registro duplicado' } });
  fireEvent.click(save);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(supabase.rpc).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(result));
  expect(supabase.rpc).toHaveBeenCalledWith('corregir_sesion', {
    p_paciente: 'patient', p_sesion: 'session', p_peticion: expect.any(String),
    p_anterior: session, p_cambios: { aplicacion_realizada: false }, p_motivo: 'Registro duplicado',
  });
});

test('muestra la corrección, el valor anterior y el ajuste aplicado', async () => {
  const order = jest.fn().mockResolvedValue({ data: [{
    id: 'correction', fecha: '2026-12-01T12:00:00Z', responsable: 'staff',
    motivo: 'Registro duplicado', cambios: { aplicacion_realizada: false },
    anterior: session, posterior: { ...session, aplicacion_realizada: false }, ajuste_aplicaciones: 1,
  }] });
  supabase.from.mockReturnValue({ select: () => ({ eq: () => ({ order }) }) });
  render(<SessionCorrectionHistory sessionId="session" styles={styles} />);
  fireEvent.click(screen.getByRole('button', { name: 'Historial de cambios' }));
  expect(await screen.findByText(/Sí → No/)).toBeInTheDocument();
  expect(screen.getByText('Se devolvió una aplicación.')).toBeInTheDocument();
});
