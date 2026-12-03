import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const ADMIN = { email: 'e2e-admin@example.com', password: 'E2E-Control-2026!' };

async function login(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
}

async function auditPage(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serious = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  if (serious.length > 0) {
    console.log(
      JSON.stringify(
        serious.map((v) => ({
          id: v.id,
          nodes: v.nodes.map((n) => ({ target: n.target, html: n.html, summary: n.failureSummary })),
        })),
        null,
        2,
      ),
    );
  }
  expect(
    serious.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help })),
    `${label} accessibility violations`,
  ).toEqual([]);
}

test('login page has no serious axe violations', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await auditPage(page, 'login');
});

test('overview has no serious axe violations', async ({ page }) => {
  await login(page);
  await auditPage(page, 'overview');
});

test('settings and forms have no serious axe violations', async ({ page }) => {
  await login(page);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: /^Settings$/ }).click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await auditPage(page, 'settings');
  await page.getByRole('button', { name: 'Create token' }).click();
  await auditPage(page, 'token dialog');
});
