import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { m } from '../../paraglide/messages.js'
import { useResourceMutation } from '../sessions/useResourceMutation'
import { showErrorToast } from '../toast/errorToast'

export const noticeReadKey = (id: string) => `notification-read:${id}`
export const noticeKey = (id: string) => `notification:${id}`
export const notificationReadKeys = [keys.updateNotifications, keys.crons.lists]

export function useMarkNotificationRead() {
  return useResourceMutation({
    resource: noticeReadKey,
    queryKey: [],
    readKeys: () => notificationReadKeys,
    effect: () => ({ fields: { unread: false } }),
    mutationFn: api.readUpdateNotification,
    onError: (error) => showErrorToast(error, m.notification_mark_read_failed()),
  })
}
