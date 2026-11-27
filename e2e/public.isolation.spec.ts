import { expect, test } from '@playwright/test';

// Public profile: one visitor's experiment must not be cancellable, reset or disrupted by another visitor.
test('visitors are isolated: only the starter can cancel, and global reset/restart are unavailable', async ({ browser }) => {
  test.setTimeout(120_000);
  const visitorA = await (await browser.newContext()).newPage();
  const visitorB = await (await browser.newContext()).newPage(); // separate storage: holds no capability token

  // Visitor A starts a short experiment
  await visitorA.goto('/#/lab');
  await expect(visitorA.getByRole('heading', { name: 'Experiment Lab', level: 1 })).toBeVisible();
  for (const [id, v] of Object.entries({ baselineSec: '2', faultSec: '10', recoverySec: '2', baseRps: '6', faultRps: '6' })) await visitorA.locator(`#${id}`).fill(v);
  await visitorA.getByRole('button', { name: 'Start experiment' }).click();
  await expect(visitorA.getByRole('button', { name: 'Stop' })).toBeEnabled();

  // Visitor B sees the public policy in the UI...
  await visitorB.goto('/#/lab');
  await expect(visitorB.getByRole('button', { name: 'Clear view' })).toBeVisible(); // not "Reset services"
  await expect(visitorB.getByRole('button', { name: 'Reset services' })).toHaveCount(0);
  // ...and cannot stop A's run even though B's page shows it running (shared live stream)
  await expect(visitorB.getByRole('button', { name: 'Stop' })).toBeEnabled({ timeout: 20_000 });
  await visitorB.getByRole('button', { name: 'Stop' }).click();
  await expect(visitorB.getByText('only the visitor who started this experiment can cancel it')).toBeVisible();
  // manual service restart is disabled for visitors
  await visitorB.goto('/#/topology');
  await visitorB.locator('.react-flow__node').filter({ hasText: 'Payment' }).first().click();
  await expect(visitorB.getByRole('button', { name: 'Restart process' })).toBeDisabled();
  await expect(visitorB.getByText(/disabled on the public deployment/)).toBeVisible();
  // the server refuses direct API calls too
  expect((await visitorB.request.post('/api/reset', { data: {}, headers: { origin: 'http://127.0.0.1:4175' } })).status()).toBe(403);
  expect((await visitorB.request.post('/api/services/payment/restart', { data: {} })).status()).toBe(403);

  // A's experiment is untouched
  const state = await (await visitorB.request.get('/api/state')).json();
  expect(state.active).not.toBeNull();
  await expect(visitorA.getByText('running', { exact: true }).first()).toBeVisible();

  // Visitor A (holder of the capability) can cancel
  await visitorA.getByRole('button', { name: 'Stop' }).click();
  await expect(visitorA.getByText(/Experiment cancelled\./)).toBeVisible({ timeout: 40_000 });
});
