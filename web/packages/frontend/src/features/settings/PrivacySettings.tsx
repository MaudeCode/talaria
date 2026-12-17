import { ChartLine, ExternalLink, EyeOff, Link, ShieldCheck, Smartphone } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import { LoadingState, ErrorState } from '../../ui/States'
import { useBootstrap } from '../../app/bootstrap'
import { useSettingField } from './useSettingField'
import { SettingText, SettingToggle as Toggle, SettingsGroup } from './SettingsRows'

/** TAL-1691: Settings › Access › Privacy, what leaves the server and how links are presented. */
export function PrivacySettings() {
  const { settings } = useSettingField(['trusted_link_hosts', 'trusted_link_hosts_count', 'sync_to_insights_available', 'redact_phone_numbers', 'require_https_downloads'])
  // Link safety and the insights sync apply to every user of the server; only an owner may change them.
  const canManage = useBootstrap().auth.can_manage_server
  const hostCount = settings.data?.trusted_link_hosts_count
  if (settings.isPending) return <LoadingState compact />
  if (settings.isError) return <ErrorState error={settings.error} onRetry={() => { void settings.refetch() }} />
  return (
    <SettingsGroup id="privacy" title={m.settings_group_privacy()}>
      {/* TAL-2160: the sync copies every Web chat into the Agent's database through the sidecar. */}
      <Toggle label={m.settings_label_sync_insights()} settingKey="sync_to_insights" icon={ChartLine} disabled={!canManage || settings.data.sync_to_insights_available === false} />
      <Toggle label={m.settings_label_api_redact()} settingKey="api_redact_enabled" fallback disabled={!canManage} icon={EyeOff} />
      {/* TAL-2651: a sub-option of redaction, the active profile's `security.redact_phone_numbers`; null when its Agent has no such opt-out. */}
      {typeof settings.data.redact_phone_numbers === 'boolean' ? <Toggle label={m.settings_label_redact_phone_numbers()} settingKey="redact_phone_numbers" disabled={!canManage} indent /> : null}
      {/* TAL-3226: the active profile's `security.require_https_downloads`; null when its Agent does not read it. */}
      {typeof settings.data.require_https_downloads === 'boolean' ? <Toggle label={m.settings_label_require_https_downloads()} settingKey="require_https_downloads" disabled={!canManage} icon={ShieldCheck} /> : null}
      {/* TAL-2336: off, Live Activities and push alerts name a call only by its kind. */}
      <Toggle label={m.settings_label_activity_call_details()} settingKey="activity_call_details" fallback disabled={!canManage} icon={Smartphone} />
      <Toggle label={m.settings_label_confirm_external_links()} settingKey="confirm_external_links" fallback disabled={!canManage} icon={ExternalLink} />
      {/* TAL-2143: closed to the server's count of its normalized hosts, one per line. */}
      <SettingText label={m.settings_label_trusted_link_hosts()} hint={m.settings_desc_trusted_link_hosts()} id="settingsTrustedLinkHosts" settingKey="trusted_link_hosts" icon={Link} multiline placeholder="docs.example.com" disabled={!canManage}
        parse={(draft) => draft.split('\n')} format={(hosts) => (Array.isArray(hosts) ? hosts : []).join('\n')} summary={hostCount === undefined ? '' : hostCount ? m.settings_trusted_link_hosts_count({ count: hostCount }) : m.settings_trusted_link_hosts_none()} />
    </SettingsGroup>
  )
}
