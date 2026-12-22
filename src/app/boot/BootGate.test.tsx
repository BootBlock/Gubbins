import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { evaluateDbPresence, readDbPresence, writeDbPresence } from '@/db/db-presence';
import { BootGate } from './BootGate';

const lost = evaluateDbPresence(evaluateDbPresence(null, true, 1).marker, true, 2);
vi.mock('./useDatabaseBoot', () => ({
  useDatabaseBoot: () => ({ status: 'data-lost', loss: lost.marker.unacknowledgedLoss, result: {} }),
}));

it('ends the loss notice when the user goes on without a restore, and still keeps the photos', async () => {
  writeDbPresence(lost.marker);
  render(<BootGate>the app</BootGate>);
  await userEvent.click(screen.getByRole('button', { name: /continue with an empty inventory/i }));
  expect(screen.getByText('the app')).toBeInTheDocument();
  expect(readDbPresence()).toMatchObject({ unacknowledgedLoss: null, keepsPhotos: true });
});
