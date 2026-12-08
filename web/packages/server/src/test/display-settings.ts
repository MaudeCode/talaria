import { DISPLAY_SETTING_DEFAULTS, readDisplaySettings, releaseDisplaySettings, type DisplaySetting } from '../sessions/display-settings.js'

const owner = {}

/** Tests without a server: the switches `overrides` names, every other at its default; `{}` restores the defaults. */
export function stubDisplaySettings(overrides: Partial<Record<DisplaySetting, boolean>>): void {
  if (Object.keys(overrides).length) readDisplaySettings(owner, (key) => overrides[key] ?? DISPLAY_SETTING_DEFAULTS[key])
  else releaseDisplaySettings(owner)
}
