import { expect, test, type Page } from '@playwright/test';

const consoleErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(m.text())) errors.push(m.text());
  });
  return errors;
};

test.describe('navigation and read-only pages', () => {
  test('overview shows live service health and system limits', async ({ page }) => {
    const errors = consoleErrors(page);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
    await expect(page.getByText('Live connection')).toBeVisible();
    for (const name of ['gateway', 'catalog', 'order', 'payment']) {
      const card = page.getByLabel(`${name} service`);
      await expect(card).toBeVisible();
      await expect(card.getByText('up', { exact: true })).toBeVisible();
    }
    await expect(page.getByText('Max request rate')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Run the guided demo' })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('every page in the main navigation renders without errors', async ({ page }) => {
    const errors = consoleErrors(page);
    await page.goto('/');
    for (const [link, heading] of [
      ['Experiment Lab', 'Experiment Lab'],
      ['Service Topology', 'Service Topology'],
      ['Benchmark Comparison', 'Benchmark Comparison'],
      ['Documentation', 'Engineering Documentation'],
      ['Overview', 'Overview'],
    ] as const) {
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: link }).click();
      await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    }
    expect(errors).toEqual([]);
  });

  test('documentation page covers architecture, algorithms, metrics, trade-offs, deployment and limitations', async ({ page }) => {
    await page.goto('/#/docs');
    for (const h of ['System architecture', 'Algorithms (implemented in this repository, no resilience libraries)', 'Metric definitions', 'Engineering trade-offs', 'Deployment architecture', 'Known limitations']) {
      await expect(page.getByRole('heading', { name: h })).toBeVisible();
    }
    await expect(page.getByText('Goodput (successful req/s)')).toBeVisible();
    await expect(page.getByRole('img', { name: /Architecture:/ })).toBeVisible();
  });

  test('topology graph shows all services; selecting one shows details and restart really restarts the process', async ({ page }) => {
    await page.goto('/#/topology');
    for (const n of ['Gateway', 'Catalog', 'Order', 'Payment', 'Workload generator']) await expect(page.locator('.react-flow__node').filter({ hasText: n }).first()).toBeVisible();
    await page.locator('.react-flow__node').filter({ hasText: 'Payment' }).first().click();
    const details = page.locator('section', { hasText: 'payment details' });
    await expect(details).toBeVisible();
    const pidBefore = await details.locator('b.mono').first().textContent();
    await details.getByRole('button', { name: 'Restart process' }).click();
    await expect(details.getByText('payment restarted.')).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
      const pidAfter = await details.locator('b.mono').first().textContent();
      expect(pidAfter).not.toBe(pidBefore);
    }).toPass({ timeout: 15_000 });
  });

  test('connection loss is surfaced to the user and recovers', async ({ page }) => {
    await page.route('**/api/stream', (r) => r.abort());
    await page.goto('/');
    await expect(page.getByText('Connection lost, retrying')).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: 'Connection to the backend was lost' })).toBeVisible();
    await page.unroute('**/api/stream');
    await expect(page.getByText('Live connection')).toBeVisible({ timeout: 15_000 });
  });

  test('layout works on a phone-sized viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test('comparison page shows an empty state before any experiment exists, or a report once one does', async ({ page }) => {
    await page.goto('/#/compare');
    await expect(page.getByRole('heading', { name: 'Benchmark Comparison', level: 1 })).toBeVisible();
    await expect(page.getByText(/No completed experiments yet|What the measurements show/)).toBeVisible();
  });
});
