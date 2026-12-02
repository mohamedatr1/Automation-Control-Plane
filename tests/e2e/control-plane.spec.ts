import { test, expect, type Page } from '@playwright/test';

const ADMIN = { email: 'e2e-admin@example.com', password: 'E2E-Control-2026!' };
const APPROVER = { email: 'e2e-approver@example.com', password: 'E2E-Control-2026!' };

async function login(page: Page, credentials = ADMIN): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByLabel('Email').fill(credentials.email);
  await page.getByLabel('Password').fill(credentials.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
}

async function navTo(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name }).click();
}

async function logout(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Exit' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
}

test('overview shows sample data, health and recent failures', async ({ page }) => {
  await login(page);
  await expect(page.getByText('Sample data').first()).toBeVisible();
  await expect(page.getByText('Active workflows', { exact: true })).toBeVisible();
  await expect(page.getByText('Order Sync → ERP').first()).toBeVisible();
  await expect(page.getByText('401 Unauthorized: Shopify credential expired').first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Skip to content' })).toHaveCount(1);
});

test('workflow registry filters and detail expose observed history', async ({ page }) => {
  await login(page);
  await navTo(page, /^Workflows$/);
  await expect(page.getByRole('heading', { name: 'Workflow registry' })).toBeVisible();
  await page.getByLabel('Search').fill('Order Sync');
  await expect(page.getByRole('link', { name: 'Order Sync → ERP' })).toBeVisible();
  await page.getByRole('link', { name: 'Order Sync → ERP' }).click();
  await expect(page.getByRole('heading', { name: /Order Sync → ERP/ })).toBeVisible();
  await expect(page.getByText('Critical', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Consecutive failures')).toBeVisible();
  await page.getByRole('tab', { name: /Observed history/ }).click();
  await expect(page.getByText('Workflow first observed')).toBeVisible();
  await expect(page.getByText(/Added node/)).toBeVisible();
});

test('execution detail shows failure evidence and an immutable timeline', async ({ page }) => {
  await login(page);
  await navTo(page, /^Executions$/);
  await page
    .locator('.field')
    .filter({ has: page.locator('.label', { hasText: /^Status$/ }) })
    .locator('select')
    .selectOption('error');
  await expect(page.getByRole('link', { name: '#e2e-ex-6' })).toBeVisible();
  await page.getByRole('link', { name: '#e2e-ex-6' }).click();
  await expect(page.getByRole('heading', { name: /Execution #e2e-ex-6/ })).toBeVisible();
  await expect(page.getByText('Failure evidence')).toBeVisible();
  await expect(page.getByText('401 Unauthorized: Shopify credential expired').first()).toBeVisible();
  await expect(page.getByText('Observed timeline')).toBeVisible();
  await expect(page.getByText(/Observed/).first()).toBeVisible();
  await expect(page.getByText('Related executions')).toBeVisible();
});

test('approval separation is visible and a different approver can decide', async ({ page }) => {
  await login(page);
  await navTo(page, /Approvals/);
  await expect(page.getByRole('heading', { name: 'Operational actions' })).toBeVisible();
  await page.getByRole('link', { name: 'Replay Execution' }).first().click();
  await expect(page.getByText('Approval required').first()).toBeVisible();
  await expect(
    page.getByText(/You cannot approve this request/),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve request' })).toHaveCount(0);

  await logout(page);
  await login(page, APPROVER);
  await navTo(page, /Approvals/);
  await page.getByRole('link', { name: 'Replay Execution' }).first().click();
  await page.getByRole('button', { name: 'Approve request' }).click();
  await expect(page.getByRole('heading', { name: 'Approve action' })).toBeVisible();
  await page.getByLabel('Decision note').fill('Credential rotation verified; approved for a controlled replay.');
  await page.getByRole('button', { name: 'Approve and dispatch' }).click();
  await expect(page.getByText(/Connection is disabled/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Failed', { exact: true }).first()).toBeVisible();
});

test('incident timeline is append-only and status changes are recorded', async ({ page }) => {
  await login(page);
  await navTo(page, /Incidents/);
  await page.getByRole('link', { name: 'Order sync failing after credential rotation' }).click();
  await expect(page.getByRole('heading', { name: /Order sync failing/ })).toBeVisible();
  await expect(page.getByText(/Confirmed the workflow is receiving webhooks/)).toBeVisible();
  await page.getByLabel('Add a note').fill('E2E note: verified the incident timeline is append-only.');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(page.getByText(/E2E note: verified the incident timeline is append-only/)).toBeVisible();
  await page.getByRole('button', { name: 'Start investigating' }).click();
  await expect(page.getByText('Investigating', { exact: true }).first()).toBeVisible();
});

test('alerts and settings surface policy and system state', async ({ page }) => {
  await login(page);
  await navTo(page, /^Alerts$/);
  await expect(page.getByRole('heading', { name: 'Alerting and notification' })).toBeVisible();
  await expect(page.getByText('Repeated workflow failures')).toBeVisible();
  await page.getByRole('tab', { name: /Alert events/ }).click();
  await expect(page.getByText(/consecutive failed executions/).first()).toBeVisible();

  await navTo(page, /^Settings$/);
  await page.getByRole('tab', { name: 'Approval policies' }).click();
  const replayRow = page.getByRole('row', { name: /Replay Execution/ });
  await expect(replayRow).toBeVisible();
  await expect(replayRow.getByRole('checkbox').nth(1)).toBeChecked();
  await page.getByRole('tab', { name: 'System' }).click();
  await expect(page.getByText('Deployment posture')).toBeVisible();
  await expect(page.getByText('Worker').first()).toBeVisible();
  await expect(page.getByText('Healthy').first()).toBeVisible();
});

test('theme toggle switches between the dark and light monochrome themes', async ({ page }) => {
  await login(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', /dark|light/);
  const before = await page.locator('html').getAttribute('data-theme');
  await page.getByRole('button', { name: /Switch to (light|dark) theme/ }).click();
  const after = await page.locator('html').getAttribute('data-theme');
  expect(after).not.toBe(before);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', after ?? '');
});

test('creates an environment without stealing focus while typing', async ({ page }) => {
  await login(page);
  await navTo(page, /^Environments$/);
  await page.getByRole('button', { name: 'New environment' }).click();
  await expect(page.getByRole('heading', { name: 'Create environment' })).toBeVisible();
  const nameInput = page.getByLabel('Name');
  await nameInput.click();
  await nameInput.pressSequentially('E2E created environment', { delay: 15 });
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toHaveValue('E2E created environment');
  await page.getByRole('button', { name: 'Create environment' }).click();
  await expect(page.getByText('Environment "E2E created environment" created')).toBeVisible();
  await expect(page.getByText('E2E created environment').first()).toBeVisible();
});

test('layout remains usable at tablet width', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 760 });
  await login(page);
  await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: /^Workflows$/ })).toBeVisible();
  await navTo(page, /^Workflows$/);
  await expect(page.getByRole('heading', { name: 'Workflow registry' })).toBeVisible();
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scrollWidth).toBeLessThanOrEqual(920);
});
