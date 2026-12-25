import { expect, type Locator, type Page } from '@playwright/test'

/** 点 SelectField 的 combobox，然后在 listbox 里选一个 option。 */
export async function chooseOption(page: Page, trigger: Locator, name: string | RegExp) {
  await trigger.click()
  const menu = page.locator('.select-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('option', { name, exact: typeof name === 'string' }).click()
}
