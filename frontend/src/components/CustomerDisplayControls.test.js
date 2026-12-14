import { act } from 'react';
import { createRoot } from 'react-dom/client';
import CustomerDisplayControls from './CustomerDisplayControls';

test('een overgenomen klantenscherm kan alleen op expliciet verzoek worden teruggehaald', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const retry = jest.fn();
  try {
    await act(async () => root.render(<CustomerDisplayControls onClose={() => {}}
      display={{ pair: { id: 'display', token: 'token', name: 'Kassa' }, takenOver: true,
        resolved: true, loading: false, retry, disconnect: jest.fn() }} />));
    expect(retry).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('De andere kassa stopt');
    const button = [...document.body.querySelectorAll('button')]
      .find((item) => item.textContent === 'Besturing op deze kassa overnemen');
    expect(button).toBeTruthy();
    await act(async () => button.click());
    expect(retry).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
