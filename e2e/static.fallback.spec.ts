import fs from 'node:fs';
import { expect, test } from '@playwright/test';

test.describe('static GitHub Pages fallback (recorded results, no backend)', () => {
  test('is clearly labelled as not live and makes no API calls', async ({ page }) => {
    const apiCalls: string[] = [];
    page.on('request', (r) => {
      if (/\/api\/|\/healthz/.test(new URL(r.url()).pathname)) apiCalls.push(r.url());
    });
    await page.goto('/');
    await expect(page.getByText('This is not live infrastructure.')).toBeVisible();
    await expect(page.getByText('Static recorded view (no backend)')).toBeVisible();
    await expect(page.getByText(/no running services/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Recorded experiments' })).toBeVisible();
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(7); // header + six recorded scenarios
    expect(apiCalls).toEqual([]);
  });

  test('replays a recorded run, then shows its recorded comparison and downloads', async ({ page }) => {
    await page.goto('/#/lab');
    await expect(page.getByText(/Parameters are fixed in the static build/)).toBeVisible();
    await expect(page.locator('#baseRps')).toBeDisabled();
    await page.getByRole('button', { name: 'Replay recorded run' }).click();
    await expect(page.getByRole('img', { name: 'Requests per second by outcome over time' }).first()).toBeVisible();
    await expect(page.getByText('Experiment finished.')).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Open comparison' }).click();
    await expect(page.getByText('What the measurements show')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'All metrics' })).toBeVisible();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download CSV' }).click()]);
    expect(fs.readFileSync((await dl.path())!, 'utf8')).toContain('experiment,scenario,config');
    const [dj] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download JSON' }).click()]);
    expect(JSON.parse(fs.readFileSync((await dj.path())!, 'utf8')).environment.node).toMatch(/^v\d+/);
  });

  test('topology explains that live data is unavailable and demo is labelled a replay', async ({ page }) => {
    await page.goto('/#/topology');
    await expect(page.getByText(/static build has no running services/)).toBeVisible();
    await page.goto('/#/demo');
    await expect(page.getByText('Replay of a recorded run, not live infrastructure.')).toBeVisible();
    await page.getByRole('button', { name: 'Replay recorded demo' }).click();
    await expect(page.getByRole('heading', { name: 'Takeaways from this run' })).toBeVisible({ timeout: 90_000 });
  });
});
