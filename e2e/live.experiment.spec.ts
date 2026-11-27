import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

async function configureQuick(page: Page, scenario: string, extra: Record<string, string> = {}) {
  await page.goto('/#/lab');
  await page.getByRole('radio', { name: new RegExp(scenario) }).click();
  await expect(page.getByRole('heading', { name: new RegExp(scenario), level: 2 })).toBeVisible();
  const f = { baselineSec: '2', faultSec: '3', recoverySec: '3', baseRps: '20', faultRps: '20', ...extra };
  const ids: Record<string, string> = { crashDownMs: 'f-crash' };
  for (const [id, v] of Object.entries(f)) await page.locator(`#${ids[id] ?? id}`).fill(v);
}

test.describe.configure({ mode: 'serial' });

test('runs a real protected vs unprotected experiment from the UI and reports the result', async ({ page }) => {
  await configureQuick(page, 'Downstream payment outage');
  await page.getByRole('button', { name: 'Start experiment' }).click();

  // live streaming: progress, charts and timeline events appear while it runs
  await expect(page.getByText('running', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('img', { name: 'Requests per second by outcome over time' }).first()).toBeVisible();
  await expect(page.getByRole('list', { name: 'Experiment timeline' }).getByText(/fault injected into payment/)).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole('button', { name: 'Stop' })).toBeEnabled();

  // finish
  await expect(page.getByText('Experiment finished.')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole('button', { name: 'Start experiment' })).toBeEnabled();
  await page.getByRole('button', { name: 'Open comparison' }).click();

  // comparison page
  await expect(page.getByRole('heading', { name: /Downstream payment outage \(compare\)/ })).toBeVisible();
  await expect(page.getByText('What the measurements show')).toBeVisible();
  await expect(page.getByText(/Strict success rate during the fault phase/)).toBeVisible();
  for (const t of ['Latency of successful requests (fault phase)', 'Outcome mix (fault phase)', 'Strict success rate over time', 'Recovery analysis', 'All metrics', 'Limitations of this measurement']) {
    await expect(page.getByRole('heading', { name: t })).toBeVisible();
  }
  await expect(page.locator('table').filter({ hasText: 'Goodput, successful req/s' })).toBeVisible();

  // downloadable reports
  const [jsonDl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download JSON' }).click()]);
  const json = JSON.parse(fs.readFileSync((await jsonDl.path())!, 'utf8'));
  expect(json.scenarioId).toBe('payment-outage');
  expect(json.runs).toHaveLength(2);
  expect(json.runs[0].overall.total).toBeGreaterThan(50);
  const [csvDl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download CSV' }).click()]);
  const csv = fs.readFileSync((await csvDl.path())!, 'utf8');
  expect(csv).toContain('experiment,scenario,config,repeat,phase');
  expect(csv).toContain('payment-outage,unprotected');
  expect(csv).toContain('payment-outage,protected');

  // overview lists it
  await page.goto('/#/');
  await expect(page.getByRole('table').getByText('Downstream payment outage').first()).toBeVisible();
});

test('the server rejects out-of-range input and the UI shows why (no experiment starts)', async ({ page }) => {
  await configureQuick(page, 'Sudden traffic surge', { faultRps: '99999' });
  await page.getByRole('button', { name: 'Start experiment' }).click();
  await expect(page.getByText('The server rejected this configuration:')).toBeVisible();
  await expect(page.getByText(/faultRps/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start experiment' })).toBeEnabled();
  const state = await page.request.get('/api/state');
  expect((await state.json()).active).toBeNull();
});

test('cancelling stops the run, keeps partial results and leaves every service healthy', async ({ page }) => {
  await configureQuick(page, 'Service crash and recovery', { baselineSec: '2', faultSec: '8', recoverySec: '3', crashDownMs: '6000' });
  await page.getByRole('button', { name: 'Start experiment' }).click();
  await expect(page.getByRole('list', { name: 'Experiment timeline' }).getByText(/killing payment/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByText(/Experiment cancelled\./)).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole('button', { name: 'Start experiment' })).toBeEnabled();

  await page.goto('/');
  for (const name of ['gateway', 'catalog', 'order', 'payment']) {
    await expect(page.getByLabel(`${name} service`).getByText('up', { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByLabel(`${name} service`).getByText('no faults')).toBeVisible();
  }
});

test('reset services restores a clean state', async ({ page }) => {
  await page.goto('/#/lab');
  await page.getByRole('button', { name: 'Reset services' }).click();
  await expect(page.getByRole('button', { name: 'Reset services' })).toBeEnabled();
  const topo = await (await page.request.get('/api/topology')).json();
  expect(topo.services.every((s: { status: string }) => s.status === 'up')).toBe(true);
});

test('one-click guided demo runs both configurations and shows takeaways', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/#/demo');
  await page.getByRole('button', { name: 'Start the demo' }).click();
  await expect(page.getByText('Baseline: everything healthy')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Fault: payment returns HTTP 503')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Takeaways from this run' })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Strict success rate during the fault phase/)).toBeVisible();
  await page.getByRole('button', { name: 'Open full comparison' }).click();
  await expect(page.getByRole('heading', { name: /Downstream payment outage \(compare\)/ })).toBeVisible();
});
