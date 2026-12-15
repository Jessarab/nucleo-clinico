import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { randomUUID } from 'crypto';
import { SessionForm } from './App';
import { currentPackage, membershipAction } from './Membership';

jest.mock('./authClient', () => ({ supabase: {} }));
jest.mock('./Membership', () => ({ currentPackage: jest.fn(), membershipAction: jest.fn() }));

beforeEach(() => {
  global.crypto = { randomUUID };
  currentPackage.mockResolvedValue({ id: 'package' });
  membershipAction.mockResolvedValue({ paciente: {}, sesion: {} });
});
afterEach(() => {
  delete global.crypto;
  jest.clearAllMocks();
});

test.each([
  ['medicion', 'no', false],
  ['seguimiento', 'si', true],
])('guarda tipo %s y aplicación %s como decisiones independientes', async (type, choice, applied) => {
  const onSave = jest.fn();
  render(<SessionForm pacienteId="patient" num={2} patient={{ plan: 'plus', apps_total: 4, apps_usadas: 4 }} onSave={onSave} />);
  const save = screen.getByRole('button', { name: 'Guardar sesión' });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Tipo de sesión'), { target: { value: type } });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('¿Se realizó una aplicación?'), { target: { value: choice } });
  if (applied) {
    expect(screen.getByText(/Plan agotado/)).toBeVisible();
  } else {
    expect(screen.queryByText(/Plan agotado/)).not.toBeInTheDocument();
    expect(screen.getByText('Cintura (cm)')).toBeVisible();
  }
  fireEvent.click(save);
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(membershipAction).toHaveBeenCalledWith('patient', 'registrar_sesion', 'package', expect.any(String), expect.objectContaining({
    tipo_sesion: type, aplicacion_realizada: applied, inbody_realizado: false,
    dosis_mounjaro: applied ? '2.5mg' : null,
  }));
});
